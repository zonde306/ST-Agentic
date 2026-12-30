import type { WICategory } from './lore';
import type { OffMainlineSettings } from './off-mainline';
import type { PresetVariableDeclaration, PresetVariableOverrides } from './preset-variables';

export type RunMode = 'off' | 'companion' | 'takeover';
export type ThemeMode = 'dark' | 'light' | 'auto';
export type CapsulePosition = 'top' | 'bottom';
export type CapsulePersistMode = 'keep' | 'auto_hide';
export type CachePolicy = 'auto_prefix' | 'anthropic_explicit' | 'none';
export type ApiProviderFormat = 'openai' | 'anthropic' | 'gemini';
export type SystemInstructionMode = 'native' | 'user' | 'model';

export interface ApiConnection {
    id: string;
    name: string;
    providerFormat: ApiProviderFormat;
    baseUrl: string;
    apiKey: string;
    model: string;
    contextSize: number;
    maxTokens: number;
    temperature: number;
    topK: number;
    topP: number;
    frequencyPenalty: number;
    presencePenalty: number;
    stream: boolean;
    includeHeaders: Record<string, unknown>;
    includeBody: Record<string, unknown>;
    excludeBody: Record<string, unknown>;
    maxConcurrency: number;
    cachePolicy: CachePolicy;
    maxCacheBreakpoints?: number;
    promptPostProcessing?: 'none' | 'merge' | 'semi' | 'strict' | 'single';
    /** How to emit `system` messages when an upstream rejects native system instructions: 'native' (default) | 'user' | 'model' (assistant). */
    systemInstructionMode?: SystemInstructionMode;
    linkedPreset?: string;
    /** Enable strict tool loop (forced tool decoding + finish_turn gate + repeated read breaker; default false). */
    strictToolLoop?: boolean;
    /** Max automatic per-round retries on stream drop, empty response, constraint violation, or malformed tool JSON (default 2, 0 disables). */
    roundMaxRetries?: number;
}

export type PipelinePhase = 'before_turn' | 'main_turn' | 'after_turn' | 'maintenance';
export type BarrierPolicy = 'turn' | 'self' | 'none';
export type TriggerBarrierMode = BarrierPolicy;
/**
 * - `persistent` — the full agent thread lives in `TrajectoryStore`, Layer 1 kept verbatim.
 * - `ephemeral`  — a fresh context per run, no stored thread.
 * - `agentic`    — like `persistent`, but the model may fold old Layer 1 turns into
 *   `<context-block>` summaries on its own (see `docs/AGENTIC_SESSION_MODE_PLAN.md`).
 */
export type SessionMode = 'persistent' | 'ephemeral' | 'agentic';

/** Modes that keep a durable `TrajectoryStore` thread. NEVER write `!== 'ephemeral'` instead. */
export function isTrajectorySession(mode: SessionMode | string | undefined): boolean {
    return mode === 'persistent' || mode === 'agentic';
}

/** Modes whose tool table exposes the proactive compression tools. */
export function isAgenticSession(mode: SessionMode | string | undefined): boolean {
    return mode === 'agentic';
}

export interface ScopedPermissions {
    read: string[];
    write: string[];
}

export type BuiltinPromptTriggerType =
    | 'main'
    | 'main_normal'
    | 'main_continue'
    | 'main_regenerate'
    | 'main_swipe'
    | 'assistant'
    | 'assistant_chat'
    | 'assistant_adjust'
    | 'assistant_author'
    | 'assistant_full'
    | 'assistant_admin'
    | 'trigger'
    | 'trigger_before'
    | 'trigger_after'
    | 'trigger_maintenance'
    | 'trigger_variables'
    | 'trigger_lore'
    | 'trigger_output'
    | 'subagent'
    | 'sidegen';

export type PromptTriggerType = BuiltinPromptTriggerType | `trigger_rule:${string}`;

export type PromptTriggerContext =
    | { kind: 'main'; action?: 'normal' | 'continue' | 'regenerate' | 'swipe' }
    | { kind: 'assistant'; mode: 'chat' | 'adjust' | 'author' | 'full'; stAdminEnabled?: boolean }
    | {
          kind: 'trigger';
          phase: PipelinePhase;
          triggerIds?: readonly string[];
          decorators?: readonly string[];
          targetPaths?: readonly string[];
      }
    | { kind: 'subagent'; phase?: PipelinePhase }
    | { kind: 'sidegen'; mode?: 'once' | 'session' };

export type PromptBlockRole = 'system' | 'user' | 'assistant' | 'custom';
export type PromptBlockPlacement = 'prefix' | 'tail' | 'floating_tail';

export interface PromptBlock {
    id: string;
    name: string;
    role: PromptBlockRole;
    placement: PromptBlockPlacement;
    content: string;
    enabled: boolean;
    triggers?: PromptTriggerType[];
}

export type StrictToolLoopOverride = 'inherit' | 'on' | 'off';

export interface AgentProfile {
    id: string;
    name: string;
    connectionId: string;
    sessionMode: SessionMode;
    promptBlocks: PromptBlock[];
    enabledTools: string[];
    permissions: ScopedPermissions;
    /** Maximum tool-calling rounds per turn (`0` = unlimited). */
    maxToolRounds: number;
    watermark?: { high: number; low: number };
    ephemeralWindowSize?: number;
    description?: string;
    /** Agent-level strict tool loop override: 'inherit' (default, follows connection) | 'on' | 'off'. */
    strictToolLoop?: StrictToolLoopOverride;
}

export type TriggerEventType =
    | 'generation_error'
    | 'turn_interrupted'
    | 'turn_aborted'
    | 'turn_started'
    | 'turn_completed'
    | 'output_updated'
    | 'prompt_preprocess'
    | 'output_postprocess'
    | 'chat_changed'
    | 'message_sent'
    | 'message_received'
    | 'message_edited'
    | 'message_deleted'
    | 'message_swiped';

export interface PresetMessageScript {
    enabled: boolean;
    code: string;
    triggers?: PromptTriggerType[];
}

export interface TriggerCondition {
    type: 'always' | 'interval' | 'regex' | 'keyword' | 'js_predicate';
    interval?: number;
    pattern?: string;
    keys?: string[];
    predicateCode?: string;
}

export interface TriggerRule {
    id: string;
    label: string;
    source: 'preset' | 'worldinfo';
    sourceWorld?: string;
    sourceEntryUid?: number;
    phase: PipelinePhase;
    order: number;
    barrier: BarrierPolicy;
    agentProfileId: string;
    kind: 'agent' | 'script';
    tag?: string;
    groupName?: string;
    condition: TriggerCondition;
    instructionTemplate: string;
    targetPath?: string;
    extraTools?: string[];
    schemaSource?: { kind: 'json' | 'zod'; raw: string };
    decorator?: string;
    ifConditions?: string[];
    events?: TriggerEventType[];
    scriptCode?: string;
    findRegex?: string;
    enabled: boolean;
}

export type RegexStage = 'display' | 'ingest' | 'lore_read' | 'compact';

export type RegexScope = 'main' | 'workbench' | 'sidegen';

export interface RegexRule {
    id: string;
    name: string;
    pattern: string;
    replace: string;
    stage: RegexStage;
    /**
     * Optional multi-stage list (e.g. `['ingest', 'compact']`).
     * When present and non-empty, the rule executes in every listed stage.
     */
    stages?: RegexStage[];
    /**
     * Dialogue execution scope for `display`/`ingest`/`compact` stages.
     * Defaults to `'main'` when omitted. Rules executing in `lore_read` are unaffected by scope.
     */
    scope?: RegexScope;
    applyToUser: boolean;
    applyToAssistant: boolean;
    enabled: boolean;
}

export type SlashToolParamType = 'string' | 'number' | 'boolean' | 'enum';

export interface SlashToolParamDef {
    name: string;
    type: SlashToolParamType;
    description: string;
    required?: boolean;
    defaultValue?: string | number | boolean;
    enumValues?: string[];
}

export type CustomToolKind = 'js' | 'slash_bridge';

export interface CustomToolConfig {
    id: string;
    name: string;
    kind: CustomToolKind;
    description: string;
    enabled: boolean;
    code?: string;
    allowNetwork?: boolean;
    commandTemplate?: string;
    params?: SlashToolParamDef[];
    allowedAgents?: string[];
}

export interface BuiltinToolConfig {
    enabled: boolean;
    description?: string;
    parameters?: Record<string, string>;
}

export interface Preset {
    id: string;
    name: string;
    mainAgentId: string;
    agents: Record<string, AgentProfile>;
    triggers: TriggerRule[];
    regexRules: RegexRule[];
    customTools: CustomToolConfig[];
    files: Record<string, string>;
    wiRouterOverrides: Record<string, WICategory>;
    /** Per-trigger barrier policy overrides keyed by `TriggerRule.id` (for both preset and scanned WI rules). */
    triggerBarrierOverrides?: Record<string, TriggerBarrierMode>;
    builtinToolSettings?: Record<string, BuiltinToolConfig>;
    preprocessScript?: PresetMessageScript;
    postprocessScript?: PresetMessageScript;
    /** Declarative preset variables (exported with preset as `extensions.presetVariables` for ST presets). */
    presetVariables?: PresetVariableDeclaration[];
}

export interface StorageSettings {
    autoCompact: boolean;
    keepDepth: number;
    sizeThreshold: number;
    pruneLegacy: boolean;
    fuzzyIndexFiles: boolean;
}

export interface Settings {
    version: number;
    runMode: RunMode;
    themeMode: ThemeMode;
    capsulePosition: CapsulePosition;
    capsulePersistMode: CapsulePersistMode;
    connections: Record<string, ApiConnection>;
    currentConnectionId: string;
    presets: Record<string, Preset>;
    currentPresetId: string;
    storage: StorageSettings;
    migrations: Record<string, boolean>;
    offMainline?: OffMainlineSettings;
    /** Local-only per-preset variable value overrides (deltas from defaults); never part of preset exports. */
    presetVariableValues?: Record<string, PresetVariableOverrides>;
}

export interface MigrationSkippedItem {
    name: string;
    reason: 'builtin_slot' | 'depth_injection' | 'unsupported' | 'invalid';
    detail?: string;
}

export interface MigrationReport {
    sourceFormat: 'st_custom_generation' | 'st_openai_preset' | 'cg_embed' | 'unknown';
    migratedConnections: number;
    migratedPresets: number;
    migratedAgents: number;
    migratedPromptBlocks: number;
    migratedTriggers: number;
    migratedRegexRules: number;
    migratedFiles: number;
    skippedItems: MigrationSkippedItem[];
    warnings: string[];
}

export interface EmbeddedPresetsPayload {
    version: 1;
    presets: Preset[];
}

export interface EmbeddedFilesPayload {
    version: 1;
    files: Record<string, string>;
}
