import type { CanonicalMessage, CanonicalToolSchema, MessageTarget } from './messages';
import type { BarrierPolicy, PipelinePhase } from './settings';

export interface TokenUsage {
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    totalTokens?: number;
    cacheHitRate?: number;
}

export type ToolStepStatus = 'running' | 'completed' | 'error';

export interface ToolStepLog {
    stepIndex: number;
    /** 0-based LLM round index within the run that emitted this tool call. */
    roundIndex?: number;
    /** Time to first token (ms) for the LLM round that emitted this tool call. */
    ttftMs?: number;
    /** Actual upstream model identifier for the LLM round that emitted this tool call. */
    responseModel?: string;
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown> | string;
    result: string;
    ok: boolean;
    status?: ToolStepStatus;
    error?: string;
    durationMs: number;
    startedAt: number;
    redacted?: boolean;
    undoId?: string;
}

export type InterruptedReason = 'user_stop' | 'length' | 'error' | 'empty_output';

export type AgentRunStatus = 'running' | 'completed' | 'interrupted' | 'aborted' | 'error';

export type OffMainlineRunKind = 'assistant' | 'sidegen_once' | 'sidegen_session';

export interface RoundRetryLog {
    /** 1-based LLM round index within the run (`roundsCompleted + 1`). */
    round: number;
    /** 1-based retry attempt within that round (`1..maxAttempts`). */
    attempt: number;
    maxAttempts: number;
    reason: string;
    delayMs: number;
    timestamp: number;
    finishReason?: string;
    outputTokens?: number;
    hasReasoning?: boolean;
}

/**
 * Why a round finally failed AFTER automatic round retries were exhausted, or why
 * automatic retry never engaged at all (e.g. `roundMaxRetries: 0`).
 * Log-only diagnostics: retries themselves are recorded in `RoundRetryLog`.
 */
export interface RoundRetryFailureLog {
    /** 1-based LLM round index within the run. */
    round: number;
    /** Retry attempts actually consumed for this round. */
    attemptsUsed: number;
    maxAttempts: number;
    /** Classified error code (e.g. `EMPTY_RESPONSE`) when available. */
    code?: string;
    /** Final failure message. */
    reason: string;
    finishReason?: string;
    outputTokens?: number;
    hasReasoning?: boolean;
    /** Whether the classifier judged the error retryable at all. */
    retryable?: boolean;
    /** Tool calls requested by the failed attempt (0 for a truly empty reply). */
    toolCallCount?: number;
    timestamp: number;
}

export interface AssistantRoundLog {
    roundIndex: number;
    beforeStepIndex: number;
    reasoning?: string;
    content?: string;
    isFinishTurn?: boolean;
    finishTurnSummary?: string;
    /** Time to first token (ms) for this LLM round. */
    ttftMs?: number;
    /** Actual upstream model identifier for this LLM round. */
    responseModel?: string;
    timestamp: number;
}

export interface ResumeSegmentLog {
    /** Index in `AgentRunTrace.toolSteps` immediately before which this resumed segment starts. */
    beforeStepIndex: number;
    /** Epoch timestamp (ms) when Continue/Resume started. */
    resumedAt: number;
    /** Reason the preceding execution segment was interrupted. */
    reason: InterruptedReason;
    /** True when Continue rolled back the last tool round before resuming. */
    rolledBackLastRound?: boolean;
    /** Summary of the rolled-back tool batch when `rolledBackLastRound` is true. */
    rolledBackToolSummary?: string;
}

export interface AgentRunTrace {
    runId: string;
    chatId?: string;
    target: MessageTarget;
    phase: PipelinePhase;
    agentProfileId: string;
    agentName: string;
    triggerId?: string;
    triggerLabel?: string;
    triggerSource?: 'preset' | 'worldinfo';
    isSubAgent?: boolean;
    lorebookNames?: string[];
    connectionId: string;
    model: string;
    /** Latest actual upstream model identifier observed from LLM responses in this run. */
    responseModel?: string;
    status: AgentRunStatus;
    startedAt: number;
    endedAt?: number;
    durationMs: number;
    usage: TokenUsage;
    toolSteps: ToolStepLog[];
    assistantRounds?: AssistantRoundLog[];
    /** Resume segment boundaries marking each Continue hop along the preserved tool-call chain. */
    resumeSegments?: ResumeSegmentLog[];
    assistantSummary?: string;
    taskId?: string;
    hasRollbackableRound?: boolean;
    retryCount?: number;
    roundMaxRetries?: number;
    retryEvents?: RoundRetryLog[];
    /** Diagnostics for the last round that failed after retries were exhausted (or disabled). */
    lastRoundRetryFailure?: RoundRetryFailureLog;
    outputPreview?: string;
    interruptedReason?: InterruptedReason;
    error?: string;
    offMainlineKind?: OffMainlineRunKind;
    offMainlineSessionId?: string;
    redacted?: boolean;
    requestSnapshot?: {
        messages: CanonicalMessage[];
        tools: CanonicalToolSchema[];
        cacheBreakpoints?: number[];
    };
}

export type BackgroundTaskState = 'queued' | 'running' | 'completed' | 'aborted' | 'error';

export interface BackgroundTaskStatus {
    taskId: string;
    target: MessageTarget;
    phase: PipelinePhase;
    barrier: BarrierPolicy;
    agentProfileId: string;
    label: string;
    state: BackgroundTaskState;
    startedAt: number;
    endedAt?: number;
    currentStep?: string;
    error?: string;
}

export type GenerationStage =
    | 'waiting_barrier'
    | 'before_turn'
    | 'waiting_response'
    | 'waiting_tool_response'
    | 'thinking'
    | 'preparing_tools'
    | 'executing_tools'
    | 'waiting_subagent'
    | 'streaming'
    | 'retrying';

export interface WaitingBarrierTaskInfo {
    taskId: string;
    label: string;
    phase: PipelinePhase;
}

export type GenerationEventKind =
    | 'turn_started'
    | 'waiting_barrier'
    | 'stage_changed'
    | 'phase_started'
    | 'phase_completed'
    | 'tool_started'
    | 'tool_completed'
    | 'text_delta'
    | 'reasoning_delta'
    | 'output_preview'
    | 'turn_retrying'
    | 'turn_interrupted'
    | 'turn_resumed'
    | 'background_task_updated'
    | 'trace_recorded'
    | 'turn_completed'
    | 'turn_aborted'
    | 'turn_error';

export interface GenerationEventPayload {
    kind: GenerationEventKind;
    chatId?: string;
    target: MessageTarget;
    timestamp: number;
    phase?: PipelinePhase;
    runId?: string;
    agentProfileId?: string;
    textDelta?: string;
    reasoningDelta?: string;
    outputPreview?: string;
    interruptedReason?: InterruptedReason;
    retryAttempt?: number;
    retryMaxAttempts?: number;
    retryDelayMs?: number;
    retryReason?: string;
    waitingTasks?: WaitingBarrierTaskInfo[];
    stage?: GenerationStage;
    stageDetail?: string;
    round?: number;
    toolStep?: ToolStepLog;
    task?: BackgroundTaskStatus;
    trace?: AgentRunTrace;
    error?: string;
}

export type ConsoleTabId =
    | 'assistant'
    | 'sidegen'
    | 'files'
    | 'logs'
    | 'cache'
    | 'prompts'
    | 'agents'
    | 'pipeline'
    | 'tools'
    | 'regex'
    | 'wi'
    | 'connections';
