import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stMocks = vi.hoisted(() => {
    const eventListeners = new Map<string, Set<(...args: unknown[]) => unknown>>();
    const state = {
        chat: [] as Array<Record<string, unknown>>,
        chat_metadata: {} as Record<string, unknown>,
        extension_settings: {} as Record<string, unknown>,
        selected_group: null as string | null,
        is_send_press: false,
    };

    const eventSource = {
        on: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
            let set = eventListeners.get(event);
            if (!set) {
                set = new Set();
                eventListeners.set(event, set);
            }
            set.add(listener);
        }),
        makeFirst: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
            let set = eventListeners.get(event);
            if (!set) {
                set = new Set();
                eventListeners.set(event, set);
            }
            set.add(listener);
        }),
        removeListener: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
            eventListeners.get(event)?.delete(listener);
        }),
        emit: vi.fn(async (event: string, ...args: unknown[]) => {
            for (const listener of Array.from(eventListeners.get(event) ?? [])) {
                await listener(...args);
            }
        }),
    };

    const event_types = {
        GENERATION_STARTED: 'generation_started',
        GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
        WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
        MESSAGE_RECEIVED: 'message_received',
        IMPERSONATE_READY: 'impersonate_ready',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        GENERATION_STOPPED: 'generation_stopped',
        GENERATION_ENDED: 'generation_ended',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_DELETED: 'message_deleted',
        MESSAGE_SWIPE_DELETED: 'message_swipe_deleted',
        CHAT_CHANGED: 'chat_id_changed',
    };

    return { eventListeners, state, eventSource, event_types };
});

vi.mock('@st/script.js', () => ({
    chat: stMocks.state.chat,
    chat_metadata: stMocks.state.chat_metadata,
    extension_prompt_roles: { SYSTEM: 0 },
    extension_prompt_types: { IN_CHAT: 1 },
    get is_send_press() {
        return stMocks.state.is_send_press;
    },
    setExtensionPrompt: vi.fn(),
    addCopyToCodeBlocks: vi.fn(),
    addOneMessage: vi.fn(),
    appendMediaToMessage: vi.fn(),
    characters: [],
    deleteMessage: vi.fn(),
    getCharacterCardFields: vi.fn(() => ({})),
    getCurrentChatId: vi.fn(() => 'chat-1'),
    isChatSaving: false,
    messageFormatting: vi.fn((t: string) => t),
    name1: 'User',
    name2: 'Alice',
    refreshSwipeButtons: vi.fn(),
    saveChatConditional: vi.fn(async () => undefined),
    saveChatDebounced: vi.fn(),
    saveSettingsDebounced: vi.fn(),
    substituteParams: vi.fn((t: string) => t),
    syncMesToSwipe: vi.fn(),
    this_chid: 0,
    updateMessageBlock: vi.fn(),
    updateViewMessageIds: vi.fn(),
}));

vi.mock('@st/scripts/events.js', () => ({
    eventSource: stMocks.eventSource,
    event_types: stMocks.event_types,
}));

vi.mock('@st/scripts/extensions.js', () => ({
    extension_settings: stMocks.state.extension_settings,
    saveMetadataDebounced: vi.fn(),
}));

vi.mock('@st/scripts/group-chats.js', () => ({
    get selected_group() {
        return stMocks.state.selected_group;
    },
}));

vi.mock('@st/scripts/macros/macro-system.js', () => ({
    MacroCategory: { UTILITY: 'utility' },
    MacroValueType: { STRING: 'string' },
    macros: {
        register: vi.fn(),
        registry: { unregister: vi.fn() },
    },
}));

vi.mock('@st/scripts/world-info.js', () => ({
    METADATA_KEY: 'world_info',
    loadWorldInfo: vi.fn(async () => null),
    selected_world_info: [],
    world_info: { globalSelect: [], charLore: [] },
    worldInfoCache: new Map(),
}));

vi.mock('@st/scripts/constants.js', () => ({
    MEDIA_SOURCE: { GENERATED: 'generated' },
    MEDIA_TYPE: { IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio' },
}));

vi.mock('@st/scripts/personas.js', () => ({
    user_avatar: 'user.png',
}));

vi.mock('@st/scripts/power-user.js', () => ({
    power_user: {},
}));

vi.mock('@st/scripts/reasoning.js', () => ({
    updateReasoningUI: vi.fn(),
}));

vi.mock('@st/scripts/utils.js', () => ({
    getCharaFilename: vi.fn(() => 'alice'),
}));

vi.mock('@/host/st-admin-bridge', () => ({
    STAdminBridge: class {},
}));

vi.mock('@/host/st-author-bridge', () => ({
    STAuthorBridge: class {},
}));

import { createDefaultSettings } from '@/core/config';
import type { PipelineOrchestrator } from '@/core/triggers';
import type { BackgroundTaskStatus, Settings } from '@/core/types';
import { setupCompanionHooks } from '@/host/companion-hooks';
import type { STHostBridge } from '@/host/st-bridge';
import { AgenticCapsuleElement } from '@/ui/capsule/AgenticCapsuleElement';
import { AppStore, createMockUIServices } from '@/ui/store';

function makeTask(state: BackgroundTaskStatus['state']): BackgroundTaskStatus {
    return {
        taskId: `task_${state}`,
        target: { messageId: 1, swipeId: 0 },
        phase: 'after_turn',
        barrier: 'none',
        agentProfileId: 'ag_bg',
        label: 'Background Task',
        state,
        startedAt: Date.now(),
    };
}

function attachFakeAttributes(capsule: AgenticCapsuleElement): Map<string, string> {
    const attrs = new Map<string, string>();
    (capsule as unknown as { setAttribute: (k: string, v: string) => void }).setAttribute = (
        k: string,
        v: string,
    ) => {
        attrs.set(k, v);
    };
    (capsule as unknown as { getAttribute: (k: string) => string | null }).getAttribute = (
        k: string,
    ) => attrs.get(k) ?? null;
    return attrs;
}

describe('Capsule auto-hide visibility and companion mount gating (#3)', () => {
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalCustomElements = (globalThis as { customElements?: unknown }).customElements;

    beforeEach(() => {
        stMocks.eventListeners.clear();
        stMocks.state.chat.length = 0;
        stMocks.state.selected_group = null;
        stMocks.state.is_send_press = false;
        vi.clearAllMocks();
    });

    afterEach(() => {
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

    it('hides AgenticCapsuleElement on idle or done with zero active tasks and shows on active/interrupted/error', () => {
        const capsule = new AgenticCapsuleElement();
        const attrs = attachFakeAttributes(capsule);

        expect(capsule.getState().persistMode).toBe('auto_hide');

        // idle -> hidden (both hidden=true and data-hidden="true")
        capsule.setState({ status: 'idle', backgroundTasks: [] });
        expect(capsule.hidden).toBe(true);
        expect(attrs.get('data-hidden')).toBe('true');

        // idle under 'keep' -> STILL hidden
        capsule.setState({ persistMode: 'keep', status: 'idle', backgroundTasks: [] });
        expect(capsule.hidden).toBe(true);
        expect(attrs.get('data-hidden')).toBe('true');

        // done with no active tasks under default auto_hide -> hidden
        capsule.setState({ persistMode: 'auto_hide', status: 'done', backgroundTasks: [] });
        expect(capsule.hidden).toBe(true);
        expect(attrs.get('data-hidden')).toBe('true');

        // done with only completed tasks under auto_hide -> hidden
        capsule.setState({
            persistMode: 'auto_hide',
            status: 'done',
            backgroundTasks: [makeTask('completed')],
        });
        expect(capsule.hidden).toBe(true);
        expect(attrs.get('data-hidden')).toBe('true');

        // done WITH an active running task -> visible
        capsule.setState({
            persistMode: 'auto_hide',
            status: 'done',
            backgroundTasks: [makeTask('running')],
        });
        expect(capsule.hidden).toBe(false);
        expect(attrs.get('data-hidden')).toBe('false');

        // All active/alert statuses -> visible even with empty backgroundTasks
        for (const visibleStatus of [
            'retrieving',
            'streaming',
            'retrying',
            'background-running',
            'interrupted',
            'error',
        ] as const) {
            capsule.setState({
                persistMode: 'auto_hide',
                status: visibleStatus,
                backgroundTasks: [],
            });
            expect(capsule.hidden, `status=${visibleStatus} should be visible`).toBe(false);
            expect(attrs.get('data-hidden'), `status=${visibleStatus} data-hidden`).toBe('false');
        }
    });

    it('does not mount a done capsule on companion CHARACTER_MESSAGE_RENDERED when handles.length === 0, and mounts only on active tasks or error', async () => {
        stMocks.state.chat.push(
            { name: 'User', is_user: true, mes: 'Hi' },
            { name: 'Alice', is_user: false, mes: 'Hello there', swipe_id: 0 },
        );

        const createdCapsules: Array<{
            setState: ReturnType<typeof vi.fn>;
            connectStore: ReturnType<typeof vi.fn>;
            getAttribute: ReturnType<typeof vi.fn>;
            setAttribute: ReturnType<typeof vi.fn>;
            parentElement: unknown;
            nextSibling: unknown;
        }> = [];

        const fakeMesBlock = {
            classList: { contains: (cls: string) => cls === 'mes_block' },
            children: [],
            querySelector: vi.fn(() => null),
            appendChild: vi.fn((el: { parentElement?: unknown }) => {
                el.parentElement = fakeMesBlock;
            }),
            prepend: vi.fn(),
        };

        const fakeMesElement = {
            querySelector: vi.fn((selector: string) => {
                if (selector === '.mes_block') return fakeMesBlock;
                if (selector === 'agentic-capsule') return createdCapsules[0] ?? null;
                return null;
            }),
        };

        const createElementSpy = vi.fn((tag: string) => {
            if (tag === 'agentic-capsule') {
                const cap = {
                    setState: vi.fn(),
                    connectStore: vi.fn(() => () => {}),
                    getAttribute: vi.fn(() => null),
                    setAttribute: vi.fn(),
                    parentElement: null,
                    nextSibling: null,
                };
                createdCapsules.push(cap);
                return cap;
            }
            return {};
        });

        (globalThis as { document?: unknown }).document = {
            querySelector: vi.fn((selector: string) =>
                selector.includes('[mesid="1"]') ? fakeMesElement : null,
            ),
            createElement: createElementSpy,
        };
        (globalThis as { customElements?: unknown }).customElements = {
            get: vi.fn(() => class {}),
            define: vi.fn(),
        };

        const settings: Settings = { ...createDefaultSettings(), runMode: 'companion' };
        let rerunImpl: () => Promise<Array<{ promise: Promise<unknown> }>> = async () => [];

        const bridge = {
            setFileMacroResolver: vi.fn(),
            readChatMessage: vi.fn(() => 'Hello there'),
            writeChatMessage: vi.fn(async () => undefined),
            refreshMessageView: vi.fn(async () => undefined),
            getCachedLorebooks: vi.fn(() => new Map()),
            getChat: vi.fn(() => []),
            readChatVariables: vi.fn(() => ({})),
            readGlobalVariables: vi.fn(() => ({})),
            readAuthorsNote: vi.fn(() => ({ prompt: '' })),
            readChatCharacterOverrides: vi.fn(() => ({})),
            getCharacterFields: vi.fn(() => ({})),
            getPersonaDescription: vi.fn(() => ''),
            listEnabledLorebooks: vi.fn(async () => []),
            substituteMacros: vi.fn((t: string) => t),
        } as unknown as STHostBridge;

        const orchestrator = {
            store: {
                commitStagedData: vi.fn(async () => undefined),
                rollbackStagedData: vi.fn(),
                pruneFromMessage: vi.fn(),
                pruneSwipe: vi.fn(),
            },
            vfs: {
                flushPreCreateBuffer: vi.fn(() => undefined),
                markSideCluesConsumed: vi.fn(async () => undefined),
                clearPreCreateBuffersFrom: vi.fn(),
                listSideClues: vi.fn(async () => []),
            },
            barrierCoordinator: {
                awaitTurnBarriers: vi.fn(async () => undefined),
                abortFromMessage: vi.fn(),
                abortTarget: vi.fn(),
            },
            trajectoryStore: {
                listInterruptedCheckpoints: vi.fn(() => new Map()),
                pruneFromMessage: vi.fn(() => 0),
                pruneSwipe: vi.fn(() => 0),
                saveToHost: vi.fn(),
            },
            rerunAfterTurn: vi.fn(async () => await rerunImpl()),
        } as unknown as PipelineOrchestrator;

        const handle = setupCompanionHooks({
            bridge,
            orchestrator,
            getSettings: () => settings,
        });

        try {
            // 1. No after_turn handles & no error -> MUST NOT create or mount capsule
            await stMocks.eventSource.emit(stMocks.event_types.CHARACTER_MESSAGE_RENDERED, 1, 'normal');
            expect(createElementSpy).not.toHaveBeenCalled();
            expect(createdCapsules).toHaveLength(0);

            // 2. Active after_turn handle -> mounts capsule as background-running, then transitions to done
            let resolveTask!: () => void;
            const taskPromise = new Promise<void>((res) => {
                resolveTask = res;
            });
            rerunImpl = async () => [{ promise: taskPromise }];

            await stMocks.eventSource.emit(stMocks.event_types.CHARACTER_MESSAGE_RENDERED, 1, 'normal');
            expect(createdCapsules).toHaveLength(1);
            expect(createdCapsules[0].setState).toHaveBeenCalledWith(
                expect.objectContaining({ status: 'background-running' }),
            );

            resolveTask();
            await Promise.resolve();
            await Promise.resolve();
            expect(createdCapsules[0].setState).toHaveBeenLastCalledWith(
                expect.objectContaining({ status: 'done' }),
            );

            // 3. Error thrown by rerunAfterTurn -> mounts capsule in 'error' state
            createdCapsules.length = 0;
            createElementSpy.mockClear();
            rerunImpl = async () => {
                throw new Error('after_turn exploded');
            };
            await stMocks.eventSource.emit(stMocks.event_types.CHARACTER_MESSAGE_RENDERED, 1, 'normal');
            expect(createdCapsules).toHaveLength(1);
            expect(createdCapsules[0].setState).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    status: 'error',
                    errorMessage: 'after_turn exploded',
                }),
            );
        } finally {
            handle.dispose();
        }
    });

    it('hides connected capsule automatically when background tasks finish with no main trace', () => {
        const store = new AppStore({
            initialSettings: createDefaultSettings(),
            initialTraces: [],
            initialBackgroundTasks: [makeTask('running')],
            services: createMockUIServices(),
        });

        const capsule = new AgenticCapsuleElement();
        const attrs = attachFakeAttributes(capsule);
        const disconnect = capsule.connectStore(store, { messageId: 1, swipeId: 0 });

        try {
            expect(capsule.getState().status).toBe('background-running');
            expect(capsule.hidden).toBe(false);
            expect(attrs.get('data-hidden')).toBe('false');

            // Background task completes -> status flips to 'done' and auto-hides
            store.setBackgroundTasks([makeTask('completed')]);
            expect(capsule.getState().status).toBe('done');
            expect(capsule.hidden).toBe(true);
            expect(attrs.get('data-hidden')).toBe('true');

            // Background task errors -> stays visible
            store.setBackgroundTasks([makeTask('running')]);
            expect(capsule.hidden).toBe(false);
            store.setBackgroundTasks([makeTask('error')]);
            expect(capsule.getState().status).toBe('error');
            expect(capsule.hidden).toBe(false);
            expect(attrs.get('data-hidden')).toBe('false');
        } finally {
            disconnect();
            store.dispose();
        }
    });
});
