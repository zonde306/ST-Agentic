import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stMocks = vi.hoisted(() => {
    const state = {
        chat: [] as Array<Record<string, unknown>>,
        chat_metadata: {} as Record<string, unknown>,
        extension_settings: {} as Record<string, unknown>,
        characters: [] as Array<Record<string, unknown>>,
        selected_group: null as string | null,
    };
    const eventListeners = new Map<string, Set<(...args: unknown[]) => unknown>>();
    const eventSource = {
        on: vi.fn((event: string, fn: (...args: unknown[]) => unknown) => {
            let set = eventListeners.get(event);
            if (!set) {
                set = new Set();
                eventListeners.set(event, set);
            }
            set.add(fn);
        }),
        removeListener: vi.fn((event: string, fn: (...args: unknown[]) => unknown) => {
            eventListeners.get(event)?.delete(fn);
        }),
        emit: vi.fn(async () => undefined),
    };
    const event_types = {
        CHAT_CHANGED: 'chat_changed',
        SETTINGS_LOADED: 'settings_loaded',
        EXTENSION_SETTINGS_LOADED: 'extension_settings_loaded',
        WORLDINFO_UPDATED: 'worldinfo_updated',
        WORLDINFO_SETTINGS_UPDATED: 'worldinfo_settings_updated',
        MESSAGE_DELETED: 'message_deleted',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_SWIPE_DELETED: 'message_swipe_deleted',
        MESSAGE_RECEIVED: 'message_received',
        MESSAGE_SENT: 'message_sent',
        MESSAGE_UPDATED: 'message_updated',
        MESSAGE_EDITED: 'message_edited',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        GENERATION_STARTED: 'generation_started',
        GENERATION_AFTER_COMMANDS: 'generation_after_commands',
        GENERATION_ENDED: 'generation_ended',
        GENERATION_STOPPED: 'generation_stopped',
        APP_READY: 'app_ready',
        EXTENSIONS_FIRST_LOAD: 'extensions_first_load',
    };
    return { state, eventListeners, eventSource, event_types };
});

vi.mock('@st/script.js', () => ({
    chat: stMocks.state.chat,
    chat_metadata: stMocks.state.chat_metadata,
    characters: stMocks.state.characters,
    this_chid: 0,
    name1: 'User',
    name2: 'Assistant',
    is_send_press: false,
    extension_prompt_roles: { SYSTEM: 0 },
    extension_prompt_types: { IN_CHAT: 1 },
    setExtensionPrompt: vi.fn(),
    saveMetadata: vi.fn(async () => undefined),
    saveSettingsDebounced: vi.fn(),
    saveChatDebounced: vi.fn(),
    saveChatConditional: vi.fn(async () => undefined),
    getCurrentChatId: vi.fn(() => 'chat-1'),
    isChatSaving: false,
    substituteParams: (text: string) => text,
    activateSendButtons: vi.fn(),
    deactivateSendButtons: vi.fn(),
    hideSwipeButtons: vi.fn(),
    showSwipeButtons: vi.fn(),
    setExternalAbortController: vi.fn(),
    addCopyToCodeBlocks: vi.fn(),
    addOneMessage: vi.fn(),
    appendMediaToMessage: vi.fn(),
    deleteMessage: vi.fn(),
    ensureSwipes: vi.fn(),
    getCharacterCardFields: vi.fn(() => ({})),
    getGeneratingApi: vi.fn(() => 'openai'),
    getGeneratingModel: vi.fn(() => 'test-model'),
    messageFormatting: (text: string) => text,
    refreshSwipeButtons: vi.fn(),
    scrollChatToBottom: vi.fn(),
    syncMesToSwipe: vi.fn(),
    syncSwipeToMes: vi.fn(),
    updateMessageBlock: vi.fn(),
    updateSwipeCounter: vi.fn(),
    updateViewMessageIds: vi.fn(),
}));
vi.mock('@st/scripts/events.js', () => ({
    event_types: stMocks.event_types,
    eventSource: stMocks.eventSource,
}));
vi.mock('@st/scripts/extensions.js', () => ({
    extension_settings: stMocks.state.extension_settings,
    saveMetadataDebounced: vi.fn(),
}));
vi.mock('@st/scripts/group-chats.js', () => ({
    selected_group: stMocks.state.selected_group,
}));
vi.mock('@st/scripts/constants.js', () => ({
    MEDIA_SOURCE: { GENERATED: 'generated' },
    MEDIA_TYPE: { IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio' },
}));
vi.mock('@st/scripts/power-user.js', () => ({
    power_user: {
        reasoning: { prefix: '<think>', suffix: '</think>' },
        personas: {},
        persona_descriptions: {},
        persona_description: '',
    },
}));
vi.mock('@st/scripts/reasoning.js', () => ({
    ReasoningType: { Model: 'model', Parsed: 'parsed' },
    parseReasoningFromString: (raw: string) => ({ content: raw, reasoning: '' }),
    updateReasoningUI: vi.fn(),
}));
vi.mock('@st/scripts/RossAscends-mods.js', () => ({
    getMessageTimeStamp: () => '2026-12-01@10h00m00s',
}));
vi.mock('@st/scripts/world-info.js', () => ({
    world_names: [],
    selected_world_info: [],
    world_info: { globalSelect: [], charLore: [] },
    loadWorldInfo: vi.fn(async () => null),
    saveWorldInfo: vi.fn(async () => undefined),
    updateWorldInfoList: vi.fn(async () => undefined),
}));
vi.mock('@st/scripts/extensions/regex/engine.js', () => ({
    getRegexedString: (s: string) => s,
    regex_placement: { MD_DISPLAY: 1, AI_OUTPUT: 2, USER_INPUT: 1, WORLD_INFO: 5 },
}));
vi.mock('@st/scripts/i18n.js', () => ({
    t: (s: string) => s,
}));
vi.mock('@st/scripts/macros/macro-system.js', () => ({
    MacroEnv: {},
    MacroCategory: { UTILITY: 'utility' },
    MacroValueType: { STRING: 'string' },
    macros: { register: vi.fn(), registry: { unregister: vi.fn() } },
}));
vi.mock('@st/scripts/personas.js', () => ({
    user_avatar: 'user.png',
    getUserAvatar: vi.fn(),
    setUserAvatar: vi.fn(),
}));
vi.mock('@st/scripts/preset-manager.js', () => ({
    getPresetManager: vi.fn(() => null),
}));
vi.mock('@st/scripts/slash-commands.js', () => ({
    executeSlashCommandsWithOptions: vi.fn(async () => ({ pipe: '' })),
}));
vi.mock('@st/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: vi.fn((p: unknown) => p) },
}));
vi.mock('@st/scripts/slash-commands/SlashCommandAbortController.js', () => ({
    SlashCommandAbortController: class {},
}));
vi.mock('@st/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string', NUMBER: 'number', BOOLEAN: 'boolean' },
    SlashCommandArgument: { fromProps: vi.fn((p: unknown) => p) },
    SlashCommandNamedArgument: { fromProps: vi.fn((p: unknown) => p) },
}));
vi.mock('@st/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: vi.fn(), commands: {} },
}));
vi.mock('@st/scripts/util/AccountStorage.js', () => ({
    accountStorage: { getItem: vi.fn(() => null), setItem: vi.fn() },
}));
vi.mock('@st/scripts/utils.js', () => ({
    uuidv4: () => 'uuid-test',
    getCharaFilename: () => 'assistant',
}));

import { createGlobalAssistantRuntime } from '@/core/assistant';
import { createDefaultSettings } from '@/core/config';
import { TrajectoryStore, WatermarkCompactor } from '@/core/context';
import { FetchLLMTransport } from '@/core/llm';
import { TraceLogger } from '@/core/logger';
import { WIClassifier } from '@/core/lore';
import { SideGenService } from '@/core/sidegen';
import { ChatDataStore, DataCompactor } from '@/core/store';
import { createAbortError, createBuiltinToolRegistry, type ScriptSandbox } from '@/core/tools';
import {
    BarrierCoordinator,
    PipelineOrchestrator,
    type ResumeTurnInput,
    type RunTurnInput,
    type RunTurnResult,
    type TriggerExecutionResult,
} from '@/core/triggers';
import type { AgentRunTrace, Settings } from '@/core/types';
import { VirtualFileSystem } from '@/core/vfs';
import { setupCompanionHooks } from '@/host/companion-hooks';
import { createAgenticInterceptor, type AgenticInterceptorHandle } from '@/host/interceptor';
import type { STHostBridge } from '@/host/st-bridge';
import { createLiveUiServices, rehydrateMessageCapsulesForHost } from '@/index';
import { IframeJsSandbox } from '@/sandbox';
import {
    AgenticCapsuleElement,
    deriveCapsuleTraceState,
    extractSubAgentDisplayLabel,
    isSubAgentToolName,
} from '@/ui/capsule';
import { setLocale } from '@/ui/i18n';
import { AppStore, createMockUIServices } from '@/ui/store';
import { DeferredGate, MemoryHostBridge, ScriptedLLMTransport } from '../../mocks';

function makeTrace(overrides: Partial<AgentRunTrace> = {}): AgentRunTrace {
    return {
        runId: 'run_1',
        target: { messageId: 1, swipeId: 0 },
        phase: 'main_turn',
        agentProfileId: 'main',
        agentName: 'Main Agent',
        connectionId: 'default',
        model: 'gpt-4o-mini',
        status: 'running',
        startedAt: Date.now(),
        durationMs: 100,
        usage: { inputTokens: 10, cachedTokens: 5, outputTokens: 10, totalTokens: 20, cacheHitRate: 0.5 },
        toolSteps: [],
        ...overrides,
    };
}

class FakeMesBlock {
    classList = {
        contains: (cls: string) => cls === 'mes_block',
    };
    children: Array<Record<string, unknown>> = [];
    firstChild: Record<string, unknown> | null = null;
    lastChild: Record<string, unknown> | null = null;
    querySelector(sel: string): unknown {
        if (sel === 'agentic-capsule') {
            return this.children.find((c) => c instanceof AgenticCapsuleElement) ?? null;
        }
        return null;
    }
    appendChild(child: Record<string, unknown>): Record<string, unknown> {
        if (!this.children.includes(child)) {
            this.children.push(child);
        }
        child.parentElement = this;
        this.firstChild = this.children[0] ?? null;
        this.lastChild = this.children[this.children.length - 1] ?? null;
        return child;
    }
    prepend(child: Record<string, unknown>): void {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
            this.children.splice(idx, 1);
        }
        this.children.unshift(child);
        child.parentElement = this;
        this.firstChild = this.children[0] ?? null;
        this.lastChild = this.children[this.children.length - 1] ?? null;
    }
    removeChild(child: Record<string, unknown>): void {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
            this.children.splice(idx, 1);
        }
        child.parentElement = null;
        this.firstChild = this.children[0] ?? null;
        this.lastChild = this.children[this.children.length - 1] ?? null;
    }
}

describe('Cross-cutting integration wiring for all five fixes', () => {
    const originalDoc = (globalThis as { document?: unknown }).document;

    beforeEach(() => {
        setLocale('zh-CN');
        stMocks.state.chat.length = 0;
        stMocks.state.selected_group = null;
        for (const k of Object.keys(stMocks.state.chat_metadata)) {
            delete stMocks.state.chat_metadata[k];
        }
        for (const k of Object.keys(stMocks.state.extension_settings)) {
            delete stMocks.state.extension_settings[k];
        }
        stMocks.eventListeners.clear();
        vi.clearAllMocks();
    });

    afterEach(() => {
        if (originalDoc === undefined) {
            delete (globalThis as { document?: unknown }).document;
        } else {
            (globalThis as { document?: unknown }).document = originalDoc;
        }
    });

    it('isolates stopTrace across sidegen_once/session, before_turn, child sub-agent, and parallel after_turn tasks', async () => {
        const memBridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'hi', swipeId: 0 },
                { id: 1, name: 'Assistant', isUser: false, mes: 'hello', swipeId: 0, swipes: ['hello'] },
            ],
        });
        let currentSettings: Settings = createDefaultSettings();
        const store = new ChatDataStore(memBridge);
        const vfs = new VirtualFileSystem({ bridge: memBridge, store });
        const traceLogger = new TraceLogger();
        const barrierCoordinator = new BarrierCoordinator({ traceLogger });
        const trajectoryStore = new TrajectoryStore();

        const orchestrator = new PipelineOrchestrator({
            bridge: memBridge,
            transport: new ScriptedLLMTransport(),
            settings: () => currentSettings,
            store,
            vfs,
            trajectoryStore,
            traceLogger,
            barrierCoordinator,
        });

        const abortRunSpy = vi.spyOn(orchestrator, 'abortRun').mockReturnValue(true);
        const abortActiveTakeover = vi.fn(() => true);
        const fakeInterceptor: AgenticInterceptorHandle = {
            interceptor: vi.fn(),
            isTakeoverActive: () => true,
            abortActiveTakeover,
            resumeTakeoverTurn: vi.fn(async () => undefined),
            retryTakeoverTurn: vi.fn(async () => undefined),
            dispose: vi.fn(),
        };

        const sideAbortRun = vi.fn((runId: string) => runId === 'side_run_1');
        const sideAbortSession = vi.fn((sessId: string) => sessId === 'sess_fallback');
        const sideAbortAll = vi.fn();

        const services = createLiveUiServices({
            bridge: memBridge as unknown as STHostBridge,
            store,
            dataCompactor: new DataCompactor(memBridge),
            vfs,
            sideGen: {} as never,
            sideGenService: {
                abortRun: sideAbortRun,
                abortSession: sideAbortSession,
                abortAll: sideAbortAll,
            } as unknown as SideGenService,
            traceLogger,
            sandbox: new IframeJsSandbox(),
            toolRegistry: createBuiltinToolRegistry(),
            trajectoryStore,
            watermarkCompactor: new WatermarkCompactor({ vfs, bridge: memBridge }),
            transport: new FetchLLMTransport(),
            barrierCoordinator,
            orchestrator,
            classifier: new WIClassifier(),
            getSettings: () => currentSettings,
            setSettings: (next) => {
                currentSettings = next;
                return next;
            },
            syncTools: async () => {},
            getAppStore: () => undefined,
            getInterceptorHandle: () => fakeInterceptor,
            isSuppressingSave: () => false,
        });

        // 1. SideGen once/session targeted abort — NEVER abortAll!
        expect(
            services.stopTrace!(
                makeTrace({
                    runId: 'side_run_1',
                    phase: 'maintenance',
                    offMainlineKind: 'sidegen_once',
                    agentProfileId: 'sidegen:once',
                    status: 'running',
                }),
            ),
        ).toBe(true);
        expect(sideAbortRun).toHaveBeenCalledWith('side_run_1', 'Stopped from logs');
        expect(sideAbortAll).not.toHaveBeenCalled();

        expect(
            services.stopTrace!(
                makeTrace({
                    runId: 'side_run_unknown',
                    phase: 'maintenance',
                    offMainlineKind: 'sidegen_session',
                    offMainlineSessionId: 'sess_fallback',
                    agentProfileId: 'side:sess_fallback',
                    status: 'running',
                }),
            ),
        ).toBe(true);
        expect(sideAbortSession).toHaveBeenCalledWith('sess_fallback', 'Stopped from logs');
        expect(sideAbortAll).not.toHaveBeenCalled();

        // 2. Stopping before_turn MUST NOT abort active main takeover
        abortActiveTakeover.mockClear();
        abortRunSpy.mockClear();
        expect(
            services.stopTrace!(
                makeTrace({
                    runId: 'before_run_1',
                    phase: 'before_turn',
                    agentProfileId: 'ag_pre',
                    triggerId: 'tr_pre',
                    status: 'running',
                }),
            ),
        ).toBe(true);
        expect(abortRunSpy).toHaveBeenCalledWith('before_run_1', 'Stopped from logs');
        expect(abortActiveTakeover).not.toHaveBeenCalled();

        // 3. Stopping a child sub-agent trace during main_turn MUST NOT abort active main takeover
        abortActiveTakeover.mockClear();
        abortRunSpy.mockClear();
        expect(
            services.stopTrace!(
                makeTrace({
                    runId: 'sub_run_1',
                    phase: 'main_turn',
                    agentProfileId: 'subagent_scout',
                    isSubAgent: true,
                    status: 'running',
                }),
            ),
        ).toBe(true);
        expect(abortRunSpy).toHaveBeenCalledWith('sub_run_1', 'Stopped from logs');
        expect(abortActiveTakeover).not.toHaveBeenCalled();

        // 4. Stopping primary main_turn trace DOES abort active main takeover
        abortActiveTakeover.mockClear();
        abortRunSpy.mockClear();
        expect(
            services.stopTrace!(
                makeTrace({
                    runId: 'main_run_1',
                    phase: 'main_turn',
                    agentProfileId: 'main',
                    status: 'running',
                }),
            ),
        ).toBe(true);
        expect(abortRunSpy).toHaveBeenCalledWith('main_run_1', 'Stopped from logs');
        expect(abortActiveTakeover).toHaveBeenCalledWith('Stopped from logs');

        // 5. Parallel after_turn tasks: stopping task A leaves sibling task B & after_turn_batch intact
        const gateA = new DeferredGate<void>();
        const gateB = new DeferredGate<void>();
        const handleA = barrierCoordinator.dispatch(
            {
                target: { messageId: 1, swipeId: 0 },
                phase: 'after_turn',
                barrier: 'self',
                agentProfileId: 'ag_shared',
                label: 'Task A',
            },
            async () => {
                await gateA.wait();
            },
        );
        const handleB = barrierCoordinator.dispatch(
            {
                target: { messageId: 1, swipeId: 0 },
                phase: 'after_turn',
                barrier: 'none',
                agentProfileId: 'ag_shared',
                label: 'Task B',
            },
            async () => {
                await gateB.wait();
            },
        );
        await gateA.waitUntilWaiting();
        await gateB.waitUntilWaiting();

        abortActiveTakeover.mockClear();
        expect(
            services.stopTrace!(
                makeTrace({
                    runId: 'after_run_a',
                    phase: 'after_turn',
                    agentProfileId: 'ag_shared',
                    taskId: handleA.taskId,
                    status: 'running',
                }),
            ),
        ).toBe(true);
        expect(handleA.getStatus().state).toBe('aborted');
        expect(handleB.getStatus().state).toBe('running');
        expect(abortActiveTakeover).not.toHaveBeenCalled();

        gateA.resolve();
        gateB.resolve();
        await Promise.allSettled([handleA.promise, handleB.promise]);
    });

    it('wires bypassTurnBarriers through createLiveUiServices and releases blocked awaitTurnBarriers without cancelling background task', async () => {
        const memBridge = new MemoryHostBridge();
        let currentSettings: Settings = createDefaultSettings();
        const store = new ChatDataStore(memBridge);
        const vfs = new VirtualFileSystem({ bridge: memBridge, store });
        const traceLogger = new TraceLogger();
        const barrierCoordinator = new BarrierCoordinator({ traceLogger });
        const trajectoryStore = new TrajectoryStore();
        const orchestrator = new PipelineOrchestrator({
            bridge: memBridge,
            transport: new ScriptedLLMTransport(),
            settings: () => currentSettings,
            store,
            vfs,
            trajectoryStore,
            traceLogger,
            barrierCoordinator,
        });

        const services = createLiveUiServices({
            bridge: memBridge as unknown as STHostBridge,
            store,
            dataCompactor: new DataCompactor(memBridge),
            vfs,
            sideGen: {} as never,
            traceLogger,
            sandbox: new IframeJsSandbox(),
            toolRegistry: createBuiltinToolRegistry(),
            trajectoryStore,
            watermarkCompactor: new WatermarkCompactor({ vfs, bridge: memBridge }),
            transport: new FetchLLMTransport(),
            barrierCoordinator,
            orchestrator,
            classifier: new WIClassifier(),
            getSettings: () => currentSettings,
            setSettings: (next) => {
                currentSettings = next;
                return next;
            },
            syncTools: async () => {},
            getAppStore: () => undefined,
            getInterceptorHandle: () => undefined,
            isSuppressingSave: () => false,
        });

        const gate = new DeferredGate<void>();
        const blockingHandle = barrierCoordinator.dispatch(
            {
                target: { messageId: 0, swipeId: 0 },
                phase: 'after_turn',
                barrier: 'turn',
                agentProfileId: 'ag_vars',
                label: '变量更新',
            },
            async () => {
                await gate.wait();
            },
        );
        await gate.waitUntilWaiting();

        let unblocked = false;
        const waitPromise = barrierCoordinator.awaitTurnBarriers().then(() => {
            unblocked = true;
        });

        expect(services.bypassTurnBarriers!()).toBe(true);
        await waitPromise;
        expect(unblocked).toBe(true);
        // Background task MUST remain running (not aborted!)
        expect(blockingHandle.getStatus().state).toBe('running');

        gate.resolve();
        await blockingHandle.promise;
    });

    it('retains capsule in error state under auto_hide until all errored tasks succeed, and hides when runMode is off', () => {
        const fakeMes1 = new FakeMesBlock();
        const mountedCapsules = new Set<AgenticCapsuleElement>();

        (globalThis as { document?: unknown }).document = {
            querySelector: (sel: string) => {
                if (sel === '#chat .mes[mesid="1"]') {
                    return fakeMes1;
                }
                return null;
            },
            createElement: (tag: string) => {
                if (tag === 'agentic-capsule') {
                    const cap = new AgenticCapsuleElement();
                    const capAny = cap as unknown as Record<string, unknown>;
                    const attrs = new Map<string, string>();
                    capAny.setAttribute = (k: string, v: string) => attrs.set(k, v);
                    capAny.getAttribute = (k: string) => attrs.get(k) ?? null;
                    capAny.hasAttribute = (k: string) => attrs.has(k);
                    capAny.remove = () => {
                        fakeMes1.removeChild(capAny);
                        mountedCapsules.delete(cap);
                    };
                    mountedCapsules.add(cap);
                    return cap;
                }
                return {};
            },
        };

        const settings = createDefaultSettings({
            runMode: 'takeover',
            capsulePersistMode: 'auto_hide',
        });
        const trajectoryStore = new TrajectoryStore();
        const traceLogger = new TraceLogger();
        const barrierCoordinator = new BarrierCoordinator({ traceLogger });
        const uiServices = createMockUIServices();
        const appStore = new AppStore({
            initialSettings: settings,
            initialTraces: [],
            initialBackgroundTasks: [],
            services: uiServices,
        });

        const chatMessages = [
            { is_user: true, is_system: false, swipe_id: 0, mes: 'hi' },
            { is_user: false, is_system: false, swipe_id: 0, mes: 'reply' },
        ];

        const runRehydrate = () =>
            rehydrateMessageCapsulesForHost({
                getSettings: () => settings,
                trajectoryStore,
                barrierCoordinator,
                traceLogger,
                appStore,
                uiServices,
                isTakeoverActive: () => false,
                chatMessages,
            });

        // Two after_turn tasks fail on (1, 0)
        traceLogger.recordTrace(
            makeTrace({
                runId: 'err_a',
                phase: 'after_turn',
                triggerId: 'tr_a',
                triggerLabel: '变量结算',
                status: 'error',
                error: 'Timeout A',
                startedAt: 1000,
            }),
            true,
        );
        traceLogger.recordTrace(
            makeTrace({
                runId: 'err_b',
                phase: 'after_turn',
                triggerId: 'tr_b',
                triggerLabel: '记忆摘要',
                status: 'error',
                error: 'Rate limit B',
                startedAt: 1001,
            }),
            true,
        );
        appStore.setTraces(traceLogger.listTraces());

        runRehydrate();
        const capAfterErrors = fakeMes1.querySelector('agentic-capsule') as AgenticCapsuleElement | null;
        expect(capAfterErrors).not.toBeNull();
        expect(capAfterErrors?.getState().status).toBe('error');
        expect(capAfterErrors?.getState().failedTasks).toHaveLength(2);
        expect(typeof capAfterErrors?.getState().onRetryFailed).toBe('function');

        // Retry tr_a succeeds -> capsule MUST still remain visible in 'error' for tr_b!
        traceLogger.recordTrace(
            makeTrace({
                runId: 'ok_a',
                phase: 'after_turn',
                triggerId: 'tr_a',
                triggerLabel: '变量结算',
                status: 'completed',
                startedAt: 2000,
            }),
            true,
        );
        appStore.setTraces(traceLogger.listTraces());
        runRehydrate();
        const capAfterPartialRetry = fakeMes1.querySelector('agentic-capsule') as AgenticCapsuleElement | null;
        expect(capAfterPartialRetry).not.toBeNull();
        expect(capAfterPartialRetry?.getState().status).toBe('error');
        expect(capAfterPartialRetry?.getState().failedTasks?.map((f) => f.triggerId)).toEqual(['tr_b']);

        // Retry tr_b succeeds -> all errors resolved -> auto_hide removes capsule!
        traceLogger.recordTrace(
            makeTrace({
                runId: 'ok_b',
                phase: 'after_turn',
                triggerId: 'tr_b',
                triggerLabel: '记忆摘要',
                status: 'completed',
                startedAt: 3000,
            }),
            true,
        );
        appStore.setTraces(traceLogger.listTraces());
        runRehydrate();
        expect(fakeMes1.querySelector('agentic-capsule')).toBeNull();

        // Switch to 'keep' -> capsule mounts in 'done'; switch runMode to 'off' -> capsule removed!
        settings.capsulePersistMode = 'keep';
        runRehydrate();
        expect(fakeMes1.querySelector('agentic-capsule')).not.toBeNull();

        settings.runMode = 'off';
        runRehydrate();
        expect(fakeMes1.querySelector('agentic-capsule')).toBeNull();
    });

    it('forwards onWaitingBarriers and onStageChanged in interceptor across normal, resume, and retry takeover turns', async () => {
        stMocks.state.chat.push(
            { name: 'User', is_user: true, is_system: false, mes: 'hello', swipe_id: 0 },
            {
                name: 'Assistant',
                is_user: false,
                is_system: false,
                mes: 'partial',
                swipes: ['partial'],
                swipe_id: 0,
                swipe_info: [{}],
            },
        );

        const settings = createDefaultSettings({ runMode: 'takeover' });
        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'hello', swipeId: 0 },
                { id: 1, name: 'Assistant', isUser: false, mes: 'partial', swipeId: 0, swipes: ['partial'] },
            ],
        });
        const store = new ChatDataStore(bridge);
        const trajectoryStore = new TrajectoryStore();

        const capturedRunInputs: RunTurnInput[] = [];
        const capturedResumeInputs: ResumeTurnInput[] = [];
        const bypassTurnBarriers = vi.fn(() => true);

        const makeFakeTurnResult = (): RunTurnResult => ({
            target: { messageId: 1, swipeId: 0 },
            action: 'normal',
            content: 'final reply',
            deltaContent: 'final reply',
            reasoningContent: '',
            beforeTurnResults: [],
            afterTurnTasks: [],
            maintenanceTasks: [],
            mainRun: {
                runId: 'run_ok',
                target: { messageId: 1, swipeId: 0 },
                phase: 'main_turn',
                agentProfileId: 'main',
                content: 'final reply',
                reasoningContent: '',
                rounds: 1,
                toolSteps: [],
                usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
                trace: makeTrace({ status: 'completed' }),
            },
        });

        const fakeOrchestrator = {
            store,
            trajectoryStore,
            bypassTurnBarriers,
            runTurn: vi.fn(async (input: RunTurnInput) => {
                capturedRunInputs.push(input);
                input.onWaitingBarriers?.([
                    {
                        taskId: 'bg_1',
                        target: { messageId: 0, swipeId: 0 },
                        phase: 'after_turn',
                        barrier: 'turn',
                        agentProfileId: 'ag_bg',
                        label: '状态更新',
                        state: 'running',
                        startedAt: Date.now(),
                    },
                ]);
                input.onStageChanged?.({ stage: 'before_turn', stageDetail: '回忆检索' });
                input.onStageChanged?.({ stage: 'waiting_response' });
                input.onStageChanged?.({ stage: 'waiting_tool_response' });
                input.onWaitingBarriers?.([]);
                return makeFakeTurnResult();
            }),
            resumeTurn: vi.fn(async (input: ResumeTurnInput) => {
                capturedResumeInputs.push(input);
                input.onStageChanged?.({ stage: 'waiting_barrier', waitingTasks: [] });
                input.onStageChanged?.({ stage: 'thinking' });
                return makeFakeTurnResult();
            }),
            dispatchHostEvent: vi.fn(async () => []),
        } as unknown as PipelineOrchestrator;

        const handle = createAgenticInterceptor({
            bridge: bridge as unknown as STHostBridge,
            orchestrator: fakeOrchestrator,
            getSettings: () => settings,
            registerGlobal: false,
        });

        try {
            // 1. executeTakeoverTurn
            const abortFn = vi.fn();
            await handle.interceptor(stMocks.state.chat, 8192, abortFn, 'normal');
            expect(capturedRunInputs).toHaveLength(1);
            expect(typeof capturedRunInputs[0].onWaitingBarriers).toBe('function');
            expect(typeof capturedRunInputs[0].onStageChanged).toBe('function');

            // 2. resumeTakeoverTurn
            await handle.resumeTakeoverTurn({ messageId: 1, swipeId: 0 });
            expect(capturedResumeInputs).toHaveLength(1);
            expect(typeof capturedResumeInputs[0].onWaitingBarriers).toBe('function');
            expect(typeof capturedResumeInputs[0].onStageChanged).toBe('function');

            // 3. retryTakeoverTurn
            await handle.retryTakeoverTurn({ messageId: 1, swipeId: 0 });
            expect(capturedRunInputs).toHaveLength(2);
            expect(typeof capturedRunInputs[1].onWaitingBarriers).toBe('function');
            expect(typeof capturedRunInputs[1].onStageChanged).toBe('function');
        } finally {
            handle.dispose();
        }
    });

    it('preserves in-memory global assistant sessions across chat switch via syncAfterChatChanged while migrating legacy chat sessions', async () => {
        const memBridge = new MemoryHostBridge();
        const store = new ChatDataStore(memBridge);
        const vfs = new VirtualFileSystem({ bridge: memBridge, store });
        const traceLogger = new TraceLogger();
        const settings = createDefaultSettings();

        const globalAssistant = createGlobalAssistantRuntime({
            bridge: memBridge,
            transport: new ScriptedLLMTransport(),
            store,
            vfs,
            traceLogger,
            settings: () => settings,
            updateSettings: async (u) => u(settings),
            resolveConnection: () => settings.connections[settings.currentConnectionId],
        });

        await globalAssistant.load();
        const liveSession = globalAssistant.sessionStore.createSession({ title: '全局会话 A' });
        globalAssistant.sessionStore.appendMessage(liveSession.id, {
            id: 'msg_live_1',
            role: 'assistant',
            content: '已完成的最终回复',
            timestamp: Date.now(),
        });

        // Simulate switching to another chat that carries a legacy chat_metadata session
        const meta = memBridge.getMetadata();
        meta.agentic_assistant_sessions = [
            {
                id: 'legacy_sess_1',
                title: '旧版迁移会话',
                mode: 'chat',
                createdAt: 1000,
                updatedAt: 1000,
                messages: [
                    {
                        id: 'msg_legacy_1',
                        role: 'assistant',
                        content: '旧会话内容',
                        timestamp: 1000,
                    },
                ],
            },
        ];

        await globalAssistant.syncAfterChatChanged();

        const sessions = globalAssistant.runner.listSessions();
        expect(sessions.find((s) => s.id === liveSession.id)?.messages[0]?.content).toBe(
            '已完成的最终回复',
        );
        expect(sessions.find((s) => s.id === 'legacy_sess_1')?.title).toBe('旧版迁移会话');
    });

    it('regression #1: aborted after_turn tasks never flip capsule into error in takeover or companion mode', async () => {
        const fakeMes1 = new FakeMesBlock();
        const createdCapsules: AgenticCapsuleElement[] = [];
        (globalThis as { document?: unknown }).document = {
            body: { dataset: {} },
            querySelector: (sel: string) => {
                if (sel === '#chat .mes[mesid="1"]') {
                    return fakeMes1;
                }
                return null;
            },
            createElement: (tag: string) => {
                if (tag === 'agentic-capsule') {
                    const cap = new AgenticCapsuleElement();
                    const capAny = cap as unknown as Record<string, unknown>;
                    const attrs = new Map<string, string>();
                    capAny.setAttribute = (k: string, v: string) => attrs.set(k, v);
                    capAny.getAttribute = (k: string) => attrs.get(k) ?? null;
                    capAny.hasAttribute = (k: string) => attrs.has(k);
                    capAny.remove = () => fakeMes1.removeChild(capAny);
                    createdCapsules.push(cap);
                    return cap;
                }
                return {};
            },
        };

        // Case A: Companion mode — stopping an after_turn task rejects with AbortError -> capsule MUST NOT be 'error'
        stMocks.state.chat.push(
            { name: 'User', is_user: true, is_system: false, mes: 'hi', swipe_id: 0 },
            { name: 'Assistant', is_user: false, is_system: false, mes: 'ok', swipes: ['ok'], swipe_id: 0 },
        );
        const companionSettings = createDefaultSettings({
            runMode: 'companion',
            capsulePersistMode: 'auto_hide',
        });
        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'hi', swipeId: 0 },
                { id: 1, name: 'Assistant', isUser: false, mes: 'ok', swipeId: 0, swipes: ['ok'] },
            ],
        });
        (bridge as unknown as { setFileMacroResolver: ReturnType<typeof vi.fn> }).setFileMacroResolver =
            vi.fn();
        const store = new ChatDataStore(bridge);
        const vfs = new VirtualFileSystem({ bridge, store });
        const traceLogger = new TraceLogger();
        const barrierCoordinator = new BarrierCoordinator({ traceLogger });
        const appStore = new AppStore({
            initialSettings: companionSettings,
            initialTraces: [],
            initialBackgroundTasks: [],
            services: createMockUIServices(),
        });

        const companionGate = new DeferredGate<void>();
        const companionHandle = barrierCoordinator.dispatch(
            {
                target: { messageId: 1, swipeId: 0 },
                phase: 'after_turn',
                barrier: 'self',
                agentProfileId: 'ag_bg',
                label: '伴生后台任务',
            },
            async ({ signal }) => {
                await new Promise<void>((resolve, reject) => {
                    signal.addEventListener('abort', () => reject(createAbortError('Stopped from logs')), { once: true });
                    void companionGate.wait().then(resolve);
                });
            },
        );
        const fakeCompanionOrch = {
            store,
            vfs,
            traceLogger,
            barrierCoordinator,
            trajectoryStore: new TrajectoryStore(),
            rerunAfterTurn: vi.fn(async () => [companionHandle]),
        } as unknown as PipelineOrchestrator;

        const hooks = setupCompanionHooks({
            bridge: bridge as unknown as STHostBridge,
            orchestrator: fakeCompanionOrch,
            getSettings: () => companionSettings,
            getAppStore: () => appStore,
        });
        try {
            const renderedListeners = Array.from(
                stMocks.eventListeners.get(stMocks.event_types.CHARACTER_MESSAGE_RENDERED) ?? [],
            );
            expect(renderedListeners.length).toBeGreaterThan(0);
            await renderedListeners[0](1, 'normal');
            const companionCap = createdCapsules.at(-1);
            expect(companionCap?.getState().status).toBe('background-running');

            // User stops this single background task
            barrierCoordinator.cancelTask(companionHandle.taskId, 'Stopped from logs');
            appStore.setBackgroundTasks(barrierCoordinator.listTasks());
            await Promise.allSettled([companionHandle.promise]);
            await new Promise((r) => setTimeout(r, 10));

            expect(companionCap?.getState().status).not.toBe('error');
            expect(companionCap?.hidden).toBe(true);
        } finally {
            hooks.dispose();
        }

        // Case B: Takeover mode — aborted after_turn handle in finalizeTurnSession MUST NOT flip capsule into 'error'
        const takeoverSettings = createDefaultSettings({
            runMode: 'takeover',
            capsulePersistMode: 'auto_hide',
        });
        const takeoverAppStore = new AppStore({
            initialSettings: takeoverSettings,
            initialTraces: [],
            initialBackgroundTasks: [],
            services: createMockUIServices(),
        });
        const takeoverGate = new DeferredGate<void>();
        const takeoverBgHandle = barrierCoordinator.dispatch<TriggerExecutionResult>(
            {
                target: { messageId: 1, swipeId: 0 },
                phase: 'after_turn',
                barrier: 'self',
                agentProfileId: 'ag_bg',
                label: '接管后台任务',
            },
            async ({ signal }) => {
                await new Promise<void>((resolve, reject) => {
                    signal.addEventListener('abort', () => reject(createAbortError('Stopped from logs')), { once: true });
                    void takeoverGate.wait().then(resolve);
                });
                return {
                    unitId: 'u_bg',
                    phase: 'after_turn',
                    target: { messageId: 1, swipeId: 0 },
                    kind: 'agent',
                    triggerIds: ['tr_bg'],
                    agentProfileId: 'ag_bg',
                    output: '',
                };
            },
        );

        const fakeTakeoverOrch = {
            store,
            trajectoryStore: new TrajectoryStore(),
            bypassTurnBarriers: vi.fn(() => true),
            runTurn: vi.fn(async (): Promise<RunTurnResult> => ({
                target: { messageId: 1, swipeId: 0 },
                action: 'continue',
                content: 'done reply',
                deltaContent: 'done reply',
                reasoningContent: '',
                beforeTurnResults: [],
                afterTurnTasks: [takeoverBgHandle],
                maintenanceTasks: [],
                mainRun: {
                    runId: 'main_ok_1',
                    target: { messageId: 1, swipeId: 0 },
                    phase: 'main_turn',
                    agentProfileId: 'main',
                    content: 'done reply',
                    reasoningContent: '',
                    rounds: 1,
                    toolSteps: [],
                    usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
                    trace: makeTrace({ runId: 'main_ok_1', status: 'completed' }),
                },
            })),
            dispatchHostEvent: vi.fn(async () => []),
        } as unknown as PipelineOrchestrator;

        const interceptor = createAgenticInterceptor({
            bridge: bridge as unknown as STHostBridge,
            orchestrator: fakeTakeoverOrch,
            getSettings: () => takeoverSettings,
            getAppStore: () => takeoverAppStore,
            registerGlobal: false,
        });
        try {
            await interceptor.retryTakeoverTurn({ messageId: 1, swipeId: 0 });
            const cap = fakeMes1.querySelector('agentic-capsule') as AgenticCapsuleElement | null;
            expect(cap).not.toBeNull();
            expect(cap?.getState().status).toBe('background-running');

            barrierCoordinator.cancelTask(takeoverBgHandle.taskId, 'Stopped from logs');
            takeoverAppStore.setBackgroundTasks(barrierCoordinator.listTasks());
            await Promise.allSettled([takeoverBgHandle.promise]);
            await new Promise((r) => setTimeout(r, 10));

            expect(cap?.getState().status).not.toBe('error');
            expect(cap?.hidden).toBe(true);
        } finally {
            interceptor.dispose();
        }
    });

    it('regression #2: retrying a failed script trigger clears error capsule on success, and rehydrate keeps untraced errored background tasks', async () => {
        const fakeMes1 = new FakeMesBlock();
        (globalThis as { document?: unknown }).document = {
            querySelector: (sel: string) => (sel === '#chat .mes[mesid="1"]' ? fakeMes1 : null),
            createElement: (tag: string) => {
                if (tag === 'agentic-capsule') {
                    const cap = new AgenticCapsuleElement();
                    const capAny = cap as unknown as Record<string, unknown>;
                    const attrs = new Map<string, string>();
                    capAny.setAttribute = (k: string, v: string) => attrs.set(k, v);
                    capAny.getAttribute = (k: string) => attrs.get(k) ?? null;
                    capAny.hasAttribute = (k: string) => attrs.has(k);
                    capAny.remove = () => fakeMes1.removeChild(capAny);
                    return cap;
                }
                return {};
            },
        };

        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'hi', swipeId: 0 },
                { id: 1, name: 'Assistant', isUser: false, mes: 'reply', swipeId: 0, swipes: ['reply'] },
            ],
        });
        const settings = createDefaultSettings({
            runMode: 'takeover',
            capsulePersistMode: 'auto_hide',
        });
        const activePreset = settings.presets[settings.currentPresetId];
        activePreset.triggers = [
            {
                id: 'tr_script_retry',
                label: '脚本变量更新',
                source: 'preset',
                phase: 'after_turn',
                order: 1,
                barrier: 'self',
                agentProfileId: 'script',
                kind: 'script',
                condition: { type: 'always' },
                instructionTemplate: '',
                scriptCode: 'return "ok";',
                enabled: true,
            },
        ];

        let shouldFailScript = true;
        const fakeSandbox: ScriptSandbox = {
            compileCustomTools: vi.fn(async () => []),
            evaluateSchema: vi.fn(async () => ({}) as never),
            evaluateScript: vi.fn(async () => {
                if (shouldFailScript) {
                    throw new Error('Script transient error');
                }
                return 'recovered';
            }),
            dispose: vi.fn(() => true),
        };

        const store = new ChatDataStore(bridge);
        const vfs = new VirtualFileSystem({ bridge, store });
        const traceLogger = new TraceLogger();
        const barrierCoordinator = new BarrierCoordinator({ traceLogger });
        const trajectoryStore = new TrajectoryStore();
        const orchestrator = new PipelineOrchestrator({
            bridge,
            transport: new ScriptedLLMTransport(),
            settings: () => settings,
            store,
            vfs,
            trajectoryStore,
            traceLogger,
            barrierCoordinator,
            sandbox: fakeSandbox,
        });

        const uiServices = createMockUIServices();
        const appStore = new AppStore({
            initialSettings: settings,
            initialTraces: [],
            initialBackgroundTasks: [],
            services: uiServices,
        });
        const chatMessages = [
            { is_user: true, is_system: false, swipe_id: 0, mes: 'hi' },
            { is_user: false, is_system: false, swipe_id: 0, mes: 'reply' },
        ];
        const runRehydrate = () =>
            rehydrateMessageCapsulesForHost({
                getSettings: () => settings,
                trajectoryStore,
                barrierCoordinator,
                traceLogger,
                appStore,
                uiServices,
                isTakeoverActive: () => false,
                chatMessages,
            });

        // 1. First run fails -> records error trace -> capsule stays mounted in 'error'
        const h1 = await orchestrator.rerunAfterTurn({ messageId: 1, swipeId: 0 }, { force: true });
        await Promise.allSettled(h1.map((h) => h.promise));
        expect(
            deriveCapsuleTraceState(traceLogger.listTraces(), { messageId: 1, swipeId: 0 })
                .unresolvedErrorTraces,
        ).toHaveLength(1);
        appStore.setTraces(traceLogger.listTraces());
        appStore.setBackgroundTasks(barrierCoordinator.listTasks());
        runRehydrate();
        expect(
            (fakeMes1.querySelector('agentic-capsule') as AgenticCapsuleElement | null)?.getState()
                .status,
        ).toBe('error');

        // 2. Retry succeeds -> records superseding completed trace -> error resolved -> auto_hide removes capsule!
        shouldFailScript = false;
        const h2 = await orchestrator.rerunAfterTurn(
            { messageId: 1, swipeId: 0 },
            { triggerIds: ['tr_script_retry'], force: true },
        );
        await Promise.allSettled(h2.map((h) => h.promise));
        expect(
            deriveCapsuleTraceState(traceLogger.listTraces(), { messageId: 1, swipeId: 0 })
                .unresolvedErrorTraces,
        ).toHaveLength(0);
        appStore.setTraces(traceLogger.listTraces());
        appStore.setBackgroundTasks(barrierCoordinator.listTasks());
        runRehydrate();
        expect(fakeMes1.querySelector('agentic-capsule')).toBeNull();

        // 3. Untraced errored BackgroundTaskStatus is also preserved by rehydrateMessageCapsulesForHost
        const untracedErrHandle = barrierCoordinator.dispatch(
            {
                target: { messageId: 1, swipeId: 0 },
                phase: 'after_turn',
                barrier: 'self',
                agentProfileId: 'ag_untraced',
                label: '无日志后台任务',
            },
            async () => {
                throw new Error('Untraced task failed');
            },
        );
        await Promise.allSettled([untracedErrHandle.promise]);
        appStore.setBackgroundTasks(barrierCoordinator.listTasks());
        runRehydrate();
        const untracedCap = fakeMes1.querySelector('agentic-capsule') as AgenticCapsuleElement | null;
        expect(untracedCap).not.toBeNull();
        expect(untracedCap?.getState().status).toBe('error');
        expect(untracedCap?.getState().failedTasks?.some((f) => f.label === '无日志后台任务')).toBe(
            true,
        );
    });

    it('regression #3: recognizes delegate_agent_* as sub-agent tool and strips prefix in capsule and interceptor', async () => {
        expect(isSubAgentToolName('delegate_agent_researcher')).toBe(true);
        expect(isSubAgentToolName('DELEGATE_AGENT_lore_keeper')).toBe(true);
        expect(isSubAgentToolName('read_file')).toBe(false);
        expect(extractSubAgentDisplayLabel('delegate_agent_researcher')).toBe('researcher');
        expect(extractSubAgentDisplayLabel('call_agent')).toBe('call_agent');

        const fakeMes1 = new FakeMesBlock();
        (globalThis as { document?: unknown }).document = {
            body: { dataset: {} },
            querySelector: (sel: string) => (sel === '#chat .mes[mesid="1"]' ? fakeMes1 : null),
            createElement: (tag: string) => {
                if (tag === 'agentic-capsule') {
                    const cap = new AgenticCapsuleElement();
                    const capAny = cap as unknown as Record<string, unknown>;
                    const attrs = new Map<string, string>();
                    capAny.setAttribute = (k: string, v: string) => attrs.set(k, v);
                    capAny.getAttribute = (k: string) => attrs.get(k) ?? null;
                    capAny.hasAttribute = (k: string) => attrs.has(k);
                    capAny.remove = () => fakeMes1.removeChild(capAny);
                    return cap;
                }
                return {};
            },
        };

        stMocks.state.chat.push(
            { name: 'User', is_user: true, is_system: false, mes: 'hi', swipe_id: 0 },
            { name: 'Assistant', is_user: false, is_system: false, mes: '', swipes: [''], swipe_id: 0 },
        );
        const settings = createDefaultSettings({ runMode: 'takeover' });
        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'hi', swipeId: 0 },
                { id: 1, name: 'Assistant', isUser: false, mes: '', swipeId: 0, swipes: [''] },
            ],
        });
        let capturedCapsuleState: ReturnType<AgenticCapsuleElement['getState']> | undefined;
        const fakeOrch = {
            store: new ChatDataStore(bridge),
            trajectoryStore: new TrajectoryStore(),
            bypassTurnBarriers: vi.fn(() => true),
            runTurn: vi.fn(async (input: RunTurnInput): Promise<RunTurnResult> => {
                input.onStageChanged?.({ stage: 'waiting_subagent', stageDetail: 'researcher' });
                input.onToolStart?.({
                    stepIndex: 0,
                    toolCallId: 'tc_del_1',
                    toolName: 'delegate_agent_researcher',
                    args: '{}',
                    ok: true,
                    status: 'running',
                    startedAt: Date.now(),
                    durationMs: 0,
                    result: '',
                });
                const cap = fakeMes1.querySelector('agentic-capsule') as AgenticCapsuleElement | null;
                capturedCapsuleState = cap?.getState();
                return {
                    target: { messageId: 1, swipeId: 0 },
                    action: 'continue',
                    content: 'ok',
                    deltaContent: 'ok',
                    reasoningContent: '',
                    beforeTurnResults: [],
                    afterTurnTasks: [],
                    maintenanceTasks: [],
                    mainRun: {
                        runId: 'run_del_1',
                        target: { messageId: 1, swipeId: 0 },
                        phase: 'main_turn',
                        agentProfileId: 'main',
                        content: 'ok',
                        reasoningContent: '',
                        rounds: 1,
                        toolSteps: [],
                        usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1, totalTokens: 2 },
                        trace: makeTrace({ runId: 'run_del_1', status: 'completed' }),
                    },
                };
            }),
            dispatchHostEvent: vi.fn(async () => []),
        } as unknown as PipelineOrchestrator;

        const interceptor = createAgenticInterceptor({
            bridge: bridge as unknown as STHostBridge,
            orchestrator: fakeOrch,
            getSettings: () => settings,
            registerGlobal: false,
        });
        try {
            await interceptor.retryTakeoverTurn({ messageId: 1, swipeId: 0 });
            expect(capturedCapsuleState?.stage).toBe('waiting_subagent');
            expect(capturedCapsuleState?.stageDetail).toBe('researcher');
            expect(capturedCapsuleState?.currentStep).toBe('等待子任务完成 · researcher');
        } finally {
            interceptor.dispose();
        }
    });

    it('mounts indicator capsule under auto_hide when manual triggers run on user or assistant floors and preserves live takeover status', async () => {
        const fakeMes0 = new FakeMesBlock();
        const fakeMes1 = new FakeMesBlock();
        (globalThis as { document?: unknown }).document = {
            querySelector: (sel: string) => {
                if (sel === '#chat .mes[mesid="0"]') return fakeMes0;
                if (sel === '#chat .mes[mesid="1"]') return fakeMes1;
                return null;
            },
            createElement: (tag: string) => {
                if (tag === 'agentic-capsule') {
                    const cap = new AgenticCapsuleElement();
                    const capAny = cap as unknown as Record<string, unknown>;
                    const attrs = new Map<string, string>();
                    capAny.setAttribute = (k: string, v: string) => attrs.set(k, v);
                    capAny.getAttribute = (k: string) => attrs.get(k) ?? null;
                    capAny.hasAttribute = (k: string) => attrs.has(k);
                    capAny.remove = () => {
                        fakeMes0.removeChild(capAny);
                        fakeMes1.removeChild(capAny);
                    };
                    return cap;
                }
                return {};
            },
        };

        const settings = createDefaultSettings({
            runMode: 'takeover',
            capsulePersistMode: 'auto_hide',
        });
        const traceLogger = new TraceLogger();
        const barrierCoordinator = new BarrierCoordinator({ traceLogger });
        const trajectoryStore = new TrajectoryStore();
        const uiServices = createMockUIServices();
        const appStore = new AppStore({
            initialSettings: settings,
            initialTraces: [],
            initialBackgroundTasks: [],
            services: uiServices,
        });
        const chatMessages = [
            { is_user: true, is_system: false, swipe_id: 0, mes: 'user prompt' },
            { is_user: false, is_system: false, swipe_id: 0, mes: 'assistant reply' },
        ];
        let takeoverActive = false;
        const runRehydrate = (msgId?: number) =>
            rehydrateMessageCapsulesForHost(
                {
                    getSettings: () => settings,
                    trajectoryStore,
                    barrierCoordinator,
                    traceLogger,
                    appStore,
                    uiServices,
                    isTakeoverActive: () => takeoverActive,
                    chatMessages,
                },
                msgId,
            );

        // 1. Running manual trigger trace (even on user floor #0 or assistant floor #1) mounts capsule in 'background-running'
        traceLogger.recordTrace(
            makeTrace({
                runId: 'run_manual_user_floor',
                target: { messageId: 0, swipeId: 0 },
                phase: 'after_turn',
                triggerId: 'tr_manual',
                triggerLabel: '手动变量维护',
                status: 'running',
            }),
        );
        appStore.setTraces(traceLogger.listTraces());
        runRehydrate(0);
        const userCap = fakeMes0.querySelector('agentic-capsule') as AgenticCapsuleElement | null;
        expect(userCap).not.toBeNull();
        expect(userCap?.getState().status).toBe('background-running');
        expect(userCap?.getState().stageLabel).toContain('手动变量维护');

        // 2. Completing that manual trigger removes the user-floor capsule cleanly
        traceLogger.recordTrace(
            makeTrace({
                runId: 'run_manual_user_floor',
                target: { messageId: 0, swipeId: 0 },
                phase: 'after_turn',
                triggerId: 'tr_manual',
                triggerLabel: '手动变量维护',
                status: 'completed',
                endedAt: Date.now(),
            }),
        );
        appStore.setTraces(traceLogger.listTraces());
        runRehydrate(0);
        expect(fakeMes0.querySelector('agentic-capsule')).toBeNull();

        // 3. Active takeover capsule on floor #1 ('retrieving'/'streaming') is NOT clobbered to 'background-running' when main_turn starts
        const liveTakeoverCap = new AgenticCapsuleElement();
        liveTakeoverCap.setState({
            messageId: 1,
            swipeId: 0,
            status: 'retrieving',
            stage: 'waiting_response',
            round: 1,
            currentStep: '等待首轮响应',
        });
        fakeMes1.appendChild(liveTakeoverCap as unknown as Record<string, unknown>);
        takeoverActive = true;
        traceLogger.recordTrace(
            makeTrace({
                runId: 'run_takeover_1',
                target: { messageId: 1, swipeId: 0 },
                phase: 'main_turn',
                status: 'running',
            }),
        );
        appStore.setTraces(traceLogger.listTraces());
        runRehydrate(1);
        expect(liveTakeoverCap.getState().status).toBe('retrieving');
        expect(liveTakeoverCap.getState().stage).toBe('waiting_response');
        appStore.dispose();
    });
});
