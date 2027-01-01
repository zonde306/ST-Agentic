import { AgentRunner } from '@/core/agents';
import {
    type AssistantRunner,
    createGlobalAssistantRuntime,
} from '@/core/assistant';
import { PROMPT_TRANSFORM_EVENTS, type ToolEventPayload, type ToolSideGenApi } from '@/core/bridge';
import {
    buildPresetFromPromptsImport,
    createDefaultSettings,
    DEFAULT_FILE_MAP_SIZE_LIMIT,
    exportPreset,
    importConnections,
    isPlainRecord,
    importPreset,
    importSettings,
    normalizeSettings,
    resolveActivePreset,
    validateConnectionsImport,
    validatePresetFileName,
    validatePresetImport,
    validatePromptsImport,
    validateSettingsImport,
} from '@/core/config';
import {
    normalizePresetVariableOverrides,
    resolvePresetVariableValues,
} from '@/core/preset-variables';
import {
    ContextAssembler,
    TrajectoryStore,
    TransientToolSpillStore,
    WatermarkCompactor,
} from '@/core/context';
import {
    type AgenticDocsPublicApi,
    defaultDocsRegistry,
    type ExternalDocItem,
    type ExternalDocRegistration,
} from '@/core/docs';
import { FetchLLMTransport, LLMTransportError } from '@/core/llm';
import { HostErrorLog, TraceLogger, describeHostError, type HostErrorInput } from '@/core/logger';
import {
    buildLoreVfsPath,
    LoreReadEvaluator,
    LoreTimedEffectTracker,
    TailRadar,
    WIClassifier,
} from '@/core/lore';
import {
    importSillyTavernOpenAIPreset,
    isLegacyCustomGenerationData,
    isSillyTavernOpenAIPreset,
    migrateFromCustomGeneration,
} from '@/core/migration';
import { RegexPipeline } from '@/core/regex';
import { SideGenService } from '@/core/sidegen';
import {
    CHAT_VARIABLES_DOC_KEY,
    ChatDataStore,
    DATA_NAMESPACES,
    DataCompactor,
    GLOBAL_VARIABLES_DOC_KEY,
    invalidateHeadIndex,
    VARIABLES_DOC_KEY,
    worldInfoKey,
} from '@/core/store';
import {
    BUILTIN_TOOL_NAMES,
    compileCustomToolConfig,
    compileLoreToolEntry,
    compileSlashBridgeTool,
    createBuiltinToolRegistry,
    createToolExecutionContext,
    isAbortError,
    registerCustomTools,
    type ToolRegistry,
} from '@/core/tools';
import {
    BarrierCoordinator,
    DecoratorCompiler,
    PipelineOrchestrator,
} from '@/core/triggers';
import type {
    AgentProfile,
    AgentRunTrace,
    ApiConnection,
    ClassifiedLoreEntry,
    CompactionReport,
    CustomToolConfig,
    DataNamespace,
    MessageTarget,
    MigrationReport,
    Preset,
    RawLoreEntry,
    Settings,
    TriggerEventType,
    WICategory,
} from '@/core/types';
import { isTrajectorySession } from '@/core/types';
import { canonicalClone, canonicalStringify, initXxHash, normalizeVfsPath } from '@/core/utils';
import {
    GLOBAL_VFS_EXTENSION_KEY,
    OUTPUT_FILE_PATH,
    VirtualFileSystem,
    escapeAt,
    getWorldInfoBaseBody,
    isChatBaseWorkspacePath,
    isInstructionDocPath,
    isInstructionIndexPath,
    isSameAsWorldInfoBaseContent,
    matchesRenderedWorldInfoBase,
    stripFrontmatter,
    unescapeAt,
} from '@/core/vfs';
import type { AgenticAssistantPublicApi, AgenticPublicApi } from '@/globals';
import { type CompanionHooksHandle, setupCompanionHooks } from '@/host/companion-hooks';
import { setupPresetVariableRuntime } from '@/host/preset-variable-runtime';
import {
    createHostPromptInjectionSession,
    evaluateOptionalEjs,
    getEjsTemplateFeatures,
    registerBuiltinEjsPromptTransformHook,
} from '@/host/ejs-adapter';
import {
    embedFilesToCard,
    embedPresetToCard,
    getEmbeddedCardStatus,
    importEmbeddedFromCard,
    setupEmbedCard,
} from '@/host/embed-card';
import {
    type AgenticInterceptorHandle,
    createAgenticInterceptor,
    type STGenerateInterceptor,
} from '@/host/interceptor';
import { bindPromptTemplateErrorEvents } from '@/host/prompt-template-error-bridge';
import { registerSideGenSlashCommands } from '@/host/sidegen-slash';
import { executeStSlashCommand } from '@/host/slash-bridge';
import {
    DEFAULT_EXTENSION_SETTINGS_KEY,
    STHostBridge,
} from '@/host/st-bridge';
import { IframeJsSandbox, SandboxLifecycleManager } from '@/sandbox';
import { registerAssistantView } from '@/ui/assistant';
import {
    type AgenticCapsuleElement,
    type CapsuleFailedTaskSummary,
    deriveCapsuleTraceState,
    deriveUnresolvedErroredBackgroundTasks,
    getTraceTaskIdentityKeys,
    mountExtensionsMenuItems,
    mountExtensionsSettingsCard,
    placeAgenticCapsule,
    registerAgenticCapsuleElement,
    resolveTraceTaskLabel,
} from '@/ui/capsule';
import { resolveAgenticLocale, setLocale, t } from '@/ui/i18n';
import { registerSessionViews } from '@/ui/session';
import { mountAgenticAppShell } from '@/ui/shell';
import { registerSideGenView } from '@/ui/sidegen';
import {
    AppStore,
    type AgenticUIServices,
    type AgentWatermarkStatus,
    type AssistantRuntimeBridge,
    type ClearPromptCachesResult,
    type ConnectionModelsResult,
    type ConnectionTestResult,
    type EmbeddedCardStatus,
    type FileOverrideItem,
    type ImportPresetResult,
    type StorageOverview,
    type ToolTestResult,
    setDefaultAppStore,
} from '@/ui/store';
import { registerStudioViews } from '@/ui/studio';
import { chat, saveMetadata, saveSettingsDebounced } from '@st/script.js';
import { event_types, eventSource } from '@st/scripts/events.js';
import { extension_settings } from '@st/scripts/extensions.js';
import * as stI18n from '@st/scripts/i18n.js';

const AGENTIC_VERSION = '0.1.0';
const LEGACY_EXTENSION_SETTINGS_KEY = 'CustomGeneration';
const BUILTIN_TOOL_NAME_SET = new Set<string>(BUILTIN_TOOL_NAMES);

let resolveBootReady: (() => void) | null = null;
const bootReadyPromise = new Promise<void>((resolve) => {
    resolveBootReady = resolve;
});
let bootFailed = false;
let activeRealInterceptor: STGenerateInterceptor | null = null;

/**
 * Register a safe early interceptor placeholder until async initialization completes,
 * matching `manifest.json` `generate_interceptor: "Agentic_interceptor"`.
 */
function ensureEarlyInterceptorPlaceholder(): void {
    const holder = globalThis as { Agentic_interceptor?: STGenerateInterceptor };
    if (typeof holder.Agentic_interceptor === 'function') {
        return;
    }

    const earlyPlaceholder: STGenerateInterceptor = async (
        chatMessages: Parameters<STGenerateInterceptor>[0],
        contextSize: Parameters<STGenerateInterceptor>[1],
        abort: Parameters<STGenerateInterceptor>[2],
        type: Parameters<STGenerateInterceptor>[3],
    ) => {
        if (!activeRealInterceptor && !bootFailed) {
            await bootReadyPromise;
        }
        if (activeRealInterceptor) {
            await activeRealInterceptor(chatMessages, contextSize, abort, type);
        }
    };
    holder.Agentic_interceptor = earlyPlaceholder;
}

ensureEarlyInterceptorPlaceholder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasStoredAgenticSettings(raw: unknown): raw is Record<string, unknown> {
    if (!isPlainObject(raw)) {
        return false;
    }
    return (
        'presets' in raw
        || 'connections' in raw
        || 'currentPresetId' in raw
        || 'currentConnectionId' in raw
        || 'runMode' in raw
    );
}

function ensureAgenticBucket(): Record<string, unknown> {
    const root = extension_settings as Record<string, unknown>;
    if (!isPlainObject(root[DEFAULT_EXTENSION_SETTINGS_KEY])) {
        root[DEFAULT_EXTENSION_SETTINGS_KEY] = {};
    }
    return root[DEFAULT_EXTENSION_SETTINGS_KEY] as Record<string, unknown>;
}

function persistAgenticSettings(next: Settings, persistDebounced = true): Settings {
    const normalized = normalizeSettings(next);
    const bucket = ensureAgenticBucket();
    // Merge normalized settings fields while preserving auxiliary extension data keys (e.g. global VFS files).
    Object.assign(bucket, canonicalClone(normalized));
    if (!normalized.presetVariableValues || Object.keys(normalized.presetVariableValues).length === 0) {
        delete (bucket as Record<string, unknown>).presetVariableValues;
    }
    if (persistDebounced) {
        saveSettingsDebounced();
    }
    return normalized;
}

function loadOrMigrateSettings(): {
    settings: Settings;
    migrationReport?: MigrationReport;
} {
    const root = extension_settings as Record<string, unknown>;
    const existingAgentic = root[DEFAULT_EXTENSION_SETTINGS_KEY];

    if (hasStoredAgenticSettings(existingAgentic)) {
        return {
            settings: normalizeSettings(existingAgentic),
        };
    }

    // Strictly read-only detection of legacy CustomGeneration config on first boot.
    const rawLegacy = root[LEGACY_EXTENSION_SETTINGS_KEY];
    if (rawLegacy && isLegacyCustomGenerationData(rawLegacy)) {
        const migrated = migrateFromCustomGeneration(rawLegacy);
        const persisted = persistAgenticSettings(migrated.settings, true);
        return {
            settings: persisted,
            migrationReport: migrated.report,
        };
    }

    return {
        settings: persistAgenticSettings(createDefaultSettings(), true),
    };
}

function resolveValidTarget(candidate?: MessageTarget | null): MessageTarget {
    if (
        candidate
        && Number.isInteger(candidate.messageId)
        && candidate.messageId >= 0
        && Number.isInteger(candidate.swipeId)
        && candidate.swipeId >= 0
    ) {
        return { messageId: candidate.messageId, swipeId: candidate.swipeId };
    }
    if (!Array.isArray(chat) || chat.length === 0) {
        return { messageId: 0, swipeId: 0 };
    }
    const lastIndex = chat.length - 1;
    const lastMessage = chat[lastIndex] as { swipe_id?: unknown } | undefined;
    const swipeId =
        typeof lastMessage?.swipe_id === 'number'
        && Number.isInteger(lastMessage.swipe_id)
        && lastMessage.swipe_id >= 0
            ? lastMessage.swipe_id
            : 0;
    return { messageId: lastIndex, swipeId };
}

function detectHostLocaleRaw(): string | null {
    try {
        const getCurrentLocale = (stI18n as { getCurrentLocale?: unknown }).getCurrentLocale;
        if (typeof getCurrentLocale === 'function') {
            const raw = (getCurrentLocale as () => unknown)();
            if (typeof raw === 'string' && raw.trim()) {
                return raw;
            }
        }
    } catch {
        // Ignore ST i18n lookup errors during early boot or isolated tests.
    }
    try {
        if (typeof document !== 'undefined' && document.documentElement?.lang?.trim()) {
            return document.documentElement.lang;
        }
    } catch {
        // Ignore DOM access errors.
    }
    try {
        if (typeof localStorage !== 'undefined') {
            const stored = localStorage.getItem('language');
            if (stored && stored.trim()) {
                return stored;
            }
        }
    } catch {
        // Ignore storage errors in restricted contexts.
    }
    return null;
}

function formatLayerLabel(messageId: number, swipeId: number, isBase = false): string {
    if (isBase || messageId < 0) {
        return t('Base 层 (全局默认)');
    }
    return `L${messageId}#${swipeId}`;
}

function readNestedValue(obj: Record<string, unknown>, path: string): unknown {
    const segments = path
        .split('.')
        .map((segment) => segment.trim())
        .filter(Boolean);
    let cursor: unknown = obj;
    for (const seg of segments) {
        if (!isPlainObject(cursor) || !(seg in cursor)) {
            return undefined;
        }
        cursor = cursor[seg];
    }
    return cursor;
}

function parseJsonObjectSafe(rawText: string): Record<string, unknown> {
    if (!rawText.trim()) {
        return {};
    }
    try {
        const parsed: unknown = JSON.parse(rawText);
        return isPlainObject(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function hydrateTrajectoryStore(targetStore: TrajectoryStore, sourceStore: TrajectoryStore): void {
    targetStore.replaceFrom(sourceStore);
}

function createEjsVfsHelpers(
    getVfs: () => VirtualFileSystem | undefined,
    getStore: () => ChatDataStore | undefined,
    getTarget: () => MessageTarget,
): Record<string, unknown> {
    const readVarsObject = async (): Promise<Record<string, unknown>> => {
        const store = getStore();
        const vfs = getVfs();
        const target = getTarget();
        if (vfs) {
            try {
                const raw = await vfs.readFile('/state/variables.json', { target });
                return parseJsonObjectSafe(raw);
            } catch {
                // Fall back to ChatDataStore lookup below.
            }
        }
        const entry = store?.get(DATA_NAMESPACES.VARIABLES, VARIABLES_DOC_KEY, {
            target,
            includeStaged: true,
        });
        return parseJsonObjectSafe(entry?.content ?? '');
    };

    const readVfsFile = async (path: string): Promise<string> => {
        const vfs = getVfs();
        if (!vfs || !path.trim()) {
            return '';
        }
        try {
            return await vfs.readFile(path, { target: getTarget() });
        } catch {
            return '';
        }
    };

    const fileExists = async (path: string): Promise<boolean> => {
        const vfs = getVfs();
        if (!vfs || !path.trim()) {
            return false;
        }
        try {
            return await vfs.exists(path, { target: getTarget() });
        } catch {
            return false;
        }
    };

    const listFiles = async (dirPath = '/'): Promise<string[]> => {
        const vfs = getVfs();
        if (!vfs) {
            return [];
        }
        try {
            const entries = await vfs.listDir(dirPath, { target: getTarget() });
            return entries.map((entry) => entry.path);
        } catch {
            return [];
        }
    };

    return {
        readFile: readVfsFile,
        fileExists,
        listFiles,
        getVars: readVarsObject,
        getVar: async (keyPath?: string, fallback?: unknown): Promise<unknown> => {
            const vars = await readVarsObject();
            if (!keyPath || !keyPath.trim()) {
                return vars;
            }
            const value = readNestedValue(vars, keyPath);
            return value !== undefined ? value : fallback;
        },
        vfs: {
            read: readVfsFile,
            exists: fileExists,
            list: listFiles,
        },
        vars: {
            all: readVarsObject,
            get: async (keyPath: string, fallback?: unknown): Promise<unknown> => {
                const vars = await readVarsObject();
                const value = readNestedValue(vars, keyPath);
                return value !== undefined ? value : fallback;
            },
        },
    };
}

export interface RuntimeServicesDeps {
    bridge: STHostBridge;
    store: ChatDataStore;
    dataCompactor: DataCompactor;
    vfs: VirtualFileSystem;
    sideGen: ToolSideGenApi;
    abortSideGen?: (
        target?: { runId?: string; sessionId?: string },
        reason?: string,
    ) => boolean | void;
    assistantRunner?: AssistantRunner;
    assistantRuntime?: AssistantRuntimeBridge;
    traceLogger: TraceLogger;
    sandbox: IframeJsSandbox;
    toolRegistry: ToolRegistry;
    trajectoryStore: TrajectoryStore;
    contextAssembler?: ContextAssembler;
    sideGenService?: SideGenService;
    watermarkCompactor: WatermarkCompactor;
    regexPipeline?: RegexPipeline;
    transport: FetchLLMTransport;
    barrierCoordinator: BarrierCoordinator;
    orchestrator: PipelineOrchestrator;
    classifier: WIClassifier;
    getSettings: () => Settings;
    setSettings: (next: Settings, persistDebounced?: boolean) => Settings;
    syncTools: () => Promise<void>;
    getAppStore: () => AppStore | undefined;
    getInterceptorHandle: () => AgenticInterceptorHandle | undefined;
    isSuppressingSave: () => boolean;
    onRehydrateCapsules?: (messageId?: number) => void;
}

export function emitOffMainlineGenerationError(
    bridge: Pick<STHostBridge, 'emitHostEvent'>,
    params: {
        target: MessageTarget;
        offMainlineKind: 'assistant' | 'sidegen_once' | 'sidegen_session';
        sessionId?: string;
        agentId: string;
        error: unknown;
    },
): void {
    if (isAbortError(params.error)) {
        return;
    }
    const cause =
        params.error instanceof Error
            ? (params.error as { cause?: unknown }).cause
            : undefined;
    const primary =
        params.error instanceof LLMTransportError
            ? params.error
            : cause instanceof LLMTransportError
                ? cause
                : params.error;
    const rec =
        primary && typeof primary === 'object'
            ? (primary as { code?: unknown; status?: unknown; statusCode?: unknown })
            : undefined;
    const errorCode =
        typeof rec?.code === 'string' && rec.code.trim() ? rec.code.trim() : undefined;
    const rawStatus =
        typeof rec?.status === 'number'
            ? rec.status
            : typeof rec?.statusCode === 'number'
                ? rec.statusCode
                : undefined;
    const statusCode =
        rawStatus !== undefined && Number.isFinite(rawStatus) ? Math.trunc(rawStatus) : undefined;
    const message =
        params.error instanceof Error ? params.error.message : String(params.error);

    const payload: ToolEventPayload = {
        type: 'generation_error',
        timestamp: Date.now(),
        target: { ...params.target },
        messageId: params.target.messageId,
        swipeId: params.target.swipeId,
        phase: 'maintenance',
        agentId: params.agentId,
        error: message,
        ...(errorCode ? { errorCode } : {}),
        ...(statusCode !== undefined ? { statusCode } : {}),
        data: {
            offMainlineKind: params.offMainlineKind,
            ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        },
    };
    bridge.emitHostEvent?.('agentic_generation_error', payload);
}

export function createLiveUiServices(deps: RuntimeServicesDeps): AgenticUIServices {
    const {
        bridge,
        store,
        dataCompactor,
        vfs,
        sideGen,
        abortSideGen,
        assistantRunner,
        assistantRuntime,
        traceLogger,
        sandbox,
        toolRegistry,
        trajectoryStore,
        contextAssembler,
        sideGenService,
        watermarkCompactor,
        regexPipeline,
        transport,
        barrierCoordinator,
        orchestrator,
        classifier,
        getSettings,
        setSettings,
        syncTools,
        getAppStore,
        getInterceptorHandle,
        isSuppressingSave,
    } = deps;

    const resolveTarget = (target?: MessageTarget): MessageTarget =>
        resolveValidTarget(target ?? getAppStore()?.getSnapshot().activeTarget);

    const hasSummaryTriggersInContext = (
        preset: Preset,
        loreEntries: readonly RawLoreEntry[],
    ): boolean => {
        const compiled = orchestrator.decoratorCompiler.compile(loreEntries, { preset });
        const triggers = [...preset.triggers, ...compiled.triggers];
        return triggers.some(
            (trigger) =>
                trigger.enabled
                && /summary|outline|记忆|摘要|大纲/i.test(
                    `${trigger.label} ${trigger.id} ${trigger.targetPath ?? ''}`,
                ),
        );
    };

    const buildWatermarkStatusForAgent = (
        agent: AgentProfile,
        summaryMode: 'bridge' | 'fallback',
    ): AgentWatermarkStatus => ({
        agentId: agent.id,
        agentName: agent.name,
        currentTokens: watermarkCompactor.estimateCurrentTokens(trajectoryStore, {
            agentId: agent.id,
        }),
        lowWatermark: agent.watermark?.low ?? 24_000,
        highWatermark: agent.watermark?.high ?? 48_000,
        archivedChunks: trajectoryStore.getArchivedUpToChunk(agent.id),
        summaryMode,
    });

    const isWorldInfoRenderedOnlyOverride = async (
        candidateContent: string,
        rawEntry: RawLoreEntry,
        evalTarget: MessageTarget,
    ): Promise<boolean> => {
        const baseBody = getWorldInfoBaseBody(rawEntry);
        if (!baseBody.includes('{{') && !baseBody.includes('<%')) {
            return false;
        }
        const candidateBody = unescapeAt(candidateContent);
        if (baseBody.includes('{{')) {
            try {
                const macroOnly = bridge.substituteMacros(baseBody);
                if (matchesRenderedWorldInfoBase(candidateBody, macroOnly, baseBody)) {
                    return true;
                }
            } catch {
                // Ignore macro evaluation errors while inspecting WI overrides.
            }
        }
        try {
            const context = {
                world: rawEntry.world,
                uid: rawEntry.uid,
                path: buildLoreVfsPath(rawEntry),
                comment: rawEntry.comment ?? '',
                target: evalTarget,
                rawContent: baseBody,
                overriddenContent: undefined,
                editable: false,
                writable: false,
                dryRun: true,
            };
            const evaluated = await orchestrator.loreReadEvaluator.evaluateFromContext(context);
            if (matchesRenderedWorldInfoBase(candidateBody, evaluated.text, baseBody)) {
                return true;
            }
            const evaluatedNoRegex = await orchestrator.loreReadEvaluator.evaluateFromContext(context, {
                applyLoreReadRegex: (text) => text,
            });
            if (matchesRenderedWorldInfoBase(candidateBody, evaluatedNoRegex.text, baseBody)) {
                return true;
            }
        } catch {
            // Ignore EJS evaluation errors while inspecting WI overrides.
        }
        return false;
    };

    const listFilesAndOverrides = async (targetInput?: MessageTarget): Promise<FileOverrideItem[]> => {
        const target = resolveTarget(targetInput);
        const settings = getSettings();
        const activePreset = resolveActivePreset(settings);
        const items: FileOverrideItem[] = [];

        // 1. Native 3-scope Variables (/state/variables.json, /chat/variables.json, /global/variables.json)
        let varsContent = '{}';
        try {
            varsContent = await vfs.readFile('/state/variables.json', { target });
        } catch {
            const fallbackVars = store.getLegacyMetadataVariables();
            varsContent = fallbackVars ? JSON.stringify(fallbackVars, null, 2) : '{}';
        }
        const varsEntry = store.get(DATA_NAMESPACES.VARIABLES, VARIABLES_DOC_KEY, {
            target,
            includeStaged: true,
        });
        const varsRows = store.lookup(DATA_NAMESPACES.VARIABLES, {
            target,
            includeStaged: true,
        });
        const varsRow = varsRows.find((row) => row.key === VARIABLES_DOC_KEY);
        const legacyVars = store.getLegacyMetadataVariables();
        const baseVarsContent = legacyVars ? JSON.stringify(legacyVars, null, 2) : '{}';

        items.push({
            id: `variables:${VARIABLES_DOC_KEY}`,
            category: 'variables',
            storageScope: 'chat_branch',
            namespace: DATA_NAMESPACES.VARIABLES,
            path: '/state/variables.json',
            key: VARIABLES_DOC_KEY,
            target:
                varsRow && varsRow.messageId >= 0
                    ? { messageId: varsRow.messageId, swipeId: varsRow.swipeId }
                    : target,
            layerLabel:
                varsRow && varsRow.messageId >= 0
                    ? formatLayerLabel(varsRow.messageId, varsRow.swipeId, false)
                    : t('初始变量 ([InitVar] / chat)'),
            source: varsEntry?.source ?? 'initvar',
            content: varsContent,
            baseContent: baseVarsContent,
            overridden: Boolean(varsRow && varsRow.messageId >= 0),
            writable: true,
        });

        const chatVars = bridge.readChatVariables();
        const chatVarsContent = await vfs
            .readFile('/chat/variables.json', { target })
            .catch(() => JSON.stringify(chatVars, null, 2));
        items.push({
            id: `variables:${CHAT_VARIABLES_DOC_KEY}`,
            category: 'variables',
            storageScope: 'chat_base',
            namespace: DATA_NAMESPACES.VARIABLES,
            path: '/chat/variables.json',
            key: CHAT_VARIABLES_DOC_KEY,
            target,
            layerLabel: t('聊天变量 (ST chat_metadata.variables)'),
            source: 'st-chat',
            content: chatVarsContent,
            baseContent: '{}',
            overridden: Object.keys(chatVars).length > 0,
            writable: true,
        });

        const globalVars = bridge.readGlobalVariables();
        const globalVarsContent = await vfs
            .readFile('/global/variables.json', { target })
            .catch(() => JSON.stringify(globalVars, null, 2));
        items.push({
            id: `variables:${GLOBAL_VARIABLES_DOC_KEY}`,
            category: 'variables',
            storageScope: 'global',
            namespace: DATA_NAMESPACES.VARIABLES,
            path: '/global/variables.json',
            key: GLOBAL_VARIABLES_DOC_KEY,
            target,
            layerLabel: t('全局变量 (ST extension_settings.variables.global)'),
            source: 'st-global',
            content: globalVarsContent,
            baseContent: '{}',
            overridden: Object.keys(globalVars).length > 0,
            writable: true,
        });

        // 2. Workspace files (chat DataStore `files`), Preset files (`/preset/*`), and Global files (`/global/*`)
        const fileRows = store.lookup(DATA_NAMESPACES.FILES, {
            target,
            includeStaged: true,
        });
        for (const row of fileRows) {
            const cleanKey = row.key.replace(/^\/+/, '');
            if (cleanKey === 'output.md') {
                continue;
            }
            const fullPath = `/${cleanKey}`;
            const isSpec = isInstructionIndexPath(fullPath) || isInstructionDocPath(fullPath);
            const inBase = store.hasBase(DATA_NAMESPACES.FILES, cleanKey) || row.messageId < 0;
            items.push({
                id: `files:${cleanKey}`,
                category: isSpec ? 'instructions' : 'workspace',
                storageScope: inBase ? 'chat_base' : 'chat_branch',
                namespace: DATA_NAMESPACES.FILES,
                path: fullPath,
                key: cleanKey,
                target:
                    row.messageId >= 0
                        ? { messageId: row.messageId, swipeId: row.swipeId }
                        : target,
                layerLabel: inBase
                    ? (isSpec ? t('聊天规范层 (全分支)') : t('聊天基底层 (全分支)'))
                    : formatLayerLabel(row.messageId, row.swipeId, false),
                source: row.entry.source,
                content: row.entry.content,
                overridden: row.messageId >= 0,
                writable: true,
            });
        }

        const presetKeys = Object.keys(activePreset.files).sort((a, b) => a.localeCompare(b));
        for (const rawKey of presetKeys) {
            const content = activePreset.files[rawKey];
            const cleanKey = rawKey.replace(/^\/+/, '');
            if (!cleanKey || typeof content !== 'string') {
                continue;
            }
            items.push({
                id: `preset:${cleanKey}`,
                category: 'instructions',
                storageScope: 'preset',
                namespace: DATA_NAMESPACES.FILES,
                path: `/preset/${cleanKey}`,
                key: cleanKey,
                target,
                layerLabel: t('预设参考 (/preset/*)'),
                source: 'preset',
                content,
                baseContent: content,
                overridden: false,
                writable: true,
            });
        }

        const globalFiles = await bridge.loadExtensionData<Record<string, string>>(
            GLOBAL_VFS_EXTENSION_KEY,
            {},
        );
        if (globalFiles && typeof globalFiles === 'object') {
            const globalKeys = Object.keys(globalFiles).sort((a, b) => a.localeCompare(b));
            for (const rawKey of globalKeys) {
                const content = globalFiles[rawKey];
                const cleanKey = rawKey.replace(/^\/+/, '');
                if (!cleanKey || cleanKey === 'variables.json' || typeof content !== 'string') {
                    continue;
                }
                items.push({
                    id: `global:${cleanKey}`,
                    category: 'instructions',
                    storageScope: 'global',
                    namespace: DATA_NAMESPACES.FILES,
                    path: `/global/${cleanKey}`,
                    key: cleanKey,
                    target,
                    layerLabel: t('全局规范 (/global/*)'),
                    source: 'global',
                    content,
                    baseContent: content,
                    overridden: false,
                    writable: true,
                });
            }
        }

        // 3. World Info branch overrides (omit unmodified entries and overrides identical to base)
        const wiRows = store.lookup(DATA_NAMESPACES.WORLDINFO, {
            target,
            includeStaged: true,
        });
        if (wiRows.length > 0) {
            const lorebooks = await bridge.listEnabledLorebooks();
            const wiRowMap = new Map(wiRows.map((row) => [row.key, row]));
            const seenWiKeys = new Set<string>();

            for (const [worldName, entries] of lorebooks.entries()) {
                for (const entry of entries) {
                    const rawEntry = entry.world ? entry : { ...entry, world: worldName };
                    const wiKey = worldInfoKey(rawEntry.world, rawEntry.uid);
                    const overrideRow = wiRowMap.get(wiKey);
                    if (!overrideRow) {
                        continue;
                    }
                    seenWiKeys.add(wiKey);
                    const baseContent = rawEntry.content ?? '';
                    if (isSameAsWorldInfoBaseContent(overrideRow.entry.content, rawEntry)) {
                        continue;
                    }
                    const wiPath = buildLoreVfsPath(rawEntry);
                    const itemTarget =
                        overrideRow.messageId >= 0
                            ? { messageId: overrideRow.messageId, swipeId: overrideRow.swipeId }
                            : target;
                    const renderedOnlyOverride = await isWorldInfoRenderedOnlyOverride(
                        overrideRow.entry.content,
                        rawEntry,
                        itemTarget,
                    );

                    items.push({
                        id: `worldinfo:${wiKey}`,
                        category: 'worldinfo',
                        namespace: DATA_NAMESPACES.WORLDINFO,
                        path: wiPath,
                        key: wiKey,
                        target: itemTarget,
                        layerLabel: formatLayerLabel(
                            overrideRow.messageId,
                            overrideRow.swipeId,
                            overrideRow.messageId < 0,
                        ),
                        source: overrideRow.entry.source ?? 'lorebook',
                        content: overrideRow.entry.content,
                        baseContent,
                        overridden: true,
                        writable: true,
                        ...(renderedOnlyOverride ? { renderedOnlyOverride: true } : {}),
                    });
                }
            }

            for (const [wiKey, row] of wiRowMap.entries()) {
                if (seenWiKeys.has(wiKey)) {
                    continue;
                }
                items.push({
                    id: `worldinfo:${wiKey}`,
                    category: 'worldinfo',
                    namespace: DATA_NAMESPACES.WORLDINFO,
                    path: `/lorebooks/${wiKey}`,
                    key: wiKey,
                    target:
                        row.messageId >= 0
                            ? { messageId: row.messageId, swipeId: row.swipeId }
                            : target,
                    layerLabel: formatLayerLabel(row.messageId, row.swipeId, row.messageId < 0),
                    source: row.entry.source,
                    content: row.entry.content,
                    overridden: true,
                    writable: true,
                });
            }
        }

        // 4. Message outputs (/output.md mapped directly to host chat messages; keep only latest/targeted)
        const chatMessages = bridge.getChat();
        let outputMsgIndex = -1;
        if (
            targetInput !== undefined
            && target.messageId >= 0
            && target.messageId < chatMessages.length
        ) {
            const targetedMsg = chatMessages[target.messageId];
            if (targetedMsg && !targetedMsg.isSystem) {
                outputMsgIndex = target.messageId;
            }
        }
        if (outputMsgIndex < 0) {
            for (let i = chatMessages.length - 1; i >= 0; i -= 1) {
                const rawMsg = chatMessages[i];
                if (rawMsg && !rawMsg.isSystem) {
                    outputMsgIndex = i;
                    break;
                }
            }
        }
        if (outputMsgIndex >= 0) {
            const rawMsg = chatMessages[outputMsgIndex];
            const sw = outputMsgIndex === target.messageId ? target.swipeId : (rawMsg?.swipeId ?? 0);
            const msgTarget: MessageTarget = { messageId: outputMsgIndex, swipeId: sw };
            items.push({
                id: `output:${outputMsgIndex}#${sw}`,
                category: 'message',
                namespace: DATA_NAMESPACES.FILES,
                path: OUTPUT_FILE_PATH,
                key: 'output.md',
                target: msgTarget,
                layerLabel: formatLayerLabel(outputMsgIndex, sw),
                source: 'chat',
                content: bridge.readChatMessage(msgTarget) ?? '',
                overridden: false,
                writable: true,
            });
        }

        return items;
    };

    const normalizeKeyForNamespace = (
        namespace: DataNamespace,
        key: string,
        path: string,
    ): string => {
        if (namespace === DATA_NAMESPACES.FILES) {
            return (key || path).replace(/^\/+/, '');
        }
        if (namespace === DATA_NAMESPACES.VARIABLES) {
            return VARIABLES_DOC_KEY;
        }
        return key;
    };

    const isOutputOverrideTarget = (input: {
        path: string;
        namespace: DataNamespace;
        key: string;
        category?: string;
    }): boolean => {
        const cleanKey = input.key.replace(/^\/+/, '').trim();
        return (
            input.category === 'message'
            || input.path.trim() === OUTPUT_FILE_PATH
            || cleanKey === 'output.md'
        );
    };

    const settleAfterTurnHandles = async (
        target: MessageTarget,
        handles: Awaited<ReturnType<PipelineOrchestrator['rerunAfterTurn']>>,
        prevRunIds: ReadonlySet<string>,
    ): Promise<void> => {
        const storeUi = getAppStore();
        storeUi?.setBackgroundTasks(barrierCoordinator.listTasks());
        deps.onRehydrateCapsules?.(target.messageId);
        const settled = await Promise.allSettled(handles.map((handle) => handle.promise));
        trajectoryStore.saveToHost(bridge);
        storeUi?.setBackgroundTasks(barrierCoordinator.listTasks());
        if (storeUi) {
            await storeUi.refreshTraces();
        }
        deps.onRehydrateCapsules?.(target.messageId);
        const firstNonAbortRejection = settled.find(
            (res): res is PromiseRejectedResult =>
                res.status === 'rejected' && !isAbortError(res.reason),
        );
        if (firstNonAbortRejection) {
            const hasNewErrorTrace = traceLogger
                .listTraces({
                    messageId: target.messageId,
                    swipeId: target.swipeId,
                    phase: 'after_turn',
                    status: 'error',
                })
                .some((t) => !prevRunIds.has(t.runId));
            if (!hasNewErrorTrace) {
                throw firstNonAbortRejection.reason instanceof Error
                    ? firstNonAbortRejection.reason
                    : new Error(String(firstNonAbortRejection.reason));
            }
        }
    };

    const rerunAfterTurnImpl = async (
        targetInput?: MessageTarget,
        options?: { triggerIds?: string[]; force?: boolean },
    ): Promise<void> => {
        const target = resolveTarget(targetInput);
        const prevRunIds = new Set(
            traceLogger
                .listTraces({ messageId: target.messageId, swipeId: target.swipeId })
                .map((t) => t.runId),
        );
        const handles = await orchestrator.rerunAfterTurn(target, {
            ...(options?.triggerIds?.length ? { triggerIds: options.triggerIds } : {}),
            ...(options?.force ? { force: true } : {}),
        });
        if (options?.triggerIds?.length && handles.length === 0) {
            throw new Error(
                t('未找到可运行的后置触发器规则（请确认规则处于 after_turn 阶段且所在世界书已激活）'),
            );
        }
        await settleAfterTurnHandles(target, handles, prevRunIds);
    };

    return {
        listFilesAndOverrides,

        async saveFileOrOverride(input): Promise<FileOverrideItem> {
            const target = resolveTarget(input.target);
            if (isOutputOverrideTarget(input)) {
                await vfs.writeFile(OUTPUT_FILE_PATH, input.content, {
                    target,
                    staged: false,
                    source: 'ui-edit',
                });
                await saveMetadata();

                const refreshed = await listFilesAndOverrides(target);
                const matched = refreshed.find(
                    (item) =>
                        item.category === 'message'
                        && item.path === OUTPUT_FILE_PATH
                        && item.target.messageId === target.messageId
                        && item.target.swipeId === target.swipeId,
                );
                if (matched) {
                    return matched;
                }
                return {
                    id: `output:${target.messageId}#${target.swipeId}`,
                    category: 'message',
                    namespace: DATA_NAMESPACES.FILES,
                    path: OUTPUT_FILE_PATH,
                    key: 'output.md',
                    target,
                    layerLabel: formatLayerLabel(target.messageId, target.swipeId),
                    source: 'chat',
                    content: input.content,
                    overridden: false,
                    writable: true,
                };
            }

            const normalizedPath = normalizeVfsPath(input.path || `/${input.key || ''}`);
            const resolveVariablePath = (): string | null => {
                if (normalizedPath === '/state/variables.json') {
                    return '/state/variables.json';
                }
                if (
                    normalizedPath === '/chat/variables.json'
                    || normalizedPath === '/state/chat_variables.json'
                ) {
                    return '/chat/variables.json';
                }
                if (
                    normalizedPath === '/global/variables.json'
                    || normalizedPath === '/state/global_variables.json'
                ) {
                    return '/global/variables.json';
                }
                if (input.namespace === DATA_NAMESPACES.VARIABLES) {
                    if (input.key === CHAT_VARIABLES_DOC_KEY) {
                        return '/chat/variables.json';
                    }
                    if (input.key === GLOBAL_VARIABLES_DOC_KEY) {
                        return '/global/variables.json';
                    }
                    return '/state/variables.json';
                }
                return null;
            };
            const variablePath = resolveVariablePath();
            if (variablePath) {
                await vfs.writeFile(variablePath, input.content, {
                    target,
                    staged: false,
                    source: 'ui-edit',
                });
                await saveMetadata();
                const refreshed = await listFilesAndOverrides(target);
                const matched = refreshed.find((item) => item.path === variablePath);
                if (matched) {
                    return matched;
                }
                const variableKey =
                    variablePath === '/global/variables.json'
                        ? GLOBAL_VARIABLES_DOC_KEY
                        : variablePath === '/chat/variables.json'
                            ? CHAT_VARIABLES_DOC_KEY
                            : VARIABLES_DOC_KEY;
                return {
                    id: `variables:${variableKey}`,
                    category: 'variables',
                    storageScope:
                        variablePath === '/global/variables.json'
                            ? 'global'
                            : variablePath === '/chat/variables.json'
                                ? 'chat_base'
                                : 'chat_branch',
                    namespace: DATA_NAMESPACES.VARIABLES,
                    path: variablePath,
                    key: variableKey,
                    target,
                    layerLabel:
                        variablePath === '/global/variables.json'
                            ? t('全局变量 (ST extension_settings.variables.global)')
                            : variablePath === '/chat/variables.json'
                                ? t('聊天变量 (ST chat_metadata.variables)')
                                : formatLayerLabel(target.messageId, target.swipeId),
                    source: 'ui-edit',
                    content: input.content,
                    overridden: true,
                    writable: true,
                };
            }

            const isChatMetaPath =
                normalizedPath === '/chat/authors_note.md'
                || normalizedPath === '/chat/character/system_prompt.md'
                || normalizedPath === '/chat/character/scenario.md'
                || normalizedPath === '/chat/character/example_dialogue.md';
            if (isChatMetaPath) {
                await vfs.writeFile(normalizedPath, input.content, {
                    target,
                    staged: false,
                    source: 'ui-edit',
                });
                await saveMetadata();
                return {
                    id: `chat:${normalizedPath.slice('/chat/'.length)}`,
                    category: 'workspace',
                    storageScope: 'chat_base',
                    namespace: DATA_NAMESPACES.FILES,
                    path: normalizedPath,
                    key: normalizedPath.slice('/chat/'.length),
                    target,
                    layerLabel: t('当前聊天设置 (/chat/*)'),
                    source: 'ui-edit',
                    content: input.content,
                    overridden: input.content.trim().length > 0,
                    writable: true,
                };
            }

            const isPresetScope = input.storageScope === 'preset' || normalizedPath.startsWith('/preset/');
            if (isPresetScope) {
                const relName = (
                    normalizedPath.startsWith('/preset/')
                        ? normalizedPath.slice('/preset/'.length)
                        : (input.key || normalizedPath)
                ).replace(/^\/+/, '');
                const validationErr = validatePresetFileName(relName);
                if (validationErr) {
                    throw new Error(validationErr);
                }

                const prevSettings = getSettings();
                const activePreset = resolveActivePreset(prevSettings);
                const currentTotal = Object.entries(activePreset.files).reduce(
                    (sum, [name, content]) =>
                        name === relName ? sum : sum + name.length + content.length,
                    0,
                );
                if (currentTotal + relName.length + input.content.length > DEFAULT_FILE_MAP_SIZE_LIMIT) {
                    throw new Error(
                        t('预设文件总大小超出 {limitKb} KB 上限', {
                            limitKb: Math.floor(DEFAULT_FILE_MAP_SIZE_LIMIT / 1024),
                        }),
                    );
                }

                const nextSettings: Settings = {
                    ...prevSettings,
                    presets: {
                        ...prevSettings.presets,
                        [activePreset.id]: {
                            ...activePreset,
                            files: {
                                ...activePreset.files,
                                [relName]: input.content,
                            },
                        },
                    },
                };
                const storeUi = getAppStore();
                if (storeUi) {
                    await storeUi.updateSettings(() => nextSettings);
                } else {
                    setSettings(nextSettings, !isSuppressingSave());
                    await syncTools();
                }

                const refreshed = await listFilesAndOverrides(target);
                const matched = refreshed.find(
                    (item) => item.storageScope === 'preset' && item.key === relName,
                );
                if (matched) {
                    return matched;
                }
                return {
                    id: `preset:${relName}`,
                    category: 'instructions',
                    storageScope: 'preset',
                    namespace: DATA_NAMESPACES.FILES,
                    path: `/preset/${relName}`,
                    key: relName,
                    target,
                    layerLabel: t('预设参考 (/preset/*)'),
                    source: 'preset',
                    content: input.content,
                    baseContent: input.content,
                    overridden: false,
                    writable: true,
                };
            }

            const isGlobalScope = input.storageScope === 'global' || normalizedPath.startsWith('/global/');
            if (isGlobalScope) {
                const relKey = (
                    normalizedPath.startsWith('/global/')
                        ? normalizedPath.slice('/global/'.length)
                        : (input.key || normalizedPath)
                ).replace(/^\/+/, '');
                if (!relKey) {
                    throw new Error(t('全局文件路径不能为空'));
                }
                await vfs.writeFile(`/global/${relKey}`, input.content, { source: 'ui-edit' });
                const refreshed = await listFilesAndOverrides(target);
                const matched = refreshed.find(
                    (item) => item.storageScope === 'global' && item.key === relKey,
                );
                if (matched) {
                    return matched;
                }
                return {
                    id: `global:${relKey}`,
                    category: 'instructions',
                    storageScope: 'global',
                    namespace: DATA_NAMESPACES.FILES,
                    path: `/global/${relKey}`,
                    key: relKey,
                    target,
                    layerLabel: t('全局规范 (/global/*)'),
                    source: 'global',
                    content: input.content,
                    baseContent: input.content,
                    overridden: false,
                    writable: true,
                };
            }

            const cleanKey = normalizeKeyForNamespace(input.namespace, input.key, normalizedPath);
            if (input.namespace === DATA_NAMESPACES.WORLDINFO) {
                const lorebooks = await bridge.listEnabledLorebooks();
                let matchedEntry: RawLoreEntry | undefined;
                for (const [worldName, entries] of lorebooks.entries()) {
                    for (const entry of entries) {
                        const rawEntry = entry.world ? entry : { ...entry, world: worldName };
                        if (worldInfoKey(rawEntry.world, rawEntry.uid) === cleanKey) {
                            matchedEntry = rawEntry;
                            break;
                        }
                    }
                    if (matchedEntry) {
                        break;
                    }
                }

                if (matchedEntry) {
                    const cleanBody = stripFrontmatter(input.content, matchedEntry);
                    if (isSameAsWorldInfoBaseContent(cleanBody, matchedEntry)) {
                        store.remove(DATA_NAMESPACES.WORLDINFO, cleanKey, target);
                        if (store.get(DATA_NAMESPACES.WORLDINFO, cleanKey, { target }) !== null) {
                            store.erase(DATA_NAMESPACES.WORLDINFO, cleanKey, 'ui-restore', { target });
                        }
                        await saveMetadata();
                        return {
                            id: `${input.namespace}:${cleanKey}`,
                            category: 'worldinfo',
                            storageScope: 'chat_branch',
                            namespace: DATA_NAMESPACES.WORLDINFO,
                            path: normalizedPath,
                            key: cleanKey,
                            target,
                            layerLabel: formatLayerLabel(target.messageId, target.swipeId),
                            source: 'ui-edit',
                            content: cleanBody,
                            baseContent: matchedEntry.content ?? '',
                            overridden: false,
                            writable: true,
                        };
                    }

                    if (await isWorldInfoRenderedOnlyOverride(cleanBody, matchedEntry, target)) {
                        throw new Error(
                            t('写入内容仅与原书宏/EJS求值结果一致，未包含实际修改；若需恢复原书请点击“恢复原书”。'),
                        );
                    }

                    store.set(
                        DATA_NAMESPACES.WORLDINFO,
                        cleanKey,
                        'ui-edit',
                        escapeAt(cleanBody),
                        { target },
                    );
                    await saveMetadata();

                    const refreshed = await listFilesAndOverrides(target);
                    const matched = refreshed.find(
                        (item) =>
                            item.namespace === DATA_NAMESPACES.WORLDINFO
                            && item.key === cleanKey
                            && item.target.messageId === target.messageId
                            && item.target.swipeId === target.swipeId,
                    );
                    if (matched) {
                        return matched;
                    }
                    return {
                        id: `${input.namespace}:${cleanKey}`,
                        category: 'worldinfo',
                        storageScope: 'chat_branch',
                        namespace: DATA_NAMESPACES.WORLDINFO,
                        path: normalizedPath,
                        key: cleanKey,
                        target,
                        layerLabel: formatLayerLabel(target.messageId, target.swipeId),
                        source: 'ui-edit',
                        content: escapeAt(cleanBody),
                        baseContent: matchedEntry.content ?? '',
                        overridden: true,
                        writable: true,
                    };
                }
            }

            const isBaseScope =
                input.namespace === DATA_NAMESPACES.FILES
                && (input.storageScope === 'chat_base' || isChatBaseWorkspacePath(normalizedPath));

            if (isBaseScope) {
                store.setBase(DATA_NAMESPACES.FILES, cleanKey, 'ui-edit', input.content);
            } else {
                store.set(input.namespace, cleanKey, 'ui-edit', input.content, { target });
            }
            await saveMetadata();

            const refreshed = await listFilesAndOverrides(target);
            const matched = refreshed.find(
                (item) =>
                    item.namespace === input.namespace
                    && item.key === cleanKey
                    && item.storageScope !== 'preset'
                    && item.storageScope !== 'global'
                    && (isBaseScope
                        || (item.target.messageId === target.messageId
                            && item.target.swipeId === target.swipeId)),
            );
            if (matched) {
                return matched;
            }
            const isSpec = isInstructionIndexPath(`/${cleanKey}`) || isInstructionDocPath(`/${cleanKey}`);
            return {
                id: `${input.namespace}:${cleanKey}`,
                category:
                    input.namespace === DATA_NAMESPACES.VARIABLES
                        ? 'variables'
                        : input.namespace === DATA_NAMESPACES.WORLDINFO
                            ? 'worldinfo'
                            : isSpec
                                ? 'instructions'
                                : 'workspace',
                storageScope: isBaseScope ? 'chat_base' : 'chat_branch',
                namespace: input.namespace,
                path: normalizedPath,
                key: cleanKey,
                target,
                layerLabel: isBaseScope
                    ? (isSpec ? t('聊天规范层 (全分支)') : t('聊天基底层 (全分支)'))
                    : formatLayerLabel(target.messageId, target.swipeId),
                source: 'ui-edit',
                content: input.content,
                overridden: !isBaseScope,
                writable: true,
            };
        },

        async deleteFileOrOverride(input): Promise<void> {
            const target = resolveTarget(input.target);
            if (isOutputOverrideTarget(input)) {
                await vfs.deleteFile(OUTPUT_FILE_PATH, {
                    target,
                    staged: false,
                    source: 'ui-delete',
                });
                await saveMetadata();
                return;
            }

            const normalizedPath = normalizeVfsPath(input.path || `/${input.key || ''}`);
            const variableDeletePath =
                normalizedPath === '/state/variables.json'
                    ? '/state/variables.json'
                    : normalizedPath === '/chat/variables.json'
                      || normalizedPath === '/state/chat_variables.json'
                        ? '/chat/variables.json'
                        : normalizedPath === '/global/variables.json'
                          || normalizedPath === '/state/global_variables.json'
                            ? '/global/variables.json'
                            : input.namespace === DATA_NAMESPACES.VARIABLES
                                ? input.key === CHAT_VARIABLES_DOC_KEY
                                    ? '/chat/variables.json'
                                    : input.key === GLOBAL_VARIABLES_DOC_KEY
                                        ? '/global/variables.json'
                                        : '/state/variables.json'
                                : null;
            if (variableDeletePath) {
                await vfs.deleteFile(variableDeletePath, {
                    target,
                    staged: false,
                    source: 'ui-delete',
                });
                await saveMetadata();
                return;
            }

            if (
                normalizedPath === '/chat/authors_note.md'
                || normalizedPath === '/chat/character/system_prompt.md'
                || normalizedPath === '/chat/character/scenario.md'
                || normalizedPath === '/chat/character/example_dialogue.md'
            ) {
                await vfs.deleteFile(normalizedPath, {
                    target,
                    staged: false,
                    source: 'ui-delete',
                });
                await saveMetadata();
                return;
            }

            if (input.storageScope === 'preset' || normalizedPath.startsWith('/preset/')) {
                const relName = (
                    normalizedPath.startsWith('/preset/')
                        ? normalizedPath.slice('/preset/'.length)
                        : (input.key || normalizedPath)
                ).replace(/^\/+/, '');
                const prevSettings = getSettings();
                const activePreset = resolveActivePreset(prevSettings);
                if (!Object.hasOwn(activePreset.files, relName)) {
                    return;
                }
                const nextFiles = { ...activePreset.files };
                delete nextFiles[relName];
                const nextSettings: Settings = {
                    ...prevSettings,
                    presets: {
                        ...prevSettings.presets,
                        [activePreset.id]: {
                            ...activePreset,
                            files: nextFiles,
                        },
                    },
                };
                const storeUi = getAppStore();
                if (storeUi) {
                    await storeUi.updateSettings(() => nextSettings);
                } else {
                    setSettings(nextSettings, !isSuppressingSave());
                    await syncTools();
                }
                return;
            }

            if (input.storageScope === 'global' || normalizedPath.startsWith('/global/')) {
                const relKey = (
                    normalizedPath.startsWith('/global/')
                        ? normalizedPath.slice('/global/'.length)
                        : (input.key || normalizedPath)
                ).replace(/^\/+/, '');
                if (relKey) {
                    await vfs.deleteFile(`/global/${relKey}`, { source: 'ui-delete' });
                }
                return;
            }

            const cleanKey = normalizeKeyForNamespace(input.namespace, input.key, normalizedPath);
            if (
                input.namespace === DATA_NAMESPACES.FILES
                && (input.storageScope === 'chat_base' || isChatBaseWorkspacePath(normalizedPath))
            ) {
                store.removeBase(DATA_NAMESPACES.FILES, cleanKey);
                await saveMetadata();
                return;
            }

            const removed = store.remove(input.namespace, cleanKey, target);
            if (
                (input.namespace === DATA_NAMESPACES.FILES || input.namespace === DATA_NAMESPACES.WORLDINFO)
                && (!removed || store.get(input.namespace, cleanKey, { target }) !== null)
            ) {
                store.erase(input.namespace, cleanKey, 'ui-delete', { target });
            }

            await saveMetadata();
        },

        async getWatermarkStatuses(): Promise<AgentWatermarkStatus[]> {
            const activePreset = resolveActivePreset(getSettings());
            const lorebooks = await bridge.listEnabledLorebooks();
            const loreEntries = Array.from(lorebooks.values()).flat();
            const summaryMode = hasSummaryTriggersInContext(activePreset, loreEntries)
                ? 'bridge'
                : 'fallback';

            const agentMap = new Map<string, AgentProfile>();
            for (const agent of Object.values(activePreset.agents)) {
                if (isTrajectorySession(agent.sessionMode)) {
                    agentMap.set(agent.id, agent);
                }
            }
            for (const threadId of trajectoryStore.listAgentIds()) {
                if (!agentMap.has(threadId)) {
                    const fromPreset = activePreset.agents[threadId];
                    if (fromPreset) {
                        agentMap.set(threadId, fromPreset);
                    }
                }
            }

            const statuses = Array.from(agentMap.values()).map((agent) =>
                buildWatermarkStatusForAgent(agent, summaryMode),
            );

            if (assistantRunner) {
                for (const session of assistantRunner.listSessions()) {
                    const tokenStatus = assistantRunner.getSessionTokenStatus(session.id);
                    if (
                        tokenStatus
                        && (session.messages.length > 0 || tokenStatus.currentTokens > 0)
                    ) {
                        statuses.push({
                            agentId: `assistant:${session.id}`,
                            agentName: t('助手 · {title}', { title: session.title }),
                            currentTokens: tokenStatus.currentTokens,
                            lowWatermark: tokenStatus.lowWatermark,
                            highWatermark: tokenStatus.highWatermark,
                            archivedChunks: tokenStatus.compactedCount,
                            summaryMode: 'assistant_compact',
                        });
                    }
                }
            }

            return statuses;
        },

        async compactAgentContext(agentId: string): Promise<AgentWatermarkStatus> {
            if (agentId.startsWith('assistant:') && assistantRunner) {
                const sessionId = agentId.slice('assistant:'.length);
                await assistantRunner.compactSession(sessionId, { mode: 'full' });
                assistantRunner.sessionStore.persistTrajectories();
                const session = assistantRunner.getSession(sessionId);
                const updatedStatus = assistantRunner.getSessionTokenStatus(sessionId);
                return {
                    agentId,
                    agentName: session ? t('助手 · {title}', { title: session.title }) : agentId,
                    currentTokens: updatedStatus?.currentTokens ?? 0,
                    lowWatermark: updatedStatus?.lowWatermark ?? 12_000,
                    highWatermark: updatedStatus?.highWatermark ?? 24_000,
                    archivedChunks: updatedStatus?.compactedCount ?? 0,
                    summaryMode: 'assistant_compact',
                };
            }

            const activePreset = resolveActivePreset(getSettings());
            const lorebooks = await bridge.listEnabledLorebooks();
            const loreEntries = Array.from(lorebooks.values()).flat();
            const agent = activePreset.agents[agentId] ?? Object.values(activePreset.agents)[0];
            const summaryMode = hasSummaryTriggersInContext(activePreset, loreEntries)
                ? 'bridge'
                : 'fallback';

            const compactRegex = regexPipeline ?? activePreset.regexRules;
            await watermarkCompactor.compact(trajectoryStore, {
                agentId,
                watermark: agent?.watermark,
                triggers: activePreset.triggers,
                loreEntries,
                regex: compactRegex,
                force: true,
            });
            trajectoryStore.saveToHost(bridge);

            if (agent) {
                return buildWatermarkStatusForAgent(agent, summaryMode);
            }
            return {
                agentId,
                agentName: agentId,
                currentTokens: watermarkCompactor.estimateCurrentTokens(trajectoryStore, { agentId }),
                lowWatermark: 24_000,
                highWatermark: 48_000,
                archivedChunks: trajectoryStore.getArchivedUpToChunk(agentId),
                summaryMode,
            };
        },

        async clearAllPromptCaches(): Promise<ClearPromptCachesResult> {
            const clearedPrefixes = trajectoryStore.clearAllFrozenPrefixes();
            const clearedTrajectoryMsgCaches = trajectoryStore.clearAllTransformCaches();
            trajectoryStore.saveToHost(bridge);
            const clearedEphemeralCaches =
                contextAssembler?.clearEphemeralChatTransformCache(bridge) ?? 0;
            const clearedSideGenCaches = sideGenService?.clearChatTailTransformCache() ?? 0;
            const clearedVfsCache = vfs.clearReadTransformCache();
            const clearedLorebooks = bridge.clearLorebookCache?.() ?? 0;
            return {
                clearedPrefixes,
                clearedVfsCache,
                clearedLorebooks,
                clearedMessageCaches:
                    clearedTrajectoryMsgCaches + clearedEphemeralCaches + clearedSideGenCaches,
            };
        },

        async getStorageOverview(): Promise<StorageOverview> {
            const settings = getSettings();
            return {
                estimatedBytes: dataCompactor.estimateBytes(),
                activeLayers: dataCompactor.countLayers(),
                compactedWatermark: dataCompactor.getWatermark(),
                keepDepth: settings.storage.keepDepth,
                autoCompact: settings.storage.autoCompact,
                sizeThreshold: settings.storage.sizeThreshold,
                trajectoryBytes: trajectoryStore.estimateBytes(),
                trajectoryCheckpoints: trajectoryStore.countCheckpoints(),
            };
        },

        async previewColdCompaction(keepDepth?: number): Promise<CompactionReport> {
            const settings = getSettings();
            const resolvedKeepDepth = keepDepth ?? settings.storage.keepDepth;
            const compactRegex = regexPipeline ?? resolveActivePreset(settings).regexRules;
            const report = dataCompactor.compactColdLayers({
                dryRun: true,
                keepDepth: resolvedKeepDepth,
                includeLegacy: settings.storage.pruneLegacy,
                pruneColdScratch: true,
                regex: compactRegex,
            });
            const coldEnd = Math.max(0, bridge.getChat().length - resolvedKeepDepth);
            const sim = new TrajectoryStore();
            sim.replaceFrom(trajectoryStore);
            const trajectoryBytesBefore = sim.estimateBytes();
            const cpResult = sim.pruneColdCheckpoints(coldEnd);
            const trajectoryBytesAfter = sim.estimateBytes();
            return {
                ...report,
                prunedCheckpoints: cpResult.removedCheckpoints,
                trajectoryBytesBefore,
                trajectoryBytesAfter,
            };
        },

        async runColdCompaction(keepDepth?: number): Promise<CompactionReport> {
            const settings = getSettings();
            const resolvedKeepDepth = keepDepth ?? settings.storage.keepDepth;
            const compactRegex = regexPipeline ?? resolveActivePreset(settings).regexRules;
            const report = dataCompactor.compactColdLayers({
                dryRun: false,
                keepDepth: resolvedKeepDepth,
                includeLegacy: settings.storage.pruneLegacy,
                pruneColdScratch: true,
                regex: compactRegex,
            });
            const coldEnd = Math.max(0, bridge.getChat().length - resolvedKeepDepth);
            const trajectoryBytesBefore = trajectoryStore.estimateBytes();
            const cpResult = trajectoryStore.pruneColdCheckpoints(coldEnd);
            const trajectoryBytesAfter = trajectoryStore.estimateBytes();
            if (cpResult.removedCheckpoints > 0) {
                trajectoryStore.saveToHost(bridge);
            }
            if (
                report.removedLayers > 0
                || report.compactedMessages > 0
                || (report.prunedScratchFiles ?? 0) > 0
                || cpResult.removedCheckpoints > 0
            ) {
                await saveMetadata();
            }
            return {
                ...report,
                prunedCheckpoints: cpResult.removedCheckpoints,
                trajectoryBytesBefore,
                trajectoryBytesAfter,
            };
        },

        async listTraces(filter?: { messageId?: number; swipeId?: number }): Promise<AgentRunTrace[]> {
            return traceLogger.listTraces(filter);
        },

        async clearTraces(): Promise<void> {
            traceLogger.clear();
            // Keep in-flight runs visible: `TraceLogger.clear()` preserves `running` traces.
            const remaining = traceLogger.listTraces();
            getAppStore()?.setTraces(remaining);
        },

        stopTrace(trace: AgentRunTrace): boolean {
            const reconcileRunningTraceAsAborted = (runId: string, reason: string): boolean => {
                const live = traceLogger.getTrace(runId);
                if (!live || live.status !== 'running') {
                    return false;
                }
                const now = Date.now();
                traceLogger.recordTrace(
                    {
                        ...live,
                        status: 'aborted',
                        interruptedReason: 'user_stop',
                        endedAt: now,
                        durationMs: Math.max(live.durationMs, Math.max(0, now - live.startedAt)),
                        error: reason,
                    },
                    true,
                );
                return true;
            };

            const scheduleRunningTraceReconcile = (
                runId: string,
                reason: string,
                delayMs = 250,
            ): void => {
                const timer = setTimeout(() => {
                    reconcileRunningTraceAsAborted(runId, reason);
                }, delayMs);
                (timer as { unref?: () => void }).unref?.();
            };

            if (
                trace.offMainlineKind === 'assistant'
                || trace.agentProfileId.startsWith('assistant:')
            ) {
                const sessionId =
                    trace.offMainlineSessionId
                    || (trace.agentProfileId.startsWith('assistant:')
                        ? trace.agentProfileId.slice('assistant:'.length)
                        : undefined);
                const store = getAppStore();
                const streamingSessionId = store?.getSnapshot().assistantStreamingSessionId;
                const isActive =
                    trace.status === 'running'
                    || (sessionId
                        ? Boolean(store?.isAssistantSessionStreaming(sessionId))
                        : Boolean(streamingSessionId));
                if (assistantRunner && isActive) {
                    store?.abortAssistantStream(sessionId, { silentToast: true });
                    assistantRunner.abort(sessionId);
                    scheduleRunningTraceReconcile(trace.runId, 'Stopped from logs', 250);
                    return true;
                }
                if (trace.status === 'running') {
                    return reconcileRunningTraceAsAborted(trace.runId, 'Stopped from logs');
                }
                return false;
            }

            const stopSingleOrchestratedTask = (
                targetTrace: AgentRunTrace,
                reason: string,
            ): boolean => {
                const abortedRun = orchestrator.abortRun(targetTrace.runId, reason);
                let cancelledTask = false;
                const exactTaskId = targetTrace.taskId?.trim();
                if (exactTaskId) {
                    cancelledTask = orchestrator.cancelBackgroundTask(exactTaskId, reason);
                }
                if (cancelledTask) {
                    getAppStore()?.setBackgroundTasks(barrierCoordinator.listTasks());
                }
                if (abortedRun) {
                    scheduleRunningTraceReconcile(targetTrace.runId, reason, 250);
                    return true;
                }
                if (cancelledTask) {
                    reconcileRunningTraceAsAborted(targetTrace.runId, reason);
                    return true;
                }
                if (targetTrace.status === 'running') {
                    return reconcileRunningTraceAsAborted(targetTrace.runId, reason);
                }
                return false;
            };

            if (
                trace.offMainlineKind === 'sidegen_once'
                || trace.offMainlineKind === 'sidegen_session'
                || trace.agentProfileId.startsWith('side:')
                || trace.agentProfileId === 'sidegen:once'
            ) {
                if (trace.status !== 'running') {
                    return false;
                }
                const sessionId =
                    trace.offMainlineSessionId
                    || (trace.agentProfileId.startsWith('side:')
                        ? trace.agentProfileId.slice('side:'.length)
                        : undefined);
                let stopped = false;
                if (sideGenService) {
                    if (trace.runId && typeof sideGenService.abortRun === 'function') {
                        stopped = sideGenService.abortRun(trace.runId, 'Stopped from logs');
                    }
                    if (!stopped && sessionId && typeof sideGenService.abortSession === 'function') {
                        stopped = sideGenService.abortSession(sessionId, 'Stopped from logs');
                    }
                }
                if (!stopped && abortSideGen) {
                    const res = abortSideGen(
                        {
                            runId: trace.runId,
                            ...(sessionId ? { sessionId } : {}),
                        },
                        'Stopped from logs',
                    );
                    stopped = res !== false;
                }
                if (stopped) {
                    scheduleRunningTraceReconcile(trace.runId, 'Stopped from logs', 250);
                    return true;
                }
                return reconcileRunningTraceAsAborted(trace.runId, 'Stopped from logs');
            }

            if (trace.phase === 'main_turn') {
                const activePreset = resolveActivePreset(getSettings());
                const isChildOrTriggerMainTrace =
                    Boolean(trace.isSubAgent)
                    || Boolean(trace.triggerId?.trim())
                    || Boolean(trace.taskId?.trim())
                    || trace.agentProfileId.startsWith('subagent_')
                    || (
                        trace.agentProfileId !== activePreset.mainAgentId
                        && traceLogger
                            .listTraces({
                                messageId: trace.target.messageId,
                                swipeId: trace.target.swipeId,
                                phase: 'main_turn',
                                status: 'running',
                            })
                            .some(
                                (other) =>
                                    other.runId !== trace.runId
                                    && !other.isSubAgent
                                    && !other.triggerId
                                    && !other.taskId
                                    && other.agentProfileId === activePreset.mainAgentId,
                            )
                    );

                if (isChildOrTriggerMainTrace) {
                    return stopSingleOrchestratedTask(trace, 'Stopped from logs');
                }

                const abortedRun = orchestrator.abortRun(trace.runId, 'Stopped from logs');
                const abortedTakeover = Boolean(
                    getInterceptorHandle()?.abortActiveTakeover('Stopped from logs'),
                );
                if (abortedTakeover || abortedRun) {
                    // Allow main_turn salvageAndInterrupt() time to save /output.md checkpoint first.
                    scheduleRunningTraceReconcile(trace.runId, 'Stopped from logs', 1200);
                    return true;
                }
                if (trace.status === 'running') {
                    return reconcileRunningTraceAsAborted(trace.runId, 'Stopped from logs');
                }
                return false;
            }

            if (
                trace.phase === 'before_turn'
                || trace.phase === 'after_turn'
                || trace.phase === 'maintenance'
            ) {
                return stopSingleOrchestratedTask(trace, 'Stopped from logs');
            }

            return false;
        },

        async continueTrace(
            trace: AgentRunTrace,
            options?: { rollbackLastToolRound?: boolean },
        ): Promise<void> {
            const target = resolveValidTarget(trace.target);
            if (trace.phase === 'main_turn') {
                const handle = getInterceptorHandle();
                if (!handle) {
                    throw new Error('Agentic interceptor is not initialized.');
                }
                const cp = trajectoryStore.getInterruptedCheckpoint(target);
                if (cp) {
                    const initialStepCount =
                        options?.rollbackLastToolRound
                        && Array.isArray(cp.previousRoundSnapshot?.toolStepsSnapshot)
                            ? cp.previousRoundSnapshot.toolStepsSnapshot.length
                            : Array.isArray(cp.priorToolSteps)
                              ? cp.priorToolSteps.length
                              : !options?.rollbackLastToolRound && trace.toolSteps.length > 0
                                ? trace.toolSteps.length
                                : undefined;
                    const resumeOptions =
                        initialStepCount !== undefined
                            ? { ...(options ?? {}), initialStepCount }
                            : options;
                    await handle.resumeTakeoverTurn(target, resumeOptions);
                } else {
                    await handle.retryTakeoverTurn(target);
                }
                await getAppStore()?.refreshTraces().catch(() => {});
                return;
            }

            if (trace.phase === 'after_turn') {
                const triggerId = trace.triggerId?.trim();
                if (triggerId) {
                    const prevRunIds = new Set(
                        traceLogger
                            .listTraces({ messageId: target.messageId, swipeId: target.swipeId })
                            .map((t) => t.runId),
                    );
                    const handles = await orchestrator.resumeTriggerTask(target, triggerId, options);
                    await settleAfterTurnHandles(target, handles, prevRunIds);
                    return;
                }
                await rerunAfterTurnImpl(target);
                return;
            }

            if (trace.phase === 'before_turn') {
                const handle = getInterceptorHandle();
                if (!handle) {
                    throw new Error('Agentic interceptor is not initialized.');
                }
                await handle.retryTakeoverTurn(target);
                await getAppStore()?.refreshTraces().catch(() => {});
            }
        },

        async retryTrace(trace: AgentRunTrace): Promise<void> {
            const target = resolveValidTarget(trace.target);
            if (trace.phase === 'main_turn' || trace.phase === 'before_turn') {
                const handle = getInterceptorHandle();
                if (!handle) {
                    throw new Error('Agentic interceptor is not initialized.');
                }
                await handle.retryTakeoverTurn(target);
                await getAppStore()?.refreshTraces().catch(() => {});
                return;
            }

            if (trace.phase === 'after_turn') {
                const rawTriggerId = trace.triggerId?.trim();
                if (rawTriggerId) {
                    trajectoryStore.clearInterruptedCheckpoint(target, {
                        phase: 'after_turn',
                        triggerId: rawTriggerId,
                    });
                    const splitIds = rawTriggerId
                        .split(',')
                        .map((id) => id.trim())
                        .filter(Boolean);
                    for (const id of splitIds) {
                        trajectoryStore.clearInterruptedCheckpoint(target, {
                            phase: 'after_turn',
                            triggerId: id,
                        });
                    }
                    trajectoryStore.saveToHost(bridge);
                    await rerunAfterTurnImpl(target, { triggerIds: splitIds, force: true });
                    return;
                }

                const existingCps = trajectoryStore.listInterruptedCheckpoints({
                    target,
                    phase: 'after_turn',
                });
                for (const cp of existingCps.values()) {
                    trajectoryStore.clearInterruptedCheckpoint(target, {
                        phase: 'after_turn',
                        triggerId: cp.triggerId,
                    });
                }
                trajectoryStore.saveToHost(bridge);
                await rerunAfterTurnImpl(target);
            }
        },

        rerunAfterTurn: rerunAfterTurnImpl,

        async resumeTurn(targetInput: MessageTarget): Promise<void> {
            const target = resolveValidTarget(targetInput);
            const handle = getInterceptorHandle();
            if (!handle) {
                throw new Error('Agentic interceptor is not initialized.');
            }
            const cp = trajectoryStore.getInterruptedCheckpoint(target);
            const priorStepCount = Array.isArray(cp?.priorToolSteps)
                ? cp.priorToolSteps.length
                : undefined;
            if (priorStepCount !== undefined && priorStepCount > 0) {
                await handle.resumeTakeoverTurn(target, { initialStepCount: priorStepCount });
            } else {
                await handle.resumeTakeoverTurn(target);
            }
        },

        async cancelBackgroundTask(taskId: string): Promise<void> {
            orchestrator.cancelBackgroundTask(taskId, 'Cancelled from Agentic console');
            getAppStore()?.setBackgroundTasks(barrierCoordinator.listTasks());
        },

        bypassTurnBarriers(): boolean {
            return orchestrator.bypassTurnBarriers();
        },

        readChatVariables(): Record<string, unknown> {
            return bridge.readChatVariables?.() ?? {};
        },

        async saveSettings(nextSettings: Settings): Promise<void> {
            const prevCustomToolsJson = JSON.stringify(
                resolveActivePreset(getSettings()).customTools,
            );
            const updated = setSettings(nextSettings, !isSuppressingSave());
            const nextCustomToolsJson = JSON.stringify(
                resolveActivePreset(updated).customTools,
            );
            if (prevCustomToolsJson !== nextCustomToolsJson) {
                await syncTools();
            }
        },

        async importPresetOrConfig(
            rawJson: unknown,
            options?: { presetName?: string },
        ): Promise<ImportPresetResult> {
            const prevSettings = getSettings();

            if (isLegacyCustomGenerationData(rawJson)) {
                const migrated = migrateFromCustomGeneration(rawJson);
                const mergedPresets = {
                    ...prevSettings.presets,
                    ...migrated.settings.presets,
                };
                const mergedConnections = {
                    ...prevSettings.connections,
                    ...migrated.settings.connections,
                };
                const importedPreset = resolveActivePreset(migrated.settings);
                const nextSettings = setSettings({
                    ...prevSettings,
                    presets: mergedPresets,
                    connections: mergedConnections,
                    currentPresetId: importedPreset.id,
                });
                await syncTools();
                return {
                    settings: nextSettings,
                    preset: importedPreset,
                    report: migrated.report,
                    message: t('已迁移导入 CustomGeneration 配置（预设 {count} 个）', {
                        count: Object.keys(migrated.settings.presets).length,
                    }),
                };
            }

            if (validatePresetImport(rawJson).ok) {
                const imported = importPreset(rawJson);
                const nextPresets = { ...prevSettings.presets };
                let primaryPreset = imported.presets[0];
                for (let index = 0; index < imported.presets.length; index++) {
                    const item = imported.presets[index];
                    const resolvedName =
                        index === 0 && options?.presetName?.trim()
                            ? options.presetName.trim()
                            : item.name;
                    const presetCopy: Preset = { ...item, name: resolvedName };
                    nextPresets[presetCopy.id] = presetCopy;
                    if (index === 0) {
                        primaryPreset = presetCopy;
                    }
                }
                const nextConnections = { ...prevSettings.connections };
                if (imported.connection && !(imported.connection.id in nextConnections)) {
                    nextConnections[imported.connection.id] = imported.connection;
                }
                const nextSettings = setSettings({
                    ...prevSettings,
                    presets: nextPresets,
                    connections: nextConnections,
                    currentPresetId: primaryPreset?.id ?? prevSettings.currentPresetId,
                });
                await syncTools();
                return {
                    settings: nextSettings,
                    preset: primaryPreset,
                    connection: imported.connection,
                    message: t('已导入预设：{name}', { name: primaryPreset?.name ?? 'Preset' }),
                };
            }

            if (validateSettingsImport(rawJson).ok) {
                const full = importSettings(rawJson);
                const nextSettings = setSettings(full);
                await syncTools();
                return {
                    settings: nextSettings,
                    preset: resolveActivePreset(nextSettings),
                    message: t('已导入完整 Agentic 配置。'),
                };
            }

            if (validateConnectionsImport(rawJson).ok) {
                const imported = importConnections(rawJson);
                const nextConnections = { ...prevSettings.connections };
                for (const [connId, conn] of Object.entries(imported.connections)) {
                    const existingKey = nextConnections[connId]?.apiKey;
                    nextConnections[connId] = {
                        ...conn,
                        apiKey: conn.apiKey || existingKey || '',
                    };
                }
                const nextSettings = setSettings({
                    ...prevSettings,
                    connections: nextConnections,
                    currentConnectionId:
                        imported.currentConnectionId in nextConnections
                            ? imported.currentConnectionId
                            : prevSettings.currentConnectionId,
                });
                return {
                    settings: nextSettings,
                    message: t('已导入 {count} 条 API 连接配置。', {
                        count: Object.keys(imported.connections).length,
                    }),
                };
            }

            const promptsValidation = validatePromptsImport(rawJson);
            if (promptsValidation.ok) {
                const built = buildPresetFromPromptsImport(promptsValidation.data, {
                    presetName: options?.presetName,
                });
                let uniqueId = built.id;
                if (uniqueId in prevSettings.presets) {
                    let suffix = 2;
                    while (`${built.id}_${suffix}` in prevSettings.presets) {
                        suffix += 1;
                    }
                    uniqueId = `${built.id}_${suffix}`;
                }
                const presetCopy: Preset = { ...built, id: uniqueId };
                const nextSettings = setSettings({
                    ...prevSettings,
                    presets: {
                        ...prevSettings.presets,
                        [presetCopy.id]: presetCopy,
                    },
                    currentPresetId: presetCopy.id,
                });
                await syncTools();
                return {
                    settings: nextSettings,
                    preset: presetCopy,
                    message: t('已导入 ST-Agentic 提示词预设：{name}', { name: presetCopy.name }),
                };
            }

            if (isSillyTavernOpenAIPreset(rawJson)) {
                const imported = importSillyTavernOpenAIPreset(rawJson, {
                    presetName: options?.presetName,
                });
                const importedDecls = imported.preset.presetVariables ?? [];
                const rawVarValues = isPlainRecord(rawJson)
                    && isPlainRecord((rawJson as Record<string, unknown>).extensions)
                    ? ((rawJson as Record<string, unknown>).extensions as Record<string, unknown>).presetVariableValues
                    : undefined;
                let nextPresetVariableValues = prevSettings.presetVariableValues;
                if (importedDecls.length > 0 && isPlainRecord(rawVarValues)) {
                    const baseValues = resolvePresetVariableValues(
                        importedDecls,
                        prevSettings.presetVariableValues?.[imported.preset.id],
                    );
                    const merged = normalizePresetVariableOverrides(
                        { ...baseValues, ...rawVarValues },
                        importedDecls,
                    );
                    nextPresetVariableValues = { ...(prevSettings.presetVariableValues ?? {}) };
                    if (Object.keys(merged).length > 0) {
                        nextPresetVariableValues[imported.preset.id] = merged;
                    } else {
                        delete nextPresetVariableValues[imported.preset.id];
                    }
                }
                const nextSettings = setSettings({
                    ...prevSettings,
                    presets: {
                        ...prevSettings.presets,
                        [imported.preset.id]: imported.preset,
                    },
                    currentPresetId: imported.preset.id,
                    ...(nextPresetVariableValues ? { presetVariableValues: nextPresetVariableValues } : {}),
                });
                await syncTools();
                return {
                    settings: nextSettings,
                    preset: imported.preset,
                    report: imported.report,
                    message: t('已导入 SillyTavern OpenAI 预设：{name}', {
                        name: imported.preset.name,
                    }),
                };
            }

            throw new Error(
                t('无法识别的 JSON 格式：请提供 Agentic 预设/设置、Connections 或 SillyTavern OpenAI 预设。'),
            );
        },

        async exportPresetJson(presetId: string, includeConnection = false): Promise<string> {
            const settings = getSettings();
            const preset = settings.presets[presetId] ?? resolveActivePreset(settings);
            const connId = preset.agents[preset.mainAgentId]?.connectionId ?? settings.currentConnectionId;
            const connection = includeConnection ? settings.connections[connId] : undefined;
            return JSON.stringify(
                exportPreset(preset, { includeConnection: connection }),
                null,
                2,
            );
        },

        async getEmbeddedCardStatus(): Promise<EmbeddedCardStatus> {
            return await getEmbeddedCardStatus();
        },

        async embedPresetToCard(presetId: string): Promise<string> {
            return await embedPresetToCard(presetId, undefined, { store: getAppStore() });
        },

        async embedFilesToCard(files: Record<string, string>): Promise<string> {
            return await embedFilesToCard(files);
        },

        async importEmbeddedFromCard() {
            const result = await importEmbeddedFromCard(undefined, {
                store: getAppStore(),
                bridge,
                dataStore: store,
            });
            await syncTools();
            return result;
        },

        async testConnection(connection: ApiConnection): Promise<ConnectionTestResult> {
            const startedAt = performance.now();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15_000);
            try {
                const response = await transport.complete({
                    connectionId: connection.id,
                    connection,
                    messages: [{ role: 'user', content: 'Reply with OK.' }],
                    tools: [],
                    stream: false,
                    signal: controller.signal,
                });
                const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
                const cacheSupport =
                    response.usage?.cachedTokens
                        ? `cachedTokens=${response.usage.cachedTokens}`
                        : `${connection.providerFormat}:${connection.model}`;
                return {
                    ok: true,
                    latencyMs,
                    message: t('连接成功 ({latencyMs}ms · {model})', {
                        latencyMs,
                        model: connection.model,
                    }),
                    cacheSupport,
                };
            } catch (error) {
                const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
                const msg = error instanceof Error ? error.message : String(error);
                return {
                    ok: false,
                    latencyMs,
                    message: t('连接失败 ({latencyMs}ms)：{error}', { latencyMs, error: msg }),
                };
            } finally {
                clearTimeout(timer);
            }
        },

        async fetchModels(connection: ApiConnection): Promise<ConnectionModelsResult> {
            const startedAt = performance.now();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15_000);
            try {
                const models = await transport.listModels({
                    connectionId: connection.id,
                    connection,
                    signal: controller.signal,
                });
                const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
                return {
                    ok: true,
                    latencyMs,
                    models,
                    message:
                        models.length > 0
                            ? t('已获取 {count} 个可用模型 ({latencyMs}ms)', {
                                count: models.length,
                                latencyMs,
                            })
                            : t('接口连接正常，但返回了 0 个模型 ({latencyMs}ms)', { latencyMs }),
                };
            } catch (error) {
                const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
                const msg = error instanceof Error ? error.message : String(error);
                return {
                    ok: false,
                    latencyMs,
                    models: [],
                    message: t('获取模型列表失败 ({latencyMs}ms)：{error}', {
                        latencyMs,
                        error: msg,
                    }),
                };
            } finally {
                clearTimeout(timer);
            }
        },

        async testToolInSandbox(
            tool: CustomToolConfig | { name: string; code?: string; commandTemplate?: string },
            argsJson: string,
            targetInput?: MessageTarget,
        ): Promise<ToolTestResult> {
            const startedAt = performance.now();
            const target = resolveTarget(targetInput);
            const createdTestSandboxIds: string[] = [];
            try {
                const parsedArgs: unknown = argsJson.trim() ? JSON.parse(argsJson) : {};
                const argsRecord = isPlainObject(parsedArgs) ? parsedArgs : {};
                const ctx = createToolExecutionContext({
                    bridge,
                    vfs,
                    store,
                    sideGen,
                    target,
                    signal: AbortSignal.timeout(15_000),
                    staged: false,
                    source: 'sandbox-test',
                });

                let resultValue: unknown;
                if ('kind' in tool && tool.kind === 'slash_bridge') {
                    const def = compileSlashBridgeTool(tool);
                    resultValue = await def.execute(argsRecord, ctx);
                } else if ('kind' in tool && tool.kind === 'js') {
                    const testSandboxId = `sandbox_test:${Date.now()}_${Math.random().toString(36).slice(2, 8)}:${tool.id?.trim() || tool.name?.trim() || 'custom'}`;
                    createdTestSandboxIds.push(testSandboxId);
                    const defs = await compileCustomToolConfig(tool, sandbox, {
                        sandboxId: testSandboxId,
                        timeoutMs: 15_000,
                    });
                    const picked = defs.find((d) => d.name === tool.name) ?? defs[0];
                    resultValue = await picked.execute(argsRecord, ctx);
                } else if ('commandTemplate' in tool && tool.commandTemplate?.trim()) {
                    const tempSlash: CustomToolConfig = {
                        id: `test_slash_${tool.name}`,
                        name: tool.name,
                        kind: 'slash_bridge',
                        description: tool.name,
                        enabled: true,
                        commandTemplate: tool.commandTemplate,
                    };
                    const def = compileSlashBridgeTool(tempSlash);
                    resultValue = await def.execute(argsRecord, ctx);
                } else if ('code' in tool && tool.code?.trim()) {
                    if (/defineTool\s*\(/.test(tool.code)) {
                        const testSandboxId = `sandbox_test:${Date.now()}_${Math.random().toString(36).slice(2, 8)}:ad_hoc:${tool.name?.trim() || 'tool'}`;
                        createdTestSandboxIds.push(testSandboxId);
                        const tempJs: CustomToolConfig = {
                            id: `test_js_${tool.name}`,
                            name: tool.name,
                            kind: 'js',
                            description: tool.name,
                            enabled: true,
                            code: tool.code,
                            allowNetwork: true,
                        };
                        const defs = await compileCustomToolConfig(tempJs, sandbox, {
                            sandboxId: testSandboxId,
                            timeoutMs: 15_000,
                        });
                        const picked = defs.find((d) => d.name === tool.name) ?? defs[0];
                        resultValue = await picked.execute(argsRecord, ctx);
                    } else {
                        resultValue = await sandbox.evaluateScript(tool.code, ctx, {
                            id: `test_script_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${tool.name}`,
                            allowNetwork: true,
                            timeoutMs: 15_000,
                        });
                    }
                } else {
                    const outputText = await toolRegistry.executeToolCallText(tool.name, argsJson, ctx);
                    return {
                        ok: true,
                        durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
                        output: outputText,
                        target,
                    };
                }

                const output =
                    typeof resultValue === 'string'
                        ? resultValue
                        : JSON.stringify(resultValue ?? null, null, 2);
                return {
                    ok: true,
                    durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
                    output,
                    target,
                };
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                return {
                    ok: false,
                    durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
                    output: '',
                    error: msg,
                    target,
                };
            } finally {
                for (const sbId of createdTestSandboxIds) {
                    sandbox.dispose(sbId);
                }
            }
        },

        async listClassifiedLoreEntries(
            overrides?: Record<string, WICategory>,
        ): Promise<{ entries: ClassifiedLoreEntry[]; isHollowCard: boolean }> {
            const lorebooks = await bridge.listEnabledLorebooks();
            const activePreset = resolveActivePreset(getSettings());
            const classified = classifier.classifyLorebooks(lorebooks, {
                overrides: overrides ?? activePreset.wiRouterOverrides,
            });
            const isHollowCard = classifier.isHollowCharacterCard(bridge.getCharacterFields());
            return {
                entries: classified.all,
                isHollowCard,
            };
        },

        getHostLuminance() {
            return bridge.getHostLuminance();
        },

        subscribeEvents(listener) {
            return traceLogger.subscribe(listener);
        },

        ...(assistantRuntime
            ? { assistantRuntime }
            : assistantRunner
                ? { assistantRuntime: assistantRunner }
                : {}),
    };
}

interface HostMountController {
    sync(): void;
    dispose(): void;
}

function setupHostUiContainers(appStore: AppStore): HostMountController {
    let unmountSettings: (() => void) | null = null;
    let unmountMenu: (() => void) | null = null;
    let disposed = false;

    const ensureSettingsCardMounted = (): HTMLElement | null => {
        if (disposed) {
            return null;
        }
        const container =
            document.getElementById('extensions_settings')
            ?? document.getElementById('extensions_settings2');
        if (!container) {
            return null;
        }
        if (!container.querySelector('[data-agentic-settings-mount]')) {
            unmountSettings?.();
            unmountSettings = mountExtensionsSettingsCard(container, appStore);
        }
        return container;
    };

    const ensureMenuMounted = (): HTMLElement | null => {
        if (disposed) {
            return null;
        }
        const menu = document.getElementById('extensionsMenu');
        if (!menu) {
            return null;
        }
        if (!menu.querySelector('[data-agentic-menu-item]')) {
            unmountMenu?.();
            unmountMenu = mountExtensionsMenuItems(menu, appStore);
        }
        return menu;
    };

    const observedContainers = new WeakSet<Element>();
    const containerObserver = new MutationObserver(() => {
        syncMounts();
    });

    const attachObservers = (): void => {
        const settingsEl = ensureSettingsCardMounted();
        if (settingsEl && !observedContainers.has(settingsEl)) {
            observedContainers.add(settingsEl);
            containerObserver.observe(settingsEl, { childList: true });
        }
        const menuEl = ensureMenuMounted();
        if (menuEl && !observedContainers.has(menuEl)) {
            observedContainers.add(menuEl);
            containerObserver.observe(menuEl, { childList: true });
        }
    };

    const syncMounts = (): void => {
        if (disposed) {
            return;
        }
        attachObservers();
    };

    syncMounts();

    let bodyObserver: MutationObserver | null = null;
    if (
        typeof document !== 'undefined'
        && document.body
        && (!document.getElementById('extensions_settings') || !document.getElementById('extensionsMenu'))
    ) {
        bodyObserver = new MutationObserver(() => {
            attachObservers();
            if (
                document.getElementById('extensions_settings')
                && document.getElementById('extensionsMenu')
            ) {
                bodyObserver?.disconnect();
                bodyObserver = null;
            }
        });
        bodyObserver.observe(document.body, { childList: true, subtree: true });
    }

    const onDocumentClick = (event: MouseEvent): void => {
        const target = event.target as Element | null;
        if (target?.closest?.('#extensionsMenuButton')) {
            queueMicrotask(syncMounts);
        }
    };
    document.addEventListener('click', onDocumentClick);

    return {
        sync: syncMounts,
        dispose: () => {
            disposed = true;
            document.removeEventListener('click', onDocumentClick);
            containerObserver.disconnect();
            bodyObserver?.disconnect();
            unmountSettings?.();
            unmountMenu?.();
        },
    };
}

export interface RehydrateCapsulesDeps {
    getSettings: () => Settings;
    trajectoryStore: TrajectoryStore;
    barrierCoordinator: BarrierCoordinator;
    traceLogger: TraceLogger;
    appStore: AppStore;
    uiServices: AgenticUIServices;
    isTakeoverActive: () => boolean;
    chatMessages?: readonly unknown[];
}

export function rehydrateMessageCapsulesForHost(
    deps: RehydrateCapsulesDeps,
    explicitMessageId?: number,
): void {
    const chatMessages = deps.chatMessages ?? (Array.isArray(chat) ? chat : []);
    if (typeof document === 'undefined' || !Array.isArray(chatMessages) || chatMessages.length === 0) {
        return;
    }

    const {
        trajectoryStore,
        barrierCoordinator,
        traceLogger,
        appStore,
        uiServices,
        isTakeoverActive,
    } = deps;
    const currentSettings = deps.getSettings();

    const indices: number[] =
        explicitMessageId !== undefined
            ? Number.isInteger(explicitMessageId)
              && explicitMessageId >= 0
              && explicitMessageId < chatMessages.length
                ? [explicitMessageId]
                : []
            : chatMessages.map((_, idx) => idx);

    const hasTargetCheckpoint = (target: MessageTarget): boolean =>
        trajectoryStore
            .listAgentIds()
            .filter((id) => !id.startsWith('side:') && !id.startsWith('assistant:'))
            .some((agentId) => trajectoryStore.getCheckpoint(target, agentId) !== undefined);

    const autoHide = currentSettings.capsulePersistMode !== 'keep';
    const isRunModeOff = currentSettings.runMode === 'off';
    const allTraces = traceLogger.listTraces();

    const clearAndRemoveCapsule = (capsule: AgenticCapsuleElement): void => {
        capsule.setState({
            status: 'idle',
            stage: undefined,
            stageDetail: undefined,
            stageLabel: undefined,
            waitingTasks: [],
            failedTasks: [],
            canResume: false,
            interruptedReason: undefined,
            errorMessage: '',
            summary: '',
            onResume: undefined,
            onBypassWaiting: undefined,
            onRetryFailed: undefined,
        });
        capsule.disconnectStore();
        capsule.remove();
    };

    for (const messageId of indices) {
        const rawMsg = chatMessages[messageId] as
            | { is_user?: unknown; is_system?: unknown; swipe_id?: unknown }
            | undefined;
        if (!rawMsg || rawMsg.is_system) {
            continue;
        }

        const mesElement = document.querySelector<HTMLElement>(
            `#chat .mes[mesid="${messageId}"]`,
        );
        if (!mesElement) {
            continue;
        }

        const swipeId =
            typeof rawMsg.swipe_id === 'number'
            && Number.isInteger(rawMsg.swipe_id)
            && rawMsg.swipe_id >= 0
                ? rawMsg.swipe_id
                : 0;
        const msgTarget: MessageTarget = { messageId, swipeId };

        const interruptedCp = trajectoryStore.getInterruptedCheckpoint(msgTarget);
        const matchingTasks = barrierCoordinator.listTasks({
            target: msgTarget,
        });
        const activeTasks = matchingTasks.filter(
            (task) => task.state === 'queued' || task.state === 'running',
        );
        const hasActiveTasks = activeTasks.length > 0;
        const derived = deriveCapsuleTraceState(allTraces, msgTarget);
        const unresolvedErroredTasks = deriveUnresolvedErroredBackgroundTasks(
            matchingTasks,
            derived.mainlineTraces,
        );
        const hasRunningTrace = derived.runningTraces.length > 0;
        const hasUnresolvedErrors =
            derived.unresolvedErrorTraces.length > 0 || unresolvedErroredTasks.length > 0;
        const existingCapsule =
            mesElement.querySelector<AgenticCapsuleElement>('agentic-capsule');

        if (
            rawMsg.is_user
            && !interruptedCp
            && !hasActiveTasks
            && !hasRunningTrace
            && !hasUnresolvedErrors
        ) {
            if (existingCapsule) {
                clearAndRemoveCapsule(existingCapsule);
            }
            continue;
        }

        const existingCapsuleState = existingCapsule?.getState();
        const isLiveTakeoverOnSameSwipe = Boolean(
            existingCapsule
            && existingCapsuleState
            && existingCapsuleState.messageId === messageId
            && existingCapsuleState.swipeId === swipeId
            && isTakeoverActive()
            && (
                existingCapsuleState.status === 'waiting'
                || existingCapsuleState.status === 'retrieving'
                || existingCapsuleState.status === 'streaming'
                || existingCapsuleState.status === 'retrying'
            ),
        );

        if (interruptedCp) {
            const capsule =
                existingCapsule
                ?? (document.createElement('agentic-capsule') as AgenticCapsuleElement);
            placeAgenticCapsule(
                mesElement,
                capsule,
                currentSettings.capsulePosition ?? 'bottom',
            );
            capsule.connectStore(appStore, msgTarget);
            capsule.setState({
                status: 'interrupted',
                canResume: true,
                interruptedReason: interruptedCp.reason,
                stepCount: interruptedCp.priorToolSteps?.length ?? 0,
                summary: '',
                failedTasks: [],
                errorMessage: interruptedCp.errorMessage ?? '',
                onResume: () => uiServices.resumeTurn?.(msgTarget),
                onRetryFailed: undefined,
            });
            continue;
        }

        if (hasActiveTasks || hasRunningTrace) {
            if (isLiveTakeoverOnSameSwipe) {
                continue;
            }
            const runningFallbackLabel = !hasActiveTasks
                ? (derived.runningTraces.length === 1
                    ? t('正在处理后台任务 · {label}', {
                        label: resolveTraceTaskLabel(derived.runningTraces[0]),
                    })
                    : derived.runningTraces.length > 1
                        ? t('正在处理 {count} 个后台任务', {
                            count: derived.runningTraces.length,
                        })
                        : undefined)
                : undefined;
            const capsule =
                existingCapsule
                ?? (document.createElement('agentic-capsule') as AgenticCapsuleElement);
            placeAgenticCapsule(
                mesElement,
                capsule,
                currentSettings.capsulePosition ?? 'bottom',
            );
            capsule.connectStore(appStore, msgTarget);
            capsule.setState({
                status: 'background-running',
                stage: undefined,
                stageDetail: undefined,
                stageLabel: runningFallbackLabel,
                canResume: false,
                interruptedReason: undefined,
                failedTasks: [],
                errorMessage: '',
                summary: '',
                onResume: undefined,
                onRetryFailed: undefined,
            });
            continue;
        }

        if (hasUnresolvedErrors) {
            const failedTasks: CapsuleFailedTaskSummary[] = [
                ...derived.unresolvedErrorTraces.map((tr) => ({
                    identityKey: getTraceTaskIdentityKeys(tr)[0] ?? `${tr.phase}::${tr.runId}`,
                    label: resolveTraceTaskLabel(tr),
                    error: tr.error,
                    runId: tr.runId,
                    taskId: tr.taskId,
                    phase: tr.phase,
                    triggerId: tr.triggerId,
                })),
                ...unresolvedErroredTasks.map((task) => ({
                    identityKey: `${task.phase}::${task.agentProfileId || 'background'}::${task.taskId}`,
                    label: task.label?.trim() || t('后台任务'),
                    error: task.error,
                    taskId: task.taskId,
                    phase: task.phase,
                })),
            ];
            const capsule =
                existingCapsule
                ?? (document.createElement('agentic-capsule') as AgenticCapsuleElement);
            placeAgenticCapsule(
                mesElement,
                capsule,
                currentSettings.capsulePosition ?? 'bottom',
            );
            capsule.connectStore(appStore, msgTarget);
            capsule.setState({
                status: 'error',
                stage: undefined,
                stageDetail: undefined,
                stageLabel: undefined,
                waitingTasks: [],
                canResume: false,
                interruptedReason: undefined,
                failedTasks,
                errorMessage:
                    failedTasks[0]?.error
                    ?? derived.unresolvedErrorTraces[0]?.error
                    ?? '',
                summary: '',
                onResume: undefined,
                onBypassWaiting: undefined,
                onRetryFailed: async () => {
                    const latestDerived = deriveCapsuleTraceState(
                        traceLogger.listTraces(),
                        msgTarget,
                    );
                    const afterTurnTriggerIds = new Set<string>();
                    const otherTraces: AgentRunTrace[] = [];
                    for (const tr of latestDerived.unresolvedErrorTraces) {
                        if (tr.phase === 'after_turn' && tr.triggerId) {
                            for (const id of tr.triggerId
                                .split(',')
                                .map((s) => s.trim())
                                .filter(Boolean)) {
                                afterTurnTriggerIds.add(id);
                            }
                        } else {
                            otherTraces.push(tr);
                        }
                    }
                    if (afterTurnTriggerIds.size > 0) {
                        await uiServices.rerunAfterTurn(msgTarget, {
                            triggerIds: Array.from(afterTurnTriggerIds),
                            force: true,
                        });
                    }
                    for (const tr of otherTraces) {
                        if (uiServices.retryTrace) {
                            await uiServices.retryTrace(tr);
                        }
                    }
                    if (afterTurnTriggerIds.size === 0 && otherTraces.length === 0) {
                        await uiServices.rerunAfterTurn(msgTarget, { force: true });
                    }
                    await appStore.refreshTraces().catch(() => {});
                    rehydrateMessageCapsulesForHost(deps, messageId);
                },
            });
            continue;
        }

        if (isRunModeOff && !hasRunningTrace) {
            if (existingCapsule) {
                clearAndRemoveCapsule(existingCapsule);
            }
            continue;
        }

        if (autoHide) {
            if (existingCapsule) {
                const existingState = existingCapsule.getState();
                const keepExistingOnSameSwipe =
                    existingState.messageId === messageId
                    && existingState.swipeId === swipeId
                    && (
                        (existingState.status === 'error' && derived.mainlineTraces.length === 0)
                        || (
                            (isTakeoverActive() || hasRunningTrace)
                            && (
                                existingState.status === 'waiting'
                                || existingState.status === 'retrieving'
                                || existingState.status === 'streaming'
                                || existingState.status === 'retrying'
                            )
                        )
                    );
                if (!keepExistingOnSameSwipe) {
                    clearAndRemoveCapsule(existingCapsule);
                }
            }
            continue;
        }

        if (
            !isRunModeOff
            && (hasTargetCheckpoint(msgTarget) || derived.completedTraces.length > 0)
        ) {
            const capsule =
                existingCapsule
                ?? (document.createElement('agentic-capsule') as AgenticCapsuleElement);
            placeAgenticCapsule(
                mesElement,
                capsule,
                currentSettings.capsulePosition ?? 'bottom',
            );
            capsule.setState({
                status: 'done',
                canResume: false,
                interruptedReason: undefined,
                failedTasks: [],
                errorMessage: '',
                summary: '',
                onResume: undefined,
                onRetryFailed: undefined,
            });
            capsule.connectStore(appStore, msgTarget);
        } else if (existingCapsule) {
            const existingState = existingCapsule.getState();
            const keepLiveTakeover =
                existingState.messageId === messageId
                && existingState.swipeId === swipeId
                && (isTakeoverActive() || hasRunningTrace)
                && (
                    existingState.status === 'waiting'
                    || existingState.status === 'retrieving'
                    || existingState.status === 'streaming'
                    || existingState.status === 'retrying'
                );
            if (!keepLiveTakeover) {
                clearAndRemoveCapsule(existingCapsule);
            }
        }
    }
}

if (typeof jQuery === 'function') {
jQuery(async () => {
    try {
        // Initialize UI locale strictly from SillyTavern's active locale BEFORE mounting any host menus/capsules/shell.
        setLocale(resolveAgenticLocale(detectHostLocaleRaw()));

        await initXxHash();

        const runtimeRefs: {
            vfs?: VirtualFileSystem;
            store?: ChatDataStore;
            appStore?: AppStore;
            interceptorHandle?: AgenticInterceptorHandle;
            companionHooksHandle?: CompanionHooksHandle;
            rehydrateCapsules?: (explicitMessageId?: number) => void;
        } = {};

        const hostErrorLog = new HostErrorLog();
        let recordHostError: (input: HostErrorInput) => void = () => {};

        const reportedCompatWarnings = new Set<string>();
        const reportCompatWarning = (code: string, message: string): void => {
            if (reportedCompatWarnings.has(code)) {
                return;
            }
            reportedCompatWarnings.add(code);
            console.warn(`[ST-Agentic] ${message}`);
            runtimeRefs.appStore?.pushToast(message, 'warning');
        };

        const bridge = new STHostBridge({
            extensionKey: DEFAULT_EXTENSION_SETTINGS_KEY,
            executeSlashCommand: executeStSlashCommand,
            createPromptInjectionSession: createHostPromptInjectionSession,
            getEjsFeatures: getEjsTemplateFeatures,
            reportCompatWarning,
            evaluateOptionalEjs: async (text: string, vars?: Record<string, unknown>, options?) => {
                try {
                    return await evaluateOptionalEjs(
                        text,
                        vars,
                        createEjsVfsHelpers(
                            () => runtimeRefs.vfs,
                            () => runtimeRefs.store,
                            () => resolveValidTarget(runtimeRefs.appStore?.getSnapshot().activeTarget),
                        ),
                        {
                            ...options,
                            onCompatWarning: reportCompatWarning,
                        },
                    );
                } catch (error) {
                    if (!isAbortError(error)) {
                        const described = describeHostError(error);
                        recordHostError({
                            source: 'agentic_ejs_eval',
                            phase: 'bridge_evaluate',
                            message: described.message,
                            name: described.name,
                            ...(described.stack ? { stack: described.stack } : {}),
                        });
                    }
                    throw error;
                }
            },
        });

        registerBuiltinEjsPromptTransformHook({
            eventSource: eventSource as unknown as Parameters<
                typeof registerBuiltinEjsPromptTransformHook
            >[0]['eventSource'],
            getExtraHelpers: () =>
                createEjsVfsHelpers(
                    () => runtimeRefs.vfs,
                    () => runtimeRefs.store,
                    () => resolveValidTarget(runtimeRefs.appStore?.getSnapshot().activeTarget),
                ),
            onCompatWarning: reportCompatWarning,
            onEvalError: (error, payload) => {
                const described = describeHostError(error);
                const where = payload.meta.path
                    ?? payload.meta.blockName
                    ?? (payload.meta.lore ? `${payload.meta.lore.world}.${payload.meta.lore.comment}` : undefined)
                    ?? payload.meta.toolName
                    ?? payload.source;
                const meta: Record<string, unknown> = {
                    transformSource: payload.source,
                    layer: payload.layer,
                    ...(payload.meta.phase ? { phase: payload.meta.phase } : {}),
                    ...(payload.meta.agentId ? { agentId: payload.meta.agentId } : {}),
                    ...(payload.meta.blockId ? { blockId: payload.meta.blockId } : {}),
                    ...(payload.meta.blockName ? { blockName: payload.meta.blockName } : {}),
                    ...(payload.meta.path ? { path: payload.meta.path } : {}),
                    ...(payload.meta.toolName ? { toolName: payload.meta.toolName } : {}),
                    ...(payload.meta.lore
                        ? {
                            lore: {
                                world: payload.meta.lore.world,
                                uid: payload.meta.lore.uid,
                                comment: payload.meta.lore.comment,
                            },
                        }
                        : {}),
                };
                recordHostError({
                    source: 'agentic_ejs_transform',
                    phase: payload.meta.phase ?? 'prompt_transform',
                    where,
                    target: payload.meta.target,
                    message: described.message,
                    name: described.name,
                    ...(described.stack ? { stack: described.stack } : {}),
                    meta,
                });
            },
        });

        const initial = loadOrMigrateSettings();
        let currentSettings = initial.settings;

        const store = new ChatDataStore(bridge);
        runtimeRefs.store = store;
        bridge.setStore(store);
        bridge.setSettingsGetter(() => currentSettings);

        const dataCompactor = new DataCompactor(bridge);
        const regexPipeline = new RegexPipeline(resolveActivePreset(currentSettings).regexRules);
        const loreReadEvaluator = new LoreReadEvaluator(bridge, {
            getOverride: (world, uid, target) =>
                store.get(DATA_NAMESPACES.WORLDINFO, worldInfoKey(world, uid), {
                    target,
                    includeStaged: true,
                })?.content ?? null,
            applyLoreReadRegex: (text) =>
                regexPipeline.run(text, { stage: 'lore_read', sender: 'lore' }),
        });
        const loreTimedEffects = new LoreTimedEffectTracker();
        const tailRadar = new TailRadar(loreReadEvaluator, {
            timedEffectTracker: loreTimedEffects,
        });
        const classifier = new WIClassifier();
        const decoratorCompiler = new DecoratorCompiler();
        const vfs = new VirtualFileSystem({
            bridge,
            store,
            loreReadHook: loreReadEvaluator.toLoreReadHook(),
            getPresetFiles: () => resolveActivePreset(currentSettings).files,
        });
        runtimeRefs.vfs = vfs;

        const traceLogger = new TraceLogger();
        traceLogger.setActiveChat(bridge.getChatId?.());

        const sanitizeHostErrorMeta = (raw: unknown): Record<string, unknown> | undefined => {
            if (!isPlainObject(raw)) {
                return undefined;
            }
            const sanitized: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(raw)) {
                if (
                    value === null
                    || typeof value === 'string'
                    || typeof value === 'number'
                    || typeof value === 'boolean'
                ) {
                    sanitized[key] = value;
                }
            }
            return Object.keys(sanitized).length > 0 ? sanitized : undefined;
        };

        recordHostError = (input: HostErrorInput): void => {
            hostErrorLog.record({
                ...input,
                chatId: input.chatId ?? traceLogger.getActiveChat(),
                mode: input.mode ?? currentSettings.runMode,
                target: input.target ?? resolveValidTarget(runtimeRefs.appStore?.getSnapshot().activeTarget),
            });
        };

        let unbindPromptTemplateErrors: (() => void) | undefined = bindPromptTemplateErrorEvents({
            onError: (detail) => {
                const described = detail.error !== undefined
                    ? describeHostError(detail.error)
                    : undefined;
                const message = typeof detail.message === 'string' && detail.message
                    ? detail.message
                    : described?.message ?? 'Unknown template error';
                const name = typeof detail.name === 'string' && detail.name
                    ? detail.name
                    : described?.name ?? 'Error';
                const stack = typeof detail.stack === 'string'
                    ? detail.stack
                    : described?.stack;
                const meta = sanitizeHostErrorMeta(detail.meta);
                recordHostError({
                    source: 'st_prompt_template',
                    phase: typeof detail.phase === 'string' && detail.phase ? detail.phase : 'unknown',
                    where: typeof detail.where === 'string' && detail.where ? detail.where : undefined,
                    message,
                    name,
                    ...(stack ? { stack } : {}),
                    ...(meta ? { meta } : {}),
                });
            },
        });
        const sandboxLifecycle = new SandboxLifecycleManager();
        const sandbox = new IframeJsSandbox({ lifecycle: sandboxLifecycle });
        const mainlineSpillStore = new TransientToolSpillStore();
        const toolRegistry = createBuiltinToolRegistry();
        toolRegistry.setOutputGateOptions({ spillStore: mainlineSpillStore });

        const registeredCustomToolNames = new Set<string>();
        let toolSyncGeneration = 0;

        const syncCustomAndLoreTools = async (): Promise<void> => {
            const gen = ++toolSyncGeneration;
            for (const name of registeredCustomToolNames) {
                if (!BUILTIN_TOOL_NAME_SET.has(name)) {
                    toolRegistry.unregister(name);
                }
            }
            registeredCustomToolNames.clear();

            const activePreset = resolveActivePreset(currentSettings);
            const safeCustomConfigs = activePreset.customTools.filter(
                (tool) => !BUILTIN_TOOL_NAME_SET.has(tool.name.trim()),
            );

            try {
                const customRes = await registerCustomTools(toolRegistry, safeCustomConfigs, sandbox);
                if (gen !== toolSyncGeneration) {
                    return;
                }
                for (const name of customRes.registered) {
                    registeredCustomToolNames.add(name);
                }
                for (const err of customRes.errors) {
                    console.warn(`[Agentic] Failed to compile custom tool "${err.name}": ${err.error}`);
                }
            } catch (error) {
                console.warn('[Agentic] Custom tool registration error:', error);
            }

            try {
                const lorebooks = await bridge.listEnabledLorebooks();
                if (gen !== toolSyncGeneration) {
                    return;
                }
                const compiled = decoratorCompiler.compile(
                    Array.from(lorebooks.values()).flat(),
                    { preset: activePreset },
                );
                for (const loreTool of compiled.toolEntries) {
                    if (gen !== toolSyncGeneration) {
                        return;
                    }
                    if (loreTool.entry.disable) {
                        continue;
                    }
                    try {
                        const defs = await compileLoreToolEntry(loreTool.entry, sandbox);
                        for (const def of defs) {
                            if (BUILTIN_TOOL_NAME_SET.has(def.name)) {
                                continue;
                            }
                            toolRegistry.register(def, { replace: true });
                            registeredCustomToolNames.add(def.name);
                        }
                    } catch (error) {
                        console.warn(
                            `[Agentic] Failed to compile @@tool "${loreTool.name}":`,
                            error,
                        );
                    }
                }
            } catch (error) {
                console.warn('[Agentic] World Info @@tool scan error:', error);
            }
        };

        const trajectoryStore = new TrajectoryStore();
        hydrateTrajectoryStore(trajectoryStore, TrajectoryStore.loadFromHost(bridge));

        const contextAssembler = new ContextAssembler();
        const watermarkCompactor = new WatermarkCompactor({
            vfs,
            bridge,
            regex: regexPipeline,
        });
        const resolveConnectionById = (connectionId: string): ApiConnection | undefined =>
            currentSettings.connections[connectionId]
            ?? currentSettings.connections[currentSettings.currentConnectionId];

        const transport = new FetchLLMTransport({
            connections: currentSettings.connections,
            resolveConnection: resolveConnectionById,
        });

        const scheduleSideGenUiRefresh = (target?: MessageTarget): void => {
            const uiStore = runtimeRefs.appStore;
            if (!uiStore) {
                return;
            }
            void uiStore.refreshSideGenState(target).catch(() => {});
        };

        const sideGenService = new SideGenService({
            bridge,
            transport,
            trajectoryStore,
            dataStore: store,
            vfs,
            regexPipeline,
            getDefaultConnectionId: () => currentSettings.currentConnectionId,
            getSettings: () => currentSettings,
            resolveConnection: resolveConnectionById,
            defaultDelivery: currentSettings.offMainline?.defaultDelivery,
            getActiveChatId: () => traceLogger.getActiveChat(),
            onTrace: (trace) => {
                traceLogger.recordTrace(trace, true);
            },
        });

        const sideGenApi: ToolSideGenApi = {
            async runOnce(opts) {
                try {
                    const result = await sideGenService.runOnce(opts);
                    if (result.bridgedPath) {
                        scheduleSideGenUiRefresh();
                    }
                    return result;
                } catch (error) {
                    emitOffMainlineGenerationError(bridge, {
                        target: resolveValidTarget(runtimeRefs.appStore?.getSnapshot().activeTarget),
                        offMainlineKind: 'sidegen_once',
                        agentId: 'sidegen:once',
                        error,
                    });
                    throw error;
                }
            },
            async createSession(opts) {
                const info = await sideGenService.createSession(opts);
                scheduleSideGenUiRefresh();
                return info;
            },
            async send(sessionId, prompt, opts) {
                try {
                    const result = await sideGenService.send(sessionId, prompt, opts);
                    scheduleSideGenUiRefresh();
                    return result;
                } catch (error) {
                    emitOffMainlineGenerationError(bridge, {
                        target: resolveValidTarget(runtimeRefs.appStore?.getSnapshot().activeTarget),
                        offMainlineKind: 'sidegen_session',
                        sessionId,
                        agentId: `side:${sessionId}`,
                        error,
                    });
                    throw error;
                }
            },
            getSession: (sessionId) => sideGenService.getSession(sessionId),
            listSessions: (filter) => sideGenService.listSessions(filter),
            getTranscript: (sessionId) => sideGenService.getTranscript(sessionId),
            async compactSession(sessionId) {
                try {
                    const result = await sideGenService.compactSession(sessionId);
                    scheduleSideGenUiRefresh();
                    return result;
                } catch (error) {
                    emitOffMainlineGenerationError(bridge, {
                        target: resolveValidTarget(runtimeRefs.appStore?.getSnapshot().activeTarget),
                        offMainlineKind: 'sidegen_session',
                        sessionId,
                        agentId: `side:${sessionId}`,
                        error,
                    });
                    throw error;
                }
            },
            async deleteSession(sessionId) {
                const deleted = await sideGenService.deleteSession(sessionId);
                if (deleted) {
                    scheduleSideGenUiRefresh();
                }
                return deleted;
            },
            clues: {
                async write(input) {
                    const doc = await sideGenService.clues.write(input);
                    scheduleSideGenUiRefresh(input.target);
                    return doc;
                },
                read: (path, target) => sideGenService.clues.read(path, target),
                list: (target) => sideGenService.clues.list(target),
                async updateDelivery(path, delivery, target) {
                    const updated = await sideGenService.clues.updateDelivery(path, delivery, target);
                    scheduleSideGenUiRefresh(target);
                    return updated;
                },
                async updateStatus(path, status, target) {
                    const updated = await sideGenService.clues.updateStatus(path, status, target);
                    scheduleSideGenUiRefresh(target);
                    return updated;
                },
                async delete(path, target) {
                    const deleted = await sideGenService.clues.delete(path, target);
                    if (deleted) {
                        scheduleSideGenUiRefresh(target);
                    }
                    return deleted;
                },
                async exportToWorldInfo(path, options) {
                    const exported = await sideGenService.clues.exportToWorldInfo(path, options);
                    scheduleSideGenUiRefresh();
                    return exported;
                },
            },
        };

        const applyAssistantSettingsUpdate = async (
            updater: (prev: Settings) => Settings,
        ): Promise<Settings> => {
            const nextNormalized = normalizeSettings(updater(canonicalClone(currentSettings)));
            const storeUi = runtimeRefs.appStore;
            if (storeUi) {
                return await storeUi.updateSettings(() => nextNormalized);
            }
            updateSettingsState(nextNormalized, !suppressNextSave);
            await syncCustomAndLoreTools();
            return canonicalClone(currentSettings);
        };

        const globalAssistant = createGlobalAssistantRuntime({
            bridge,
            transport,
            store,
            vfs,
            traceLogger,
            settings: () => currentSettings,
            updateSettings: applyAssistantSettingsUpdate,
            resolveConnection: resolveConnectionById,
            getActiveTarget: () => resolveValidTarget(runtimeRefs.appStore?.getSnapshot().activeTarget),
            getStatusSnapshot: () => {
                const activePreset = resolveActivePreset(currentSettings);
                const mainAgentId = activePreset.mainAgentId;
                const activeTarget = resolveValidTarget(
                    runtimeRefs.appStore?.getSnapshot().activeTarget,
                );
                return {
                    runMode: currentSettings.runMode,
                    currentPresetId: currentSettings.currentPresetId,
                    activePresetName: activePreset.name,
                    currentConnectionId: currentSettings.currentConnectionId,
                    activeTarget,
                    mainlineTokens: watermarkCompactor.estimateCurrentTokens(trajectoryStore, {
                        agentId: mainAgentId,
                    }),
                    archivedChunks: trajectoryStore.getArchivedUpToChunk(mainAgentId),
                    traceCount: traceLogger.listTraces().length,
                    sideSessionCount: sideGenService.sessionStore.listSessions().length,
                    recentHostErrors: hostErrorLog.list({
                        chatId: traceLogger.getActiveChat(),
                        limit: 10,
                    }),
                };
            },
        });
        await globalAssistant.load();
        const {
            runner: assistantRunner,
        } = globalAssistant;

        const agentRunner = new AgentRunner({
            bridge,
            transport,
            settings: () => currentSettings,
            toolRegistry,
            contextAssembler,
            trajectoryStore,
            vfs,
            store,
            regexPipeline,
            loreReadEvaluator,
            tailRadar,
            loreTimedEffects,
            traceLogger,
            sandbox,
            sideGen: sideGenApi,
        });

        const barrierCoordinator = new BarrierCoordinator({ traceLogger });
        const orchestrator = new PipelineOrchestrator({
            bridge,
            transport,
            settings: () => currentSettings,
            store,
            vfs,
            trajectoryStore,
            contextAssembler,
            watermarkCompactor,
            toolRegistry,
            traceLogger,
            barrierCoordinator,
            agentRunner,
            decoratorCompiler,
            classifier,
            loreReadEvaluator,
            tailRadar,
            loreTimedEffects,
            regexPipeline,
            sandbox,
            sideGen: sideGenApi,
        });

        const updateSettingsState = (next: Settings, persistDebounced = true): Settings => {
            const prevRunMode = currentSettings.runMode;
            const prevPersistMode = currentSettings.capsulePersistMode;
            const prevPosition = currentSettings.capsulePosition;
            currentSettings = persistAgenticSettings(next, persistDebounced);
            regexPipeline.setRules(resolveActivePreset(currentSettings).regexRules);
            transport.setConnections(currentSettings.connections);
            if (currentSettings.runMode !== 'companion') {
                runtimeRefs.companionHooksHandle?.clearSideBridgePrompt();
            }
            if (
                runtimeRefs.rehydrateCapsules
                && (currentSettings.runMode !== prevRunMode
                    || currentSettings.capsulePersistMode !== prevPersistMode
                    || currentSettings.capsulePosition !== prevPosition)
            ) {
                runtimeRefs.rehydrateCapsules();
            }
            return currentSettings;
        };

        let suppressNextSave = false;

        let sideGenLifecycleController = new AbortController();
        const rotateSideGenLifecycleAbort = (reason: string): void => {
            const prev = sideGenLifecycleController;
            sideGenLifecycleController = new AbortController();
            if (!prev.signal.aborted) {
                prev.abort(reason);
            }
        };

        const runAssistantWithErrorEmit = async <T>(
            sessionId: string | undefined,
            executor: () => Promise<T>,
        ): Promise<T> => {
            try {
                return await executor();
            } catch (error) {
                emitOffMainlineGenerationError(bridge, {
                    target: resolveValidTarget(runtimeRefs.appStore?.getSnapshot().activeTarget),
                    offMainlineKind: 'assistant',
                    ...(sessionId ? { sessionId } : {}),
                    agentId: sessionId ? `assistant:${sessionId}` : 'assistant',
                    error,
                });
                throw error;
            }
        };

        const wrappedAssistantRuntime: AssistantRuntimeBridge = {
            listSessions: () => assistantRunner.listSessions(),
            getSession: (sessionId) => assistantRunner.getSession(sessionId),
            createSession: (opts) => assistantRunner.createSession(opts),
            deleteSession: (sessionId) => assistantRunner.deleteSession(sessionId),
            updateSessionConfig: (sessionId, patch) =>
                assistantRunner.updateSessionConfig(sessionId, patch),
            sendPrompt: (sessionId, prompt, opts) =>
                runAssistantWithErrorEmit(sessionId, () =>
                    assistantRunner.sendPrompt(sessionId, prompt, opts),
                ),
            editMessage: (sessionId, messageId, newContent) =>
                assistantRunner.editMessage(sessionId, messageId, newContent),
            editAndResendMessage: (sessionId, messageId, newContent, opts) =>
                runAssistantWithErrorEmit(sessionId, () =>
                    assistantRunner.editAndResendMessage(sessionId, messageId, newContent, opts),
                ),
            retractMessage: (sessionId, messageId) =>
                assistantRunner.retractMessage(sessionId, messageId),
            regenerateLastMessage: (sessionId, opts) =>
                runAssistantWithErrorEmit(sessionId, () =>
                    assistantRunner.regenerateLastMessage(sessionId, opts),
                ),
            continueLastMessage: (sessionId, opts) =>
                runAssistantWithErrorEmit(sessionId, () =>
                    assistantRunner.continueLastMessage(sessionId, opts),
                ),
            abort: (sessionId) => assistantRunner.abort(sessionId),
            listApprovals: (sessionId) => assistantRunner.listApprovals(sessionId),
            decideApproval: (approvalId, decision, feedback) =>
                runAssistantWithErrorEmit(undefined, () =>
                    assistantRunner.decideApproval(approvalId, decision, feedback),
                ),
            retryApproval: (approvalId, feedback) =>
                runAssistantWithErrorEmit(undefined, () =>
                    assistantRunner.retryApproval(approvalId, feedback),
                ),
            listUndoRecords: (sessionId) => assistantRunner.listUndoRecords(sessionId),
            applyUndo: (undoId) => assistantRunner.applyUndo(undoId),
            readPreviewFile: (path) => assistantRunner.readPreviewFile(path),
            getSessionTokenStatus: (sessionId) => assistantRunner.getSessionTokenStatus(sessionId),
            compactSession: (sessionId, opts) =>
                runAssistantWithErrorEmit(sessionId, () =>
                    assistantRunner.compactSession(sessionId, opts),
                ),
            subscribe: (listener) => assistantRunner.subscribe(listener),
        };

        const uiServices = createLiveUiServices({
            bridge,
            store,
            dataCompactor,
            vfs,
            sideGen: sideGenApi,
            abortSideGen: (target, reason = 'Stopped from logs') => {
                if (target?.runId && sideGenService.abortRun(target.runId, reason)) {
                    return true;
                }
                if (target?.sessionId && sideGenService.abortSession(target.sessionId, reason)) {
                    return true;
                }
                return false;
            },
            assistantRunner,
            assistantRuntime: wrappedAssistantRuntime,
            traceLogger,
            sandbox,
            toolRegistry,
            trajectoryStore,
            contextAssembler,
            sideGenService,
            watermarkCompactor,
            regexPipeline,
            transport,
            barrierCoordinator,
            orchestrator,
            classifier,
            getSettings: () => currentSettings,
            setSettings: updateSettingsState,
            syncTools: syncCustomAndLoreTools,
            getAppStore: () => runtimeRefs.appStore,
            getInterceptorHandle: () => runtimeRefs.interceptorHandle,
            isSuppressingSave: () => suppressNextSave,
            onRehydrateCapsules: (messageId) => runtimeRefs.rehydrateCapsules?.(messageId),
        });

        await syncCustomAndLoreTools();

        const appStore = new AppStore({
            initialSettings: currentSettings,
            initialAssistantDraftActive: true,
            initialTraces: traceLogger.listTraces(),
            initialBackgroundTasks: barrierCoordinator.listTasks(),
            initialTarget: resolveValidTarget(),
            services: uiServices,
            assistantRuntime: wrappedAssistantRuntime,
            sideGenRuntime: sideGenApi,
            getHostLuminance: () => bridge.getHostLuminance(),
        });
        runtimeRefs.appStore = appStore;
        appStore.setAssistantRuntime(wrappedAssistantRuntime);
        appStore.setSideGenRuntime(sideGenApi);
        setDefaultAppStore(appStore);

        // Register all Off-Mainline/Studio/Session views and Shadow DOM custom element before mounting UI shells.
        registerAssistantView();
        registerSideGenView();
        registerSessionViews();
        registerStudioViews();
        registerAgenticCapsuleElement();

        mountAgenticAppShell({ store: appStore });
        const hostMounts = setupHostUiContainers(appStore);

        void appStore.refreshAssistantState().catch(() => {});
        void appStore.refreshSideGenState().catch(() => {});

        if (initial.migrationReport) {
            appStore.pushToast(
                t('已自动从 CustomGeneration 迁移配置（预设 {count} 个）。', {
                    count: Object.keys(currentSettings.presets).length,
                }),
                'primary',
                4200,
            );
        }

        const interceptorHandle = createAgenticInterceptor({
            bridge,
            orchestrator,
            getSettings: () => currentSettings,
            getAppStore: () => appStore,
            registerGlobal: true,
        });
        runtimeRefs.interceptorHandle = interceptorHandle;
        activeRealInterceptor = interceptorHandle.interceptor;

        const companionHooksHandle = setupCompanionHooks({
            bridge,
            orchestrator,
            tailRadar,
            getSettings: () => currentSettings,
            getAppStore: () => appStore,
            isTakeoverActive: () => interceptorHandle.isTakeoverActive(),
        });
        runtimeRefs.companionHooksHandle = companionHooksHandle;

        const presetVariableRuntime = setupPresetVariableRuntime({
            getSettings: () => currentSettings,
            bridge,
        });

        const sideGenSlashHandle = registerSideGenSlashCommands({
            getSideGen: () => sideGenApi,
            getAbortSignal: () => sideGenLifecycleController.signal,
        });

        setupEmbedCard({
            store: appStore,
            bridge,
            dataStore: store,
        });

        let autoCompactInFlight = false;
        const runAutoStorageCompactionIfNeeded = async (): Promise<void> => {
            if (autoCompactInFlight || !currentSettings.storage.autoCompact) {
                return;
            }
            const keepDepth = currentSettings.storage.keepDepth;
            const threshold = currentSettings.storage.sizeThreshold;
            const overDataThreshold = dataCompactor.estimateBytes() > threshold;
            const overTrajectoryThreshold =
                trajectoryStore.estimateBytes() > threshold
                || trajectoryStore.countCheckpoints() > keepDepth + 16;
            if (!overDataThreshold && !overTrajectoryThreshold) {
                return;
            }
            autoCompactInFlight = true;
            try {
                const report = dataCompactor.compactColdLayers({
                    dryRun: false,
                    keepDepth,
                    includeLegacy: currentSettings.storage.pruneLegacy,
                    pruneColdScratch: true,
                    regex: regexPipeline,
                });
                const coldEnd = Math.max(0, bridge.getChat().length - keepDepth);
                const cpResult = trajectoryStore.pruneColdCheckpoints(coldEnd);
                if (cpResult.removedCheckpoints > 0) {
                    trajectoryStore.saveToHost(bridge);
                }
                if (
                    report.removedLayers > 0
                    || report.compactedMessages > 0
                    || (report.prunedScratchFiles ?? 0) > 0
                    || cpResult.removedCheckpoints > 0
                ) {
                    await saveMetadata();
                }
            } finally {
                autoCompactInFlight = false;
            }
        };

        // Persist persistent agent trajectories and interrupted checkpoints whenever turn/trace events fire.
        traceLogger.subscribe((event) => {
            if (
                ((event.kind === 'trace_recorded' && event.trace?.status !== 'running')
                    || event.kind === 'turn_interrupted'
                    || event.kind === 'turn_completed')
                && (trajectoryStore.listAgentIds().length > 0
                    || trajectoryStore.listInterruptedCheckpoints().size > 0)
            ) {
                trajectoryStore.saveToHost(bridge);
            }
            if (
                (event.kind === 'background_task_updated' && event.task)
                || (
                    event.kind === 'trace_recorded'
                    && event.trace
                    && !event.trace.offMainlineKind
                )
            ) {
                runtimeRefs.rehydrateCapsules?.(event.target.messageId);
            }
            if (event.kind === 'turn_completed') {
                scheduleSideGenUiRefresh(event.target);
                void runAutoStorageCompactionIfNeeded().catch(() => {
                    // Best-effort post-turn background compaction.
                });
            }
        });

        const syncActiveTargetFromChat = (explicitMessageId?: number): void => {
            if (
                typeof explicitMessageId === 'number'
                && Number.isInteger(explicitMessageId)
                && explicitMessageId >= 0
                && chat[explicitMessageId]
            ) {
                const msg = chat[explicitMessageId] as { swipe_id?: unknown };
                const swipeId =
                    typeof msg?.swipe_id === 'number'
                    && Number.isInteger(msg.swipe_id)
                    && msg.swipe_id >= 0
                        ? msg.swipe_id
                        : 0;
                appStore?.setActiveTarget({ messageId: explicitMessageId, swipeId });
                return;
            }
            appStore?.setActiveTarget(resolveValidTarget());
        };

        const rehydrateMessageCapsules = (explicitMessageId?: number): void => {
            rehydrateMessageCapsulesForHost(
                {
                    getSettings: () => currentSettings,
                    trajectoryStore,
                    barrierCoordinator,
                    traceLogger,
                    appStore,
                    uiServices,
                    isTakeoverActive: () => interceptorHandle.isTakeoverActive(),
                },
                explicitMessageId,
            );
        };
        runtimeRefs.rehydrateCapsules = rehydrateMessageCapsules;

        rehydrateMessageCapsules();

        const handleChatChanged = async (): Promise<void> => {
            bridge.notifyChatChanged();
            interceptorHandle.abortActiveTakeover('chat_changed');
            traceLogger.setActiveChat(bridge.getChatId?.());
            barrierCoordinator.resetForChatChange('chat_changed');
            loreTimedEffects.clear();
            appStore?.abortAssistantStream(undefined, { silentToast: true, chatChanged: true });
            assistantRunner.onChatChanged();
            toolRegistry.clearSpillStore();
            rotateSideGenLifecycleAbort('chat_changed');
            sideGenService.abortAll('chat_changed');
            sandboxLifecycle.disposeAll();
            invalidateHeadIndex();
            hydrateTrajectoryStore(trajectoryStore, TrajectoryStore.loadFromHost(bridge));
            sideGenService.onChatChanged({ reloadTrajectory: false });
            await globalAssistant.syncAfterChatChanged();
            syncActiveTargetFromChat();
            appStore?.setTraces(traceLogger.listTraces());
            appStore?.setBackgroundTasks(barrierCoordinator.listTasks());
            await appStore?.refreshAssistantState();
            await appStore?.refreshSideGenState();
            if (currentSettings.runMode !== 'companion') {
                companionHooksHandle.clearSideBridgePrompt();
            }
            rehydrateMessageCapsules();
            await syncCustomAndLoreTools();
            await runAutoStorageCompactionIfNeeded();
            void orchestrator
                .dispatchHostEvent('chat_changed', {
                    target: resolveValidTarget(appStore?.getSnapshot().activeTarget),
                })
                .catch((err) => {
                    console.warn('[ST-Agentic] chat_changed event hook error:', err);
                });
        };

        const handleSettingsReloaded = async (): Promise<void> => {
            const reloaded = (extension_settings as Record<string, unknown>)[
                DEFAULT_EXTENSION_SETTINGS_KEY
            ];
            if (!hasStoredAgenticSettings(reloaded)) {
                return;
            }
            const normalized = normalizeSettings(reloaded);
            if (canonicalStringify(normalized) === canonicalStringify(currentSettings)) {
                return;
            }
            updateSettingsState(normalized, false);
            if (appStore) {
                suppressNextSave = true;
                try {
                    await appStore.updateSettings(() => normalized);
                } finally {
                    suppressNextSave = false;
                }
            }
            await syncCustomAndLoreTools();
        };

        bridge.setAgenticSettingsReloadHook(handleSettingsReloaded);

        const buildHostMessageEventPayload = (
            rawMessageId: unknown,
        ): Partial<ToolEventPayload> => {
            const resolvedMsgId =
                typeof rawMessageId === 'number'
                && Number.isInteger(rawMessageId)
                && rawMessageId >= 0
                    ? rawMessageId
                    : undefined;
            const target =
                resolvedMsgId !== undefined && chat[resolvedMsgId]
                    ? (() => {
                        const msg = chat[resolvedMsgId] as { swipe_id?: unknown };
                        const swipeId =
                            typeof msg?.swipe_id === 'number'
                            && Number.isInteger(msg.swipe_id)
                            && msg.swipe_id >= 0
                                ? msg.swipe_id
                                : 0;
                        return { messageId: resolvedMsgId, swipeId };
                    })()
                    : resolveValidTarget(appStore?.getSnapshot().activeTarget);
            const rawMes =
                chat[target.messageId] && typeof (chat[target.messageId] as { mes?: unknown }).mes === 'string'
                    ? ((chat[target.messageId] as { mes: string }).mes)
                    : undefined;
            return {
                target,
                messageId: target.messageId,
                swipeId: target.swipeId,
                ...(rawMes !== undefined ? { output: rawMes } : {}),
            };
        };

        let outputUpdatedDispatching = false;
        const dispatchHostTriggerEvent = (
            eventType: TriggerEventType,
            rawMessageId?: unknown,
        ): void => {
            if (eventType === 'output_updated') {
                if (outputUpdatedDispatching) {
                    return;
                }
                outputUpdatedDispatching = true;
                void orchestrator
                    .dispatchHostEvent(eventType, buildHostMessageEventPayload(rawMessageId))
                    .catch((err) => {
                        console.warn(`[ST-Agentic] ${eventType} event hook error:`, err);
                    })
                    .finally(() => {
                        outputUpdatedDispatching = false;
                    });
                return;
            }
            void orchestrator
                .dispatchHostEvent(eventType, buildHostMessageEventPayload(rawMessageId))
                .catch((err) => {
                    console.warn(`[ST-Agentic] ${eventType} event hook error:`, err);
                });
        };

        const hostEventUnbinders: Array<() => void> = [];
        const bindHostEvent = (
            eventName: string | undefined,
            listener: (...args: unknown[]) => void,
        ): void => {
            if (!eventName || typeof eventSource?.on !== 'function') {
                return;
            }
            eventSource.on(eventName, listener);
            hostEventUnbinders.push(() => {
                const emitter = eventSource as unknown as {
                    removeListener?: (evt: string, fn: (...args: unknown[]) => void) => void;
                    off?: (evt: string, fn: (...args: unknown[]) => void) => void;
                };
                if (typeof emitter.removeListener === 'function') {
                    emitter.removeListener(eventName, listener);
                } else if (typeof emitter.off === 'function') {
                    emitter.off(eventName, listener);
                }
            });
        };

        bindHostEvent(event_types.CHAT_CHANGED, () => {
            void handleChatChanged();
        });
        bindHostEvent(event_types.SETTINGS_LOADED, () => {
            void handleSettingsReloaded();
        });
        bindHostEvent(event_types.EXTENSION_SETTINGS_LOADED, () => {
            void handleSettingsReloaded();
        });
        bindHostEvent(event_types.WORLDINFO_UPDATED, () => {
            void syncCustomAndLoreTools();
        });
        bindHostEvent(event_types.WORLDINFO_SETTINGS_UPDATED, () => {
            void syncCustomAndLoreTools();
        });
        bindHostEvent(event_types.MESSAGE_DELETED, (messageId: unknown) => {
            const resolvedMsgId =
                typeof messageId === 'number' && Number.isInteger(messageId) && messageId >= 0
                    ? messageId
                    : undefined;
            if (resolvedMsgId !== undefined) {
                loreTimedEffects.pruneFromMessage(resolvedMsgId);
            } else {
                loreTimedEffects.clear();
            }
            rotateSideGenLifecycleAbort('messages_pruned');
            if (resolvedMsgId !== undefined) {
                sideGenService.onMessagesPruned(resolvedMsgId);
            } else {
                sideGenService.abortAll('messages_pruned');
            }
            syncActiveTargetFromChat();
            appStore?.setTraces(traceLogger.listTraces());
            scheduleSideGenUiRefresh();
            dispatchHostTriggerEvent('message_deleted', resolvedMsgId);
        });
        bindHostEvent(event_types.MESSAGE_SWIPED, (messageId: unknown) => {
            const resolvedMsgId = typeof messageId === 'number' ? messageId : undefined;
            if (resolvedMsgId !== undefined && Number.isInteger(resolvedMsgId) && resolvedMsgId >= 0) {
                loreTimedEffects.pruneFromMessage(resolvedMsgId + 1);
            }
            syncActiveTargetFromChat(resolvedMsgId);
            const nextAnchor = appStore.getSnapshot().activeTarget;
            rotateSideGenLifecycleAbort('branch_changed');
            sideGenService.onBranchChanged(nextAnchor);
            appStore?.setTraces(traceLogger.listTraces());
            rehydrateMessageCapsules(resolvedMsgId);
            scheduleSideGenUiRefresh(nextAnchor);
            dispatchHostTriggerEvent('message_swiped', resolvedMsgId);
        });
        bindHostEvent(event_types.MESSAGE_SWIPE_DELETED, () => {
            syncActiveTargetFromChat();
            const nextAnchor = appStore.getSnapshot().activeTarget;
            loreTimedEffects.pruneFromMessage(nextAnchor.messageId + 1);
            rotateSideGenLifecycleAbort('branch_changed');
            sideGenService.onBranchChanged(nextAnchor, { pruneSiblings: false });
            scheduleSideGenUiRefresh(nextAnchor);
        });
        bindHostEvent(event_types.MESSAGE_RECEIVED, (messageId: unknown) => {
            syncActiveTargetFromChat(typeof messageId === 'number' ? messageId : undefined);
            scheduleSideGenUiRefresh();
            void runAutoStorageCompactionIfNeeded().catch(() => {
                // Best-effort message-received background compaction.
            });
            dispatchHostTriggerEvent('message_received', messageId);
        });
        bindHostEvent(event_types.MESSAGE_SENT, (messageId: unknown) => {
            syncActiveTargetFromChat(typeof messageId === 'number' ? messageId : undefined);
            scheduleSideGenUiRefresh();
            dispatchHostTriggerEvent('message_sent', messageId);
        });
        bindHostEvent(event_types.MESSAGE_UPDATED, (messageId: unknown) => {
            syncActiveTargetFromChat(typeof messageId === 'number' ? messageId : undefined);
            scheduleSideGenUiRefresh();
            dispatchHostTriggerEvent('output_updated', messageId);
        });
        bindHostEvent(event_types.MESSAGE_EDITED, (messageId: unknown) => {
            syncActiveTargetFromChat(typeof messageId === 'number' ? messageId : undefined);
            scheduleSideGenUiRefresh();
            dispatchHostTriggerEvent('message_edited', messageId);
        });
        bindHostEvent(event_types.GENERATION_STOPPED, () => {
            interceptorHandle.abortActiveTakeover('Stopped by user');
            rotateSideGenLifecycleAbort('generation_stopped');
            sideGenService.abortAll('generation_stopped');
            assistantRunner.abort();
        });
        bindHostEvent(event_types.APP_READY, () => {
            hostMounts.sync();
            syncActiveTargetFromChat();
            rehydrateMessageCapsules();
            scheduleSideGenUiRefresh();
        });
        bindHostEvent(event_types.EXTENSIONS_FIRST_LOAD, () => {
            hostMounts.sync();
        });

        let runtimeDisposed = false;
        const disposeOffMainlineAndHost = (): void => {
            if (runtimeDisposed) {
                return;
            }
            runtimeDisposed = true;
            for (const unbind of hostEventUnbinders.splice(0, hostEventUnbinders.length)) {
                try {
                    unbind();
                } catch {
                    // Ignore listener teardown errors on unload.
                }
            }
            unbindPromptTemplateErrors?.();
            unbindPromptTemplateErrors = undefined;
            assistantRunner.abort();
            assistantRunner.clearSpillStore();
            toolRegistry.clearSpillStore();
            rotateSideGenLifecycleAbort('unload');
            sideGenService.abortAll('unload');
            companionHooksHandle.clearSideBridgePrompt();
            companionHooksHandle.dispose();
            presetVariableRuntime.dispose();
            sideGenSlashHandle.dispose();
            interceptorHandle.dispose();
            hostMounts.dispose();
            sandboxLifecycle.disposeAll();
        };

        if (typeof window !== 'undefined') {
            window.addEventListener('beforeunload', (event) => {
                if (bridge.hasPendingChatSave() || Boolean(bridge.hasPendingExtensionSave?.())) {
                    void bridge.flushExtensionData?.().catch(() => {});
                    event.preventDefault();
                    event.returnValue = '';
                    return;
                }
                disposeOffMainlineAndHost();
            });
            window.addEventListener(
                'pagehide',
                () => {
                    void bridge.flushExtensionData?.().catch(() => {});
                    disposeOffMainlineAndHost();
                },
                { once: true },
            );
        }

        await runAutoStorageCompactionIfNeeded();

        const publicAssistantApi: AgenticAssistantPublicApi = {
            open: (sessionId?: string) => {
                appStore.openConsole(
                    'assistant',
                    sessionId ? { assistantSessionId: sessionId } : undefined,
                );
            },
            listSessions: () => assistantRunner.listSessions(),
            getSession: (sessionId: string) => assistantRunner.getSession(sessionId),
            createSession: (opts) => assistantRunner.createSession(opts),
            updateSession: (sessionId, patch) => assistantRunner.updateSessionConfig(sessionId, patch),
            deleteSession: (sessionId) => assistantRunner.deleteSession(sessionId),
            send: (sessionId, prompt, opts) =>
                runAssistantWithErrorEmit(sessionId, () =>
                    assistantRunner.sendPrompt(sessionId, prompt, opts),
                ),
            editMessage: (sessionId, messageId, newContent) =>
                assistantRunner.editMessage(sessionId, messageId, newContent),
            editAndResendMessage: (sessionId, messageId, newContent, opts) =>
                runAssistantWithErrorEmit(sessionId, () =>
                    assistantRunner.editAndResendMessage(sessionId, messageId, newContent, opts),
                ),
            retractMessage: (sessionId, messageId) =>
                assistantRunner.retractMessage(sessionId, messageId),
            regenerateLastMessage: (sessionId, opts) =>
                runAssistantWithErrorEmit(sessionId, () =>
                    assistantRunner.regenerateLastMessage(sessionId, opts),
                ),
            continueLastMessage: (sessionId, opts) =>
                runAssistantWithErrorEmit(sessionId, () =>
                    assistantRunner.continueLastMessage(sessionId, opts),
                ),
            decideApproval: (approvalId, decision, feedback) =>
                runAssistantWithErrorEmit(undefined, () =>
                    assistantRunner.decideApproval(approvalId, decision, feedback),
                ),
            retryApproval: (approvalId, feedback) =>
                runAssistantWithErrorEmit(undefined, () =>
                    assistantRunner.retryApproval(approvalId, feedback),
                ),
            undo: (undoId) => assistantRunner.undo(undoId),
            listPendingApprovals: (sessionId) => assistantRunner.listApprovals(sessionId),
            listUndoHistory: (sessionId) => assistantRunner.listUndoRecords(sessionId),
            abort: (sessionId) => assistantRunner.abort(sessionId),
        };

        const docsApi: AgenticDocsPublicApi = {
            register: (input) => defaultDocsRegistry.register(input),
            unregister: (namespace, relPath) => defaultDocsRegistry.unregister(namespace, relPath),
            unregisterNamespace: (namespace) => defaultDocsRegistry.unregisterNamespace(namespace),
            list: (namespace) => defaultDocsRegistry.list(namespace),
            get: (pathOrFileName) => defaultDocsRegistry.get(pathOrFileName),
        };

        const pendingDocs = globalThis.__AGENTIC_PENDING_DOCS__;
        if (Array.isArray(pendingDocs) && pendingDocs.length > 0) {
            for (const item of pendingDocs) {
                try {
                    docsApi.register(item);
                } catch (err) {
                    console.warn('[Agentic] Failed to register queued external doc:', err);
                }
            }
            pendingDocs.length = 0;
        }

        const publicApi: AgenticPublicApi = {
            version: AGENTIC_VERSION,
            events: PROMPT_TRANSFORM_EVENTS,
            getSettings: () => canonicalClone(currentSettings),
            openConsole: (tab, deepLink) => {
                appStore?.openConsole(tab, deepLink);
            },
            closeConsole: () => {
                appStore?.closeConsole();
            },
            runTurn: (input) => orchestrator.runTurn(input),
            rerunAfterTurn: async (target, options) => {
                await uiServices.rerunAfterTurn(target, options);
            },
            clearPromptCaches: async () => await uiServices.clearAllPromptCaches!(),
            sideGen: sideGenApi,
            assistant: publicAssistantApi,
            docs: docsApi,
            vfs,
            store,
            traces: traceLogger,
            hostErrors: hostErrorLog,
            orchestrator,
            sandbox,
            uiStore: appStore,
            bridge,
        };

        globalThis.Agentic = publicApi;
        if (typeof CustomEvent === 'function' && typeof globalThis.dispatchEvent === 'function') {
            try {
                globalThis.dispatchEvent(new CustomEvent('agentic:ready', { detail: publicApi }));
            } catch {
                // Ignore event dispatch failures in restricted environments.
            }
        }
        resolveBootReady?.();
    } catch (error) {
        bootFailed = true;
        resolveBootReady?.();
        console.error('[Agentic] Initialization failed:', error);
    }
});
}

export type {
    AgenticAssistantPublicApi,
    AgenticDocsPublicApi,
    AgenticPublicApi,
    ExternalDocItem,
    ExternalDocRegistration,
};
export default {
    version: AGENTIC_VERSION,
    getApi: (): AgenticPublicApi | undefined => globalThis.Agentic,
};
