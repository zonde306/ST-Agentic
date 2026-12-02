import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stMocks = vi.hoisted(() => {
    const eventListeners = new Map<string, Set<(...args: unknown[]) => unknown>>();

    const state = {
        this_chid: 0 as number | undefined,
        name1: 'Tester',
        name2: 'Alice',
        user_avatar: 'tester.png',
        selected_group: null as string | null,
        characters: [] as Array<Record<string, unknown>>,
        chat: [] as Array<Record<string, unknown>>,
        chat_metadata: {} as Record<string, unknown>,
        extension_settings: {} as Record<string, unknown>,
        power_user: {
            reasoning: { prefix: '<think>', suffix: '</think>' },
            personas: {},
            persona_descriptions: {},
            persona_description: '',
        } as Record<string, unknown>,
        world_names: [] as string[],
        selected_world_info: [] as string[],
        world_info: { globalSelect: [], charLore: [] } as Record<string, unknown>,
        externalAbortController: undefined as AbortController | undefined,
    };

    const fns = {
        activateSendButtons: vi.fn(),
        deactivateSendButtons: vi.fn(),
        hideSwipeButtons: vi.fn(),
        showSwipeButtons: vi.fn(),
        refreshSwipeButtons: vi.fn(),
        updateSwipeCounter: vi.fn(async () => undefined),
        syncMesToSwipe: vi.fn((messageId?: number | null) => {
            const idx = messageId ?? state.chat.length - 1;
            const msg = state.chat[idx] as
                | { mes?: unknown; swipe_id?: unknown; swipes?: unknown[] }
                | undefined;
            if (!msg || typeof msg.swipe_id !== 'number' || !Array.isArray(msg.swipes)) {
                return false;
            }
            msg.swipes[msg.swipe_id] = msg.mes;
            return true;
        }),
        syncSwipeToMes: vi.fn(),
        ensureSwipes: vi.fn((msg: Record<string, unknown>) => {
            if (!Array.isArray(msg.swipes)) {
                msg.swipes = [typeof msg.mes === 'string' ? msg.mes : ''];
                msg.swipe_id = 0;
                msg.swipe_info = [{}];
                return true;
            }
            return false;
        }),
        setExternalAbortController: vi.fn((controller?: AbortController) => {
            state.externalAbortController = controller;
        }),
        addCopyToCodeBlocks: vi.fn(),
        addOneMessage: vi.fn(),
        appendMediaToMessage: vi.fn(),
        deleteMessage: vi.fn(),
        getCharacterCardFields: vi.fn(() => ({})),
        getGeneratingApi: vi.fn(() => 'openai'),
        getGeneratingModel: vi.fn(() => 'gpt-test'),
        messageFormatting: vi.fn((text: string) => text),
        saveChatConditional: vi.fn(async () => undefined),
        saveChatDebounced: vi.fn(),
        saveSettingsDebounced: vi.fn(),
        scrollChatToBottom: vi.fn(),
        substituteParams: vi.fn((text: string) => text),
        updateMessageBlock: vi.fn(),
        updateViewMessageIds: vi.fn(),
        updateReasoningUI: vi.fn(),
        getMessageTimeStamp: vi.fn(() => '2026-11-30@12h00m00s'),
        getCharaFilename: vi.fn(() => 'alice'),
        loadWorldInfo: vi.fn(async () => null),
        saveMetadataDebounced: vi.fn(),
        eventOn: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
            let set = eventListeners.get(event);
            if (!set) {
                set = new Set();
                eventListeners.set(event, set);
            }
            set.add(listener);
        }),
        eventMakeFirst: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
            const existing = Array.from(eventListeners.get(event) ?? []);
            eventListeners.set(event, new Set([listener, ...existing]));
        }),
        eventRemoveListener: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
            eventListeners.get(event)?.delete(listener);
        }),
        eventEmit: vi.fn(async (event: string, ...args: unknown[]) => {
            for (const listener of Array.from(eventListeners.get(event) ?? [])) {
                await listener(...args);
            }
        }),
    };

    const event_types = {
        GENERATION_STARTED: 'generation_started',
        GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
        GENERATION_ENDED: 'generation_ended',
        GENERATION_STOPPED: 'generation_stopped',
        CHAT_CHANGED: 'chat_id_changed',
        MESSAGE_RECEIVED: 'message_received',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_UPDATED: 'message_updated',
        MESSAGE_DELETED: 'message_deleted',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    };

    return { state, fns, eventListeners, event_types };
});

vi.mock('@st/script.js', () => ({
    activateSendButtons: stMocks.fns.activateSendButtons,
    addCopyToCodeBlocks: stMocks.fns.addCopyToCodeBlocks,
    addOneMessage: stMocks.fns.addOneMessage,
    appendMediaToMessage: stMocks.fns.appendMediaToMessage,
    characters: stMocks.state.characters,
    chat: stMocks.state.chat,
    chat_metadata: stMocks.state.chat_metadata,
    deactivateSendButtons: stMocks.fns.deactivateSendButtons,
    deleteMessage: stMocks.fns.deleteMessage,
    ensureSwipes: stMocks.fns.ensureSwipes,
    getCharacterCardFields: stMocks.fns.getCharacterCardFields,
    getCurrentChatId: vi.fn(() => 'chat-1'),
    getGeneratingApi: stMocks.fns.getGeneratingApi,
    getGeneratingModel: stMocks.fns.getGeneratingModel,
    hideSwipeButtons: stMocks.fns.hideSwipeButtons,
    isChatSaving: false,
    messageFormatting: stMocks.fns.messageFormatting,
    name1: stMocks.state.name1,
    name2: stMocks.state.name2,
    refreshSwipeButtons: stMocks.fns.refreshSwipeButtons,
    saveChatConditional: stMocks.fns.saveChatConditional,
    saveChatDebounced: stMocks.fns.saveChatDebounced,
    saveSettingsDebounced: stMocks.fns.saveSettingsDebounced,
    scrollChatToBottom: stMocks.fns.scrollChatToBottom,
    setExternalAbortController: stMocks.fns.setExternalAbortController,
    showSwipeButtons: stMocks.fns.showSwipeButtons,
    substituteParams: stMocks.fns.substituteParams,
    syncMesToSwipe: stMocks.fns.syncMesToSwipe,
    syncSwipeToMes: stMocks.fns.syncSwipeToMes,
    this_chid: stMocks.state.this_chid,
    updateMessageBlock: stMocks.fns.updateMessageBlock,
    updateSwipeCounter: stMocks.fns.updateSwipeCounter,
    updateViewMessageIds: stMocks.fns.updateViewMessageIds,
}));

vi.mock('@st/scripts/events.js', () => ({
    event_types: stMocks.event_types,
    eventSource: {
        on: stMocks.fns.eventOn,
        makeFirst: stMocks.fns.eventMakeFirst,
        removeListener: stMocks.fns.eventRemoveListener,
        emit: stMocks.fns.eventEmit,
    },
}));

vi.mock('@st/scripts/group-chats.js', () => ({
    get selected_group() {
        return stMocks.state.selected_group;
    },
}));

vi.mock('@st/scripts/power-user.js', () => ({
    power_user: stMocks.state.power_user,
}));

vi.mock('@st/scripts/reasoning.js', () => ({
    ReasoningType: { Model: 'model', Parsed: 'parsed' },
    parseReasoningFromString: (raw: string) => ({ content: raw, reasoning: '' }),
    updateReasoningUI: stMocks.fns.updateReasoningUI,
}));

vi.mock('@st/scripts/RossAscends-mods.js', () => ({
    getMessageTimeStamp: stMocks.fns.getMessageTimeStamp,
}));

vi.mock('@st/scripts/constants.js', () => ({
    MEDIA_SOURCE: { GENERATED: 'generated' },
    MEDIA_TYPE: { IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio' },
}));

vi.mock('@st/scripts/extensions.js', () => ({
    extension_settings: stMocks.state.extension_settings,
    saveMetadataDebounced: stMocks.fns.saveMetadataDebounced,
}));

vi.mock('@st/scripts/personas.js', () => ({
    user_avatar: stMocks.state.user_avatar,
}));

vi.mock('@st/scripts/utils.js', () => ({
    getCharaFilename: stMocks.fns.getCharaFilename,
}));

vi.mock('@st/scripts/world-info.js', () => ({
    METADATA_KEY: 'world_info',
    loadWorldInfo: stMocks.fns.loadWorldInfo,
    selected_world_info: stMocks.state.selected_world_info,
    world_info: stMocks.state.world_info,
}));

vi.mock('@/host/st-admin-bridge', () => ({
    STAdminBridge: class {},
}));

vi.mock('@/host/st-author-bridge', () => ({
    STAuthorBridge: class {},
}));

import { TurnInterruptedError } from '@/core/agents';
import { createDefaultSettings } from '@/core/config';
import type { PipelineOrchestrator, RunTurnInput, RunTurnResult } from '@/core/triggers';
import type { MessageTarget, Settings } from '@/core/types';
import { createAgenticInterceptor } from '@/host/interceptor';
import { STHostBridge } from '@/host/st-bridge';
import { StreamRenderer } from '@/host/stream-renderer';
import type { AppStore } from '@/ui/store';

function createFakeButton(id: string, extraClasses: string[] = []) {
    const classes = new Set<string>(extraClasses);
    return {
        id,
        style: { display: '' },
        classes,
        classList: {
            contains: (cls: string) => classes.has(cls),
            add: (cls: string) => {
                classes.add(cls);
            },
            remove: (cls: string) => {
                classes.delete(cls);
            },
        },
        closest(selector: string) {
            if (selector.includes(`#${id}`)) return this;
            for (const cls of classes) {
                if (selector.includes(`.${cls}`)) return this;
            }
            return null;
        },
    };
}

function createHostDocFixture() {
    const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
    const body = { dataset: {} as Record<string, string> };
    const sendTextarea = { id: 'send_textarea', value: '' };
    const sendBut = createFakeButton('send_but', ['displayNone']);
    const mesContinue = createFakeButton('mes_continue', ['displayNone']);
    const mesImpersonate = createFakeButton('mes_impersonate', ['displayNone']);
    const mesStop = createFakeButton('mes_stop', ['mes_stop']);
    mesStop.style.display = 'flex';
    const mesStopIcon = {
        closest: (sel: string) => (sel.includes('.mes_stop') || sel.includes('#mes_stop') ? mesStop : null),
    };

    const doc = {
        body,
        querySelector: vi.fn((selector: string) => {
            if (selector === '#send_textarea') return sendTextarea;
            if (selector === '#send_but') return sendBut;
            if (selector === '#mes_continue') return mesContinue;
            if (selector === '#mes_impersonate') return mesImpersonate;
            if (selector === '#mes_stop') return mesStop;
            return null;
        }),
        querySelectorAll: vi.fn((selector: string) => {
            if (selector.includes('#send_but')) {
                return [sendBut, mesContinue, mesImpersonate];
            }
            return [];
        }),
        addEventListener: vi.fn(
            (type: string, listener: (event: Record<string, unknown>) => void) => {
                let set = listeners.get(type);
                if (!set) {
                    set = new Set();
                    listeners.set(type, set);
                }
                set.add(listener);
            },
        ),
        removeEventListener: vi.fn(
            (type: string, listener: (event: Record<string, unknown>) => void) => {
                listeners.get(type)?.delete(listener);
            },
        ),
    };

    const dispatch = (type: string, event: Record<string, unknown>) => {
        for (const listener of Array.from(listeners.get(type) ?? [])) {
            listener({ type, ...event });
        }
    };

    return {
        doc,
        body,
        sendTextarea,
        sendBut,
        mesContinue,
        mesImpersonate,
        mesStop,
        mesStopIcon,
        dispatch,
    };
}

function createMinimalAppStore() {
    const activeTarget: MessageTarget = { messageId: 0, swipeId: 0 };
    return {
        setActiveTarget: vi.fn((next: MessageTarget) => {
            activeTarget.messageId = next.messageId;
            activeTarget.swipeId = next.swipeId;
        }),
        getSnapshot: vi.fn(() => ({
            activeTarget,
            traces: [],
            backgroundTasks: [],
            themeMode: 'dark' as const,
            resolvedTheme: 'dark' as const,
            settings: createDefaultSettings(),
        })),
        subscribe: vi.fn(() => () => {}),
        pushToast: vi.fn(),
        services: {
            subscribeEvents: vi.fn(() => () => {}),
        },
    } as unknown as AppStore;
}

describe('Instant native Stop, pre-interceptor latch, swipe watchdog, and resume initialStepCount (#5)', () => {
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalCustomElements = (globalThis as { customElements?: unknown }).customElements;
    const originalRaf = globalThis.requestAnimationFrame;
    const originalCancelRaf = globalThis.cancelAnimationFrame;

    beforeEach(() => {
        stMocks.state.chat.length = 0;
        stMocks.state.characters.length = 0;
        stMocks.state.characters.push({ name: 'Alice', avatar: 'alice.png' });
        stMocks.state.selected_group = null;
        stMocks.state.externalAbortController = undefined;
        stMocks.eventListeners.clear();
        vi.clearAllMocks();
        stMocks.fns.saveChatConditional.mockImplementation(async () => undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        globalThis.requestAnimationFrame = originalRaf;
        globalThis.cancelAnimationFrame = originalCancelRaf;
        if (originalDocument === undefined) {
            delete (globalThis as { document?: unknown }).document;
        } else {
            (globalThis as { document?: unknown }).document = originalDocument;
        }
        if (originalCustomElements === undefined) {
            delete (globalThis as { customElements?: unknown }).customElements;
        } else {
            (globalThis as { customElements?: unknown }).customElements = originalCustomElements;
        }
    });

    it('captures .mes_stop click even if quiet gen overwrote global abortController, cancels rAF & restores UI immediately, and uses non-blocking saveChatDebounced on user_stop', async () => {
        let nextRafId = 1;
        const rafQueue = new Map<number, FrameRequestCallback>();
        globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
            const id = nextRafId++;
            rafQueue.set(id, cb);
            return id;
        });
        globalThis.cancelAnimationFrame = vi.fn((id: number) => {
            rafQueue.delete(id);
        });

        const fixture = createHostDocFixture();
        (globalThis as { document?: unknown }).document = fixture.doc;

        // Simulate ST's saveChatConditional hanging forever on isChatSaving=true!
        stMocks.fns.saveChatConditional.mockImplementation(() => new Promise<undefined>(() => {}));

        stMocks.state.chat.push({ name: 'Tester', is_user: true, mes: 'Tell me a story' });
        const settings: Settings = { ...createDefaultSettings(), runMode: 'takeover' };
        const bridge = new STHostBridge({ getSettings: () => settings });
        const appStore = createMinimalAppStore();

        let capturedSignal: AbortSignal | undefined;
        let runTurnOnTextDelta: ((delta: string) => void) | undefined;

        const orchestrator = {
            store: { rollbackStagedData: vi.fn() },
            dispatchHostEvent: vi.fn(() => new Promise<void>(() => {})),
            runTurn: vi.fn(async (input: RunTurnInput) => {
                capturedSignal = input.signal;
                runTurnOnTextDelta = input.onTextDelta;
                return await new Promise<RunTurnResult>((_resolve, reject) => {
                    input.signal?.addEventListener('abort', () => {
                        reject(
                            new TurnInterruptedError({
                                reason: 'user_stop',
                                salvagedOutput: 'Salvaged partial output',
                                checkpoint: {
                                    target: input.target,
                                    agentId: 'main',
                                    reason: 'user_stop',
                                    completedTurnMessages: [],
                                    readSetSnapshot: {},
                                    stagedSnapshot: {},
                                    createdAt: Date.now(),
                                },
                                trace: {
                                    runId: 'run-stop',
                                    target: input.target,
                                    agentProfileId: 'main',
                                    agentName: 'Main',
                                    connectionId: 'conn-1',
                                    model: 'gpt-test',
                                    phase: 'main_turn',
                                    status: 'interrupted',
                                    startedAt: Date.now(),
                                    durationMs: 25,
                                    toolSteps: [],
                                    usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, totalTokens: 15 },
                                },
                            }),
                        );
                    });
                });
            }),
            resumeTurn: vi.fn(),
        } as unknown as PipelineOrchestrator;

        const handle = createAgenticInterceptor({
            bridge,
            orchestrator,
            getSettings: () => settings,
            getAppStore: () => appStore,
            registerGlobal: false,
        });

        try {
            const genPromise = handle.interceptor(stMocks.state.chat, 4096, () => {}, 'normal');
            await Promise.resolve();
            await Promise.resolve();

            // Queue a streaming rAF frame
            runTurnOnTextDelta?.('Streaming draft...');
            expect(rafQueue.size).toBe(1);

            // Simulate a quiet gen overwriting ST's global abortController
            stMocks.state.externalAbortController = new AbortController();

            // Click child icon inside .mes_stop (capture phase) -> MUST abort activeSession & restore UI IN THE SAME TICK!
            fixture.dispatch('click', { target: fixture.mesStopIcon });

            expect(capturedSignal?.aborted).toBe(true);
            expect(rafQueue.size).toBe(0);
            expect(fixture.body.dataset.agenticTakeover).toBeUndefined();
            expect(fixture.body.dataset.generating).toBeUndefined();
            expect(fixture.sendBut.classList.contains('displayNone')).toBe(false);
            expect(fixture.mesContinue.classList.contains('displayNone')).toBe(false);
            expect(fixture.mesImpersonate.classList.contains('displayNone')).toBe(false);
            expect(fixture.mesStop.style.display).toBe('none');
            expect(stMocks.fns.activateSendButtons).toHaveBeenCalled();
            expect(stMocks.fns.showSwipeButtons).toHaveBeenCalled();
            expect(stMocks.state.externalAbortController).toBeUndefined();

            // Even though saveChatConditional() hangs forever, generationPromise resolves immediately using saveChatDebounced()!
            await genPromise;

            expect(handle.isTakeoverActive()).toBe(false);
            expect(stMocks.state.chat[1]?.mes).toBe('Salvaged partial output');
            expect(stMocks.fns.saveChatConditional).not.toHaveBeenCalled();
            expect(stMocks.fns.saveChatDebounced).toHaveBeenCalled();

            // Also verify AbortError with partial streamed text uses non-blocking saveChatDebounced()
            stMocks.fns.saveChatDebounced.mockClear();
            const partialRenderer = StreamRenderer.beginPlaceholder('normal', {
                getSettings: () => settings,
                getStore: () => undefined,
                substituteMacros: (t) => t,
                identity: {
                    userName: 'Tester',
                    charName: 'Alice',
                    characterAvatar: 'alice.png',
                    personaAvatar: 'tester.png',
                },
            });
            partialRenderer.appendTextDelta('Partial text before abort');
            await partialRenderer.abort({ wasUserStop: true, reason: 'Stopped by user' });
            expect(stMocks.state.chat[2]?.mes).toBe('Partial text before abort');
            expect(stMocks.fns.saveChatConditional).not.toHaveBeenCalled();
            expect(stMocks.fns.saveChatDebounced).toHaveBeenCalled();
        } finally {
            handle.dispose();
        }
    });

    it('latches preInterceptorAborted when Stop fires between GENERATION_STARTED and Agentic_interceptor, aborts without starting a turn, clamps swipe bounds, and never blocks on turn_aborted hooks', async () => {
        const fixture = createHostDocFixture();
        (globalThis as { document?: unknown }).document = fixture.doc;

        stMocks.state.chat.push(
            { name: 'Tester', is_user: true, mes: 'Hi' },
            {
                name: 'Alice',
                is_user: false,
                mes: 's1',
                swipe_id: 5, // Out-of-bounds overswipe slot
                swipes: ['s0', 's1'],
                swipe_info: [{}, {}],
            },
        );

        const settings: Settings = { ...createDefaultSettings(), runMode: 'takeover' };
        const bridge = new STHostBridge({ getSettings: () => settings });
        const appStore = createMinimalAppStore();

        const runTurnSpy = vi.fn(async (input: RunTurnInput): Promise<RunTurnResult> => ({
            target: input.target,
            action: input.action,
            content: 'Next turn reply',
            deltaContent: 'Next turn reply',
            beforeTurnResults: [],
            mainRun: {
                runId: 'run-next',
                target: input.target,
                phase: 'main_turn',
                agentProfileId: 'main',
                content: 'Next turn reply',
                rounds: 1,
                toolSteps: [],
                usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, totalTokens: 15 },
                trace: {
                    runId: 'run-next',
                    target: input.target,
                    phase: 'main_turn',
                    agentProfileId: 'main',
                    agentName: 'Main',
                    connectionId: 'conn-1',
                    model: 'gpt-test',
                    status: 'completed',
                    startedAt: Date.now(),
                    durationMs: 10,
                    usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, totalTokens: 15 },
                    toolSteps: [],
                },
            },
            afterTurnTasks: [],
            maintenanceTasks: [],
        }));

        // dispatchHostEvent hangs forever to prove turn_aborted is fired asynchronously without blocking!
        const dispatchHostEventSpy = vi.fn(() => new Promise<void>(() => {}));

        const orchestrator = {
            store: { rollbackStagedData: vi.fn() },
            dispatchHostEvent: dispatchHostEventSpy,
            runTurn: runTurnSpy,
            resumeTurn: vi.fn(),
        } as unknown as PipelineOrchestrator;

        const handle = createAgenticInterceptor({
            bridge,
            orchestrator,
            getSettings: () => settings,
            getAppStore: () => appStore,
            registerGlobal: false,
        });

        try {
            // 1. GENERATION_STARTED('swipe') -> Stop fires BEFORE interceptor entry
            await stMocks.fns.eventEmit(stMocks.event_types.GENERATION_STARTED, 'swipe', {}, false);
            fixture.dispatch('click', { target: fixture.mesStop });

            const abortSpy = vi.fn();
            await handle.interceptor(stMocks.state.chat, 4096, abortSpy, 'swipe');

            expect(abortSpy).toHaveBeenCalledWith(true);
            expect(runTurnSpy).not.toHaveBeenCalled();
            expect(handle.isTakeoverActive()).toBe(false);
            // Out-of-bounds swipe_id (5) was clamped safely to 1 so ST endSwipe() never throws,
            // and swipe + render events fired so JS-Slash-Runner re-renders the restored swipe.
            expect(stMocks.state.chat[1]?.swipe_id).toBe(1);
            expect(stMocks.state.chat[1]?.mes).toBe('s1');
            expect(stMocks.fns.syncSwipeToMes).toHaveBeenCalledWith(1, 1);
            expect(stMocks.fns.updateMessageBlock).toHaveBeenCalledWith(
                1,
                expect.objectContaining({ mes: 's1', swipe_id: 1 }),
                { rerenderMessage: true },
            );
            expect(stMocks.fns.eventEmit).toHaveBeenCalledWith(stMocks.event_types.MESSAGE_SWIPED, 1);
            expect(stMocks.fns.eventEmit).toHaveBeenCalledWith(
                stMocks.event_types.CHARACTER_MESSAGE_RENDERED,
                1,
                'swipe',
            );
            expect(dispatchHostEventSpy).toHaveBeenCalledWith(
                'turn_aborted',
                expect.objectContaining({ phase: 'main_turn' }),
            );

            // 2. Subsequent normal generation resets the latch and runs cleanly!
            await stMocks.fns.eventEmit(stMocks.event_types.GENERATION_STARTED, 'normal', {}, false);
            await handle.interceptor(stMocks.state.chat, 4096, vi.fn(), 'normal');
            expect(runTurnSpy).toHaveBeenCalledTimes(1);
            expect(stMocks.state.chat[2]?.mes).toBe('Next turn reply');
        } finally {
            handle.dispose();
        }
    });

    it('clears stuck body.dataset.swiping via 300ms watchdog when idle, and skips clearing if a new generation started', async () => {
        vi.useFakeTimers();
        const fixture = createHostDocFixture();
        (globalThis as { document?: unknown }).document = fixture.doc;

        stMocks.state.chat.push(
            { name: 'Tester', is_user: true, mes: 'Hi' },
            {
                name: 'Alice',
                is_user: false,
                mes: 's0',
                swipe_id: 0,
                swipes: ['s0'],
                swipe_info: [{}],
            },
        );

        const settings: Settings = { ...createDefaultSettings(), runMode: 'takeover' };
        const bridge = new STHostBridge({ getSettings: () => settings });
        const appStore = createMinimalAppStore();

        const orchestrator = {
            store: { rollbackStagedData: vi.fn() },
            runTurn: vi.fn(async (input: RunTurnInput) => {
                return await new Promise<RunTurnResult>((_resolve, reject) => {
                    input.signal?.addEventListener('abort', () => {
                        const err = new Error('Stopped');
                        err.name = 'AbortError';
                        reject(err);
                    });
                });
            }),
            resumeTurn: vi.fn(),
        } as unknown as PipelineOrchestrator;

        const handle = createAgenticInterceptor({
            bridge,
            orchestrator,
            getSettings: () => settings,
            getAppStore: () => appStore,
            registerGlobal: false,
        });

        try {
            // 1. Start swipe -> abort -> ST leaves body.dataset.swiping='true' stuck
            const msg = stMocks.state.chat[1] as { swipe_id: number; swipes: string[] };
            msg.swipe_id = 1;
            fixture.body.dataset.swiping = 'true';

            const swipePromise = handle.interceptor(stMocks.state.chat, 4096, () => {}, 'swipe');
            await Promise.resolve();
            await stMocks.fns.eventEmit(stMocks.event_types.GENERATION_STOPPED);
            await swipePromise;

            expect(msg.swipe_id).toBe(0);
            expect(msg.swipes).toEqual(['s0']);
            expect(fixture.body.dataset.swiping).toBe('true');

            // After 300ms with no active generation -> watchdog clears stuck swiping flag!
            stMocks.fns.showSwipeButtons.mockClear();
            fixture.sendBut.classList.add('displayNone');
            await vi.advanceTimersByTimeAsync(300);

            expect(fixture.body.dataset.swiping).toBeUndefined();
            expect(stMocks.fns.showSwipeButtons).toHaveBeenCalled();
            expect(fixture.sendBut.classList.contains('displayNone')).toBe(false);

            // 2. If a new generation starts before 300ms elapses, watchdog must NOT clear swiping!
            const swipePromise2 = handle.interceptor(stMocks.state.chat, 4096, () => {}, 'swipe');
            await Promise.resolve();
            await stMocks.fns.eventEmit(stMocks.event_types.GENERATION_STOPPED);
            await swipePromise2;

            fixture.body.dataset.swiping = 'true';
            await stMocks.fns.eventEmit(stMocks.event_types.GENERATION_STARTED, 'swipe', {}, false);
            await vi.advanceTimersByTimeAsync(300);
            expect(fixture.body.dataset.swiping).toBe('true');
        } finally {
            handle.dispose();
        }
    });

    it('accepts optional initialStepCount on StreamBindExistingOptions and resumeTakeoverTurn so resumed runs continue step numbering cleanly', async () => {
        const setStateSpy = vi.fn();
        const fakeMesBlock = {
            classList: { contains: (cls: string) => cls === 'mes_block' },
            children: [],
            querySelector: vi.fn(() => null),
            appendChild: vi.fn(),
            prepend: vi.fn(),
        };
        const fakeCapsule = {
            isConnected: true,
            parentElement: fakeMesBlock,
            nextSibling: null,
            getAttribute: vi.fn(() => 'bottom'),
            setAttribute: vi.fn(),
            connectStore: vi.fn(() => () => {}),
            setState: setStateSpy,
            remove: vi.fn(),
        };
        const fakeMesElement = {
            querySelector: vi.fn((selector: string) => {
                if (selector === 'agentic-capsule') return fakeCapsule;
                if (selector === '.mes_block') return fakeMesBlock;
                return null;
            }),
        };

        (globalThis as { document?: unknown }).document = {
            body: { dataset: {} as Record<string, string> },
            querySelector: vi.fn((selector: string) =>
                selector.includes('[mesid="1"]') ? fakeMesElement : null,
            ),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        };
        (globalThis as { customElements?: unknown }).customElements = {
            get: vi.fn(() => class {}),
            define: vi.fn(),
        };

        stMocks.state.chat.push(
            { name: 'Tester', is_user: true, mes: 'Hi' },
            { name: 'Alice', is_user: false, mes: 'Partial', swipe_id: 0, swipes: ['Partial'] },
        );

        const settings: Settings = { ...createDefaultSettings(), runMode: 'takeover' };
        const bridge = new STHostBridge({ getSettings: () => settings });
        const appStore = createMinimalAppStore();

        // 1. Direct StreamRenderer.bindExisting with initialStepCount: 4 -> starts at 4, first tool increments to 5
        const renderer = StreamRenderer.bindExisting(
            { messageId: 1, swipeId: 0 },
            {
                getSettings: () => settings,
                getStore: () => undefined,
                getAppStore: () => appStore,
                substituteMacros: (t) => t,
                identity: {
                    userName: 'Tester',
                    charName: 'Alice',
                    characterAvatar: 'alice.png',
                    personaAvatar: 'tester.png',
                },
            },
            { initialStepCount: 4 },
        );
        expect(setStateSpy).toHaveBeenCalledWith(expect.objectContaining({ stepCount: 4 }));
        renderer.onToolStart('read_file');
        expect(setStateSpy).toHaveBeenLastCalledWith(
            expect.objectContaining({ stepCount: 5, currentStep: '执行工具 read_file 中' }),
        );
        await renderer.abort({ wasUserStop: true });

        // 2. resumeTakeoverTurn forwards explicit initialStepCount AND derives from checkpoint when omitted
        setStateSpy.mockClear();
        const orchestrator = {
            store: { rollbackStagedData: vi.fn() },
            trajectoryStore: {
                getInterruptedCheckpoint: vi.fn(() => ({
                    priorToolSteps: [{}, {}, {}],
                    previousRoundSnapshot: { toolStepsSnapshot: [{}] },
                })),
            },
            runTurn: vi.fn(),
            resumeTurn: vi.fn(async (input: { target: MessageTarget; onToolStart?: (s: { toolName: string }) => void }) => {
                input.onToolStart?.({ toolName: 'edit_file' });
                return {
                    target: input.target,
                    action: 'continue' as const,
                    content: 'Resumed full text',
                    deltaContent: ' full text',
                    beforeTurnResults: [],
                    mainRun: {
                        runId: 'run-res',
                        target: input.target,
                        phase: 'main_turn' as const,
                        agentProfileId: 'main',
                        content: 'Resumed full text',
                        rounds: 4,
                        toolSteps: [],
                        usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, totalTokens: 15 },
                        trace: {
                            runId: 'run-res',
                            target: input.target,
                            phase: 'main_turn' as const,
                            agentProfileId: 'main',
                            agentName: 'Main',
                            connectionId: 'conn-1',
                            model: 'gpt-test',
                            status: 'completed' as const,
                            startedAt: Date.now(),
                            durationMs: 10,
                            usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, totalTokens: 15 },
                            toolSteps: [],
                        },
                    },
                    afterTurnTasks: [],
                    maintenanceTasks: [],
                };
            }),
        } as unknown as PipelineOrchestrator;

        const handle = createAgenticInterceptor({
            bridge,
            orchestrator,
            getSettings: () => settings,
            getAppStore: () => appStore,
            registerGlobal: false,
        });

        try {
            // Derived from cp.priorToolSteps (3) -> first resumed tool is step 4
            await handle.resumeTakeoverTurn({ messageId: 1, swipeId: 0 });
            expect(setStateSpy).toHaveBeenCalledWith(
                expect.objectContaining({ stepCount: 4, currentStep: '执行工具 edit_file 中' }),
            );

            // Rollback resume derives from previousRoundSnapshot.toolStepsSnapshot (1) -> first tool is step 2
            setStateSpy.mockClear();
            await handle.resumeTakeoverTurn(
                { messageId: 1, swipeId: 0 },
                { rollbackLastToolRound: true },
            );
            expect(setStateSpy).toHaveBeenCalledWith(
                expect.objectContaining({ stepCount: 2, currentStep: '执行工具 edit_file 中' }),
            );
        } finally {
            handle.dispose();
        }
    });
});
