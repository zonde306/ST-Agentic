import type { CanonicalMessage, MediaAttachment, MessageTarget, RawLoreEntry } from './messages';

// ============================================================================
// Assistant Subsystem Domain Contracts (§3 & §5.1)
// ============================================================================

export type AssistantMode = 'chat' | 'adjust' | 'author' | 'full';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface DiffLine {
    type: 'ctx' | 'del' | 'add';
    text: string;
}

export interface PendingApproval {
    id: string;
    sessionId: string;
    messageId: string;
    toolCallId: string;
    toolName: string;
    riskLevel: 'medium' | 'high';
    mandatoryConfirm: boolean;
    revision: number;
    title: string;
    summary: string;
    targetLabel: string;
    status: ApprovalStatus;
    rawContent: string;
    diffLines: DiffLine[];
    args: Record<string, unknown>;
    undoId?: string;
    rejectionFeedback?: string;
    reverted?: boolean;
    createdAt: number;
}

export type UndoKind =
    | 'chat_message'
    | 'variables'
    | 'vfs_file'
    | 'character'
    | 'worldinfo'
    | 'regex'
    | 'st_setting';

/** Typed `UndoRecord.snapshot.action` discriminators across all 7 `UndoKind` buckets. */
export type AssistantUndoAction =
    | 'create'
    | 'delete'
    | 'edit'
    | 'toggle_hide'
    | 'override_display'
    | 'update_entry'
    | 'delete_entry'
    | 'create_entry'
    | 'bind_book'
    | 'create_book'
    | 'wi_bind_chat_book'
    | 'wi_bind_primary_book'
    | 'chat_authors_note'
    | 'chat_char_override'
    | 'persona_patch'
    | 'persona_upsert'
    | 'persona_select'
    | 'settings_patch'
    | 'preset_select'
    | 'preset_patch'
    | 'agentic_preset_snapshot'
    | 'agentic_settings_patch'
    | 'agentic_connection_upsert'
    | 'tavern_helper_scripts'
    | 'tavern_helper_script_single'
    | 'slash_exec'
    | 'import_url';

export interface UndoRecord {
    id: string;
    sessionId: string;
    toolCallId: string;
    toolName: string;
    kind: UndoKind;
    label: string;
    scope: string;
    beforeSummary: string;
    afterSummary: string;
    snapshot: Record<string, unknown>;
    target?: MessageTarget;
    /** Originating chat key for chat-bound mutations (blocks accidental cross-chat undo). */
    chatKey?: string;
    timestamp: number;
    reverted: boolean;
}

export interface AssistantToolScreenshot {
    name: string;
    mimeType: string;
    dataUrl: string;
    width?: number;
    height?: number;
    size?: number;
}

export interface AssistantToolCallRecord {
    id: string;
    name: string;
    scopeLabel: string;
    status: 'ok' | 'error';
    durationMs: number;
    argsSummary: string;
    resultSummary: string;
    hasSecretRedaction?: boolean;
    undoId?: string;
    /** Small preview thumbnails captured by `ui_screenshot` (never the full model payload). */
    screenshots?: AssistantToolScreenshot[];
}

/** Target of a workbench UI screenshot capture. */
export type UiScreenshotTarget = 'preview' | 'message' | 'selector';

export interface UiScreenshotRequest {
    target: UiScreenshotTarget;
    /** HTML source rendered in an isolated preview iframe (`target: 'preview'`). */
    html?: string;
    /** Chat message index (`target: 'message'`). */
    messageId?: number;
    /** CSS selector resolved in the host document (`target: 'selector'`). */
    selector?: string;
    width?: number;
    height?: number;
    fullPage?: boolean;
    waitMs?: number;
    theme?: 'dark' | 'light' | 'auto';
}

export interface UiScreenshotResult {
    ok: boolean;
    dataUrl?: string;
    thumbnailDataUrl?: string;
    mimeType?: string;
    width?: number;
    height?: number;
    capturedSelector?: string;
    warnings?: string[];
    error?: string;
}

/**
 * One model round inside an assistant turn (UI-only timeline grouping).
 * Ordered: think -> visible preface text -> tool calls issued in this round.
 * Never forwarded to the model; `AssistantMessage.think` / `content` remain the
 * concatenated replay views so KV-cache prefixes are unaffected.
 */
export interface AssistantActivityStep {
    id: string;
    /** Wall-clock start of this round (ms epoch). */
    startedAt: number;
    /** Reasoning / step-brief text produced in this round. */
    think?: string;
    /** Duration from round start until the model finished responding. */
    thinkMs?: number;
    /** Visible assistant text emitted in this round before its tool calls. */
    preface?: string;
    /** Tool call ids issued in this round, in model order (match `toolCalls[].id`). */
    toolCallIds: string[];
}

export interface AssistantMessageUsage {
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    cacheRate: string;
}

export type AssistantAttachmentKind = 'image' | 'audio' | 'video' | 'file';

export interface AssistantAttachment {
    id: string;
    kind: AssistantAttachmentKind;
    name: string;
    mimeType: string;
    size: number;
    dataUrl: string;
    textContent?: string;
}

export type AssistantTokenLevel = 'normal' | 'warning' | 'danger';

export interface AssistantSessionTokenStatus {
    sessionId: string;
    /** Estimated input tokens for the active model trajectory (calibrated from latest usage.inputTokens when available). */
    currentTokens: number;
    /** Effective context input limit for the active connection. */
    contextLimit: number;
    /** Adaptive auto-compaction high/low watermarks. */
    highWatermark: number;
    lowWatermark: number;
    /** Usage percentage (0-100) and visual severity level (<70% normal, 70%-89% warning, >=90% danger). */
    usagePercent: number;
    level: AssistantTokenLevel;
    /** Number of active turns and messages in the model trajectory. */
    activeTurnCount: number;
    activeMessageCount: number;
    /** Number of stale large (>400 chars) read-only tool_result messages eligible for folding. */
    foldableToolResultCount: number;
    /** Number of completed compaction cycles / archived chunks. */
    compactedCount: number;
    /** Preview of the latest handoff summary text, if any. */
    summaryPreview?: string;
    /** Whether a compaction operation is currently in progress. */
    isCompacting?: boolean;
}

export interface AssistantCompactOptions {
    /** Optional user-provided focus instruction describing what must be preserved in the summary. */
    focusInstruction?: string;
    /**
     * - auto: fold stale large tool outputs first, then archive & summarize early turns if still above target
     * - fold_only: only fold stale large tool outputs without archiving turns
     * - full: fold stale tool outputs and condense early turns into a structured handoff summary
     */
    mode?: 'auto' | 'fold_only' | 'full';
    /** Whether to invoke the LLM to generate a handoff summary; forced to false during emergency overflow recovery. */
    useLLMSummary?: boolean;
    /** Target post-compaction token budget (defaults to the connection's adaptive low watermark). */
    targetLowTokens?: number;
    signal?: AbortSignal;
}

export interface AssistantCompactReport {
    compacted: boolean;
    reason?:
        | 'below_threshold'
        | 'nothing_to_compact'
        | 'manual'
        | 'auto_watermark'
        | 'preflight'
        | 'overflow_recovery';
    tokensBefore: number;
    tokensAfter: number;
    foldedToolResults: number;
    archivedTurns: number;
    archivedChunkPath?: string;
    summaryMode: 'llm' | 'deterministic' | 'fold_only' | 'none';
    summaryText?: string;
    timestamp: number;
}

export interface AssistantCompactionNotice {
    tokensBefore: number;
    tokensAfter: number;
    foldedToolResults: number;
    archivedTurns: number;
    summaryMode: 'llm' | 'deterministic' | 'fold_only';
    summaryText?: string;
    focusInstruction?: string;
    archivedChunkPath?: string;
    timestamp: number;
}

export type AssistantErrorCode =
    | 'context_overflow'
    | 'network'
    | 'empty_response'
    | 'max_tool_rounds'
    | 'length'
    | 'user_stop'
    | 'generic';

export interface AssistantRetryStatus {
    attempt: number;
    maxAttempts: number;
    reason: string;
    delayMs: number;
}

export interface AssistantInterruptedCheckpoint {
    messageId: string;
    reason: Exclude<AssistantErrorCode, 'context_overflow'>;
    errorMessage?: string;
    /** Completed canonical messages in this turn (user + completed assistant(toolCalls) -> tool pairs). */
    inFlightMessages: CanonicalMessage[];
    /** Prefix of bubble content already committed into `inFlightMessages` across prior continuations. */
    bubbleBaseContent?: string;
    /** Unsaved partial assistant text generated in the interrupted round (clean, without `[Error]` suffix). */
    partialContent?: string;
    partialThink?: string;
    target?: MessageTarget;
    roundsCompleted: number;
    createdAt: number;
}

export interface AssistantMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    attachments?: AssistantAttachment[];
    /** Model-emitted media attachments (e.g., generated images/audio/video). */
    media?: MediaAttachment[];
    think?: string;
    toolCalls?: AssistantToolCallRecord[];
    /** Per-round timeline grouping for the activity UI (absent on legacy messages). */
    activity?: AssistantActivityStep[];
    approvalIds?: string[];
    fileRefs?: string[];
    usage?: AssistantMessageUsage;
    interrupted?: boolean;
    canContinue?: boolean;
    retryStatus?: AssistantRetryStatus;
    errorMessage?: string;
    compactionNotice?: AssistantCompactionNotice;
    errorCode?: AssistantErrorCode;
    timestamp: number;
}

export interface AssistantSession {
    id: string;
    title: string;
    /** Whether the user explicitly customized `title` (manual rename or custom createSession title). */
    titleCustomized?: boolean;
    mode: AssistantMode;
    stAdminEnabled: boolean;
    autoApproveAuthor: boolean;
    autoApproveChatDelete?: boolean;
    connectionId: string; // 'inherit' | connection.id
    updatedAt: number;
    /** Timestamp (ms epoch) of the most recent dialogue activity (message append/turn update/completion). */
    lastMessageAt?: number;
    messages: AssistantMessage[];
    interruptedCheckpoint?: AssistantInterruptedCheckpoint;
}

export type ChatEditSyncTrajectory = 'none' | 'rewrite' | 'fork';

// ============================================================================
// SideGen & `/side/*` Clue Domain Contracts (§2, §4 & §5.1)
// ============================================================================

export type SideClueDelivery = 'none' | 'vfs_only' | 'radar_hint' | 'next_turn_brief';

export type SideClueStatus = 'dormant' | 'surfaced' | 'resolved';

export interface SideClueMeta {
    id: string;
    title: string;
    delivery: SideClueDelivery;
    status: SideClueStatus;
    keywords: string[];
    secondaryKeys?: string[];
    scanDepth?: number;
    order?: number;
    summary: string;
    sourceSessionId?: string;
    anchor: string;
    createdAt: number;
    updatedAt: number;
    consumedByTurn?: number;
}

export interface SideClueDoc {
    path: string;
    meta: SideClueMeta;
    body: string;
    contentHash: string;
}

export interface SideClueWriteInput {
    path: string;
    body: string;
    id?: string;
    title?: string;
    delivery?: SideClueDelivery;
    status?: SideClueStatus;
    keywords?: string[];
    secondaryKeys?: string[];
    scanDepth?: number;
    order?: number;
    summary?: string;
    sourceSessionId?: string;
    anchor?: string;
    target?: MessageTarget;
}

export interface SideClueRadarCandidate {
    path: string;
    id: string;
    title: string;
    summary: string;
    status: 'unread' | 'updated';
    matchedKeywords: string[];
    contentHash: string;
    order: number;
    specificity: number;
}

export interface SideClueRadarScanResult {
    candidates: SideClueRadarCandidate[];
    totalMatched: number;
    overflowCount: number;
    hintXml: string;
}

export type SideSessionScope = 'branch' | 'chat';

export interface SideSessionAutoBridge {
    path: string;
    delivery: SideClueDelivery;
    keywords: string[];
    title: string;
    mode: 'append' | 'replace';
    summaryPrefix?: string;
}

export interface SideSessionConfig {
    id: string;
    title: string;
    scope: SideSessionScope;
    systemPrompt: string;
    connectionId: string;
    watermark: { high: number; low: number };
    autoBridge?: SideSessionAutoBridge;
    anchor: MessageTarget;
    turns: number;
    estimatedTokens: number;
    lastCacheHitRate?: string;
    createdAt: number;
    updatedAt: number;
}

export interface CreateSideSessionOptions {
    id?: string;
    title: string;
    scope?: SideSessionScope;
    systemPrompt: string;
    connectionId?: string;
    watermark?: { high: number; low: number };
    autoBridge?: SideSessionAutoBridge;
}

export type SideSessionInfo = SideSessionConfig;

export interface SideSessionFilter {
    scope?: SideSessionScope;
    branchKey?: string;
}

export interface SideSessionTranscriptEntry {
    role: 'system' | 'user' | 'assistant';
    content: string;
    /** Model-emitted media attachments produced on this transcript turn. */
    media?: MediaAttachment[];
    timestamp?: number;
}

export interface SideGenOnceBridgeOptions {
    path: string;
    delivery: SideClueDelivery;
    title?: string;
    keywords?: string[];
    summary?: string;
}

export interface SideGenOnceOptions {
    prompt: string;
    systemPrompt?: string;
    connectionId?: string;
    mainChatDepth?: number;
    includeVars?: boolean;
    bridge?: SideGenOnceBridgeOptions;
    signal?: AbortSignal;
}

export interface SideGenSendOptions {
    connectionId?: string;
    mainChatDepth?: number;
    includeVars?: boolean;
    signal?: AbortSignal;
}

export interface SideGenResult {
    text: string;
    media?: MediaAttachment[];
    sessionId?: string;
    bridgedPath?: string;
    usage?: { inputTokens: number; cachedTokens: number; outputTokens: number };
    durationMs: number;
}

export interface ExportWorldInfoOptions {
    bookName?: string;
    comment?: string;
    keys?: string[];
    secondaryKeys?: string[];
    constant?: boolean;
    selective?: boolean;
    position?: number;
    depth?: number;
    order?: number;
    role?: number;
    disable?: boolean;
    markResolved?: boolean;
    target?: MessageTarget;
}

export interface ExportWorldInfoResult {
    bookName: string;
    uid: number;
    comment: string;
    cluePath: string;
}

export interface OffMainlineSettings {
    defaultAssistantConnectionId?: string;
    defaultDelivery?: SideClueDelivery;
}

// ============================================================================
// Authoring & ST Admin Supporting Contracts (§3.2 & §5.2)
// ============================================================================

export interface AuthorUndoMeta {
    sessionId?: string;
    toolCallId?: string;
    reason?: string;
}

export interface HostCharacterSummary {
    chid: number;
    name: string;
    avatar: string;
    description?: string;
    tags?: string[];
    primaryWorld?: string;
}

export interface HostCharacterFull extends HostCharacterSummary {
    personality?: string;
    scenario?: string;
    first_mes?: string;
    mes_example?: string;
    creator_notes?: string;
    system_prompt?: string;
    post_history_instructions?: string;
    alternate_greetings?: string[];
    character_version?: string;
    creator?: string;
    extensions?: Record<string, unknown>;
    data?: Record<string, unknown>;
    [key: string]: unknown;
}

export interface HostCharacterPatch {
    name?: string;
    description?: string;
    personality?: string;
    scenario?: string;
    first_mes?: string;
    mes_example?: string;
    creator_notes?: string;
    system_prompt?: string;
    post_history_instructions?: string;
    alternate_greetings?: string[];
    tags?: string[];
    creator?: string;
    character_version?: string;
    extensions?: Record<string, unknown>;
    data?: Record<string, unknown>;
    [key: string]: unknown;
}

export interface HostCharacterCreatePayload {
    name: string;
    description?: string;
    personality?: string;
    scenario?: string;
    first_mes?: string;
    mes_example?: string;
    creator_notes?: string;
    system_prompt?: string;
    post_history_instructions?: string;
    alternate_greetings?: string[];
    tags?: string[];
    extensions?: Record<string, unknown>;
    [key: string]: unknown;
}

export interface WorldInfoBookSnapshot {
    name: string;
    entries: RawLoreEntry[];
}

export interface WorldInfoEntryUpsert {
    uid?: number;
    comment?: string;
    content: string;
    keys: string[];
    keysecondary?: string[];
    constant?: boolean;
    selective?: boolean;
    selectiveLogic?: number;
    disable?: boolean;
    position?: number;
    depth?: number;
    order?: number;
    role?: number;
    caseSensitive?: boolean | null;
    matchWholeWords?: boolean | number | null;
    probability?: number;
    useProbability?: boolean;
    group?: string;
    groupOverride?: boolean;
    groupWeight?: number;
    useGroupScoring?: boolean | null;
    scanDepth?: number | null;
    excludeRecursion?: boolean;
    preventRecursion?: boolean;
    delayUntilRecursion?: boolean | number;
    sticky?: number | null;
    cooldown?: number | null;
    delay?: number | null;
    matchPersonaDescription?: boolean;
    matchCharacterDescription?: boolean;
    matchCharacterPersonality?: boolean;
    matchCharacterDepthPrompt?: boolean;
    matchScenario?: boolean;
    matchCreatorNotes?: boolean;
    ignoreBudget?: boolean;
    triggers?: string[];
    outletName?: string;
    extensions?: Record<string, unknown>;
}

/** Chat-level SillyTavern Author's Note state (`chat_metadata.note_*`). */
export interface ChatAuthorsNote {
    prompt: string;
    interval: number;
    depth: number;
    /** 0 = after scenario (IN_PROMPT), 1 = in-chat @ depth (IN_CHAT), 2 = before scenario (BEFORE_PROMPT). */
    position: number;
    /** 0 = system, 1 = user, 2 = assistant. */
    role: number;
}

/** Chat-level SillyTavern character card overrides (`chat_metadata.system_prompt / scenario / mes_example`). */
export interface ChatCharacterOverrides {
    system_prompt?: string;
    scenario?: string;
    mes_example?: string;
}

export interface BindLorebookInput {
    bookName: string | null;
    createIfMissing?: boolean;
}

export interface BindLorebookResult {
    previousBookName: string | null;
    bookName: string | null;
    created: boolean;
}

export interface LorebookReferences {
    isChatBook: boolean;
    isPrimaryBook: boolean;
    isExtraCardBook: boolean;
    isGlobalBook: boolean;
}

export interface HostPersonaPatch {
    name?: string;
    title?: string;
    description?: string;
}

export interface UpsertWorldInfoEntryOptions {
    /**
     * Author/admin permanent World Info writes preserve raw `@@` decorators and
     * `<% ... %>` EJS code verbatim (bypassing VFS `escapeAt`). Defaults to `true`.
     */
    rawDirect?: boolean;
    undoMeta?: AuthorUndoMeta;
}

export interface HostRegexScript {
    id: string;
    scriptName: string;
    findRegex: string;
    replaceString: string;
    trimStrings?: string[];
    placement?: number[];
    disabled?: boolean;
    markdownOnly?: boolean;
    promptOnly?: boolean;
    runOnEdit?: boolean;
    substituteRegex?: number;
    minDepth?: number | null;
    maxDepth?: number | null;
    [key: string]: unknown;
}

export interface EmbedAgenticOptions {
    includePreset?: boolean;
    presetId?: string;
    includeFiles?: boolean;
    filePaths?: string[];
    files?: Record<string, string>;
}

export interface EmbedAgenticResult {
    ok: boolean;
    embeddedPresets: number;
    embeddedFiles: number;
    message: string;
}

export interface HostPersonaEntry {
    key: string;
    name: string;
    title?: string;
    description: string;
    active?: boolean;
}

export interface HostPresetInfo {
    name: string;
    apiType: string;
    active?: boolean;
    data?: Record<string, unknown>;
}

export type HostSettingsScope = 'power_user' | 'extension_settings' | 'all' | (string & {});

export interface HostImportUrlResult {
    ok: boolean;
    url: string;
    importedType?: 'character' | 'worldinfo' | 'preset' | 'unknown';
    name?: string;
    detail?: string;
}

export interface ReloadDisplayedMessagesOptions {
    messageIds?: number[];
    limit?: number;
    emitUpdateEvent?: boolean;
}

export interface ReloadDisplayedMessagesResult {
    reloadedIds: number[];
    skippedIds: number[];
    emittedEvents: number;
}

export type TavernHelperScriptScope = 'global' | 'character' | 'preset';

export interface TavernHelperScriptsReadResult {
    scope: TavernHelperScriptScope;
    liveApiAvailable: boolean;
    scripts: Record<string, unknown>[];
}

export interface TavernHelperScriptsWriteResult {
    scope: TavernHelperScriptScope;
    syncedLive: boolean;
    requiresReload: boolean;
    count: number;
    scripts: Record<string, unknown>[];
    detail: string;
}

export type HostSyncTarget =
    | 'all'
    | 'agentic'
    | 'ejs'
    | 'tavern_helper_scripts'
    | 'tavern_helper_audio'
    | 'messages'
    | 'st_settings';

export interface HostRuntimeSyncOptions {
    targets?: HostSyncTarget[];
    messageIds?: number[];
    messageLimit?: number;
    tavernHelperScriptScopes?: TavernHelperScriptScope[];
    refreshEjsWorldInfo?: boolean;
}

export interface HostSyncTargetReport {
    target: string;
    ok: boolean;
    syncedLive: boolean;
    requiresReload?: boolean;
    detail: string;
    data?: Record<string, unknown>;
}

export interface HostRuntimeSyncResult {
    ok: boolean;
    results: HostSyncTargetReport[];
    reloadedMessageIds?: number[];
}

export interface HostExtensionCapabilities {
    /** JS-Slash-Runner (`globalThis.TavernHelper` script APIs) is installed and active. */
    tavernHelperScripts: boolean;
    /** JS-Slash-Runner audio settings API (`globalThis.TavernHelper.setAudioSettings`) is active. */
    tavernHelperAudio: boolean;
    /** ST-Prompt-Template (`globalThis.EjsTemplate`) is installed and active. */
    ejsTemplate: boolean;
}
