import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    PROMPT_TRANSFORM_EVENTS,
    createEjsPromptTransformListener,
    createPromptTransformPayload,
    type PromptTransformListener,
} from '@/core/bridge';
import { HostErrorLog, describeHostError } from '@/core/logger';
import { registerBuiltinEjsPromptTransformHook } from '@/host/ejs-adapter';
import {
    PROMPT_TEMPLATE_ERROR_EVENT,
    bindPromptTemplateErrorEvents,
    type PromptTemplateErrorDetail,
} from '@/host/prompt-template-error-bridge';

describe('HostErrorLog', () => {
    it('keeps a bounded, chat-scoped, newest-first clone of host errors', () => {
        const log = new HostErrorLog({ maxEntries: 4 });
        log.record({
            source: 'st_prompt_template',
            chatId: 'chat-a',
            phase: 'evaluate',
            where: 'lore book W/C/1',
            mode: 'takeover',
            target: { messageId: 2, swipeId: 1 },
            name: 'ReferenceError',
            message: 'first',
            stack: 'stack-1',
            meta: { world: 'W' },
        });
        log.record({ source: 'st_prompt_template', chatId: 'chat-b', message: 'second' });
        log.record({ source: 'agentic_ejs_transform', chatId: 'chat-a', message: 'third' });
        log.record({ source: 'st_prompt_template', chatId: 'chat-a', message: 'fourth' });

        expect(log.size).toBe(4);
        expect(log.list({ chatId: 'chat-a' }).map((entry) => entry.message)).toEqual(['fourth', 'third', 'first']);
        expect(log.list({ chatId: 'chat-a', source: 'st_prompt_template' }).map((entry) => entry.message)).toEqual([
            'fourth',
            'first',
        ]);
        expect(log.list({ chatId: 'chat-a', limit: 1 })[0]?.message).toBe('fourth');
        expect(log.list({ chatId: 'chat-b' })[0]?.message).toBe('second');

        const listed = log.list({ chatId: 'chat-a' });
        const listedFirst = listed.find((entry) => entry.message === 'first')!;
        listedFirst.message = 'mutated';
        listedFirst.target!.messageId = 99;
        listedFirst.meta!.world = 'changed';
        const fresh = log.list({ chatId: 'chat-a' });
        const freshFirst = fresh.find((entry) => entry.message === 'first')!;
        expect(freshFirst.target?.messageId).toBe(2);
        expect(freshFirst.meta?.world).toBe('W');

        log.record({ source: 'st_prompt_template', chatId: 'chat-b', message: 'fifth' });
        expect(log.size).toBe(4);
        expect(log.list({ chatId: 'chat-a' }).map((entry) => entry.message)).toEqual(['fourth', 'third']);
        expect(log.list({ chatId: 'chat-b' }).map((entry) => entry.message)).toEqual(['fifth', 'second']);

        log.clear();
        expect(log.size).toBe(0);
        expect(log.list()).toEqual([]);
    });

    it('normalizes arbitrary thrown values into diagnostic fields', () => {
        const native = describeHostError(new TypeError('bad template'));
        expect(native.name).toBe('TypeError');
        expect(native.message).toBe('bad template');
        expect(typeof native.stack).toBe('string');

        expect(describeHostError({ name: 'CustomError', message: 'custom', stack: 's' })).toEqual({
            name: 'CustomError',
            message: 'custom',
            stack: 's',
        });
        expect(describeHostError('plain failure')).toEqual({
            name: 'Error',
            message: 'plain failure',
        });
    });
});

describe('prompt template error bridge', () => {
    it('delivers window event details and cleans up its listener', () => {
        const listeners = new Map<string, Array<(event: Event) => void>>();
        const eventTarget = {
            addEventListener(event: string, fn: (ev: Event) => void) {
                const arr = listeners.get(event) ?? [];
                arr.push(fn);
                listeners.set(event, arr);
            },
            removeEventListener(event: string, fn: (ev: Event) => void) {
                const arr = listeners.get(event) ?? [];
                const index = arr.indexOf(fn);
                if (index >= 0) {
                    arr.splice(index, 1);
                }
            },
        } as unknown as Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

        const seen: PromptTemplateErrorDetail[] = [];
        const unbind = bindPromptTemplateErrorEvents({
            eventTarget,
            onError: (detail) => seen.push(detail),
        });

        const detail: PromptTemplateErrorDetail = {
            source: 'ST-Prompt-Template',
            timestamp: 123,
            phase: 'message_render',
            where: 'chat #1.0',
            name: 'SyntaxError',
            message: 'unexpected token',
            stack: 'stack',
            meta: { messageId: 1, swipeId: 0, isDryRun: false },
            error: new SyntaxError('unexpected token'),
        };

        const registered = listeners.get(PROMPT_TEMPLATE_ERROR_EVENT) ?? [];
        expect(registered).toHaveLength(1);
        for (const handler of registered) {
            handler({ detail } as unknown as Event);
            handler({ detail: null } as unknown as Event);
            handler({ detail: ['not', 'an', 'object'] } as unknown as Event);
        }
        expect(seen).toEqual([detail]);

        unbind();
        expect(listeners.get(PROMPT_TEMPLATE_ERROR_EVENT)).toEqual([]);
    });

    it('isolates failing error handlers', () => {
        const listeners: Array<(event: Event) => void> = [];
        const eventTarget = {
            addEventListener(_event: string, fn: (ev: Event) => void) {
                listeners.push(fn);
            },
            removeEventListener() {},
        } as unknown as Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const unbind = bindPromptTemplateErrorEvents({
                eventTarget,
                onError: () => {
                    throw new Error('listener failed');
                },
            });
            expect(() => listeners[0]!({ detail: { phase: 'evaluate', message: 'boom' } } as unknown as Event)).not.toThrow();
            expect(warn).toHaveBeenCalled();
            unbind();
        } finally {
            warn.mockRestore();
        }
    });
});

describe('prompt transform error capture', () => {
    const globalHolder = globalThis as { EjsTemplate?: unknown };
    const originalEjsTemplate = globalHolder.EjsTemplate;

    afterEach(() => {
        if (originalEjsTemplate === undefined) {
            delete globalHolder.EjsTemplate;
        } else {
            globalHolder.EjsTemplate = originalEjsTemplate;
        }
        vi.restoreAllMocks();
    });

    it('invokes onEvalError for takeover evaluation failures without replacing payload error reporting', async () => {
        globalHolder.EjsTemplate = {
            evalTemplate: vi.fn(async () => {
                throw new SyntaxError('template exploded');
            }),
        };

        const listeners: Record<string, PromptTransformListener[]> = {};
        const fakeEventSource = {
            makeLast(event: string, fn: PromptTransformListener) {
                (listeners[event] ??= []).push(fn);
            },
            removeListener(event: string, fn: PromptTransformListener) {
                const arr = listeners[event];
                if (!arr) {
                    return;
                }
                const index = arr.indexOf(fn);
                if (index >= 0) {
                    arr.splice(index, 1);
                }
            },
        };

        const hookError = vi.fn();
        const dispose = registerBuiltinEjsPromptTransformHook({
            eventSource: fakeEventSource,
            onEvalError: hookError,
        });

        const payload = createPromptTransformPayload({
            text: 'Hello <%= name %>',
            source: 'prompt_block',
            layer: 'layer2_tail',
            meta: {
                sessionId: 's1',
                phase: 'turn',
                agentId: 'main',
                target: { messageId: 2, swipeId: 1 },
                blockId: 'block-1',
                blockName: 'History',
                path: '/workspace/template.ejs',
                lore: { world: 'W', uid: 7, comment: 'Entry', overridden: false },
            },
        });

        await listeners[PROMPT_TRANSFORM_EVENTS.TRANSFORM]![0]!(payload);

        expect(hookError).toHaveBeenCalledTimes(1);
        const [hookErr, hookPayload] = hookError.mock.calls[0] as [Error, typeof payload];
        expect(hookErr).toBeInstanceOf(SyntaxError);
        expect(hookErr.message).toBe('template exploded');
        expect(hookPayload).toBe(payload);
        expect(payload.errors).toHaveLength(1);
        expect(payload.errors[0]?.error.message).toBe('template exploded');

        hookError.mockImplementation(() => {
            throw new Error('diagnostic hook failed');
        });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const secondPayload = createPromptTransformPayload({
            text: 'Again <%= name %>',
            source: 'prompt_block',
            layer: 'layer2_tail',
            meta: { sessionId: 's1' },
        });
        await listeners[PROMPT_TRANSFORM_EVENTS.TRANSFORM]![0]!(secondPayload);
        expect(warn).toHaveBeenCalled();
        expect(secondPayload.errors).toHaveLength(1);

        dispose();
        expect(listeners[PROMPT_TRANSFORM_EVENTS.TRANSFORM]).toEqual([]);
    });

    it('does not report aborted evaluations through onError', async () => {
        const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
        const onError = vi.fn();
        const listener = createEjsPromptTransformListener(
            async () => {
                throw abortError;
            },
            { onError },
        );
        const payload = createPromptTransformPayload({
            text: 'Hello <%= name %>',
            source: 'prompt_block',
            layer: 'layer2_tail',
            meta: { sessionId: 's1' },
        });

        await expect(listener(payload)).rejects.toBe(abortError);
        expect(onError).not.toHaveBeenCalled();
        expect(payload.errors).toEqual([]);
    });
});
