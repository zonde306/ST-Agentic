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
        syncMesToSwipe: vi.fn(),
        syncSwipeToMes: vi.fn(),
        ensureSwipes: vi.fn(),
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
        messageFormatting: vi.fn((text: string) => `<p>${text}</p>`),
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

import { createDefaultSettings } from '@/core/config';
import type { PipelineOrchestrator, RunTurnInput, RunTurnResult } from '@/core/triggers';
import type { MessageTarget, Settings } from '@/core/types';
import { createAgenticInterceptor } from '@/host/interceptor';
import { STHostBridge } from '@/host/st-bridge';
import { StreamRenderer } from '@/host/stream-renderer';
import type { AppStore } from '@/ui/store';

function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeTurnResult(target: MessageTarget, action: RunTurnInput['action'], content: string): RunTurnResult {
    return {
        target,
        action,
        content,
        deltaContent: content,
        beforeTurnResults: [],
        mainRun: {
            runId: 'run-test',
            target,
            phase: 'main_turn',
            agentProfileId: 'main',
            content,
            rounds: 1,
            toolSteps: [],
            usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, totalTokens: 15 },
            trace: {
                runId: 'run-test',
                target,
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
    };
}

function createMockDoc() {
    const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
    const body = { dataset: {} as Record<string, string> };
    const sendTextarea = { id: 'send_textarea', value: '' };
    const sendBut = {
        id: 'send_but',
        closest: (sel: string) => (sel === '#send_but' ? sendBut : null),
    };

    const doc = {
        body,
        querySelector: vi.fn((selector: string) => {
            if (selector === '#send_textarea') return sendTextarea;
            if (selector === '#send_but') return sendBut;
            return null;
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

    return { doc, body, sendTextarea, sendBut, dispatch };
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

interface FakeMesNode {
    mesid: number;
    parentElement: FakeChatContainer | null;
    isConnected: boolean;
    nextSibling: FakeMesNode | null;
    mesTextEl: { innerHTML: string };
    classes: Set<string>;
    classList: {
        contains: (cls: string) => boolean;
        add: (cls: string) => void;
        remove: (cls: string) => void;
    };
    getAttribute: (name: string) => string | null;
    querySelector: (selector: string) => unknown;
    remove: () => void;
}

interface FakeChatContainer {
    children: FakeMesNode[];
    insertBefore: (node: FakeMesNode, ref: FakeMesNode | null) => FakeMesNode;
    appendChild: (node: FakeMesNode) => FakeMesNode;
    querySelectorAll: (selector: string) => FakeMesNode[];
    detachNode: (mesid: number) => void;
    createMesNode: (mesid: number) => FakeMesNode;
}

function createFakeChatDom(): {
    chatEl: FakeChatContainer;
    document: Record<string, unknown>;
} {
    const syncSiblings = (children: FakeMesNode[]) => {
        for (let i = 0; i < children.length; i += 1) {
            children[i].nextSibling = children[i + 1] ?? null;
        }
    };

    const chatEl: FakeChatContainer = {
        children: [],
        insertBefore(node, ref) {
            const existingIdx = this.children.indexOf(node);
            if (existingIdx !== -1) {
                this.children.splice(existingIdx, 1);
            }
            node.parentElement = this;
            node.isConnected = true;
            if (!ref) {
                this.children.push(node);
            } else {
                const refIdx = this.children.indexOf(ref);
                if (refIdx === -1) {
                    this.children.push(node);
                } else {
                    this.children.splice(refIdx, 0, node);
                }
            }
            syncSiblings(this.children);
            return node;
        },
        appendChild(node) {
            return this.insertBefore(node, null);
        },
        querySelectorAll(selector: string) {
            if (selector === '.mes') {
                return [...this.children];
            }
            return [];
        },
        detachNode(mesid: number) {
            const idx = this.children.findIndex((n) => n.mesid === mesid);
            if (idx !== -1) {
                const [removed] = this.children.splice(idx, 1);
                removed.parentElement = null;
                removed.isConnected = false;
                removed.nextSibling = null;
                syncSiblings(this.children);
            }
        },
        createMesNode(mesid: number): FakeMesNode {
            const classes = new Set<string>(['mes']);
            const mesTextEl = { innerHTML: '' };
            let attachedCapsule: unknown = null;
            const node: FakeMesNode = {
                mesid,
                parentElement: null,
                isConnected: false,
                nextSibling: null,
                mesTextEl,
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
                getAttribute: (name: string) => (name === 'mesid' ? String(mesid) : null),
                querySelector: (selector: string) => {
                    if (selector === '.mes_text') return mesTextEl;
                    if (selector === 'agentic-capsule') return attachedCapsule;
                    return null;
                },
                remove: () => {
                    chatEl.detachNode(mesid);
                },
            };
            (node as unknown as {
                children: unknown[];
                appendChild: (el: Record<string, unknown>) => unknown;
                prepend: (el: Record<string, unknown>) => unknown;
            }).children = [];
            (node as unknown as {
                appendChild: (el: Record<string, unknown>) => unknown;
            }).appendChild = (el) => {
                attachedCapsule = el;
                el.parentElement = node;
                el.isConnected = true;
                return el;
            };
            (node as unknown as {
                prepend: (el: Record<string, unknown>) => unknown;
            }).prepend = (el) => {
                attachedCapsule = el;
                el.parentElement = node;
                el.isConnected = true;
                return el;
            };
            return node;
        },
    };

    const document = {
        body: { dataset: {} as Record<string, string> },
        createElement: vi.fn((tag: string) => {
            if (tag === 'agentic-capsule') {
                return {
                    isConnected: false,
                    parentElement: null,
                    nextSibling: null,
                    getAttribute: vi.fn(() => null),
                    setAttribute: vi.fn(),
                    connectStore: vi.fn(() => () => {}),
                    setState: vi.fn(),
                    remove: vi.fn(),
                };
            }
            return {};
        }),
        querySelector: vi.fn((selector: string) => {
            if (selector === '#chat') {
                return chatEl;
            }
            const m = selector.match(/\[mesid="(\d+)"\]/);
            if (m) {
                const id = Number(m[1]);
                return chatEl.children.find((n) => n.mesid === id) ?? null;
            }
            return null;
        }),
    };

    return { chatEl, document };
}

describe('Takeover re-entry gate, quiet-gen guard, continue invariant, and DOM order sync (#4)', () => {
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalCustomElements = (globalThis as { customElements?: unknown }).customElements;

    beforeEach(() => {
        stMocks.state.chat.length = 0;
        stMocks.state.characters.length = 0;
        stMocks.state.characters.push({ name: 'Alice', avatar: 'alice.png' });
        stMocks.state.selected_group = null;
        stMocks.state.externalAbortController = undefined;
        stMocks.eventListeners.clear();
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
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

    it('blocks #send_textarea Enter and #send_but click during pendingMainGenFlight, active takeover, resumeTakeoverTurn, and retryTakeoverTurn', async () => {
        const mockDom = createMockDoc();
        (globalThis as { document?: unknown }).document = mockDom.doc;

        stMocks.state.chat.push(
            { name: 'Tester', is_user: true, mes: 'Hi' },
            { name: 'Alice', is_user: false, mes: 'Reply', swipe_id: 0, swipes: ['Reply'] },
        );

        const settings: Settings = { ...createDefaultSettings(), runMode: 'takeover' };
        const bridge = new STHostBridge({ getSettings: () => settings });
        const appStore = createMinimalAppStore();

        const runDeferred = createDeferred<RunTurnResult>();
        const resumeDeferred = createDeferred<RunTurnResult>();
        const retryDeferred = createDeferred<RunTurnResult>();

        const orchestrator = {
            store: { rollbackStagedData: vi.fn() },
            trajectoryStore: { clearInterruptedCheckpoint: vi.fn() },
            runTurn: vi.fn(async (input: RunTurnInput) => {
                if (input.action === 'regenerate') {
                    return await retryDeferred.promise;
                }
                return await runDeferred.promise;
            }),
            resumeTurn: vi.fn(async () => await resumeDeferred.promise),
        } as unknown as PipelineOrchestrator;

        const handle = createAgenticInterceptor({
            bridge,
            orchestrator,
            getSettings: () => settings,
            getAppStore: () => appStore,
            registerGlobal: false,
        });

        try {
            // 1. Slash command at GENERATION_STARTED should NOT latch pendingMainGenFlight
            mockDom.sendTextarea.value = '/echo hello';
            await stMocks.fns.eventEmit(stMocks.event_types.GENERATION_STARTED, 'normal', {}, false);
            mockDom.sendTextarea.value = 'real message';
            const slashNextEnter = {
                target: mockDom.sendTextarea,
                key: 'Enter',
                shiftKey: false,
                altKey: false,
                isComposing: false,
                preventDefault: vi.fn(),
                stopImmediatePropagation: vi.fn(),
                stopPropagation: vi.fn(),
            };
            mockDom.dispatch('keydown', slashNextEnter);
            expect(slashNextEnter.preventDefault).not.toHaveBeenCalled();

            // 2. Normal GENERATION_STARTED sets pendingMainGenFlight -> Enter & #send_but click are blocked!
            await stMocks.fns.eventEmit(stMocks.event_types.GENERATION_STARTED, 'normal', {}, false);
            const enterDuringFlight = {
                target: mockDom.sendTextarea,
                key: 'Enter',
                shiftKey: false,
                altKey: false,
                isComposing: false,
                preventDefault: vi.fn(),
                stopImmediatePropagation: vi.fn(),
                stopPropagation: vi.fn(),
            };
            mockDom.dispatch('keydown', enterDuringFlight);
            expect(enterDuringFlight.preventDefault).toHaveBeenCalledTimes(1);
            expect(enterDuringFlight.stopImmediatePropagation).toHaveBeenCalledTimes(1);
            expect(appStore.pushToast).toHaveBeenCalledWith(expect.any(String), 'warning');

            const clickDuringFlight = {
                target: mockDom.sendBut,
                preventDefault: vi.fn(),
                stopImmediatePropagation: vi.fn(),
                stopPropagation: vi.fn(),
            };
            mockDom.dispatch('click', clickDuringFlight);
            expect(clickDuringFlight.preventDefault).toHaveBeenCalledTimes(1);
            expect(clickDuringFlight.stopImmediatePropagation).toHaveBeenCalledTimes(1);

            // 3. Enter interceptor -> activeSession blocks re-entry until finished
            const genPromise = handle.interceptor(stMocks.state.chat, 4096, () => {}, 'normal');
            await Promise.resolve();
            const clickDuringActive = {
                target: mockDom.sendBut,
                preventDefault: vi.fn(),
                stopImmediatePropagation: vi.fn(),
                stopPropagation: vi.fn(),
            };
            mockDom.dispatch('click', clickDuringActive);
            expect(clickDuringActive.preventDefault).toHaveBeenCalledTimes(1);
            expect(clickDuringActive.stopImmediatePropagation).toHaveBeenCalledTimes(1);

            runDeferred.resolve(makeTurnResult({ messageId: 2, swipeId: 0 }, 'normal', 'Done'));
            await genPromise;

            // 4. resumeTakeoverTurn locks ST send buttons and blocks re-entry
            stMocks.fns.deactivateSendButtons.mockClear();
            const resumePromise = handle.resumeTakeoverTurn({ messageId: 1, swipeId: 0 });
            expect(stMocks.fns.deactivateSendButtons).toHaveBeenCalledTimes(1);
            expect(mockDom.body.dataset.agenticTakeover).toBe('true');
            const enterDuringResume = {
                target: mockDom.sendTextarea,
                key: 'Enter',
                shiftKey: false,
                altKey: false,
                isComposing: false,
                preventDefault: vi.fn(),
                stopImmediatePropagation: vi.fn(),
                stopPropagation: vi.fn(),
            };
            mockDom.dispatch('keydown', enterDuringResume);
            expect(enterDuringResume.preventDefault).toHaveBeenCalledTimes(1);
            resumeDeferred.resolve(makeTurnResult({ messageId: 1, swipeId: 0 }, 'continue', 'Resumed'));
            await resumePromise;

            // 5. retryTakeoverTurn locks ST send buttons and blocks re-entry
            stMocks.fns.deactivateSendButtons.mockClear();
            const retryPromise = handle.retryTakeoverTurn({ messageId: 1, swipeId: 0 });
            expect(stMocks.fns.deactivateSendButtons).toHaveBeenCalledTimes(1);
            expect(mockDom.body.dataset.agenticTakeover).toBe('true');
            const clickDuringRetry = {
                target: mockDom.sendBut,
                preventDefault: vi.fn(),
                stopImmediatePropagation: vi.fn(),
                stopPropagation: vi.fn(),
            };
            mockDom.dispatch('click', clickDuringRetry);
            expect(clickDuringRetry.preventDefault).toHaveBeenCalledTimes(1);
            retryDeferred.resolve(makeTurnResult({ messageId: 1, swipeId: 0 }, 'regenerate', 'Retried'));
            await retryPromise;
        } finally {
            handle.dispose();
        }
    });

    it('re-asserts takeover lock, dataset, and external AbortController if quiet generation emits GENERATION_ENDED mid-takeover', async () => {
        const mockDom = createMockDoc();
        (globalThis as { document?: unknown }).document = mockDom.doc;

        stMocks.state.chat.push({ name: 'Tester', is_user: true, mes: 'Hello' });
        const settings: Settings = { ...createDefaultSettings(), runMode: 'takeover' };
        const bridge = new STHostBridge({ getSettings: () => settings });
        const appStore = createMinimalAppStore();
        const deferred = createDeferred<RunTurnResult>();

        const orchestrator = {
            store: { rollbackStagedData: vi.fn() },
            runTurn: vi.fn(async () => await deferred.promise),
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

            const takeoverController = stMocks.state.externalAbortController;
            expect(takeoverController).toBeInstanceOf(AbortController);

            stMocks.fns.deactivateSendButtons.mockClear();
            stMocks.fns.setExternalAbortController.mockClear();

            // Simulate background Generate('quiet') overwriting abortController & calling ST activateSendButtons():
            // hideStopButton() emits GENERATION_ENDED synchronously, then activateSendButtons() immediately deletes data-generating.
            stMocks.state.externalAbortController = new AbortController();
            delete mockDom.body.dataset.agenticTakeover;
            const emitPromise = stMocks.fns.eventEmit(
                stMocks.event_types.GENERATION_ENDED,
                stMocks.state.chat.length,
            );
            delete mockDom.body.dataset.generating;

            // Synchronous re-assertion already fired on GENERATION_ENDED
            expect(stMocks.fns.deactivateSendButtons).toHaveBeenCalled();
            expect(mockDom.body.dataset.agenticTakeover).toBe('true');
            expect(stMocks.state.externalAbortController).toBe(takeoverController);

            // Microtask re-assertion restores data-generating deleted synchronously right after GENERATION_ENDED
            await emitPromise;
            await Promise.resolve();
            expect(mockDom.body.dataset.generating).toBe('true');
            expect(mockDom.body.dataset.agenticTakeover).toBe('true');
            expect(stMocks.state.externalAbortController).toBe(takeoverController);

            deferred.resolve(makeTurnResult({ messageId: 1, swipeId: 0 }, 'normal', 'Reply'));
            await genPromise;
        } finally {
            handle.dispose();
        }
    });

    it('binds continue_on_send normalization to generation cycle beyond 3000ms and unconditionally upgrades continue on user tail in both interceptor and StreamRenderer', async () => {
        vi.useFakeTimers();
        const mockDom = createMockDoc();
        (globalThis as { document?: unknown }).document = mockDom.doc;

        stMocks.state.chat.push(
            { name: 'Tester', is_user: true, mes: 'Hi' },
            {
                name: 'Alice',
                is_user: false,
                is_system: false,
                mes: 'Assistant message',
                swipe_id: 0,
                swipes: ['Assistant message'],
                swipe_info: [{}],
            },
        );

        const settings: Settings = { ...createDefaultSettings(), runMode: 'takeover' };
        const bridge = new STHostBridge({ getSettings: () => settings });
        const appStore = createMinimalAppStore();
        const capturedActions: RunTurnInput['action'][] = [];

        const orchestrator = {
            store: { rollbackStagedData: vi.fn() },
            runTurn: vi.fn(async (input: RunTurnInput) => {
                capturedActions.push(input.action);
                return makeTurnResult(input.target, input.action, `Reply ${capturedActions.length}`);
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
            // 1. Empty send click, wait 6000ms (> old 3000ms TTL) -> STILL normalizes 'continue' to 'normal'
            mockDom.sendTextarea.value = '';
            mockDom.dispatch('click', { target: mockDom.sendBut });
            await vi.advanceTimersByTimeAsync(6000);
            await handle.interceptor(stMocks.state.chat, 4096, () => {}, 'continue');
            expect(capturedActions[0]).toBe('normal');
            expect(stMocks.state.chat).toHaveLength(3);

            // 2. Hard invariant in interceptor: 'continue' when last chat message is_user === true MUST upgrade to 'normal'
            stMocks.state.chat.push({
                name: 'Tester',
                is_user: true,
                is_system: false,
                mes: 'Do not overwrite this user message',
            });
            await handle.interceptor(stMocks.state.chat, 4096, () => {}, 'continue');
            expect(capturedActions[1]).toBe('normal');
            expect(stMocks.state.chat).toHaveLength(5);
            expect(stMocks.state.chat[3]?.is_user).toBe(true);
            expect(stMocks.state.chat[3]?.mes).toBe('Do not overwrite this user message');
            expect(stMocks.state.chat[4]?.is_user).toBe(false);
            expect(stMocks.state.chat[4]?.mes).toBe('Reply 2');

            // 3. Hard invariant in StreamRenderer.beginPlaceholder('continue') on user tail -> upgrades to 'normal'
            stMocks.state.chat.push({
                name: 'Tester',
                is_user: true,
                is_system: false,
                mes: 'Direct StreamRenderer user tail',
            });
            const renderer = StreamRenderer.beginPlaceholder('continue', {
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
            expect(renderer.action).toBe('normal');
            expect(renderer.target).toEqual({ messageId: 6, swipeId: 0 });
            expect(stMocks.state.chat).toHaveLength(7);
            expect(stMocks.state.chat[5]?.mes).toBe('Direct StreamRenderer user tail');
            await renderer.finalize({ finalText: 'Clean assistant reply' });
            expect(stMocks.state.chat[5]?.mes).toBe('Direct StreamRenderer user tail');
            expect(stMocks.state.chat[6]?.mes).toBe('Clean assistant reply');
        } finally {
            handle.dispose();
        }
    });

    it('realigns out-of-order #chat > .mes in beginPlaceholder and remounts detached .mes via addOneMessage during flush and finalize', async () => {
        const originalRaf = globalThis.requestAnimationFrame;
        const originalCancelRaf = globalThis.cancelAnimationFrame;
        const rafQueue: FrameRequestCallback[] = [];
        globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
            rafQueue.push(cb);
            return rafQueue.length;
        });
        globalThis.cancelAnimationFrame = vi.fn();

        const { chatEl, document } = createFakeChatDom();
        (globalThis as { document?: unknown }).document = document;
        (globalThis as { customElements?: unknown }).customElements = {
            get: vi.fn(() => class {}),
            define: vi.fn(),
        };

        // Pre-seed chat with 3 messages, but DOM has last user mes (#2) jumped above prev assist mes (#1)!
        stMocks.state.chat.push(
            { name: 'Tester', is_user: true, mes: 'U0' },
            { name: 'Alice', is_user: false, mes: 'A1' },
            { name: 'Tester', is_user: true, mes: 'U2' },
        );
        chatEl.appendChild(chatEl.createMesNode(0));
        chatEl.appendChild(chatEl.createMesNode(2));
        chatEl.appendChild(chatEl.createMesNode(1));

        stMocks.fns.addOneMessage.mockImplementation(
            (mes: Record<string, unknown>, opts?: { forceId?: number }) => {
                const idx = typeof opts?.forceId === 'number' ? opts.forceId : stMocks.state.chat.indexOf(mes);
                const node = chatEl.createMesNode(idx);
                chatEl.appendChild(node);
            },
        );

        try {
            const settings: Settings = { ...createDefaultSettings(), runMode: 'takeover' };
            const renderer = StreamRenderer.beginPlaceholder('normal', {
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

            // 1. beginPlaceholder mounted index 3 and realigned #chat > .mes to [0, 1, 2, 3]
            expect(renderer.target.messageId).toBe(3);
            expect(chatEl.children.map((n) => n.mesid)).toEqual([0, 1, 2, 3]);
            expect(chatEl.children[3]?.classList.contains('last_mes')).toBe(true);
            expect(chatEl.children[1]?.classList.contains('last_mes')).toBe(false);

            // 2. Detach .mes[mesid="3"] while chat[3] still exists -> stream flush remounts via addOneMessage and paints!
            chatEl.detachNode(3);
            expect(chatEl.children.map((n) => n.mesid)).toEqual([0, 1, 2]);
            stMocks.fns.addOneMessage.mockClear();

            renderer.appendTextDelta('Recovered stream chunk');
            while (rafQueue.length > 0) {
                rafQueue.shift()?.(Date.now());
            }

            expect(stMocks.fns.addOneMessage).toHaveBeenCalledWith(
                stMocks.state.chat[3],
                expect.objectContaining({ forceId: 3 }),
            );
            expect(chatEl.children.map((n) => n.mesid)).toEqual([0, 1, 2, 3]);
            expect(chatEl.children[3]?.mesTextEl.innerHTML).toBe('<p>Recovered stream chunk</p>');

            // 3. Detach .mes[mesid="3"] again right before finalize -> finalize remounts via addOneMessage and commits final text!
            chatEl.detachNode(3);
            stMocks.fns.addOneMessage.mockClear();

            await renderer.finalize({ finalText: 'Final recovered assistant text' });

            expect(stMocks.fns.addOneMessage).toHaveBeenCalledWith(
                stMocks.state.chat[3],
                expect.objectContaining({ forceId: 3 }),
            );
            expect(chatEl.children.map((n) => n.mesid)).toEqual([0, 1, 2, 3]);
            expect(chatEl.children[3]?.mesTextEl.innerHTML).toBe('<p>Final recovered assistant text</p>');
        } finally {
            globalThis.requestAnimationFrame = originalRaf;
            globalThis.cancelAnimationFrame = originalCancelRaf;
        }
    });
});
