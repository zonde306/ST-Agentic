import { Fragment } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
    AgentRunTrace,
    AssistantRoundLog,
    CanonicalToolCall,
    PipelinePhase,
    ResumeSegmentLog,
    ToolStepLog,
    ToolStepStatus,
} from '@/core/types';
import {
    Badge,
    Button,
    type ContextMenuDescriptor,
    EmptyState,
    MasterDetailLayout,
    SegmentedControl,
    SelectInput,
    SplitActionButton,
    type SplitActionMenuItem,
    TextInput,
    useContextMenuTrigger,
} from '@/ui/components';
import {
    IconAlertTriangle,
    IconBookOpen,
    IconBot,
    IconCheck,
    IconChevronRight,
    IconCode,
    IconCopy,
    IconEye,
    IconFilter,
    IconFolder,
    IconGitBranch,
    IconPlay,
    IconRefresh,
    IconStop,
    IconTerminal,
    IconTrash,
    IconUndo,
} from '@/ui/components/Icons';
import { t, useI18n } from '@/ui/i18n';
import type { ConsoleViewProps } from '@/ui/store';
import {
    computeCacheHitPercent,
    copyTextToClipboard,
    formatDurationMs,
    formatTimestamp,
    formatTokenCount,
    getRunStatusMeta,
    useStoreSlice,
} from './shared';

type PhaseFilter = 'all' | PipelinePhase;
type DetailViewTab = 'steps' | 'raw';

function isFiniteDuration(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function resolveResponseModelMeta(
    configuredModel: string,
    responseModel?: string,
): { model: string; tooltip: string; differs: boolean } | null {
    const trimmed = responseModel?.trim();
    if (!trimmed) {
        return null;
    }
    const configured = configuredModel.trim();
    const differs = Boolean(configured && trimmed !== configured);
    return {
        model: trimmed,
        differs,
        tooltip: differs
            ? t('配置: {configured} → 实际响应: {actual}', {
                  configured: configuredModel,
                  actual: trimmed,
              })
            : t('实际响应模型: {actual}', { actual: trimmed }),
    };
}

function getPhaseOptions(): readonly { value: PhaseFilter; label: string }[] {
    return [
        { value: 'all', label: t('全部时机') },
        { value: 'before_turn', label: t('1. 生成回复前') },
        { value: 'main_turn', label: t('2. 生成主回复时') },
        { value: 'after_turn', label: t('3. 生成回复后') },
        { value: 'maintenance', label: t('4. 历史整理时') },
    ];
}

function getPlainPhaseLabel(phase: PipelinePhase): string {
    switch (phase) {
        case 'before_turn':
            return t('生成回复前');
        case 'main_turn':
            return t('生成主回复时');
        case 'after_turn':
            return t('生成回复后');
        case 'maintenance':
            return t('历史整理时');
    }
}

function formatJsonBlock(value: unknown): string {
    if (typeof value === 'string') {
        try {
            const parsed: unknown = JSON.parse(value);
            return JSON.stringify(parsed, null, 2);
        } catch {
            return value;
        }
    }
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}

function extractToolCallsFromTrace(trace: AgentRunTrace): {
    fromMessages: Array<{ messageIndex: number; toolCalls: CanonicalToolCall[] }>;
    fromSteps: Array<{
        stepIndex: number;
        toolCallId: string;
        toolName: string;
        args: Record<string, unknown> | string;
        ok: boolean;
        status?: ToolStepStatus;
    }>;
} {
    const fromMessages: Array<{ messageIndex: number; toolCalls: CanonicalToolCall[] }> = [];
    const messages = trace.requestSnapshot?.messages ?? [];
    messages.forEach((msg, index) => {
        if (msg.toolCalls && msg.toolCalls.length > 0) {
            fromMessages.push({
                messageIndex: index,
                toolCalls: msg.toolCalls,
            });
        }
    });

    const fromSteps = trace.toolSteps.map((step) => ({
        stepIndex: step.stepIndex,
        toolCallId: step.toolCallId,
        toolName: step.toolName,
        args: step.args,
        ok: step.ok,
        ...(step.status ? { status: step.status } : {}),
    }));

    return { fromMessages, fromSteps };
}

function isStepRunning(step: ToolStepLog): boolean {
    return step.status === 'running';
}

function getStepDomKey(step: ToolStepLog, arrayIndex: number): string {
    return `${step.stepIndex}:${step.toolCallId}:${arrayIndex}`;
}

function stepMatchesSearch(step: ToolStepLog, lowerQuery: string): boolean {
    if (!lowerQuery) {
        return false;
    }
    return (
        step.toolName.toLowerCase().includes(lowerQuery)
        || step.result.toLowerCase().includes(lowerQuery)
        || (step.error?.toLowerCase().includes(lowerQuery) ?? false)
        || (step.responseModel?.toLowerCase().includes(lowerQuery) ?? false)
        || formatJsonBlock(step.args).toLowerCase().includes(lowerQuery)
    );
}

function buildStepTooltip(step: ToolStepLog): string {
    const base = `#${step.stepIndex + 1} ${step.toolName}`;
    if (!step.args || typeof step.args !== 'object' || Array.isArray(step.args)) {
        return base;
    }
    const argsObj = step.args as Record<string, unknown>;
    const summaryKeys = ['path', 'query', 'command', 'url', 'key'] as const;
    for (const key of summaryKeys) {
        const val = argsObj[key];
        if (typeof val === 'string') {
            const trimmed = val.trim();
            if (trimmed) {
                const combined = `${base} · ${trimmed}`;
                return combined.length > 80 ? `${combined.slice(0, 77)}...` : combined;
            }
        }
    }
    return base;
}

function findDetailScrollContainer(el: HTMLElement | null): HTMLElement | null {
    let fallbackOverflowContainer: HTMLElement | null = null;
    let current = el;
    while (current) {
        if (typeof window !== 'undefined') {
            const overflowY = window.getComputedStyle(current).overflowY;
            if (overflowY === 'auto' || overflowY === 'scroll') {
                if (!fallbackOverflowContainer) {
                    fallbackOverflowContainer = current;
                }
                if (current.scrollHeight > current.clientHeight + 1) {
                    return current;
                }
            }
        }
        current = current.parentElement;
    }
    return fallbackOverflowContainer;
}

function scrollContainerToTop(
    container: HTMLElement,
    top: number,
    behavior: ScrollBehavior,
): void {
    if (typeof container.scrollTo === 'function') {
        container.scrollTo({ top, behavior });
    } else {
        container.scrollTop = top;
    }
}

function formatTraceLorebooks(trace: AgentRunTrace): string | null {
    const names = trace.lorebookNames?.map((name) => name.trim()).filter(Boolean) ?? [];
    return names.length > 0 ? names.join(' · ') : null;
}

function buildAfterTurnTriggerIdentityKey(trace: AgentRunTrace): string | null {
    if (trace.phase !== 'after_turn') {
        return null;
    }
    const triggerIds = (trace.triggerId ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
        .sort();
    const identity = triggerIds.length > 0
        ? triggerIds.join(',')
        : trace.agentProfileId.trim();
    if (!identity) {
        return null;
    }
    return `${trace.target.messageId}#${trace.target.swipeId}::${trace.phase}::${identity}`;
}

export function computeSupersededRunIds(
    traces: readonly AgentRunTrace[],
): ReadonlySet<string> {
    const latestCompleted = new Map<string, { startedAt: number; index: number }>();
    for (let i = 0; i < traces.length; i += 1) {
        const trace = traces[i];
        if (trace.status !== 'completed') {
            continue;
        }
        const key = buildAfterTurnTriggerIdentityKey(trace);
        if (!key) {
            continue;
        }
        const prev = latestCompleted.get(key);
        if (
            !prev
            || trace.startedAt > prev.startedAt
            || (trace.startedAt === prev.startedAt && i < prev.index)
        ) {
            latestCompleted.set(key, { startedAt: trace.startedAt, index: i });
        }
    }

    const superseded = new Set<string>();
    for (let i = 0; i < traces.length; i += 1) {
        const trace = traces[i];
        if (trace.status === 'running') {
            continue;
        }
        const key = buildAfterTurnTriggerIdentityKey(trace);
        if (!key) {
            continue;
        }
        const latest = latestCompleted.get(key);
        if (!latest) {
            continue;
        }
        if (
            trace.startedAt < latest.startedAt
            || (trace.startedAt === latest.startedAt && i > latest.index)
        ) {
            superseded.add(trace.runId);
        }
    }
    return superseded;
}

export function resolveTraceAssistantSummary(trace: AgentRunTrace): string | null {
    if (typeof trace.assistantSummary === 'string') {
        return trace.assistantSummary.trim() ? trace.assistantSummary : null;
    }
    // New-format traces carry `assistantRounds`; when `assistantSummary` is absent,
    // do not fall back to intermediate-round `outputPreview`.
    if (trace.assistantRounds !== undefined) {
        return null;
    }
    if (typeof trace.outputPreview === 'string' && trace.outputPreview.trim()) {
        return trace.outputPreview;
    }
    return null;
}

export function getRenderableRoundParts(
    round: AssistantRoundLog,
    trace: AgentRunTrace,
): { reasoning: string | null; content: string | null } {
    const reasoning = round.reasoning?.trim() ? round.reasoning : null;
    const rawContent = round.content?.trim() ? round.content : null;
    const resolvedSummary = resolveTraceAssistantSummary(trace);
    const isClosingContent =
        Boolean(round.isFinishTurn)
        || (
            round.beforeStepIndex >= trace.toolSteps.length
            && resolvedSummary !== null
            && rawContent !== null
            && rawContent.trim() === resolvedSummary.trim()
        );
    return {
        reasoning,
        content: isClosingContent ? null : rawContent,
    };
}

export function matchesTraceSearch(trace: AgentRunTrace, query: string): boolean {
    if (!query) {
        return true;
    }
    const q = query.toLowerCase();
    if (
        trace.agentName.toLowerCase().includes(q)
        || trace.agentProfileId.toLowerCase().includes(q)
        || trace.model.toLowerCase().includes(q)
        || (trace.responseModel?.toLowerCase().includes(q) ?? false)
        || trace.runId.toLowerCase().includes(q)
        || (trace.triggerLabel?.toLowerCase().includes(q) ?? false)
        || (trace.lorebookNames?.some((name) => name.toLowerCase().includes(q)) ?? false)
        || (trace.assistantSummary?.toLowerCase().includes(q) ?? false)
        || (trace.outputPreview?.toLowerCase().includes(q) ?? false)
        || (trace.error?.toLowerCase().includes(q) ?? false)
        || (trace.retryEvents?.some((ev) => ev.reason.toLowerCase().includes(q)) ?? false)
        || (trace.resumeSegments?.some(
            (seg) =>
                seg.reason.toLowerCase().includes(q)
                || (seg.rolledBackToolSummary?.toLowerCase().includes(q) ?? false),
        ) ?? false)
        || (trace.assistantRounds?.some(
            (round) =>
                (round.reasoning?.toLowerCase().includes(q) ?? false)
                || (round.content?.toLowerCase().includes(q) ?? false)
                || (round.finishTurnSummary?.toLowerCase().includes(q) ?? false)
                || (round.responseModel?.toLowerCase().includes(q) ?? false),
        ) ?? false)
        || `#${trace.target.messageId}`.includes(q)
    ) {
        return true;
    }
    return trace.toolSteps.some((step) => stepMatchesSearch(step, q));
}

function buildTraceSnapshotPayload(trace: AgentRunTrace): Record<string, unknown> {
    return {
        runId: trace.runId,
        target: trace.target,
        phase: trace.phase,
        agentProfileId: trace.agentProfileId,
        agentName: trace.agentName,
        ...(trace.triggerId ? { triggerId: trace.triggerId } : {}),
        ...(trace.triggerLabel ? { triggerLabel: trace.triggerLabel } : {}),
        ...(trace.triggerSource ? { triggerSource: trace.triggerSource } : {}),
        ...(trace.lorebookNames?.length ? { lorebookNames: trace.lorebookNames } : {}),
        model: trace.model,
        ...(trace.responseModel ? { responseModel: trace.responseModel } : {}),
        status: trace.status,
        durationMs: trace.durationMs,
        usage: trace.usage,
        toolSteps: trace.toolSteps,
        ...(trace.assistantRounds?.length ? { assistantRounds: trace.assistantRounds } : {}),
        ...(trace.assistantSummary !== undefined ? { assistantSummary: trace.assistantSummary } : {}),
        ...(trace.taskId ? { taskId: trace.taskId } : {}),
        ...(trace.hasRollbackableRound !== undefined
            ? { hasRollbackableRound: trace.hasRollbackableRound }
            : {}),
        ...(trace.retryCount !== undefined ? { retryCount: trace.retryCount } : {}),
        ...(trace.roundMaxRetries !== undefined ? { roundMaxRetries: trace.roundMaxRetries } : {}),
        ...(trace.retryEvents?.length ? { retryEvents: trace.retryEvents } : {}),
        ...(trace.lastRoundRetryFailure
            ? { lastRoundRetryFailure: trace.lastRoundRetryFailure }
            : {}),
        ...(trace.resumeSegments?.length
            ? { resumeSegments: trace.resumeSegments }
            : {}),
        outputPreview: trace.outputPreview,
        error: trace.error,
        requestSnapshot: trace.requestSnapshot,
    };
}

function extractPathFromStepArgs(args: ToolStepLog['args']): string | null {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return null;
    }
    const val = (args as Record<string, unknown>).path;
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed.startsWith('/')) {
            return trimmed;
        }
    }
    return null;
}

interface LogRunItemButtonProps {
    trace: AgentRunTrace;
    isSelected: boolean;
    isSuperseded: boolean;
    isStepsExpanded: boolean;
    hasSteps: boolean;
    isScriptTrace: boolean;
    lorebookLabel: string | null;
    hitRate: number;
    statusMeta: ReturnType<typeof getRunStatusMeta>;
    onClick: () => void;
    onDblClick: () => void;
    getContextMenu: () => ContextMenuDescriptor;
}

function LogRunItemButton({
    trace,
    isSelected,
    isSuperseded,
    isStepsExpanded,
    hasSteps,
    isScriptTrace,
    lorebookLabel,
    hitRate,
    statusMeta,
    onClick,
    onDblClick,
    getContextMenu,
}: LogRunItemButtonProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <button
            type="button"
            class={[
                isSelected
                    ? 'ag-list-item ag-list-item-active'
                    : 'ag-list-item',
                isSuperseded ? 'ag-log-run-superseded' : '',
            ]
                .filter(Boolean)
                .join(' ')}
            aria-expanded={hasSteps ? isStepsExpanded : undefined}
            data-log-run-item={trace.runId}
            data-log-superseded={isSuperseded ? 'true' : undefined}
            onClick={onClick}
            onDblClick={onDblClick}
            {...ctxProps}
        >
            <div
                class="ag-row"
                style={{ justifyContent: 'space-between', gap: '6px' }}
            >
                <span
                    class="ag-list-item-title"
                    style={{
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                    }}
                >
                    #{trace.target.messageId}#{trace.target.swipeId} ·{' '}
                    {trace.agentName}
                </span>
                <span style={{ flexShrink: 0 }}>
                    {isScriptTrace ? (
                        <Badge tone="neutral">{t('脚本')}</Badge>
                    ) : (
                        <Badge tone={hitRate >= 70 ? 'success' : 'neutral'}>
                            {t('{rate}% 命中', { rate: hitRate.toFixed(1) })}
                        </Badge>
                    )}
                </span>
            </div>
            <div class="ag-list-item-meta">
                <span class="ag-row" style={{ gap: '4px', flexWrap: 'wrap' }}>
                    <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                    {isSuperseded ? (
                        <Badge tone="neutral">{t('已重跑')}</Badge>
                    ) : null}
                    {(trace.retryCount ?? 0) > 0 ? (
                        <Badge tone="warning">
                            {t('重试 {count} 次', { count: trace.retryCount! })}
                        </Badge>
                    ) : null}
                    {(trace.resumeSegments?.length ?? 0) > 0 ? (
                        <span
                            data-log-run-resume-badge={String(trace.resumeSegments!.length)}
                            style={{ display: 'inline-flex' }}
                        >
                            <Badge tone="primary">
                                {t('续跑 {count} 次', { count: trace.resumeSegments!.length })}
                            </Badge>
                        </span>
                    ) : null}
                    <span class="ag-log-run-steps-hint">
                        <span title={trace.phase}>
                            {isScriptTrace
                                ? getPlainPhaseLabel(trace.phase)
                                : t('{phase} · {count} 步', {
                                      phase: getPlainPhaseLabel(trace.phase),
                                      count: trace.toolSteps.length,
                                  })}
                        </span>
                        {hasSteps ? (
                            <span
                                class="ag-log-steps-chevron"
                                data-open={isStepsExpanded ? 'true' : 'false'}
                                aria-hidden="true"
                            >
                                <IconChevronRight size={12} />
                            </span>
                        ) : null}
                    </span>
                </span>
                <span class="ag-mono">
                    {formatDurationMs(trace.durationMs)}
                </span>
            </div>
            {lorebookLabel ? (
                <div
                    class="ag-row"
                    title={t('世界书：{label}', { label: lorebookLabel })}
                    style={{
                        gap: '4px',
                        fontSize: '11px',
                        color: 'var(--muted-foreground)',
                        minWidth: 0,
                        marginTop: '2px',
                    }}
                >
                    <span style={{ display: 'inline-flex', flexShrink: 0 }}>
                        <IconBookOpen size={12} />
                    </span>
                    <span
                        style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            minWidth: 0,
                        }}
                    >
                        {lorebookLabel}
                    </span>
                </div>
            ) : trace.triggerSource === 'preset' ? (
                <div
                    style={{
                        fontSize: '11px',
                        color: 'var(--muted-foreground)',
                        marginTop: '2px',
                    }}
                >
                    {t('来源：预设触发器')}
                </div>
            ) : null}
        </button>
    );
}

interface LogStepBranchButtonProps {
    step: ToolStepLog;
    stepKey: string;
    stepSelected: boolean;
    isMobile: boolean;
    onClick: () => void;
    getContextMenu: () => ContextMenuDescriptor;
}

function LogStepBranchButton({
    step,
    stepKey,
    stepSelected,
    isMobile,
    onClick,
    getContextMenu,
}: LogStepBranchButtonProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <button
            type="button"
            class={
                stepSelected && !isMobile
                    ? 'ag-log-step-item ag-log-step-item-active'
                    : 'ag-log-step-item'
            }
            data-log-step-btn={stepKey}
            data-log-step-index={step.stepIndex}
            title={buildStepTooltip(step)}
            onClick={onClick}
            {...ctxProps}
        >
            <span class="ag-mono ag-log-step-name">
                #{step.stepIndex + 1} {step.toolName}
            </span>
            <span class="ag-log-step-meta">
                {isStepRunning(step) ? (
                    <>
                        <Badge tone="primary">{t('运行中')}</Badge>
                        <span class="ag-log-step-duration">{t('执行中')}</span>
                    </>
                ) : (
                    <>
                        <Badge tone={step.ok ? 'success' : 'error'}>
                            {step.ok ? 'OK' : 'ERR'}
                        </Badge>
                        <span class="ag-log-step-duration">
                            {formatDurationMs(step.durationMs)}
                        </span>
                    </>
                )}
            </span>
        </button>
    );
}

interface LogStepCardHeaderProps {
    step: ToolStepLog;
    stepKey: string;
    configuredModel: string;
    fallbackRound?: AssistantRoundLog;
    stepRunning: boolean;
    isExpanded: boolean;
    onToggle: () => void;
    getContextMenu: () => ContextMenuDescriptor;
}

function LogStepCardHeader({
    step,
    stepKey,
    configuredModel,
    fallbackRound,
    stepRunning,
    isExpanded,
    onToggle,
    getContextMenu,
}: LogStepCardHeaderProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu);
    const actualModelMeta = resolveResponseModelMeta(
        configuredModel,
        step.responseModel ?? fallbackRound?.responseModel,
    );
    const ttftMs = isFiniteDuration(step.ttftMs)
        ? step.ttftMs
        : isFiniteDuration(fallbackRound?.ttftMs)
            ? fallbackRound.ttftMs
            : undefined;
    return (
        <button
            type="button"
            class="ag-collapsible-header-btn ag-log-step-header-btn"
            aria-expanded={isExpanded}
            data-log-step-toggle={stepKey}
            onClick={onToggle}
            {...ctxProps}
        >
            <span class="ag-row-wrap" style={{ minWidth: 0 }}>
                <span
                    class="ag-collapse-chevron"
                    data-open={isExpanded ? 'true' : 'false'}
                    aria-hidden="true"
                >
                    <IconChevronRight size={14} />
                </span>
                <Badge tone={stepRunning ? 'primary' : step.ok ? 'success' : 'error'}>
                    {t('步骤 #{step}', { step: step.stepIndex + 1 })}
                </Badge>
                <span class="ag-mono" style={{ fontWeight: 700 }}>
                    {step.toolName}
                </span>
                <span
                    class="ag-mono"
                    style={{
                        fontSize: '11px',
                        color: 'var(--muted-foreground)',
                    }}
                >
                    {step.toolCallId}
                </span>
            </span>
            <span class="ag-row-wrap" style={{ gap: '6px', minWidth: 0 }}>
                {actualModelMeta ? (
                    <span
                        data-log-step-response-model={actualModelMeta.model}
                        title={actualModelMeta.tooltip}
                        style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
                    >
                        <Badge
                            tone={actualModelMeta.differs ? 'warning' : 'neutral'}
                            className="ag-mono"
                            title={actualModelMeta.tooltip}
                        >
                            {actualModelMeta.model}
                        </Badge>
                    </span>
                ) : null}
                {ttftMs !== undefined ? (
                    <span
                        class="ag-mono"
                        data-log-step-ttft={String(ttftMs)}
                        title={t('首字延迟 (TTFT)')}
                        style={{
                            fontSize: '11px',
                            color: 'var(--muted-foreground)',
                            whiteSpace: 'nowrap',
                        }}
                    >
                        TTFT {formatDurationMs(ttftMs)}
                    </span>
                ) : null}
                {stepRunning ? (
                    <Badge tone="primary">
                        <IconRefresh size={12} />
                        <span>{t('执行中')}</span>
                    </Badge>
                ) : (
                    <Badge tone={step.ok ? 'success' : 'error'}>
                        {step.ok ? <IconCheck size={12} /> : <IconAlertTriangle size={12} />}
                        <span>{step.ok ? t('成功') : t('失败')}</span>
                    </Badge>
                )}
                <span
                    class="ag-mono"
                    data-log-step-duration={String(step.durationMs)}
                    style={{
                        fontSize: '11px',
                        color: 'var(--muted-foreground)',
                        whiteSpace: 'nowrap',
                    }}
                >
                    {stepRunning
                        ? t('进行中...')
                        : t('执行 {duration}', { duration: formatDurationMs(step.durationMs) })}
                </span>
            </span>
        </button>
    );
}

export function LogsView({ store, isMobile }: ConsoleViewProps) {
    const { locale } = useI18n();
    const phaseOptions = useMemo(() => getPhaseOptions(), [locale]);
    const traces = useStoreSlice(store, (s) => s.traces);
    const deepLink = useStoreSlice(store, (s) => s.deepLink);

    const [messageFilter, setMessageFilter] = useState<string>(() =>
        deepLink.messageId !== undefined ? String(deepLink.messageId) : 'all',
    );
    const [phaseFilter, setPhaseFilter] = useState<PhaseFilter>('all');
    const [searchQuery, setSearchQuery] = useState(() => deepLink.searchQuery ?? '');
    const [selectedRunId, setSelectedRunId] = useState<string | null>(
        () => deepLink.logId ?? traces[0]?.runId ?? null,
    );
    const [highlightedStepKey, setHighlightedStepKey] = useState<string | null>(null);
    const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
    const [expandedStepKeys, setExpandedStepKeys] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const [scrollRequest, setScrollRequest] = useState<{
        runId: string;
        stepKey: string | null;
        nonce: number;
    } | null>(null);
    const [detailOpen, setDetailOpen] = useState(false);
    const [detailTab, setDetailTab] = useState<DetailViewTab>('steps');
    const [refreshing, setRefreshing] = useState(false);
    const [rerunningRunId, setRerunningRunId] = useState<string | null>(null);
    const [continuingRunId, setContinuingRunId] = useState<string | null>(null);
    const [stoppingRunIds, setStoppingRunIds] = useState<ReadonlySet<string>>(() => new Set());

    const lastDeepLinkSigRef = useRef<string>('');
    const didAutoLoadRef = useRef(false);
    const lastHandledScrollNonceRef = useRef(0);
    const lastMobileTapRef = useRef<{ runId: string; at: number } | null>(null);
    const detailContentRef = useRef<HTMLDivElement | null>(null);
    const stepCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

    const handleRefresh = useCallback(async () => {
        setRefreshing(true);
        try {
            await store.refreshTraces();
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(t('刷新日志失败：{error}', { error: msg }), 'error');
        } finally {
            setRefreshing(false);
        }
    }, [store]);

    // Only auto-fetch if store has no traces yet (preserves explicit `initialTraces` fixtures).
    useEffect(() => {
        if (didAutoLoadRef.current) {
            return;
        }
        didAutoLoadRef.current = true;
        if (traces.length === 0) {
            void handleRefresh();
        }
    }, [handleRefresh, traces.length]);

    // Sync filter and selection whenever capsule or wand menu deep-links into LogsView.
    useEffect(() => {
        const sig = JSON.stringify({
            messageId: deepLink.messageId,
            swipeId: deepLink.swipeId,
            logId: deepLink.logId,
            searchQuery: deepLink.searchQuery,
        });
        if (sig === lastDeepLinkSigRef.current) {
            return;
        }
        lastDeepLinkSigRef.current = sig;

        if (deepLink.searchQuery !== undefined) {
            setSearchQuery(deepLink.searchQuery);
        }
        if (deepLink.messageId !== undefined) {
            setMessageFilter(String(deepLink.messageId));
        }
        if (deepLink.logId) {
            setSelectedRunId(deepLink.logId);
            setHighlightedStepKey(null);
            setExpandedRunId(null);
            setDetailOpen(true);
            setScrollRequest((prev) => ({
                runId: deepLink.logId!,
                stepKey: null,
                nonce: (prev?.nonce ?? 0) + 1,
            }));
        } else if (deepLink.messageId !== undefined) {
            const matched = traces.find(
                (t) =>
                    t.target.messageId === deepLink.messageId
                    && (deepLink.swipeId === undefined || t.target.swipeId === deepLink.swipeId),
            );
            if (matched) {
                setSelectedRunId(matched.runId);
                setHighlightedStepKey(null);
                setExpandedRunId(null);
                setDetailOpen(true);
                setScrollRequest((prev) => ({
                    runId: matched.runId,
                    stepKey: null,
                    nonce: (prev?.nonce ?? 0) + 1,
                }));
            }
        }
    }, [deepLink.logId, deepLink.messageId, deepLink.swipeId, traces]);

    const distinctFloors = useMemo(() => {
        const seen = new Set<number>();
        for (const trace of traces) {
            seen.add(trace.target.messageId);
        }
        return Array.from(seen).sort((a, b) => b - a);
    }, [traces]);

    const filteredTraces = useMemo(() => {
        const floorText = messageFilter.trim().replace(/^#/, '');
        const parsedFloor =
            floorText && floorText !== 'all' && /^\d+$/.test(floorText)
                ? Number(floorText)
                : null;

        return traces.filter((trace) => {
            if (parsedFloor !== null && trace.target.messageId !== parsedFloor) {
                return false;
            }
            if (phaseFilter !== 'all' && trace.phase !== phaseFilter) {
                return false;
            }
            return matchesTraceSearch(trace, searchQuery.trim());
        });
    }, [messageFilter, phaseFilter, searchQuery, traces]);

    const selectedTrace = useMemo(
        () =>
            filteredTraces.find((t) => t.runId === selectedRunId)
            ?? filteredTraces[0]
            ?? null,
        [filteredTraces, selectedRunId],
    );

    const supersededRunIds = useMemo(() => computeSupersededRunIds(traces), [traces]);

    const MOBILE_DOUBLE_TAP_WINDOW_MS = 320;

    const openRunDetailTop = (trace: AgentRunTrace) => {
        setSelectedRunId(trace.runId);
        setHighlightedStepKey(null);
        setDetailOpen(true);
        setScrollRequest((prev) => ({
            runId: trace.runId,
            stepKey: null,
            nonce: (prev?.nonce ?? 0) + 1,
        }));
    };

    const handleClickRunItem = (trace: AgentRunTrace) => {
        const hasSteps = trace.toolSteps.length > 0;
        if (isMobile) {
            const now = Date.now();
            const lastTap = lastMobileTapRef.current;
            if (
                lastTap
                && lastTap.runId === trace.runId
                && now - lastTap.at <= MOBILE_DOUBLE_TAP_WINDOW_MS
            ) {
                lastMobileTapRef.current = null;
                openRunDetailTop(trace);
                return;
            }
            lastMobileTapRef.current = { runId: trace.runId, at: now };
            setSelectedRunId(trace.runId);
            setHighlightedStepKey(null);
            setExpandedRunId((prev) => {
                if (!hasSteps) {
                    return null;
                }
                return prev === trace.runId ? null : trace.runId;
            });
            return;
        }
        const wasSelected = selectedTrace?.runId === trace.runId;
        setSelectedRunId(trace.runId);
        setHighlightedStepKey(null);
        setExpandedRunId((prev) => {
            if (!hasSteps) {
                return null;
            }
            if (wasSelected && prev === trace.runId) {
                return null;
            }
            return trace.runId;
        });
        setDetailOpen(true);
        setScrollRequest((prev) => ({
            runId: trace.runId,
            stepKey: null,
            nonce: (prev?.nonce ?? 0) + 1,
        }));
    };

    const handleDblClickRunItem = (trace: AgentRunTrace) => {
        if (!isMobile) {
            return;
        }
        lastMobileTapRef.current = null;
        openRunDetailTop(trace);
    };

    const toggleStepExpanded = (refMapKey: string) => {
        setExpandedStepKeys((prev) => {
            const next = new Set(prev);
            if (next.has(refMapKey)) {
                next.delete(refMapKey);
            } else {
                next.add(refMapKey);
            }
            return next;
        });
    };

    const handleExpandAllSteps = (trace: AgentRunTrace) => {
        setExpandedStepKeys((prev) => {
            const next = new Set(prev);
            trace.toolSteps.forEach((step, idx) => {
                next.add(`${trace.runId}::${getStepDomKey(step, idx)}`);
            });
            return next;
        });
    };

    const handleCollapseAllSteps = (trace: AgentRunTrace) => {
        const prefix = `${trace.runId}::`;
        setExpandedStepKeys((prev) => {
            const next = new Set(prev);
            for (const key of Array.from(next)) {
                if (key.startsWith(prefix)) {
                    next.delete(key);
                }
            }
            return next;
        });
    };

    const handleSelectStep = (runId: string, stepKey: string) => {
        const refMapKey = `${runId}::${stepKey}`;
        setExpandedStepKeys((prev) => {
            if (prev.has(refMapKey)) {
                return prev;
            }
            const next = new Set(prev);
            next.add(refMapKey);
            return next;
        });
        setSelectedRunId(runId);
        setExpandedRunId(runId);
        setHighlightedStepKey(stepKey);
        setDetailTab('steps');
        setDetailOpen(true);
        setScrollRequest((prev) => ({
            runId,
            stepKey,
            nonce: (prev?.nonce ?? 0) + 1,
        }));
    };

    useEffect(() => {
        if (!scrollRequest || scrollRequest.nonce === lastHandledScrollNonceRef.current) {
            return;
        }
        if (!selectedTrace || selectedTrace.runId !== scrollRequest.runId) {
            return;
        }
        if (isMobile && !detailOpen) {
            return;
        }
        if (scrollRequest.stepKey !== null && detailTab !== 'steps') {
            return;
        }

        const rafId = requestAnimationFrame(() => {
            const prefersReducedMotion =
                typeof window !== 'undefined'
                && typeof window.matchMedia === 'function'
                && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';

            if (scrollRequest.stepKey === null) {
                const container = findDetailScrollContainer(detailContentRef.current);
                if (container) {
                    scrollContainerToTop(container, 0, behavior);
                }
                lastHandledScrollNonceRef.current = scrollRequest.nonce;
                return;
            }

            const refMapKey = `${scrollRequest.runId}::${scrollRequest.stepKey}`;
            const stepEl = stepCardRefs.current.get(refMapKey);
            if (!stepEl) {
                return;
            }

            const container = findDetailScrollContainer(stepEl.parentElement);
            if (container) {
                const containerRect = container.getBoundingClientRect();
                const stepRect = stepEl.getBoundingClientRect();
                const nextTop = Math.max(
                    0,
                    container.scrollTop + (stepRect.top - containerRect.top) - 12,
                );
                scrollContainerToTop(container, nextTop, behavior);
            } else if (typeof stepEl.scrollIntoView === 'function') {
                stepEl.scrollIntoView({ behavior, block: 'start', inline: 'nearest' });
            }
            lastHandledScrollNonceRef.current = scrollRequest.nonce;
        });

        return () => cancelAnimationFrame(rafId);
    }, [detailOpen, detailTab, isMobile, scrollRequest, selectedTrace]);

    const handleClearTraces = async () => {
        if (!store.services.clearTraces) {
            return;
        }
        try {
            await store.services.clearTraces();
            store.setTraces([]);
            setSelectedRunId(null);
            setHighlightedStepKey(null);
            setExpandedRunId(null);
            store.pushToast(
                t('已清空内存运行日志（正在运行的任务已保留）'),
                'warning',
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(t('清空日志失败：{error}', { error: msg }), 'error');
        }
    };

    const handleCopyPayload = async (label: string, value: unknown) => {
        const json = formatJsonBlock(value);
        const ok = await copyTextToClipboard(json);
        store.pushToast(
            ok ? t('已复制 {label} 到剪贴板', { label }) : t('剪贴板不可用，复制失败'),
            ok ? 'success' : 'warning',
        );
    };

    const handleCopyPlainText = async (label: string, text: string) => {
        const ok = await copyTextToClipboard(text);
        store.pushToast(
            ok ? t('已复制 {label} 到剪贴板', { label }) : t('剪贴板不可用，复制失败'),
            ok ? 'success' : 'warning',
        );
    };

    const handleStopTrace = async (trace: AgentRunTrace) => {
        const targetRunId = trace.runId;
        if (!targetRunId || stoppingRunIds.has(targetRunId)) {
            return;
        }
        // Resolve the single target trace strictly by `runId`; never mutate unrelated traces.
        const latestSingleTrace =
            store.getSnapshot().traces.find((item) => item.runId === targetRunId) ?? trace;
        const singleTracePayload: AgentRunTrace = {
            ...latestSingleTrace,
            runId: targetRunId,
        };

        setStoppingRunIds((prev) => {
            const next = new Set(prev);
            next.add(targetRunId);
            return next;
        });
        try {
            if (store.services.stopTrace) {
                const stopped = await store.services.stopTrace(singleTracePayload);
                store.pushToast(
                    stopped ? t('已发送停止信号') : t('当前任务已结束或无法停止'),
                    'warning',
                );
                if (stopped) {
                    // Let synchronous-abort microtasks (AgentRunner catch -> TraceLogger) flush before listing.
                    await Promise.resolve();
                    await Promise.resolve();
                    await Promise.resolve();
                }
                await store.refreshTraces().catch(() => {});
            } else if (singleTracePayload.taskId) {
                await store.cancelBackgroundTask(singleTracePayload.taskId);
                await store.refreshTraces().catch(() => {});
            } else {
                store.pushToast(t('当前运行时不支持停止该运行任务'), 'warning');
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(t('停止运行失败：{error}', { error: msg }), 'error');
        } finally {
            setStoppingRunIds((prev) => {
                if (!prev.has(targetRunId)) {
                    return prev;
                }
                const next = new Set(prev);
                next.delete(targetRunId);
                return next;
            });
        }
    };

    const handleContinueTrace = async (
        trace: AgentRunTrace,
        options?: { rollbackLastToolRound?: boolean },
    ) => {
        if (continuingRunId || rerunningRunId) {
            return;
        }
        setContinuingRunId(trace.runId);
        try {
            if (store.services.continueTrace) {
                await store.services.continueTrace(trace, options);
                await store.refreshTraces().catch(() => {});
            } else if (!options?.rollbackLastToolRound && store.services.resumeTurn) {
                await store.resumeTurn(trace.target);
                await store.refreshTraces().catch(() => {});
            } else {
                store.pushToast(
                    options?.rollbackLastToolRound
                        ? t('当前运行时不支持回退工具轮并重试')
                        : t('当前运行时不支持断点继续'),
                    'warning',
                );
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(
                options?.rollbackLastToolRound
                    ? t('回退并重试失败：{error}', { error: msg })
                    : t('继续执行失败：{error}', { error: msg }),
                'error',
            );
        } finally {
            setContinuingRunId((prev) => (prev === trace.runId ? null : prev));
        }
    };

    const handleRetryTrace = async (trace: AgentRunTrace) => {
        if (continuingRunId || rerunningRunId) {
            return;
        }
        const prevRunIds = new Set(store.getSnapshot().traces.map((t) => t.runId));
        setContinuingRunId(trace.runId);
        try {
            if (store.services.retryTrace) {
                await store.services.retryTrace(trace);
                await store.refreshTraces().catch(() => {});
            } else if (trace.phase === 'after_turn') {
                const triggerIds = trace.triggerId
                    ?.split(',')
                    .map((id) => id.trim())
                    .filter(Boolean);
                await store.rerunAfterTurn(
                    trace.target,
                    triggerIds && triggerIds.length > 0
                        ? {
                              triggerIds,
                              label: trace.triggerLabel ?? trace.agentName,
                          }
                        : undefined,
                );
                await store.refreshTraces().catch(() => {});
            } else {
                store.pushToast(t('当前运行时不支持整轮重试'), 'warning');
                return;
            }
            const newestTrace = store
                .getSnapshot()
                .traces.find(
                    (t) =>
                        !prevRunIds.has(t.runId)
                        && t.target.messageId === trace.target.messageId
                        && t.target.swipeId === trace.target.swipeId
                        && t.phase === trace.phase,
                );
            if (newestTrace) {
                setSelectedRunId(newestTrace.runId);
                setHighlightedStepKey(null);
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(t('重试失败：{error}', { error: msg }), 'error');
        } finally {
            setContinuingRunId((prev) => (prev === trace.runId ? null : prev));
        }
    };

    const handleRerunTrace = async (trace: AgentRunTrace) => {
        if (rerunningRunId || continuingRunId) {
            return;
        }
        const prevRunIds = new Set(store.getSnapshot().traces.map((t) => t.runId));
        const triggerIds = trace.triggerId
            ?.split(',')
            .map((id) => id.trim())
            .filter(Boolean);
        setRerunningRunId(trace.runId);
        try {
            await store.rerunAfterTurn(
                trace.target,
                triggerIds && triggerIds.length > 0
                    ? {
                          triggerIds,
                          label: trace.triggerLabel ?? trace.agentName,
                      }
                    : undefined,
            );
            await store.refreshTraces().catch(() => {});
            const newestTrace = store
                .getSnapshot()
                .traces.find(
                    (t) =>
                        !prevRunIds.has(t.runId)
                        && t.target.messageId === trace.target.messageId
                        && t.target.swipeId === trace.target.swipeId
                        && t.phase === 'after_turn',
                );
            if (newestTrace) {
                setSelectedRunId(newestTrace.runId);
                setHighlightedStepKey(null);
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(t('重新运行触发器失败：{error}', { error: msg }), 'error');
        } finally {
            setRerunningRunId((prev) => (prev === trace.runId ? null : prev));
        }
    };

    const buildRunContextMenu = (trace: AgentRunTrace): ContextMenuDescriptor => {
        const isRunning =
            trace.status === 'running'
            || continuingRunId === trace.runId
            || rerunningRunId === trace.runId;
        const isRecoverable =
            trace.status === 'error'
            || trace.status === 'interrupted'
            || trace.status === 'aborted';
        const isCompletedAfter =
            trace.phase === 'after_turn' && trace.status === 'completed';
        const canRollback = Boolean(
            trace.hasRollbackableRound || trace.toolSteps.length > 0,
        );
        const floorStr = String(trace.target.messageId);
        const isFilteredToFloor = messageFilter === floorStr;
        const firstTriggerId = trace.triggerId
            ?.split(',')
            .map((id) => id.trim())
            .filter(Boolean)[0];

        return {
            ariaLabel: t('日志 #{messageId} {agentName} 操作菜单', {
                messageId: trace.target.messageId,
                agentName: trace.agentName,
            }),
            headerLabel: `#${trace.target.messageId}#${trace.target.swipeId} · ${trace.agentName}`,
            items: [
                ...(isRunning
                    ? [
                          {
                              id: 'stop_trace',
                              label: t('取消 / 停止运行'),
                              icon: <IconStop size={14} />,
                              danger: true,
                              disabled: stoppingRunIds.has(trace.runId),
                              onSelect: () => void handleStopTrace(trace),
                          },
                      ]
                    : isRecoverable
                      ? [
                            {
                                id: 'continue_trace',
                                label: t('从断点继续'),
                                icon: <IconPlay size={14} />,
                                disabled: continuingRunId !== null || rerunningRunId !== null,
                                onSelect: () => void handleContinueTrace(trace),
                            },
                            {
                                id: 'rollback_retry',
                                label: t('回退并重试'),
                                description: t('回退最近 1 轮工具调用后继续'),
                                icon: <IconUndo size={14} />,
                                disabled:
                                    !canRollback
                                    || continuingRunId !== null
                                    || rerunningRunId !== null,
                                onSelect: () =>
                                    void handleContinueTrace(trace, {
                                        rollbackLastToolRound: true,
                                    }),
                            },
                            {
                                id: 'retry_trace',
                                label: t('从头重试'),
                                icon: <IconRefresh size={14} />,
                                danger: true,
                                disabled: continuingRunId !== null || rerunningRunId !== null,
                                onSelect: () => void handleRetryTrace(trace),
                            },
                        ]
                      : isCompletedAfter
                        ? [
                              {
                                  id: 'rerun_after',
                                  label: trace.triggerId ? t('重跑此触发器') : t('重跑后置触发'),
                                  icon: <IconRefresh size={14} />,
                                  disabled: rerunningRunId !== null || continuingRunId !== null,
                                  onSelect: () => void handleRerunTrace(trace),
                              },
                          ]
                        : []),
                {
                    id: 'view_steps',
                    label: t('查看步骤详情'),
                    icon: <IconEye size={14} />,
                    separatorBefore: isRunning || isRecoverable || isCompletedAfter,
                    onSelect: () => {
                        setSelectedRunId(trace.runId);
                        setHighlightedStepKey(null);
                        setDetailTab('steps');
                        setDetailOpen(true);
                    },
                },
                {
                    id: 'view_raw',
                    label: t('查看原始 JSON'),
                    icon: <IconCode size={14} />,
                    onSelect: () => {
                        setSelectedRunId(trace.runId);
                        setDetailTab('raw');
                        setDetailOpen(true);
                    },
                },
                {
                    id: 'filter_floor',
                    label: isFilteredToFloor
                        ? t('显示全部楼层')
                        : t('只看楼层 #{messageId}', { messageId: trace.target.messageId }),
                    icon: <IconFilter size={14} />,
                    onSelect: () => setMessageFilter(isFilteredToFloor ? 'all' : floorStr),
                },
                ...(trace.error
                    ? [
                          {
                              id: 'copy_error',
                              label: t('复制报错信息'),
                              icon: <IconCopy size={14} />,
                              separatorBefore: true,
                              onSelect: () =>
                                  void handleCopyPlainText(t('报错信息'), trace.error ?? ''),
                          },
                      ]
                    : []),
                {
                    id: 'copy_snapshot',
                    label: t('复制完整快照 JSON'),
                    icon: <IconCopy size={14} />,
                    separatorBefore: !trace.error,
                    onSelect: () =>
                        void handleCopyPayload(
                            t('完整运行快照 JSON'),
                            buildTraceSnapshotPayload(trace),
                        ),
                },
                {
                    id: 'goto_agent',
                    label: t('跳转到智能体配置'),
                    icon: <IconBot size={14} />,
                    separatorBefore: true,
                    onSelect: () =>
                        store.openConsole('agents', { agentId: trace.agentProfileId }),
                },
                ...(firstTriggerId
                    ? [
                          {
                              id: 'goto_trigger',
                              label: t('跳转到自动任务配置'),
                              icon: <IconGitBranch size={14} />,
                              onSelect: () =>
                                  store.openConsole('pipeline', { triggerId: firstTriggerId }),
                          },
                      ]
                    : []),
            ],
        };
    };

    const buildStepContextMenu = (
        trace: AgentRunTrace,
        step: ToolStepLog,
        stepKey?: string,
    ): ContextMenuDescriptor => {
        const argPath = extractPathFromStepArgs(step.args);
        return {
            ariaLabel: t('工具步骤 #{step} {toolName} 操作菜单', {
                step: step.stepIndex + 1,
                toolName: step.toolName,
            }),
            headerLabel: `#${step.stepIndex + 1} ${step.toolName}`,
            items: [
                ...(stepKey
                    ? [
                          {
                              id: 'locate_step',
                              label: t('定位到此步骤'),
                              icon: <IconEye size={14} />,
                              onSelect: () => handleSelectStep(trace.runId, stepKey),
                          },
                      ]
                    : []),
                {
                    id: 'copy_args',
                    label: t('复制调用参数 (Args)'),
                    icon: <IconCopy size={14} />,
                    separatorBefore: Boolean(stepKey),
                    onSelect: () =>
                        void handleCopyPayload(
                            t('{toolName} 参数', { toolName: step.toolName }),
                            step.args,
                        ),
                },
                {
                    id: 'copy_result',
                    label: t('复制返回结果 (Result)'),
                    icon: <IconCopy size={14} />,
                    onSelect: () =>
                        void handleCopyPayload(
                            t('{toolName} 返回结果', { toolName: step.toolName }),
                            step.result,
                        ),
                },
                {
                    id: 'copy_tool_name',
                    label: t('复制工具名称'),
                    icon: <IconCopy size={14} />,
                    onSelect: () => void handleCopyPlainText(t('工具名称', undefined, 'inline'), step.toolName),
                },
                ...(argPath
                    ? [
                          {
                              id: 'open_path',
                              label: argPath.startsWith('/side/')
                                  ? t('在「暗线笔记」中打开')
                                  : t('在「文件与变量」中打开'),
                              icon: <IconFolder size={14} />,
                              separatorBefore: true,
                              onSelect: () => {
                                  if (argPath.startsWith('/side/')) {
                                      store.openConsole('sidegen', {
                                          sideGenSubTab: 'clues',
                                          sideCluePath: argPath,
                                      });
                                  } else {
                                      store.openConsole('files', {
                                          messageId: trace.target.messageId,
                                          swipeId: trace.target.swipeId,
                                          filePath: argPath,
                                      });
                                  }
                              },
                          },
                      ]
                    : []),
            ],
        };
    };

    const masterPane = (
        <div class="ag-stack-v" style={{ padding: '10px', gap: '10px' }}>
            <div class="ag-row-wrap" style={{ gap: '6px', justifyContent: 'space-between' }}>
                <div class="ag-row-wrap" style={{ gap: '6px' }}>
                    <Button
                        size="sm"
                        variant={messageFilter === 'all' ? 'primary' : 'secondary'}
                        active={messageFilter === 'all'}
                        onClick={() => setMessageFilter('all')}
                    >
                        {t('全部楼层')}
                    </Button>
                    {distinctFloors.slice(0, 6).map((floor) => {
                        const floorStr = String(floor);
                        const active = messageFilter === floorStr;
                        return (
                            <Button
                                key={floor}
                                size="sm"
                                variant={active ? 'primary' : 'secondary'}
                                active={active}
                                onClick={() => setMessageFilter(floorStr)}
                            >
                                #{floor}
                            </Button>
                        );
                    })}
                </div>
                <div class="ag-row" style={{ gap: '4px' }}>
                    <Button
                        size="sm"
                        variant="ghost"
                        icon={<IconRefresh size={14} />}
                        ariaLabel={t('刷新日志')}
                        title={t('刷新日志')}
                        loading={refreshing}
                        onClick={() => void handleRefresh()}
                    />
                    {store.services.clearTraces ? (
                        <Button
                            size="sm"
                            variant="danger"
                            icon={<IconTrash size={14} />}
                            ariaLabel={t('清空日志')}
                            title={t('清空日志')}
                            onClick={() => void handleClearTraces()}
                        />
                    ) : null}
                </div>
            </div>

            <div class="ag-grid-2" style={{ gap: '6px' }}>
                <TextInput
                    type="search"
                    value={messageFilter === 'all' ? '' : messageFilter}
                    placeholder={t('按楼层号过滤 (如 12)')}
                    ariaLabel={t('按消息楼层 ID 过滤')}
                    onInput={(val) => setMessageFilter(val.trim() ? val : 'all')}
                />
                <SelectInput<PhaseFilter>
                    ariaLabel={t('按执行时机过滤')}
                    value={phaseFilter}
                    options={phaseOptions}
                    onChange={setPhaseFilter}
                />
            </div>

            <TextInput
                type="search"
                value={searchQuery}
                placeholder={t('全局搜索智能体 / 世界书 / 模型 / 工具名...')}
                ariaLabel={t('全局搜索生成日志')}
                onInput={setSearchQuery}
            />

            {filteredTraces.length === 0 ? (
                <EmptyState
                    icon={<IconTerminal size={20} />}
                    title={t('暂无匹配的运行日志')}
                    description={t('请尝试切换楼层或时机筛选，或在聊天中生成一次回复。')}
                />
            ) : (
                <div class="ag-list" style={{ padding: 0, gap: '8px' }}>
                    {filteredTraces.map((trace) => {
                        const isSelected = selectedTrace?.runId === trace.runId;
                        const isScriptTrace = trace.model === '0-token-script';
                        const lorebookLabel = formatTraceLorebooks(trace);
                        const hitRate = computeCacheHitPercent(trace.usage);
                        const statusMeta = getRunStatusMeta(trace.status);
                        const hasSteps = trace.toolSteps.length > 0;
                        const isStepsExpanded = hasSteps && expandedRunId === trace.runId;
                        const isSuperseded = supersededRunIds.has(trace.runId);
                        return (
                            <div
                                key={trace.runId}
                                class="ag-log-run-group"
                                data-log-run-id={trace.runId}
                            >
                                <LogRunItemButton
                                    trace={trace}
                                    isSelected={isSelected}
                                    isSuperseded={isSuperseded}
                                    isStepsExpanded={isStepsExpanded}
                                    hasSteps={hasSteps}
                                    isScriptTrace={isScriptTrace}
                                    lorebookLabel={lorebookLabel}
                                    hitRate={hitRate}
                                    statusMeta={statusMeta}
                                    onClick={() => handleClickRunItem(trace)}
                                    onDblClick={() => handleDblClickRunItem(trace)}
                                    getContextMenu={() => buildRunContextMenu(trace)}
                                />

                                {isStepsExpanded ? (
                                    <div
                                        class="ag-log-step-branch"
                                        data-log-steps-list={trace.runId}
                                    >
                                        {trace.toolSteps.map((step, arrayIndex) => {
                                            const stepKey = getStepDomKey(step, arrayIndex);
                                            const stepSelected =
                                                isSelected && highlightedStepKey === stepKey;
                                            return (
                                                <LogStepBranchButton
                                                    key={`${trace.runId}_${stepKey}`}
                                                    step={step}
                                                    stepKey={stepKey}
                                                    stepSelected={stepSelected}
                                                    isMobile={isMobile}
                                                    onClick={() =>
                                                        handleSelectStep(trace.runId, stepKey)
                                                    }
                                                    getContextMenu={() =>
                                                        buildStepContextMenu(trace, step, stepKey)
                                                    }
                                                />
                                            );
                                        })}
                                    </div>
                                ) : null}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );

    const detailPane = selectedTrace ? (() => {
        const isScriptTrace = selectedTrace.model === '0-token-script';
        const selectedLorebookLabel = formatTraceLorebooks(selectedTrace);
        const hitRate = computeCacheHitPercent(selectedTrace.usage);
        const statusMeta = getRunStatusMeta(selectedTrace.status);
        const extractedCalls = extractToolCallsFromTrace(selectedTrace);
        const fullSnapshotPayload = buildTraceSnapshotPayload(selectedTrace);

        const isSelectedSuperseded = supersededRunIds.has(selectedTrace.runId);
        const isRunningOrBusy =
            selectedTrace.status === 'running'
            || continuingRunId === selectedTrace.runId
            || rerunningRunId === selectedTrace.runId;
        const isRecoverableStatus =
            selectedTrace.status === 'error'
            || selectedTrace.status === 'interrupted'
            || selectedTrace.status === 'aborted';
        const isCompletedAfterTurn =
            selectedTrace.phase === 'after_turn' && selectedTrace.status === 'completed';
        const completedRerunLabel = selectedTrace.triggerId
            ? t('重跑此触发器')
            : t('重跑后置触发');
        const canRollbackLastRound = Boolean(
            selectedTrace.hasRollbackableRound || selectedTrace.toolSteps.length > 0,
        );
        const recoveryMenuItems: SplitActionMenuItem[] = [
            {
                id: 'rollback_retry',
                label: t('回退并重试'),
                description: t('回退最近 1 轮工具调用及暂存状态后继续'),
                icon: <IconUndo size={14} />,
                disabled: !canRollbackLastRound,
                title: canRollbackLastRound
                    ? t('回退最近 1 轮工具调用及暂存状态后继续')
                    : t('尚无已完成工具轮可回退'),
                onClick: () =>
                    void handleContinueTrace(selectedTrace, { rollbackLastToolRound: true }),
            },
            {
                id: 'retry',
                label: t('重试'),
                description: t('清空断点，整轮从头重跑'),
                icon: <IconRefresh size={14} />,
                tone: 'danger',
                onClick: () => void handleRetryTrace(selectedTrace),
            },
        ];

        const assistantRounds = selectedTrace.assistantRounds ?? [];
        const roundByIndex = new Map<number, AssistantRoundLog>();
        for (const round of assistantRounds) {
            roundByIndex.set(round.roundIndex, round);
        }

        const latestRoundModel = [...assistantRounds]
            .reverse()
            .find((r) => Boolean(r.responseModel?.trim()))
            ?.responseModel;
        const latestStepModel = [...selectedTrace.toolSteps]
            .reverse()
            .find((s) => Boolean(s.responseModel?.trim()))
            ?.responseModel;
        const headerModelMeta = resolveResponseModelMeta(
            selectedTrace.model,
            selectedTrace.responseModel ?? latestRoundModel ?? latestStepModel,
        );
        const headerTtftMs =
            assistantRounds.find((r) => isFiniteDuration(r.ttftMs))?.ttftMs
            ?? selectedTrace.toolSteps.find((s) => isFiniteDuration(s.ttftMs))?.ttftMs;

        const resolvedSummary = resolveTraceAssistantSummary(selectedTrace);
        const roundsBeforeStep = new Map<number, AssistantRoundLog[]>();
        const trailingRounds: AssistantRoundLog[] = [];
        for (const round of assistantRounds) {
            if (selectedTrace.toolSteps.length === 0 || round.beforeStepIndex >= selectedTrace.toolSteps.length) {
                trailingRounds.push(round);
            } else {
                const bucketIndex = Math.max(0, round.beforeStepIndex);
                const list = roundsBeforeStep.get(bucketIndex);
                if (list) {
                    list.push(round);
                } else {
                    roundsBeforeStep.set(bucketIndex, [round]);
                }
            }
        }

        const finishRounds = assistantRounds.filter((r) => r.isFinishTurn);
        const finalFinishRound: AssistantRoundLog | null =
            finishRounds.length > 0 ? finishRounds[finishRounds.length - 1] : null;
        const finishTelemetryRound: AssistantRoundLog | null =
            finalFinishRound
            ?? (resolvedSummary !== null && trailingRounds.length > 0
                ? trailingRounds[trailingRounds.length - 1]
                : null);
        const finishModelMeta = resolveResponseModelMeta(
            selectedTrace.model,
            finishTelemetryRound?.responseModel ?? selectedTrace.responseModel,
        );
        const finishTtftMs = isFiniteDuration(finishTelemetryRound?.ttftMs)
            ? finishTelemetryRound.ttftMs
            : undefined;
        const finishFallbackText = finalFinishRound?.finishTurnSummary?.trim() || null;
        const shouldRenderFinishBlock = resolvedSummary !== null || finalFinishRound !== null;

        const renderRoundInterlude = (round: AssistantRoundLog, keySuffix: string) => {
            const { reasoning, content } = getRenderableRoundParts(round, selectedTrace);
            if (!reasoning && !content) {
                return null;
            }
            const roundModelMeta = resolveResponseModelMeta(
                selectedTrace.model,
                round.responseModel,
            );
            const roundTtftMs = isFiniteDuration(round.ttftMs) ? round.ttftMs : undefined;
            return (
                <div
                    key={`${selectedTrace.runId}_round_${round.roundIndex}_${keySuffix}`}
                    class="ag-round-interlude"
                    data-log-round-interlude={round.roundIndex}
                    data-before-step-index={round.beforeStepIndex}
                >
                    <div class="ag-round-interlude-header">
                        <span class="ag-row-wrap" style={{ gap: '6px', minWidth: 0 }}>
                            <Badge tone="neutral">
                                {t('第 {round} 轮', { round: round.roundIndex + 1 })}
                            </Badge>
                            <span>{t('AI 推理')}</span>
                            {roundModelMeta ? (
                                <span
                                    data-log-round-response-model={roundModelMeta.model}
                                    title={roundModelMeta.tooltip}
                                    style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
                                >
                                    <Badge
                                        tone={roundModelMeta.differs ? 'warning' : 'neutral'}
                                        className="ag-mono"
                                        title={roundModelMeta.tooltip}
                                    >
                                        {roundModelMeta.model}
                                    </Badge>
                                </span>
                            ) : null}
                            {roundTtftMs !== undefined ? (
                                <span
                                    class="ag-mono"
                                    data-log-round-ttft={String(roundTtftMs)}
                                    title={t('首字延迟 (TTFT)')}
                                    style={{ whiteSpace: 'nowrap' }}
                                >
                                    TTFT {formatDurationMs(roundTtftMs)}
                                </span>
                            ) : null}
                        </span>
                        {round.timestamp ? (
                            <span class="ag-mono">{formatTimestamp(round.timestamp)}</span>
                        ) : null}
                    </div>
                    {reasoning ? (
                        <details class="ag-round-reasoning">
                            <summary>
                                <IconChevronRight size={12} />
                                <span>{t('AI 思考过程（{count} 字）', { count: reasoning.length })}</span>
                            </summary>
                            <div>{reasoning}</div>
                        </details>
                    ) : null}
                    {content ? (
                        <div class="ag-round-content">
                            <div class="ag-field-label">{t('AI 中间说明')}</div>
                            <div>{content}</div>
                        </div>
                    ) : null}
                </div>
            );
        };

        const resumeSegments = selectedTrace.resumeSegments ?? [];
        const resumeSegmentsBeforeStep = new Map<
            number,
            Array<{ seg: ResumeSegmentLog; segIndex: number }>
        >();
        const trailingResumeSegments: Array<{
            seg: ResumeSegmentLog;
            segIndex: number;
        }> = [];
        resumeSegments.forEach((seg, segIndex) => {
            if (
                selectedTrace.toolSteps.length === 0
                || seg.beforeStepIndex >= selectedTrace.toolSteps.length
            ) {
                trailingResumeSegments.push({ seg, segIndex });
            } else {
                const bucketIndex = Math.max(0, seg.beforeStepIndex);
                const list = resumeSegmentsBeforeStep.get(bucketIndex);
                if (list) {
                    list.push({ seg, segIndex });
                } else {
                    resumeSegmentsBeforeStep.set(bucketIndex, [{ seg, segIndex }]);
                }
            }
        });

        const renderResumeDivider = (seg: ResumeSegmentLog, segIndex: number) => {
            const isRollback = Boolean(seg.rolledBackLastRound);
            const rollbackSummary = seg.rolledBackToolSummary?.trim();
            const labelText = isRollback
                ? rollbackSummary
                    ? `↺ ${t('已回滚上一拍工具（{summary}）并从断点继续', { summary: rollbackSummary })}`
                    : `↺ ${t('已回滚上一拍工具并从断点继续')}`
                : `↻ ${t('从断点继续 · 已承接前序 {count} 步', { count: seg.beforeStepIndex })}`;
            return (
                <div
                    key={`${selectedTrace.runId}_resume_${segIndex}_${seg.beforeStepIndex}`}
                    class={
                        isRollback
                            ? 'ag-log-resume-divider ag-log-resume-divider-rollback'
                            : 'ag-log-resume-divider'
                    }
                    role="separator"
                    data-log-resume-divider={String(segIndex)}
                    data-before-step-index={String(seg.beforeStepIndex)}
                    data-rollback={isRollback ? 'true' : 'false'}
                >
                    <span class="ag-log-resume-divider-label">{labelText}</span>
                    <span class="ag-log-resume-divider-meta">
                        {isRollback && seg.beforeStepIndex > 0 ? (
                            <Badge tone="neutral">
                                {t('已承接前序 {count} 步', { count: seg.beforeStepIndex })}
                            </Badge>
                        ) : null}
                        {seg.reason ? <Badge tone="neutral">{seg.reason}</Badge> : null}
                        {seg.resumedAt ? (
                            <span class="ag-mono">{formatTimestamp(seg.resumedAt)}</span>
                        ) : null}
                    </span>
                </div>
            );
        };

        return (
            <div
                ref={detailContentRef}
                class="ag-view-scroll ag-thin-scroll"
                style={{ padding: isMobile ? '12px' : '14px' }}
            >
                <div class="ag-stack-v">
                    {/* Header Card */}
                    <div class="ag-card">
                        <div class="ag-card-header">
                            <div class="ag-card-headings" style={{ flex: '1 1 220px' }}>
                                <div class="ag-card-title">
                                    #{selectedTrace.target.messageId}#{selectedTrace.target.swipeId}{' '}
                                    · {selectedTrace.agentName}
                                </div>
                                <div class="ag-card-subtitle ag-row-wrap" style={{ marginTop: '4px' }}>
                                    <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                                    {isSelectedSuperseded ? (
                                        <Badge
                                            tone="neutral"
                                            title={t('该楼层的此触发器已有更新的成功运行记录')}
                                        >
                                            {t('已重跑')}
                                        </Badge>
                                    ) : null}
                                    {(selectedTrace.retryCount ?? 0) > 0 ? (
                                        <Badge tone="warning">
                                            {t('自动重试 {count} 次', {
                                                count: selectedTrace.retryCount!,
                                            })}
                                        </Badge>
                                    ) : null}
                                    {resumeSegments.length > 0 ? (
                                        <span
                                            data-log-header-resume-badge={String(resumeSegments.length)}
                                            style={{ display: 'inline-flex' }}
                                        >
                                            <Badge tone="primary">
                                                {t('续跑 {count} 次', {
                                                    count: resumeSegments.length,
                                                })}
                                            </Badge>
                                        </span>
                                    ) : null}
                                    <Badge tone="primary" title={selectedTrace.phase}>
                                        {getPlainPhaseLabel(selectedTrace.phase)}
                                    </Badge>
                                    {headerModelMeta ? (
                                        <span
                                            data-log-header-response-model={headerModelMeta.model}
                                            title={headerModelMeta.tooltip}
                                            style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
                                        >
                                            <Badge
                                                tone={headerModelMeta.differs ? 'warning' : 'neutral'}
                                                className="ag-mono"
                                                title={headerModelMeta.tooltip}
                                            >
                                                {headerModelMeta.model}
                                            </Badge>
                                        </span>
                                    ) : (
                                        <span class="ag-mono">{selectedTrace.model}</span>
                                    )}
                                    {headerTtftMs !== undefined ? (
                                        <span
                                            data-log-header-ttft={String(headerTtftMs)}
                                            title={t('首字延迟 (TTFT)')}
                                            style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
                                        >
                                            <Badge
                                                tone="neutral"
                                                className="ag-mono"
                                                title={t('首字延迟 (TTFT)')}
                                            >
                                                TTFT {formatDurationMs(headerTtftMs)}
                                            </Badge>
                                        </span>
                                    ) : null}
                                    {selectedTrace.triggerLabel ? (
                                        <Badge tone="neutral">{selectedTrace.triggerLabel}</Badge>
                                    ) : null}
                                    {selectedLorebookLabel ? (
                                        <Badge
                                            tone="neutral"
                                            title={t('世界书：{label}', {
                                                label: selectedLorebookLabel,
                                            })}
                                        >
                                            <IconBookOpen size={12} />
                                            <span
                                                style={{
                                                    maxWidth: isMobile ? '200px' : '320px',
                                                    overflow: 'hidden',
                                                    textOverflow: 'ellipsis',
                                                    whiteSpace: 'nowrap',
                                                }}
                                            >
                                                {t('世界书：{label}', {
                                                    label: selectedLorebookLabel,
                                                })}
                                            </span>
                                        </Badge>
                                    ) : selectedTrace.triggerSource === 'preset' ? (
                                        <Badge tone="neutral">{t('来源：预设触发器')}</Badge>
                                    ) : null}
                                    <span>
                                        {t('开始：{time}', {
                                            time: formatTimestamp(selectedTrace.startedAt),
                                        })}
                                    </span>
                                </div>
                            </div>

                            <div class="ag-card-actions">
                                {isRunningOrBusy ? (
                                    <Button
                                        size="sm"
                                        variant="danger"
                                        icon={<IconStop size={14} />}
                                        loading={stoppingRunIds.has(selectedTrace.runId)}
                                        ariaLabel={t('停止运行')}
                                        title={t('发送中断信号以停止当前运行')}
                                        className="ag-log-stop-btn"
                                        onClick={() => void handleStopTrace(selectedTrace)}
                                    >
                                        {t('停止')}
                                    </Button>
                                ) : isRecoverableStatus ? (
                                    <SplitActionButton
                                        label={t('继续')}
                                        icon={<IconPlay size={14} />}
                                        variant={!isSelectedSuperseded ? 'primary' : 'secondary'}
                                        size="sm"
                                        disabled={
                                            continuingRunId !== null || rerunningRunId !== null
                                        }
                                        ariaLabel={t('继续')}
                                        menuAriaLabel={t('更多恢复操作')}
                                        title={t('从断点继续执行当前回合')}
                                        className="ag-log-recovery-btn"
                                        onClick={() => void handleContinueTrace(selectedTrace)}
                                        menuItems={recoveryMenuItems}
                                    />
                                ) : isCompletedAfterTurn ? (
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        icon={<IconRefresh size={14} />}
                                        disabled={
                                            rerunningRunId !== null || continuingRunId !== null
                                        }
                                        ariaLabel={completedRerunLabel}
                                        className="ag-log-rerun-btn"
                                        onClick={() => void handleRerunTrace(selectedTrace)}
                                    >
                                        {completedRerunLabel}
                                    </Button>
                                ) : null}
                                <SegmentedControl<DetailViewTab>
                                    ariaLabel={t('日志详情视图')}
                                    value={detailTab}
                                    options={[
                                        { value: 'steps', label: t('步骤详情') },
                                        { value: 'raw', label: t('原始 JSON') },
                                    ]}
                                    onChange={setDetailTab}
                                />
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    icon={<IconCopy size={14} />}
                                    onClick={() =>
                                        void handleCopyPayload(
                                            t('完整运行快照 JSON'),
                                            fullSnapshotPayload,
                                        )
                                    }
                                >
                                    {t('复制完整 JSON')}
                                </Button>
                            </div>
                        </div>
                    </div>

                    {/* TokenUsage & Duration Cards */}
                    {isScriptTrace ? (
                        <div class="ag-card">
                            <div class="ag-card-body">
                                <div class="ag-field-label">{t('总耗时')}</div>
                                <div
                                    class="ag-mono"
                                    style={{ fontSize: '18px', fontWeight: 700, marginTop: '4px' }}
                                >
                                    {formatDurationMs(selectedTrace.durationMs)}
                                </div>
                            </div>
                        </div>
                    ) : (
                        <div class="ag-grid-4">
                            <div class="ag-card">
                                <div class="ag-card-body">
                                    <div class="ag-field-label">{t('输入字数 (Tokens)')}</div>
                                    <div
                                        class="ag-mono"
                                        style={{ fontSize: '18px', fontWeight: 700, marginTop: '4px' }}
                                    >
                                        {formatTokenCount(selectedTrace.usage.inputTokens)}
                                    </div>
                                </div>
                            </div>

                            <div
                                class="ag-card"
                                style={{
                                    borderColor: 'color-mix(in srgb, var(--success) 42%, transparent)',
                                }}
                            >
                                <div class="ag-card-body">
                                    <div class="ag-field-label" style={{ color: 'var(--success)' }}>
                                        {t('缓存命中 ({rate}%)', { rate: hitRate.toFixed(1) })}
                                    </div>
                                    <div
                                        class="ag-mono"
                                        style={{
                                            fontSize: '18px',
                                            fontWeight: 700,
                                            marginTop: '4px',
                                            color: 'var(--success)',
                                        }}
                                    >
                                        {formatTokenCount(selectedTrace.usage.cachedTokens)}
                                    </div>
                                </div>
                            </div>

                            <div class="ag-card">
                                <div class="ag-card-body">
                                    <div class="ag-field-label">{t('输出字数 (Tokens)')}</div>
                                    <div
                                        class="ag-mono"
                                        style={{ fontSize: '18px', fontWeight: 700, marginTop: '4px' }}
                                    >
                                        {formatTokenCount(selectedTrace.usage.outputTokens)}
                                    </div>
                                </div>
                            </div>

                            <div class="ag-card">
                                <div class="ag-card-body">
                                    <div class="ag-field-label">{t('总耗时')}</div>
                                    <div
                                        class="ag-mono"
                                        style={{ fontSize: '18px', fontWeight: 700, marginTop: '4px' }}
                                    >
                                        {formatDurationMs(selectedTrace.durationMs)}
                                    </div>
                                </div>
                            </div>
                        </div>
                    )}

                    {selectedTrace.error ? (
                        <div class="ag-banner ag-banner-error ag-row" style={{ alignItems: 'flex-start' }}>
                            <IconAlertTriangle size={16} />
                            <div class="ag-stack-v" style={{ gap: '4px', minWidth: 0 }}>
                                <div class="ag-mono" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                                    {selectedTrace.error}
                                </div>
                                {!isScriptTrace && (selectedTrace.retryCount ?? 0) > 0 ? (
                                    <div style={{ fontSize: '12px', opacity: 0.9 }}>
                                        {isRecoverableStatus
                                            ? t(
                                                  '已自动重试 {attempts} 次后仍失败（可在「API 连接」中调整单拍自动重试次数，或点击上方「继续 / 重试」手动恢复）。',
                                                  {
                                                      attempts:
                                                          selectedTrace.roundMaxRetries !== undefined
                                                              ? `${selectedTrace.retryCount}/${selectedTrace.roundMaxRetries}`
                                                              : String(selectedTrace.retryCount),
                                                  },
                                              )
                                            : t(
                                                  '已自动重试 {attempts} 次后仍失败（可在「API 连接」中调整单拍自动重试次数）。',
                                                  {
                                                      attempts:
                                                          selectedTrace.roundMaxRetries !== undefined
                                                              ? `${selectedTrace.retryCount}/${selectedTrace.roundMaxRetries}`
                                                              : String(selectedTrace.retryCount),
                                                  },
                                              )}
                                    </div>
                                ) : !isScriptTrace && selectedTrace.roundMaxRetries === 0 ? (
                                    <div style={{ fontSize: '12px', opacity: 0.9 }}>
                                        {t('当前连接的单拍自动重试次数为 0，未执行自动重试。')}
                                    </div>
                                ) : null}
                            </div>
                        </div>
                    ) : null}

                    {detailTab === 'steps' ? (
                        <div class="ag-stack-v">
                            {selectedTrace.retryEvents && selectedTrace.retryEvents.length > 0 ? (
                                <div class="ag-card" data-log-retry-history={selectedTrace.runId}>
                                    <div class="ag-card-header">
                                        <span class="ag-card-title">
                                            {t('自动重试记录 ({count})', {
                                                count: selectedTrace.retryEvents.length,
                                            })}
                                        </span>
                                    </div>
                                    <div class="ag-card-body ag-stack-v" style={{ gap: '8px' }}>
                                        {selectedTrace.retryEvents.map((ev, idx) => (
                                            <div
                                                key={`${selectedTrace.runId}_retry_${ev.round}_${ev.attempt}_${idx}`}
                                                class="ag-banner ag-banner-warning ag-stack-v"
                                                style={{ gap: '4px' }}
                                            >
                                                <div
                                                    class="ag-row-wrap"
                                                    style={{ justifyContent: 'space-between', gap: '6px' }}
                                                >
                                                    <div class="ag-row-wrap" style={{ gap: '6px' }}>
                                                        <Badge tone="neutral">Round #{ev.round}</Badge>
                                                        <Badge tone="warning">
                                                            {t('第 {attempt}/{max} 次', {
                                                                attempt: ev.attempt,
                                                                max: ev.maxAttempts,
                                                            })}
                                                        </Badge>
                                                        <span class="ag-mono" style={{ fontWeight: 600 }}>
                                                            {ev.reason}
                                                        </span>
                                                        {ev.finishReason ? (
                                                            <Badge tone="neutral">
                                                                finish: {ev.finishReason}
                                                            </Badge>
                                                        ) : null}
                                                        {ev.outputTokens !== undefined ? (
                                                            <Badge tone="neutral">
                                                                out: {formatTokenCount(ev.outputTokens)} tok
                                                            </Badge>
                                                        ) : null}
                                                        {ev.hasReasoning ? (
                                                            <Badge tone="primary">{t('含思考内容')}</Badge>
                                                        ) : null}
                                                    </div>
                                                    <span
                                                        class="ag-mono"
                                                        style={{
                                                            fontSize: '11px',
                                                            color: 'var(--muted-foreground)',
                                                        }}
                                                    >
                                                        {t('等待 {delay} · {time}', {
                                                            delay: formatDurationMs(ev.delayMs),
                                                            time: formatTimestamp(ev.timestamp),
                                                        })}
                                                    </span>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            ) : null}

                            {selectedTrace.lastRoundRetryFailure ? (
                                <div
                                    class="ag-card"
                                    data-log-round-retry-failure={selectedTrace.runId}
                                >
                                    <div class="ag-card-header">
                                        <span class="ag-card-title">{t('失败原因诊断')}</span>
                                    </div>
                                    <div class="ag-card-body ag-stack-v" style={{ gap: '6px' }}>
                                        <div class="ag-row-wrap" style={{ gap: '6px' }}>
                                            <Badge tone="neutral">
                                                Round #{selectedTrace.lastRoundRetryFailure.round}
                                            </Badge>
                                            <Badge tone="warning">
                                                {t('自动重试 {attempts}/{max}', {
                                                    attempts:
                                                        selectedTrace.lastRoundRetryFailure
                                                            .attemptsUsed,
                                                    max: selectedTrace.lastRoundRetryFailure
                                                        .maxAttempts,
                                                })}
                                            </Badge>
                                            {selectedTrace.lastRoundRetryFailure.code ? (
                                                <Badge tone="neutral" className="ag-mono">
                                                    {selectedTrace.lastRoundRetryFailure.code}
                                                </Badge>
                                            ) : null}
                                            {selectedTrace.lastRoundRetryFailure.finishReason ? (
                                                <Badge tone="neutral">
                                                    finish:{' '}
                                                    {selectedTrace.lastRoundRetryFailure.finishReason}
                                                </Badge>
                                            ) : null}
                                            {selectedTrace.lastRoundRetryFailure.outputTokens !==
                                            undefined ? (
                                                <Badge tone="neutral">
                                                    out:{' '}
                                                    {formatTokenCount(
                                                        selectedTrace.lastRoundRetryFailure
                                                            .outputTokens,
                                                    )}{' '}
                                                    tok
                                                </Badge>
                                            ) : null}
                                            {selectedTrace.lastRoundRetryFailure.toolCallCount !==
                                            undefined ? (
                                                <Badge tone="neutral">
                                                    {t('工具调用 {count}', {
                                                        count: String(
                                                            selectedTrace.lastRoundRetryFailure
                                                                .toolCallCount,
                                                        ),
                                                    })}
                                                </Badge>
                                            ) : null}
                                            {selectedTrace.lastRoundRetryFailure.hasReasoning ? (
                                                <Badge tone="primary">{t('含思考内容')}</Badge>
                                            ) : null}
                                        </div>
                                        <div
                                            class="ag-mono"
                                            style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                                        >
                                            {selectedTrace.lastRoundRetryFailure.reason}
                                        </div>
                                        {selectedTrace.lastRoundRetryFailure.retryable === false ? (
                                            <div class="ag-field-hint">
                                                {t(
                                                    '该错误被判定为不可重试（如手动中止或上下文超限），因此未触发自动重试。',
                                                )}
                                            </div>
                                        ) : null}
                                    </div>
                                </div>
                            ) : null}

                            {selectedTrace.toolSteps.length === 0 ? (
                                <>
                                    <div class="ag-banner ag-banner-neutral">
                                        {isScriptTrace
                                            ? t('纯脚本触发器运行（无 LLM 生成步骤）。')
                                            : selectedTrace.status === 'running'
                                                ? t('运行中，正在等待模型响应或工具调用...')
                                                : t('本轮运行未调用工具（纯文本推理/输出）。')}
                                    </div>
                                    {trailingResumeSegments.map(({ seg, segIndex }) =>
                                        renderResumeDivider(seg, segIndex),
                                    )}
                                    {trailingRounds.map((round, roundIdx) =>
                                        renderRoundInterlude(round, `tail_${roundIdx}`),
                                    )}
                                </>
                            ) : (
                                <>
                                    {(() => {
                                        const expandedForTraceCount = selectedTrace.toolSteps.reduce(
                                            (acc, step, idx) =>
                                                acc
                                                + (expandedStepKeys.has(
                                                    `${selectedTrace.runId}::${getStepDomKey(step, idx)}`,
                                                )
                                                    ? 1
                                                    : 0),
                                            0,
                                        );
                                        const allStepsExpanded =
                                            selectedTrace.toolSteps.length > 0
                                            && expandedForTraceCount === selectedTrace.toolSteps.length;
                                        return (
                                            <div
                                                class="ag-row-wrap"
                                                style={{
                                                    justifyContent: 'space-between',
                                                    gap: '8px',
                                                }}
                                                data-log-steps-toolbar={selectedTrace.runId}
                                            >
                                                <span class="ag-field-label">
                                                    {t('工具调用步骤 ({count})', {
                                                        count: selectedTrace.toolSteps.length,
                                                    })}
                                                </span>
                                                <div class="ag-row" style={{ gap: '6px' }}>
                                                    <Button
                                                        size="sm"
                                                        variant="ghost"
                                                        disabled={allStepsExpanded}
                                                        onClick={() =>
                                                            handleExpandAllSteps(selectedTrace)
                                                        }
                                                    >
                                                        {t('全部展开')}
                                                    </Button>
                                                    <Button
                                                        size="sm"
                                                        variant="ghost"
                                                        disabled={expandedForTraceCount === 0}
                                                        onClick={() =>
                                                            handleCollapseAllSteps(selectedTrace)
                                                        }
                                                    >
                                                        {t('全部折叠')}
                                                    </Button>
                                                </div>
                                            </div>
                                        );
                                    })()}
                                    {selectedTrace.toolSteps.map((step: ToolStepLog, arrayIndex: number) => {
                                        const stepKey = getStepDomKey(step, arrayIndex);
                                        const refMapKey = `${selectedTrace.runId}::${stepKey}`;
                                        const isFocused = highlightedStepKey === stepKey;
                                        const isExpanded = expandedStepKeys.has(refMapKey);
                                        const stepRunning = isStepRunning(step);
                                        const beforeResumeDividers =
                                            resumeSegmentsBeforeStep.get(arrayIndex) ?? [];
                                        const beforeRounds = roundsBeforeStep.get(arrayIndex) ?? [];
                                        const stepRoundIdx = step.roundIndex;
                                        const fallbackRound =
                                            stepRoundIdx !== undefined
                                                ? roundByIndex.get(stepRoundIdx)
                                                : undefined;
                                        return (
                                            <Fragment key={refMapKey}>
                                                {beforeResumeDividers.map(({ seg, segIndex }) =>
                                                    renderResumeDivider(seg, segIndex),
                                                )}
                                                {beforeRounds.map((round, roundIdx) =>
                                                    renderRoundInterlude(
                                                        round,
                                                        `step_${arrayIndex}_${roundIdx}`,
                                                    ),
                                                )}
                                                <div
                                                    ref={(el: HTMLDivElement | null) => {
                                                        if (el) {
                                                            stepCardRefs.current.set(refMapKey, el);
                                                        } else {
                                                            stepCardRefs.current.delete(refMapKey);
                                                        }
                                                    }}
                                                    class={
                                                        isFocused
                                                            ? 'ag-card ag-log-step-card ag-log-step-card-focused'
                                                            : 'ag-card ag-log-step-card'
                                                    }
                                                    data-log-step-card={stepKey}
                                                    data-log-step-index={step.stepIndex}
                                                    data-focused={isFocused ? 'true' : 'false'}
                                                    data-expanded={isExpanded ? 'true' : 'false'}
                                                >
                                                    <LogStepCardHeader
                                                        step={step}
                                                        stepKey={stepKey}
                                                        configuredModel={selectedTrace.model}
                                                        fallbackRound={fallbackRound}
                                                        stepRunning={stepRunning}
                                                        isExpanded={isExpanded}
                                                        onToggle={() => toggleStepExpanded(refMapKey)}
                                                        getContextMenu={() =>
                                                            buildStepContextMenu(selectedTrace, step)
                                                        }
                                                    />
                                                    {isExpanded ? (
                                                        <div class="ag-card-body ag-stack-v" style={{ gap: '8px' }}>
                                                            <div>
                                                                <div
                                                                    class="ag-row"
                                                                    style={{
                                                                        justifyContent: 'space-between',
                                                                        marginBottom: '4px',
                                                                    }}
                                                                >
                                                                    <span class="ag-field-label" title="args">
                                                                        {t('传入参数')}
                                                                    </span>
                                                                    <Button
                                                                        size="sm"
                                                                        variant="ghost"
                                                                        icon={<IconCopy size={13} />}
                                                                        onClick={() =>
                                                                            void handleCopyPayload(
                                                                                t('{toolName} 参数', {
                                                                                    toolName: step.toolName,
                                                                                }),
                                                                                step.args,
                                                                            )
                                                                        }
                                                                    >
                                                                        {t('复制参数')}
                                                                    </Button>
                                                                </div>
                                                                <pre class="ag-pre">{formatJsonBlock(step.args)}</pre>
                                                            </div>

                                                            <div>
                                                                <div
                                                                    class="ag-row"
                                                                    style={{
                                                                        justifyContent: 'space-between',
                                                                        marginBottom: '4px',
                                                                    }}
                                                                >
                                                                    <span class="ag-field-label" title="result">
                                                                        {t('返回结果')}
                                                                    </span>
                                                                    <Button
                                                                        size="sm"
                                                                        variant="ghost"
                                                                        icon={<IconCopy size={13} />}
                                                                        onClick={() =>
                                                                            void handleCopyPayload(
                                                                                t('{toolName} 返回结果', {
                                                                                    toolName: step.toolName,
                                                                                }),
                                                                                step.result,
                                                                            )
                                                                        }
                                                                    >
                                                                        {t('复制返回')}
                                                                    </Button>
                                                                </div>
                                                                <pre class="ag-pre">
                                                                    {step.result
                                                                        || (stepRunning
                                                                            ? t('工具执行中，等待返回结果...')
                                                                            : t('(空)'))}
                                                                </pre>
                                                            </div>

                                                            {step.error ? (
                                                                <div class="ag-banner ag-banner-error ag-mono">
                                                                    {t('错误：{error}', {
                                                                        error: step.error,
                                                                    })}
                                                                </div>
                                                            ) : null}
                                                        </div>
                                                    ) : null}
                                                </div>
                                            </Fragment>
                                        );
                                    })}
                                    {trailingResumeSegments.map(({ seg, segIndex }) =>
                                        renderResumeDivider(seg, segIndex),
                                    )}
                                    {trailingRounds.map((round, roundIdx) =>
                                        renderRoundInterlude(round, `after_${roundIdx}`),
                                    )}
                                </>
                            )}

                            {shouldRenderFinishBlock ? (
                                <div class="ag-card" data-log-assistant-summary={selectedTrace.runId}>
                                    <div class="ag-card-header">
                                        <div class="ag-row-wrap" style={{ gap: '6px', minWidth: 0 }}>
                                            <span class="ag-card-title">
                                                {finalFinishRound
                                                    ? resolvedSummary
                                                        ? t('结束回合 · AI 输出摘要')
                                                        : t('结束回合')
                                                    : t('AI 输出摘要')}
                                            </span>
                                            {finishModelMeta ? (
                                                <span
                                                    data-log-finish-response-model={finishModelMeta.model}
                                                    title={finishModelMeta.tooltip}
                                                    style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
                                                >
                                                    <Badge
                                                        tone={finishModelMeta.differs ? 'warning' : 'neutral'}
                                                        className="ag-mono"
                                                        title={finishModelMeta.tooltip}
                                                    >
                                                        {finishModelMeta.model}
                                                    </Badge>
                                                </span>
                                            ) : null}
                                            {finishTtftMs !== undefined ? (
                                                <span
                                                    data-log-finish-ttft={String(finishTtftMs)}
                                                    title={t('结束回合首字延迟 (TTFT)')}
                                                    style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
                                                >
                                                    <Badge
                                                        tone="neutral"
                                                        className="ag-mono"
                                                        title={t('结束回合首字延迟 (TTFT)')}
                                                    >
                                                        TTFT {formatDurationMs(finishTtftMs)}
                                                    </Badge>
                                                </span>
                                            ) : null}
                                        </div>
                                        {resolvedSummary ? (
                                            <Button
                                                size="sm"
                                                variant="ghost"
                                                icon={<IconCopy size={13} />}
                                                onClick={() =>
                                                    void handleCopyPlainText(
                                                        t('AI 输出摘要'),
                                                        resolvedSummary,
                                                    )
                                                }
                                            >
                                                {t('复制正文')}
                                            </Button>
                                        ) : null}
                                    </div>
                                    <div class="ag-card-body">
                                        {resolvedSummary ? (
                                            <pre
                                                class="ag-pre"
                                                style={{
                                                    whiteSpace: 'pre-wrap',
                                                    wordBreak: 'break-word',
                                                }}
                                            >
                                                {resolvedSummary}
                                            </pre>
                                        ) : finishFallbackText ? (
                                            <pre
                                                class="ag-pre"
                                                style={{
                                                    whiteSpace: 'pre-wrap',
                                                    wordBreak: 'break-word',
                                                }}
                                            >
                                                {finishFallbackText}
                                            </pre>
                                        ) : (
                                            <div class="ag-field-hint">
                                                {t('本轮已正常结束（无额外正文摘要）。')}
                                            </div>
                                        )}
                                    </div>
                                </div>
                            ) : null}
                        </div>
                    ) : (
                        <div class="ag-stack-v">
                            <div class="ag-card">
                                <div class="ag-card-header">
                                    <div class="ag-card-headings">
                                        <span class="ag-card-title">
                                            {t('发送给 AI 的完整消息 (messages)')}
                                        </span>
                                        <span class="ag-card-subtitle">
                                            {selectedTrace.requestSnapshot
                                                ? t('{count} 条消息 · 缓存断点: {breakpoints}', {
                                                      count: selectedTrace.requestSnapshot.messages.length,
                                                      breakpoints: JSON.stringify(
                                                          selectedTrace.requestSnapshot.cacheBreakpoints ?? [],
                                                      ),
                                                  })
                                                : t('本次运行未采集请求消息快照')}
                                        </span>
                                    </div>
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        icon={<IconCopy size={14} />}
                                        onClick={() =>
                                            void handleCopyPayload(
                                                'messages JSON',
                                                selectedTrace.requestSnapshot?.messages ?? [],
                                            )
                                        }
                                    >
                                        {t('复制 messages')}
                                    </Button>
                                </div>
                                <div class="ag-card-body">
                                    <pre class="ag-pre ag-thin-scroll" style={{ maxHeight: '320px' }}>
                                        {formatJsonBlock(
                                            selectedTrace.requestSnapshot?.messages ?? [],
                                        )}
                                    </pre>
                                </div>
                            </div>

                            <div class="ag-card">
                                <div class="ag-card-header">
                                    <div class="ag-card-headings">
                                        <span class="ag-card-title">
                                            {t('工具调用与工具列表快照 (tool_calls)')}
                                        </span>
                                        <span class="ag-card-subtitle">
                                            {t('步骤调用 {steps} 次 · 已注册工具 {tools} 个', {
                                                steps: extractedCalls.fromSteps.length,
                                                tools: selectedTrace.requestSnapshot?.tools?.length ?? 0,
                                            })}
                                        </span>
                                    </div>
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        icon={<IconCopy size={14} />}
                                        onClick={() =>
                                            void handleCopyPayload('tool_calls JSON', {
                                                toolCallsInMessages: extractedCalls.fromMessages,
                                                toolSteps: extractedCalls.fromSteps,
                                                tools: selectedTrace.requestSnapshot?.tools ?? [],
                                            })
                                        }
                                    >
                                        {t('复制 tool_calls')}
                                    </Button>
                                </div>
                                <div class="ag-card-body">
                                    <pre class="ag-pre ag-thin-scroll" style={{ maxHeight: '320px' }}>
                                        {formatJsonBlock({
                                            toolCallsInMessages: extractedCalls.fromMessages,
                                            toolSteps: extractedCalls.fromSteps,
                                            tools: selectedTrace.requestSnapshot?.tools ?? [],
                                        })}
                                    </pre>
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            </div>
        );
    })() : null;

    return (
        <MasterDetailLayout
            isMobile={isMobile}
            detailOpen={detailOpen}
            onDetailOpenChange={setDetailOpen}
            detailTitle={
                selectedTrace
                    ? `#${selectedTrace.target.messageId} · ${selectedTrace.agentName}`
                    : t('运行详情')
            }
            emptyDetailTitle={t('选择左侧运行记录')}
            emptyDetailDescription={t('查看输入输出字数、缓存命中率、工具调用步骤与原始请求 JSON。')}
            master={masterPane}
            detail={detailPane}
        />
    );
}
