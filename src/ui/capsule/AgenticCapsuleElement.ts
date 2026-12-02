import type {
    AgentRunTrace,
    BackgroundTaskStatus,
    CapsulePersistMode,
    CapsulePosition,
    ConsoleTabId,
    GenerationEventPayload,
    InterruptedReason,
    MessageTarget,
    PipelinePhase,
    ThemeMode,
} from '@/core/types';
import { subscribeLocale, t } from '@/ui/i18n';
import {
    type AppStore,
    type DeepLinkState,
    type ResolvedTheme,
    detectHostLuminanceFromCssVars,
    getDefaultAppStore,
} from '@/ui/store';

export type CapsuleStatus =
    | 'idle'
    | 'waiting'
    | 'retrieving'
    | 'streaming'
    | 'retrying'
    | 'done'
    | 'background-running'
    | 'interrupted'
    | 'error';

export type CapsuleStage =
    | 'preparing'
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

export interface CapsuleWaitingTask {
    taskId: string;
    label: string;
    phase?: PipelinePhase;
}

export interface CapsuleFailedTaskSummary {
    identityKey: string;
    label: string;
    error?: string;
    runId?: string;
    taskId?: string;
    phase: PipelinePhase;
    triggerId?: string;
}

export interface CapsuleBadgeItem {
    label: string;
    tone?: 'neutral' | 'primary' | 'success' | 'warning' | 'error';
    tab?: ConsoleTabId;
    filePath?: string;
    viewMode?: 'edit' | 'diff';
}

export interface AgenticCapsuleData {
    messageId: number;
    swipeId: number;
    position: CapsulePosition;
    persistMode: CapsulePersistMode;
    theme: ThemeMode;
    status: CapsuleStatus;
    stage?: CapsuleStage;
    stageDetail?: string;
    stageLabel?: string;
    round?: number;
    waitingTasks?: CapsuleWaitingTask[];
    failedTasks?: CapsuleFailedTaskSummary[];
    summary: string;
    stepCount: number;
    cacheHitRate?: number;
    currentStep?: string;
    errorMessage?: string;
    interruptedReason?: InterruptedReason;
    canResume?: boolean;
    retryAttempt?: number;
    retryMaxAttempts?: number;
    retryReason?: string;
    taskId?: string;
    taskLabel?: string;
    badges: CapsuleBadgeItem[];
    backgroundTasks: BackgroundTaskStatus[];
    onOpenConsole?: (tab: ConsoleTabId, deepLink: DeepLinkState) => void;
    onCancelTask?: (taskId: string) => void | Promise<void>;
    onResume?: () => void | Promise<void>;
    onBypassWaiting?: () => void | Promise<void>;
    onRetryFailed?: () => void | Promise<void>;
}

const CAPSULE_OBSERVED_ATTRIBUTES = [
    'message-id',
    'swipe-id',
    'position',
    'persist-mode',
    'theme',
    'data-theme',
    'status',
    'stage',
    'stage-label',
    'summary',
    'step-count',
    'cache-hit-rate',
    'current-step',
    'task-id',
    'task-label',
    'error-message',
    'interrupted-reason',
    'can-resume',
    'retry-attempt',
    'retry-max-attempts',
    'retry-reason',
] as const;

const CAPSULE_STYLES = `
:host {
    all: initial;
    display: block;
    width: 100%;
    max-width: 100%;
    min-width: 0;
    box-sizing: border-box;
    /* Mirror .mes_text so the capsule never slides under ST's swipe chevron / counter. */
    padding-right: var(--mes-right-spacing, 0px);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    font-size: 12px;
    line-height: 1.4;
    -webkit-font-smoothing: antialiased;
}

:host([hidden]),
:host([data-hidden="true"]) {
    display: none !important;
    margin: 0 !important;
}

:host([position="top"]) {
    margin: 4px 0 8px 0;
}

:host([position="bottom"]),
:host(:not([position])) {
    margin: 8px 0 4px 0;
}

*, *::before, *::after {
    box-sizing: border-box;
}

[hidden] {
    display: none !important;
}

.cap-shell {
    --cap-bg: var(--ag-cap-bg, #1f1f23);
    --cap-bg-hover: var(--ag-cap-bg-hover, #28282d);
    --cap-border: var(--ag-cap-border, #2a2a30);
    --cap-fg: var(--ag-cap-fg, #ececf1);
    --cap-muted: var(--ag-cap-muted, #a1a1ab);
    --cap-primary: var(--ag-cap-primary, #7d7bf6);
    --cap-success: var(--ag-cap-success, #4cc38a);
    --cap-warning: var(--ag-cap-warning, #e8a93c);
    --cap-error: var(--ag-cap-error, #f06470);
    --cap-accent: var(--cap-primary);
    --cap-hairline: color-mix(in srgb, var(--cap-fg) 8%, transparent);

    position: relative;
    display: flex;
    flex-direction: column;
    width: 100%;
    max-width: 100%;
    min-width: 0;
    border-radius: 10px;
    border: 1px solid var(--cap-border);
    background: var(--cap-bg);
    color: var(--cap-fg);
    font-family: "Inter", "Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
    font-size: 12px;
    line-height: 1.4;
    overflow: hidden;
    color-scheme: dark;
    transition: border-color 0.2s;
}

.cap-shell[data-theme="light"] {
    --cap-bg: var(--ag-cap-bg, #f4f4f6);
    --cap-bg-hover: var(--ag-cap-bg-hover, #ebebef);
    --cap-border: var(--ag-cap-border, #e3e3e8);
    --cap-fg: var(--ag-cap-fg, #1a1a1f);
    --cap-muted: var(--ag-cap-muted, #62626d);
    --cap-primary: var(--ag-cap-primary, #5753e0);
    --cap-success: var(--ag-cap-success, #1a8a52);
    --cap-warning: var(--ag-cap-warning, #b5650b);
    --cap-error: var(--ag-cap-error, #d3344a);
    color-scheme: light;
}

/* Status accents (order matters: warning / error override the running tint). */
.cap-shell[data-status="done"] {
    --cap-accent: var(--cap-success);
}

.cap-shell[data-active="true"] {
    border-color: color-mix(in srgb, var(--cap-primary) 38%, var(--cap-border));
}

.cap-shell[data-status="waiting"],
.cap-shell[data-status="interrupted"],
.cap-shell[data-status="retrying"] {
    --cap-accent: var(--cap-warning);
    border-color: color-mix(in srgb, var(--cap-warning) 45%, var(--cap-border));
}

.cap-shell[data-status="error"] {
    --cap-accent: var(--cap-error);
    border-color: color-mix(in srgb, var(--cap-error) 45%, var(--cap-border));
}

.cap-row {
    display: flex;
    align-items: center;
    flex-wrap: nowrap;
    gap: 2px;
    width: 100%;
    max-width: 100%;
    min-width: 0;
    min-height: 40px;
    padding: 0 2px;
    overflow: hidden;
}

.cap-open-btn {
    flex: 1 1 0%;
    min-width: 0;
    min-height: 40px;
    padding: 0 8px;
    margin: 0;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: inherit;
    font: inherit;
    display: flex;
    align-items: center;
    gap: 8px;
    overflow: hidden;
    cursor: pointer;
    text-align: left;
    transition: background-color 0.15s;
}

.cap-open-btn:hover {
    background: var(--cap-bg-hover);
}

.cap-open-btn:focus-visible,
.cap-badge-btn:focus-visible,
.cap-cancel-btn:focus-visible,
.cap-bypass-btn:focus-visible,
.cap-retry-btn:focus-visible,
.cap-resume-btn:focus-visible,
.cap-tasks-toggle:focus-visible {
    outline: 1.5px solid color-mix(in srgb, var(--cap-primary) 70%, transparent);
    outline-offset: -3px;
}

.cap-indicator {
    flex-shrink: 0;
    width: 16px;
    height: 16px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--cap-accent);
}

.cap-spinner {
    width: 12px;
    height: 12px;
    border-radius: 9999px;
    border: 1.75px solid color-mix(in srgb, currentColor 25%, transparent);
    border-top-color: currentColor;
    animation: ag-cap-spin 0.8s linear infinite;
}

@keyframes ag-cap-spin {
    to { transform: rotate(360deg); }
}

@keyframes ag-cap-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
}

.cap-summary {
    flex: 1 1 auto;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 12px;
    color: var(--cap-fg);
}

.cap-summary-main {
    font-weight: 600;
}

.cap-summary-meta {
    color: var(--cap-muted);
    font-weight: 400;
    font-variant-numeric: tabular-nums;
}

.cap-summary-meta::before {
    content: "·";
    margin: 0 6px;
    opacity: 0.7;
}

.cap-badges {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 45%;
    overflow: hidden;
    display: inline-flex;
    align-items: center;
}

.cap-badges:empty {
    display: none;
}

.cap-badge-btn {
    flex: 0 1 auto;
    min-width: 40px;
    max-width: 100%;
    min-height: 40px;
    padding: 0 2px;
    margin: 0;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: inherit;
    font: inherit;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    cursor: pointer;
}

.cap-badge-pill {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    max-width: 160px;
    height: 20px;
    padding: 0 8px;
    border-radius: 9999px;
    overflow: hidden;
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
    background: color-mix(in srgb, var(--cap-primary) 12%, transparent);
    color: var(--cap-primary);
    transition: background-color 0.15s;
}

.cap-badge-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.cap-badge-pill[data-tone="success"] {
    background: color-mix(in srgb, var(--cap-success) 14%, transparent);
    color: var(--cap-success);
}

.cap-badge-pill[data-tone="warning"] {
    background: color-mix(in srgb, var(--cap-warning) 14%, transparent);
    color: var(--cap-warning);
}

.cap-badge-pill[data-tone="error"] {
    background: color-mix(in srgb, var(--cap-error) 14%, transparent);
    color: var(--cap-error);
}

.cap-badge-pill[data-tone="neutral"] {
    background: color-mix(in srgb, var(--cap-fg) 8%, transparent);
    color: var(--cap-muted);
}

.cap-task-area {
    display: contents;
}

/* Running background task chip: ● label 14s (x) */
.cap-task-group {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 50%;
    overflow-x: clip;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 26px;
    padding: 0 0 0 10px;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--cap-primary) 13%, transparent);
    color: var(--cap-primary);
    font-size: 11.5px;
    font-weight: 600;
    transition: background-color 0.15s;
}

.cap-task-dot {
    flex-shrink: 0;
    width: 6px;
    height: 6px;
    border-radius: 9999px;
    background: currentColor;
    animation: ag-cap-pulse 1.4s ease-in-out infinite;
}

.cap-task-dot[data-state="queued"] {
    animation: none;
    opacity: 0.45;
}

.cap-task-text {
    flex: 0 1 auto;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.cap-task-timer {
    flex-shrink: 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    opacity: 0.8;
}

/* 40x40 hit target; negative vertical margin keeps the visual chip slim. */
.cap-cancel-btn {
    flex-shrink: 0;
    width: 40px;
    height: 40px;
    min-width: 40px;
    min-height: 40px;
    padding: 0;
    margin: -7px 0 -7px -8px;
    border: none;
    border-radius: 9999px;
    background: transparent;
    color: inherit;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
}

.cap-cancel-pill {
    width: 20px;
    height: 20px;
    border-radius: 9999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: color-mix(in srgb, currentColor 14%, transparent);
    transition: background-color 0.15s, color 0.15s;
}

.cap-cancel-btn:hover .cap-cancel-pill {
    background: color-mix(in srgb, var(--cap-error) 22%, transparent);
    color: var(--cap-error);
}

.cap-tasks-toggle {
    flex: 0 1 auto;
    min-width: 40px;
    max-width: 55%;
    min-height: 40px;
    padding: 0 2px;
    margin: 0;
    border: none;
    border-radius: 9999px;
    background: transparent;
    color: inherit;
    font: inherit;
    display: inline-flex;
    align-items: center;
    overflow: hidden;
    cursor: pointer;
}

.cap-tasks-toggle .cap-task-group {
    max-width: 100%;
    padding-right: 8px;
}

.cap-tasks-toggle:hover .cap-task-group,
.cap-tasks-toggle[aria-expanded="true"] .cap-task-group {
    background: color-mix(in srgb, var(--cap-primary) 20%, transparent);
}

.cap-chevron {
    flex-shrink: 0;
    transition: transform 0.2s;
}

.cap-tasks-toggle[aria-expanded="true"] .cap-chevron {
    transform: rotate(180deg);
}

.cap-bypass-btn,
.cap-retry-btn,
.cap-resume-btn {
    flex-shrink: 0;
    min-width: 40px;
    min-height: 40px;
    padding: 0 2px;
    margin: 0;
    border: none;
    border-radius: 9999px;
    background: transparent;
    color: var(--cap-warning);
    font: inherit;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
}

.cap-bypass-btn {
    color: var(--cap-primary);
}

.cap-retry-btn {
    color: var(--cap-error);
}

.cap-bypass-pill,
.cap-retry-pill,
.cap-resume-pill {
    display: inline-flex;
    align-items: center;
    height: 26px;
    padding: 0 12px;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--cap-warning) 16%, transparent);
    font-weight: 600;
    white-space: nowrap;
    transition: background-color 0.15s;
}

.cap-bypass-pill {
    background: color-mix(in srgb, var(--cap-primary) 16%, transparent);
}

.cap-retry-pill {
    background: color-mix(in srgb, var(--cap-error) 16%, transparent);
}

.cap-bypass-btn:hover:not(:disabled) .cap-bypass-pill {
    background: color-mix(in srgb, var(--cap-primary) 26%, transparent);
}

.cap-retry-btn:hover:not(:disabled) .cap-retry-pill {
    background: color-mix(in srgb, var(--cap-error) 26%, transparent);
}

.cap-resume-btn:hover:not(:disabled) .cap-resume-pill {
    background: color-mix(in srgb, var(--cap-warning) 26%, transparent);
}

.cap-bypass-btn:disabled,
.cap-retry-btn:disabled,
.cap-resume-btn:disabled {
    opacity: 0.6;
    cursor: wait;
}

/* Expanded multi-task list */
.cap-panel {
    display: flex;
    flex-direction: column;
    max-height: 216px;
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 2px 2px 4px;
    border-top: 1px solid var(--cap-hairline);
}

.cap-panel-item {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    min-height: 40px;
    padding-left: 12px;
    border-radius: 8px;
    transition: background-color 0.15s;
}

.cap-panel-item:hover {
    background: var(--cap-bg-hover);
}

.cap-panel-item .cap-task-dot {
    color: var(--cap-primary);
}

.cap-panel-label {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 60%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-weight: 500;
}

.cap-panel-step {
    flex: 1 1 0;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 11px;
    color: var(--cap-muted);
}

.cap-panel-item .cap-task-timer {
    color: var(--cap-muted);
}

.cap-panel-item .cap-cancel-btn {
    margin: 0;
    color: var(--cap-muted);
}

/* Indeterminate activity bar along the bottom edge while anything is running. */
.cap-progress {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 2px;
    overflow: hidden;
    pointer-events: none;
    opacity: 0;
    transition: opacity 0.25s;
}

.cap-shell[data-active="true"] .cap-progress {
    opacity: 1;
}

.cap-progress::before {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 40%;
    background: linear-gradient(90deg, transparent, var(--cap-accent), transparent);
    transform: translateX(-100%);
    animation: ag-cap-slide 1.8s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes ag-cap-slide {
    from { transform: translateX(-100%); }
    to { transform: translateX(250%); }
}

@media (max-width: 767px) {
    .cap-badges {
        display: none;
    }

    .cap-task-group {
        max-width: 58%;
    }

    .cap-tasks-toggle {
        max-width: 58%;
    }
}

@media (prefers-reduced-motion: reduce) {
    .cap-spinner,
    .cap-task-dot,
    .cap-progress::before {
        animation: none;
    }
}

.cap-shell[data-context-open="true"] {
    border-color: color-mix(in srgb, var(--cap-primary) 70%, var(--cap-border));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cap-primary) 45%, transparent);
}

.cap-ctx-menu {
    --cap-bg: var(--ag-cap-bg, #1f1f23);
    --cap-bg-hover: var(--ag-cap-bg-hover, rgba(255, 255, 255, 0.06));
    --cap-border: var(--ag-cap-border, #2a2a30);
    --cap-hairline: rgba(255, 255, 255, 0.08);
    --cap-fg: var(--ag-cap-fg, #ececf1);
    --cap-muted: var(--ag-cap-muted, #a1a1ab);
    --cap-primary: var(--ag-cap-primary, #7d7bf6);
    --cap-error: var(--ag-cap-error, #f06470);
    --cap-shadow: 0 8px 24px rgba(0, 0, 0, 0.48), 0 2px 6px rgba(0, 0, 0, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.04);

    position: fixed;
    top: 0;
    left: 0;
    z-index: 2147483000;
    min-width: 210px;
    max-width: min(300px, calc(100vw - 16px));
    max-height: min(460px, calc(100dvh - 16px));
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    padding: 4px;
    border-radius: 10px;
    border: 1px solid var(--cap-border);
    background: var(--cap-bg);
    color: var(--cap-fg);
    box-shadow: var(--cap-shadow);
    font-family: "Inter", "Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
    font-size: 13px;
    line-height: 1.4;
    display: flex;
    flex-direction: column;
    gap: 2px;
    color-scheme: dark;
    user-select: none;
    -webkit-touch-callout: none;
}

.cap-ctx-menu[data-theme="light"] {
    --cap-bg: var(--ag-cap-bg, #ffffff);
    --cap-bg-hover: var(--ag-cap-bg-hover, rgba(15, 15, 30, 0.05));
    --cap-border: var(--ag-cap-border, #e3e3e8);
    --cap-hairline: rgba(15, 15, 30, 0.08);
    --cap-fg: var(--ag-cap-fg, #1a1a1f);
    --cap-muted: var(--ag-cap-muted, #62626d);
    --cap-primary: var(--ag-cap-primary, #5753e0);
    --cap-error: var(--ag-cap-error, #d3344a);
    --cap-shadow: 0 10px 28px rgba(20, 20, 40, 0.14), 0 2px 6px rgba(20, 20, 40, 0.08);
    color-scheme: light;
}

.cap-ctx-header {
    padding: 6px 10px 4px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.4;
    color: var(--cap-muted);
    border-bottom: 1px solid var(--cap-hairline);
    margin-bottom: 2px;
    flex-shrink: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.cap-ctx-sep {
    height: 1px;
    margin: 4px 6px;
    background: var(--cap-hairline);
    flex-shrink: 0;
}

.cap-ctx-item {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-width: 40px;
    min-height: 40px;
    margin: 0;
    padding: 6px 10px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--cap-fg);
    font: inherit;
    font-size: 13px;
    font-weight: 500;
    text-align: left;
    cursor: pointer;
    flex-shrink: 0;
    transition: background-color 0.12s, color 0.12s;
}

.cap-ctx-item:hover:not(:disabled),
.cap-ctx-item:focus-visible {
    background: var(--cap-bg-hover);
    outline: none;
}

.cap-ctx-item:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--cap-primary) 60%, transparent);
    outline-offset: -2px;
}

.cap-ctx-item:disabled {
    opacity: 0.45;
    cursor: not-allowed;
}

.cap-ctx-item-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--cap-muted);
    flex-shrink: 0;
}

.cap-ctx-item-danger,
.cap-ctx-item-danger .cap-ctx-item-icon {
    color: var(--cap-error);
}

.cap-ctx-item-danger:hover:not(:disabled),
.cap-ctx-item-danger:focus-visible {
    background: color-mix(in srgb, var(--cap-error) 12%, transparent);
}
`;

function formatHitRatePercent(rate: number | undefined): string {
    if (typeof rate !== 'number' || !Number.isFinite(rate)) {
        return '';
    }
    const pct = rate <= 1 ? rate * 100 : rate;
    return `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`;
}

function createStatusIconSvg(status: CapsuleStatus): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    if (status === 'interrupted') {
        const circle = document.createElementNS(ns, 'circle');
        circle.setAttribute('cx', '12');
        circle.setAttribute('cy', '12');
        circle.setAttribute('r', '9');
        const l1 = document.createElementNS(ns, 'line');
        l1.setAttribute('x1', '10');
        l1.setAttribute('y1', '9');
        l1.setAttribute('x2', '10');
        l1.setAttribute('y2', '15');
        const l2 = document.createElementNS(ns, 'line');
        l2.setAttribute('x1', '14');
        l2.setAttribute('y1', '9');
        l2.setAttribute('x2', '14');
        l2.setAttribute('y2', '15');
        svg.append(circle, l1, l2);
        return svg;
    }

    if (status === 'error') {
        const tri = document.createElementNS(ns, 'path');
        tri.setAttribute('d', 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z');
        const l1 = document.createElementNS(ns, 'line');
        l1.setAttribute('x1', '12');
        l1.setAttribute('y1', '9');
        l1.setAttribute('x2', '12');
        l1.setAttribute('y2', '13');
        const l2 = document.createElementNS(ns, 'line');
        l2.setAttribute('x1', '12');
        l2.setAttribute('y1', '17');
        l2.setAttribute('x2', '12.01');
        l2.setAttribute('y2', '17');
        svg.append(tri, l1, l2);
        return svg;
    }

    if (status === 'waiting') {
        const circle = document.createElementNS(ns, 'circle');
        circle.setAttribute('cx', '12');
        circle.setAttribute('cy', '12');
        circle.setAttribute('r', '9');
        const hands = document.createElementNS(ns, 'polyline');
        hands.setAttribute('points', '12 7 12 12 15.5 14');
        svg.append(circle, hands);
        return svg;
    }

    if (status === 'done') {
        const poly = document.createElementNS(ns, 'polyline');
        poly.setAttribute('points', '20 6 9 17 4 12');
        svg.append(poly);
        return svg;
    }

    const bolt = document.createElementNS(ns, 'polygon');
    bolt.setAttribute('points', '13 2 3 14 12 14 11 22 21 10 12 10 13 2');
    svg.append(bolt);
    return svg;
}

const RUNNING_STATUSES: ReadonlySet<CapsuleStatus> = new Set<CapsuleStatus>([
    'waiting',
    'retrieving',
    'streaming',
    'retrying',
    'background-running',
]);

const VALID_CAPSULE_STAGES: ReadonlySet<CapsuleStage> = new Set<CapsuleStage>([
    'preparing',
    'waiting_barrier',
    'before_turn',
    'waiting_response',
    'waiting_tool_response',
    'thinking',
    'preparing_tools',
    'executing_tools',
    'waiting_subagent',
    'streaming',
    'retrying',
]);

const SUBAGENT_TOOL_NAMES = new Set([
    'call_agent',
    'sub_agent',
    'run_subagent',
    'dispatch_agent',
]);

export function isSubAgentToolName(toolName: string): boolean {
    const normalized = toolName.trim().toLowerCase();
    return SUBAGENT_TOOL_NAMES.has(normalized) || normalized.startsWith('delegate_agent_');
}

export function extractSubAgentDisplayLabel(toolName: string): string {
    const trimmed = toolName.trim();
    if (/^delegate_agent_/i.test(trimmed)) {
        const stripped = trimmed.slice('delegate_agent_'.length).trim();
        if (stripped) {
            return stripped;
        }
    }
    return trimmed;
}

export interface DerivedCapsuleTraceState {
    mainlineTraces: AgentRunTrace[];
    latestMainTrace: AgentRunTrace | null;
    latestByIdentity: Map<string, AgentRunTrace>;
    unresolvedErrorTraces: AgentRunTrace[];
    interruptedTraces: AgentRunTrace[];
    runningTraces: AgentRunTrace[];
    completedTraces: AgentRunTrace[];
    allAborted: boolean;
}

export function getTraceTaskIdentityKeys(trace: AgentRunTrace): string[] {
    const triggerIds = (trace.triggerId ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
    if (triggerIds.length > 0) {
        return Array.from(new Set(triggerIds))
            .sort()
            .map((id) => `${trace.phase}::${id}`);
    }
    if (trace.phase === 'main_turn' && !trace.isSubAgent) {
        return ['main_turn::main'];
    }
    return [`${trace.phase}::${trace.agentProfileId?.trim() || 'main'}`];
}

export function resolveTraceTaskLabel(trace: AgentRunTrace): string {
    const triggerLabel = trace.triggerLabel?.trim();
    if (triggerLabel) {
        return triggerLabel;
    }
    if (trace.phase === 'main_turn') {
        return trace.agentName?.trim() || t('主回复');
    }
    return (
        trace.agentName?.trim()
        || trace.triggerId?.trim()
        || trace.agentProfileId?.trim()
        || t('后台任务')
    );
}

/**
 * Derive authoritative mainline capsule trace state for a `(messageId, swipeId)` branch:
 * - Excludes off-mainline traces (`assistant`, `sidegen_once`, `sidegen_session`).
 * - Groups traces by task identity (`phase::triggerId` or `phase::agentProfileId`).
 * - Keeps the latest trace per task identity (`startedAt` desc, earlier array index wins ties).
 * - Reports unresolved error traces so the capsule stays visible until every errored task
 *   identity's latest run is no longer in `'error'`.
 */
export function deriveCapsuleTraceState(
    traces: readonly AgentRunTrace[],
    target: MessageTarget,
): DerivedCapsuleTraceState {
    const mainlineTraces = traces.filter(
        (trace) =>
            !trace.offMainlineKind
            && trace.target.messageId === target.messageId
            && trace.target.swipeId === target.swipeId,
    );

    const latestRecordByIdentity = new Map<string, { trace: AgentRunTrace; index: number }>();
    let latestMainRecord: { trace: AgentRunTrace; index: number } | null = null;

    for (let i = 0; i < mainlineTraces.length; i += 1) {
        const trace = mainlineTraces[i];
        if (trace.phase === 'main_turn' && !trace.isSubAgent) {
            if (
                !latestMainRecord
                || trace.startedAt > latestMainRecord.trace.startedAt
                || (trace.startedAt === latestMainRecord.trace.startedAt && i < latestMainRecord.index)
            ) {
                latestMainRecord = { trace, index: i };
            }
        }
        for (const identityKey of getTraceTaskIdentityKeys(trace)) {
            const prev = latestRecordByIdentity.get(identityKey);
            if (
                !prev
                || trace.startedAt > prev.trace.startedAt
                || (trace.startedAt === prev.trace.startedAt && i < prev.index)
            ) {
                latestRecordByIdentity.set(identityKey, { trace, index: i });
            }
        }
    }

    const latestByIdentity = new Map<string, AgentRunTrace>();
    const uniqueLatestTraces: AgentRunTrace[] = [];
    const seenRunIds = new Set<string>();
    for (const [identityKey, entry] of latestRecordByIdentity.entries()) {
        latestByIdentity.set(identityKey, entry.trace);
        if (!seenRunIds.has(entry.trace.runId)) {
            seenRunIds.add(entry.trace.runId);
            uniqueLatestTraces.push(entry.trace);
        }
    }

    const unresolvedErrorTraces = uniqueLatestTraces.filter((tr) => tr.status === 'error');
    const interruptedTraces = uniqueLatestTraces.filter((tr) => tr.status === 'interrupted');
    const runningTraces = uniqueLatestTraces.filter((tr) => tr.status === 'running');
    const completedTraces = uniqueLatestTraces.filter((tr) => tr.status === 'completed');
    const allAborted =
        uniqueLatestTraces.length > 0
        && uniqueLatestTraces.every((tr) => tr.status === 'aborted');

    return {
        mainlineTraces,
        latestMainTrace: latestMainRecord?.trace ?? null,
        latestByIdentity,
        unresolvedErrorTraces,
        interruptedTraces,
        runningTraces,
        completedTraces,
        allAborted,
    };
}

export function deriveUnresolvedErroredBackgroundTasks(
    tasks: readonly BackgroundTaskStatus[],
    mainlineTraces: readonly AgentRunTrace[],
): BackgroundTaskStatus[] {
    const tracedTaskIds = new Set<string>();
    for (const tr of mainlineTraces) {
        if (tr.taskId) {
            tracedTaskIds.add(tr.taskId);
        }
    }

    const latestTaskByIdentity = new Map<string, { task: BackgroundTaskStatus; index: number }>();
    for (let i = 0; i < tasks.length; i += 1) {
        const task = tasks[i];
        if (tracedTaskIds.has(task.taskId)) {
            // Governed authoritatively by its trace identity in `deriveCapsuleTraceState`.
            continue;
        }
        const key = `${task.phase}::${task.agentProfileId || 'background'}::${task.label || ''}`;
        const prev = latestTaskByIdentity.get(key);
        if (
            !prev
            || task.startedAt > prev.task.startedAt
            || (task.startedAt === prev.task.startedAt && i < prev.index)
        ) {
            latestTaskByIdentity.set(key, { task, index: i });
        }
    }

    const unresolved: BackgroundTaskStatus[] = [];
    for (const { task } of latestTaskByIdentity.values()) {
        if (task.state !== 'error') {
            continue;
        }
        const supersededByCompletedTrace = mainlineTraces.some(
            (tr) =>
                tr.status === 'completed'
                && tr.phase === task.phase
                && tr.agentProfileId === task.agentProfileId
                && tr.startedAt >= task.startedAt,
        );
        if (!supersededByCompletedTrace) {
            unresolved.push(task);
        }
    }
    return unresolved;
}

const TASK_PANEL_ID = 'cap-task-panel';

function formatElapsed(startedAt: number, now = Date.now()): string {
    const sec = Math.max(0, Math.floor((now - startedAt) / 1000));
    if (sec < 60) {
        return `${sec}s`;
    }
    const min = Math.floor(sec / 60);
    if (min < 60) {
        return `${min}m${String(sec % 60).padStart(2, '0')}s`;
    }
    const hr = Math.floor(min / 60);
    return `${hr}h${String(min % 60).padStart(2, '0')}m`;
}

function createStrokeIcon(size: number, strokeWidth: number, paths: string[]): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', String(strokeWidth));
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
        const path = document.createElementNS(ns, 'path');
        path.setAttribute('d', d);
        svg.appendChild(path);
    }
    return svg;
}

interface CapsuleSummaryParts {
    main: string;
    meta: string;
}

function joinMeta(parts: string[]): string {
    return parts.filter((p) => p.length > 0).join(' · ');
}

function formatWaitingHeadline(state: AgenticCapsuleData): string {
    const waiting = state.waitingTasks ?? [];
    if (waiting.length === 1) {
        const label = waiting[0].label?.trim() || t('后台任务');
        return t('等待上次任务完成 · {label}', { label });
    }
    if (waiting.length > 1) {
        const firstLabel = waiting[0].label?.trim() || t('后台任务');
        return t('等待上次任务完成 · {label} 等 {count} 项', {
            label: firstLabel,
            count: waiting.length,
        });
    }
    if (state.stageLabel?.trim()) {
        return state.stageLabel.trim();
    }
    if (state.currentStep?.trim()) {
        return t('等待上次任务完成 · {label}', { label: state.currentStep.trim() });
    }
    return t('等待上次任务完成');
}

function normalizeLegacyStepLabel(rawStep: string | undefined): string {
    const trimmed = rawStep?.trim() ?? '';
    if (!trimmed) {
        return '';
    }
    if (trimmed === 'Reasoning') {
        return t('正在思考');
    }
    if (trimmed === 'Streaming response' || trimmed === 'Writing /output.md') {
        return t('正在生成回复');
    }
    if (
        trimmed === 'Starting turn'
        || trimmed === 'Preparing context'
        || trimmed === 'Preparing turn context'
        || trimmed === 'Takeover · Preparing prompt & tools...'
    ) {
        return t('正在准备请求...');
    }
    if (trimmed === 'Resuming turn') {
        return t('正在恢复生成...');
    }
    if (trimmed === 'Retrying turn') {
        return t('正在重新生成...');
    }
    const toolMatch = /^Tool:\s*(.+)$/i.exec(trimmed);
    if (toolMatch) {
        const toolName = toolMatch[1].trim();
        if (isSubAgentToolName(toolName)) {
            return t('等待子任务完成 · {label}', { label: extractSubAgentDisplayLabel(toolName) });
        }
        return t('执行工具 {tool} 中', { tool: toolName });
    }
    if (/^Finished:\s*(.+)$/i.test(trimmed)) {
        return t('等待下一轮响应');
    }
    if (/^Background tasks running$/i.test(trimmed) || /^\d+\s+background tasks?$/i.test(trimmed)) {
        return t('正在处理后台任务');
    }
    return trimmed;
}

/**
 * Condense internal retry codes or verbose HTTP/network errors into a short
 * localized hint suitable for the capsule retry indicator line.
 */
export function formatBriefRetryReason(raw?: string): string {
    const trimmed = raw?.trim() ?? '';
    if (!trimmed) {
        return t('响应异常');
    }
    if (/EMPTY_RESPONSE|\bempty[_ ]?response\b/i.test(trimmed)) {
        return t('空响应');
    }
    if (/MALFORMED_TOOL_CALL|malformed[_ ]?tool|invalid tool[_ ]?(call|args|arguments)/i.test(trimmed)) {
        return t('工具参数格式错误');
    }
    if (/TOOL_CHOICE_VIOLATION|tool[_ ]?choice/i.test(trimmed)) {
        return t('未按要求调用工具');
    }
    if (/OUTPUT_VALIDATION_RETRY|output[_ ]?validation/i.test(trimmed)) {
        return t('输出校验未通过');
    }
    if (/\b429\b|rate.?limit|too many requests/i.test(trimmed)) {
        return t('请求限流 (429)');
    }
    if (/\b408\b|\b504\b|timeout|timed out|ETIMEDOUT/i.test(trimmed)) {
        return t('请求超时');
    }
    const statusMatch = /\b(5\d\d)\b/.exec(trimmed);
    if (statusMatch) {
        return t('上游服务异常 ({status})', { status: statusMatch[1] });
    }
    if (/ECONN|ENOTFOUND|EAI_AGAIN|socket|network|failed to fetch|fetch failed/i.test(trimmed)) {
        return t('网络异常');
    }
    if (/\bsse\b|stream|unexpected end|\beof\b/i.test(trimmed)) {
        return t('流连接中断');
    }

    let cleaned = trimmed
        .replace(/^\[[A-Z0-9_:-]+\]\s*/i, '')
        .replace(/^[A-Z][A-Z0-9_]+:\s*/g, '')
        .replace(/\{[\s\S]*$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned) {
        return t('响应异常');
    }
    if (cleaned.length > 24) {
        cleaned = `${cleaned.slice(0, 24).trimEnd()}…`;
    }
    return cleaned;
}

function isFormattedTemplateLabel(rawText: string, templatePrefix: string): boolean {
    const cleanPrefix = templatePrefix.trim();
    return Boolean(cleanPrefix && rawText.startsWith(cleanPrefix));
}

function formatStageHeadline(state: AgenticCapsuleData): string | null {
    if (state.stageLabel?.trim()) {
        return state.stageLabel.trim();
    }
    const explicitDetail = state.stageDetail?.trim();
    const rawDetail = explicitDetail !== undefined ? explicitDetail : (state.currentStep?.trim() ?? '');
    switch (state.stage) {
        case 'preparing':
            return rawDetail && rawDetail !== 'Preparing context' && rawDetail !== 'Preparing turn context' && rawDetail !== 'Starting turn'
                ? normalizeLegacyStepLabel(rawDetail)
                : t('正在准备请求...');
        case 'waiting_barrier':
            return formatWaitingHeadline(state);
        case 'before_turn': {
            if (!rawDetail) {
                return t('正在执行前置任务');
            }
            const prefix = t('正在执行前置任务');
            if (explicitDetail === undefined && rawDetail.startsWith(prefix)) {
                return rawDetail;
            }
            return t('正在执行前置任务 · {label}', { label: rawDetail });
        }
        case 'waiting_response':
            if (typeof state.round === 'number' && Number.isFinite(state.round) && state.round > 1) {
                return t('等待第 {round} 轮响应', { round: Math.floor(state.round) });
            }
            return t('等待首轮响应');
        case 'waiting_tool_response':
            if (typeof state.round === 'number' && Number.isFinite(state.round) && state.round >= 2) {
                return t('等待第 {round} 轮响应', { round: Math.floor(state.round) });
            }
            return t('等待下一轮响应');
        case 'thinking':
            return t('正在思考');
        case 'preparing_tools': {
            if (!rawDetail) {
                return t('正在准备调用工具');
            }
            const prepHead = t('正在准备调用 {tool}', { tool: '__X__' }).split('__X__')[0];
            if (explicitDetail === undefined && isFormattedTemplateLabel(rawDetail, prepHead)) {
                return rawDetail;
            }
            return t('正在准备调用 {tool}', { tool: rawDetail });
        }
        case 'executing_tools': {
            if (!rawDetail) {
                return t('执行工具中');
            }
            const execHead = t('执行工具 {tool} 中', { tool: '__X__' }).split('__X__')[0];
            if (explicitDetail === undefined && isFormattedTemplateLabel(rawDetail, execHead)) {
                return rawDetail;
            }
            if (isSubAgentToolName(rawDetail)) {
                return t('等待子任务完成 · {label}', {
                    label: extractSubAgentDisplayLabel(rawDetail),
                });
            }
            return t('执行工具 {tool} 中', { tool: rawDetail });
        }
        case 'waiting_subagent': {
            if (!rawDetail) {
                return t('等待子任务完成');
            }
            const prefix = t('等待子任务完成');
            if (explicitDetail === undefined && rawDetail.startsWith(prefix)) {
                return rawDetail;
            }
            return t('等待子任务完成 · {label}', {
                label: extractSubAgentDisplayLabel(rawDetail),
            });
        }
        case 'streaming':
            return t('正在生成回复');
        case 'retrying': {
            const attempt = state.retryAttempt ?? 1;
            const reason = formatBriefRetryReason(state.retryReason ?? rawDetail);
            return t('第 {attempt} 次重试，原因 {reason}', { attempt, reason });
        }
        default:
            return null;
    }
}

function isMaxToolRoundsErrorText(errorMessage: string | undefined): boolean {
    if (!errorMessage) {
        return false;
    }
    return /max[_ ]?tool[_ ]?rounds|工具调用.*上限/i.test(errorMessage);
}

function buildSummaryParts(state: AgenticCapsuleData): CapsuleSummaryParts {
    const custom = state.summary.trim();
    if (custom) {
        return { main: custom, meta: '' };
    }

    const hitText = formatHitRatePercent(state.cacheHitRate);
    const steps =
        state.stepCount === 1
            ? t('1 步')
            : state.stepCount > 1
                ? t('{count} 步', { count: state.stepCount })
                : '';
    const cache = hitText ? t('缓存 {rate}', { rate: hitText }) : '';

    switch (state.status) {
        case 'waiting':
            return { main: formatWaitingHeadline(state), meta: '' };
        case 'retrieving': {
            const stageHeadline = formatStageHeadline(state);
            if (stageHeadline) {
                return { main: stageHeadline, meta: '' };
            }
            const stepLabel = normalizeLegacyStepLabel(state.currentStep);
            if (stepLabel) {
                return { main: stepLabel, meta: '' };
            }
            return {
                main: t('正在准备请求...'),
                meta: state.stepCount > 0 ? t('第 {step} 步', { step: state.stepCount }) : '',
            };
        }
        case 'streaming': {
            const stageHeadline = formatStageHeadline(state);
            if (stageHeadline) {
                return { main: stageHeadline, meta: joinMeta([steps, cache]) };
            }
            if (state.currentStep?.trim() === 'Reasoning') {
                return { main: t('正在思考'), meta: joinMeta([steps, cache]) };
            }
            return { main: t('正在生成回复'), meta: joinMeta([steps, cache]) };
        }
        case 'retrying': {
            const attempt = state.retryAttempt ?? 1;
            const reason = formatBriefRetryReason(state.retryReason ?? state.stageDetail);
            return {
                main: t('第 {attempt} 次重试，原因 {reason}', { attempt, reason }),
                meta: '',
            };
        }
        case 'background-running': {
            const activeTasks = state.backgroundTasks.filter(
                (task) => task.state === 'running' || task.state === 'queued',
            );
            if (activeTasks.length === 1) {
                return {
                    main: t('正在处理后台任务 · {label}', {
                        label: activeTasks[0].label?.trim() || t('后台任务'),
                    }),
                    meta: joinMeta([steps, cache]),
                };
            }
            if (activeTasks.length > 1) {
                return {
                    main: t('正在处理 {count} 个后台任务', { count: activeTasks.length }),
                    meta: joinMeta([steps, cache]),
                };
            }
            const fallbackLabel =
                state.stageLabel?.trim()
                || normalizeLegacyStepLabel(state.currentStep)
                || t('正在处理后台任务');
            return { main: fallbackLabel, meta: joinMeta([steps, cache]) };
        }
        case 'interrupted': {
            const resumable = state.canResume !== false;
            switch (state.interruptedReason) {
                case 'length':
                    return {
                        main: resumable ? t('输出达到长度上限，可继续生成') : t('输出达到长度上限'),
                        meta: '',
                    };
                case 'empty_output':
                    return {
                        main: resumable ? t('回复已中断，可继续生成') : t('回复已中断'),
                        meta: '',
                    };
                case 'error':
                    if (isMaxToolRoundsErrorText(state.errorMessage)) {
                        return {
                            main: resumable ? t('工具调用达到上限，可继续执行') : t('工具调用达到上限'),
                            meta: '',
                        };
                    }
                    return {
                        main: resumable ? t('回复已中断，可继续生成') : t('回复已中断'),
                        meta: '',
                    };
                case 'user_stop':
                default:
                    return {
                        main: resumable ? t('已手动停止，可继续生成') : t('已手动停止'),
                        meta: '',
                    };
            }
        }
        case 'error': {
            const failedTasks = state.failedTasks ?? [];
            if (failedTasks.length === 1) {
                const failed = failedTasks[0];
                return {
                    main: t('任务出错 · {label}', { label: failed.label }),
                    meta: failed.error?.trim() || state.errorMessage?.trim() || t('点击查看日志或重试'),
                };
            }
            if (failedTasks.length > 1) {
                return {
                    main: t('{count} 个任务出错，点击查看日志或重试', { count: failedTasks.length }),
                    meta: failedTasks.map((f) => f.label).join('、'),
                };
            }
            if (state.taskLabel?.trim()) {
                return {
                    main: t('任务出错 · {label}', { label: state.taskLabel.trim() }),
                    meta: state.errorMessage?.trim() || t('点击查看日志或重试'),
                };
            }
            return {
                main: t('任务出错'),
                meta: state.errorMessage?.trim() || t('点击查看日志或重试'),
            };
        }
        case 'done':
            return { main: t('已完成'), meta: joinMeta([steps, cache]) || t('点击查看日志') };
        case 'idle':
        default:
            return { main: t('ST-Agentic 就绪'), meta: t('点击查看日志') };
    }
}

const BaseHTMLElement = (
    typeof HTMLElement !== 'undefined' ? HTMLElement : class {}
) as typeof HTMLElement;

/**
 * Autonomous Shadow DOM Custom Element `<agentic-capsule>` mounted inside
 * SillyTavern `[mesid] > .mes_block` outside `.mes_text`.
 */
export class AgenticCapsuleElement extends BaseHTMLElement {
    static get observedAttributes(): readonly string[] {
        return CAPSULE_OBSERVED_ATTRIBUTES;
    }

    private _state: AgenticCapsuleData = {
        messageId: 0,
        swipeId: 0,
        position: 'bottom',
        persistMode: 'auto_hide',
        theme: 'dark',
        status: 'idle',
        summary: '',
        stepCount: 0,
        badges: [],
        backgroundTasks: [],
    };

    private _store: AppStore | null = null;
    private _storeUnsubscribe: (() => void) | null = null;
    private _eventsUnsubscribe: (() => void) | null = null;
    private _syncFromStoreFn: (() => void) | null = null;
    private _localeUnsubscribe: (() => void) | null = null;
    private _timerId: ReturnType<typeof setInterval> | null = null;
    private _resumePending = false;
    private _bypassPending = false;
    private _retryPending = false;
    private _shadow: ShadowRoot | null = null;
    private _shellEl: HTMLDivElement | null = null;
    private _openBtnEl: HTMLButtonElement | null = null;
    private _indicatorEl: HTMLSpanElement | null = null;
    private _summaryMainEl: HTMLSpanElement | null = null;
    private _summaryMetaEl: HTMLSpanElement | null = null;
    private _badgesEl: HTMLDivElement | null = null;
    private _bypassBtnEl: HTMLButtonElement | null = null;
    private _bypassPillEl: HTMLSpanElement | null = null;
    private _retryBtnEl: HTMLButtonElement | null = null;
    private _retryPillEl: HTMLSpanElement | null = null;
    private _resumeBtnEl: HTMLButtonElement | null = null;
    private _resumePillEl: HTMLSpanElement | null = null;
    private _taskAreaEl: HTMLDivElement | null = null;
    private _panelEl: HTMLDivElement | null = null;
    private _ctxMenuEl: HTMLDivElement | null = null;
    private _ctxMenuOpen = false;
    private _ctxCleanup: (() => void) | null = null;
    private _ctxHoldTimer: ReturnType<typeof setTimeout> | null = null;
    private _ctxHoldState: {
        pointerId: number;
        startX: number;
        startY: number;
        triggered: boolean;
        cleanup: (() => void) | null;
    } | null = null;
    private _ctxSuppressTimer: ReturnType<typeof setTimeout> | null = null;
    private _ctxSuppressCleanup: (() => void) | null = null;
    private _ctxSuppressActive = false;
    private _tasksExpanded = false;

    constructor() {
        super();
        if (typeof this.attachShadow === 'function') {
            this._shadow = this.shadowRoot ?? this.attachShadow({ mode: 'open' });
            this.initShadowDom();
        }
    }

    connectedCallback(): void {
        if (!this.hasAttribute('position')) {
            this.setAttribute('position', this._state.position);
        }
        this._localeUnsubscribe?.();
        this._localeUnsubscribe = subscribeLocale(() => {
            this.render();
        });
        this.render();
        this.syncTicker();
    }

    disconnectedCallback(): void {
        this._localeUnsubscribe?.();
        this._localeUnsubscribe = null;
        this.stopTicker();
        this.closeContextMenu();
        this.cancelContextHold();
        this.clearContextSuppress();
    }

    attributeChangedCallback(
        name: string,
        _oldValue: string | null,
        newValue: string | null,
    ): void {
        const val = newValue ?? '';
        switch (name) {
            case 'message-id': {
                const num = Number(val);
                if (Number.isFinite(num)) {
                    this._state.messageId = num;
                }
                break;
            }
            case 'swipe-id': {
                const num = Number(val);
                if (Number.isFinite(num)) {
                    this._state.swipeId = num;
                }
                break;
            }
            case 'position':
                this._state.position = val === 'top' ? 'top' : 'bottom';
                break;
            case 'persist-mode':
                this._state.persistMode = val === 'keep' ? 'keep' : 'auto_hide';
                break;
            case 'theme':
            case 'data-theme':
                if (val === 'light' || val === 'dark' || val === 'auto') {
                    this._state.theme = val;
                }
                break;
            case 'status':
                if (
                    val === 'idle'
                    || val === 'waiting'
                    || val === 'retrieving'
                    || val === 'streaming'
                    || val === 'retrying'
                    || val === 'done'
                    || val === 'background-running'
                    || val === 'interrupted'
                    || val === 'error'
                ) {
                    this._state.status = val;
                }
                break;
            case 'stage':
                this._state.stage = VALID_CAPSULE_STAGES.has(val as CapsuleStage)
                    ? (val as CapsuleStage)
                    : undefined;
                break;
            case 'stage-label':
                this._state.stageLabel = val || undefined;
                break;
            case 'summary':
                this._state.summary = val;
                break;
            case 'step-count': {
                const num = Number(val);
                if (Number.isFinite(num)) {
                    this._state.stepCount = num;
                }
                break;
            }
            case 'cache-hit-rate': {
                const num = Number(val);
                this._state.cacheHitRate = Number.isFinite(num) ? num : undefined;
                break;
            }
            case 'current-step':
                this._state.currentStep = val || undefined;
                break;
            case 'task-id':
                this._state.taskId = val || undefined;
                break;
            case 'task-label':
                this._state.taskLabel = val || undefined;
                break;
            case 'error-message':
                this._state.errorMessage = val || undefined;
                break;
            case 'interrupted-reason':
                if (
                    val === 'user_stop'
                    || val === 'length'
                    || val === 'error'
                    || val === 'empty_output'
                ) {
                    this._state.interruptedReason = val;
                } else if (!val) {
                    this._state.interruptedReason = undefined;
                }
                break;
            case 'can-resume':
                if (val === 'false' || val === '0') {
                    this._state.canResume = false;
                } else if (val === 'true' || val === '1' || newValue === '') {
                    this._state.canResume = true;
                } else if (newValue === null) {
                    this._state.canResume = undefined;
                }
                break;
            case 'retry-attempt': {
                const num = Number(val);
                this._state.retryAttempt = Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined;
                break;
            }
            case 'retry-max-attempts': {
                const num = Number(val);
                this._state.retryMaxAttempts =
                    Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined;
                break;
            }
            case 'retry-reason':
                this._state.retryReason = val || undefined;
                break;
        }
        this.render();
        this.syncTicker();
    }

    getState(): AgenticCapsuleData {
        return {
            ...this._state,
            badges: [...this._state.badges],
            backgroundTasks: [...this._state.backgroundTasks],
            ...(this._state.waitingTasks ? { waitingTasks: [...this._state.waitingTasks] } : {}),
            ...(this._state.failedTasks ? { failedTasks: [...this._state.failedTasks] } : {}),
        };
    }

    setState(patch: Partial<AgenticCapsuleData>): void {
        const resetStageDetail =
            ('stage' in patch || 'status' in patch) && !('stageDetail' in patch);
        this._state = {
            ...this._state,
            ...patch,
            ...(resetStageDetail ? { stageDetail: undefined } : {}),
            badges: patch.badges ? [...patch.badges] : this._state.badges,
            backgroundTasks: patch.backgroundTasks
                ? [...patch.backgroundTasks]
                : this._state.backgroundTasks,
            waitingTasks:
                patch.waitingTasks !== undefined
                    ? [...patch.waitingTasks]
                    : this._state.waitingTasks,
            failedTasks:
                patch.failedTasks !== undefined
                    ? [...patch.failedTasks]
                    : this._state.failedTasks,
        };
        if (
            patch.position
            && typeof this.getAttribute === 'function'
            && this.getAttribute('position') !== patch.position
        ) {
            this.setAttribute('position', patch.position);
        }
        if (patch.position && typeof this.closest === 'function') {
            const hostContainer =
                this.closest<HTMLElement>('.mes_block')
                ?? this.closest<HTMLElement>('.mes');
            if (hostContainer) {
                placeAgenticCapsule(hostContainer, this, patch.position);
            }
        }
        this.render();
        this.syncTicker();
    }

    get messageId(): number {
        return this._state.messageId;
    }
    set messageId(value: number) {
        this.setState({ messageId: value });
    }

    get swipeId(): number {
        return this._state.swipeId;
    }
    set swipeId(value: number) {
        this.setState({ swipeId: value });
    }

    get position(): CapsulePosition {
        return this._state.position;
    }
    set position(value: CapsulePosition) {
        this.setState({ position: value });
    }

    get persistMode(): CapsulePersistMode {
        return this._state.persistMode;
    }
    set persistMode(value: CapsulePersistMode) {
        this.setState({ persistMode: value });
    }

    get theme(): ThemeMode {
        return this._state.theme;
    }
    set theme(value: ThemeMode) {
        this.setState({ theme: value });
    }

    get status(): CapsuleStatus {
        return this._state.status;
    }
    set status(value: CapsuleStatus) {
        this.setState({ status: value });
    }

    get summary(): string {
        return this._state.summary;
    }
    set summary(value: string) {
        this.setState({ summary: value });
    }

    get stepCount(): number {
        return this._state.stepCount;
    }
    set stepCount(value: number) {
        this.setState({ stepCount: value });
    }

    get cacheHitRate(): number | undefined {
        return this._state.cacheHitRate;
    }
    set cacheHitRate(value: number | undefined) {
        this.setState({ cacheHitRate: value });
    }

    get backgroundTasks(): BackgroundTaskStatus[] {
        return [...this._state.backgroundTasks];
    }
    set backgroundTasks(value: BackgroundTaskStatus[]) {
        this.setState({ backgroundTasks: value });
    }

    get interruptedReason(): InterruptedReason | undefined {
        return this._state.interruptedReason;
    }
    set interruptedReason(value: InterruptedReason | undefined) {
        this.setState({ interruptedReason: value });
    }

    get canResume(): boolean | undefined {
        return this._state.canResume;
    }
    set canResume(value: boolean | undefined) {
        this.setState({ canResume: value });
    }

    /**
     * Bind this capsule to an `AppStore` for reactive theme/position/persistMode/task sync
     * and one-click deep linking into `<dialog id="agentic-app">`.
     */
    connectStore(store: AppStore, target?: MessageTarget): () => void {
        this._storeUnsubscribe?.();
        this._eventsUnsubscribe?.();
        this._eventsUnsubscribe = null;
        this._store = store;

        if (target) {
            const targetChanged =
                target.messageId !== this._state.messageId
                || target.swipeId !== this._state.swipeId;
            this._state.messageId = target.messageId;
            this._state.swipeId = target.swipeId;
            if (targetChanged) {
                this._state.status = 'idle';
                this._state.stage = undefined;
                this._state.stageDetail = undefined;
                this._state.stageLabel = undefined;
                this._state.waitingTasks = [];
                this._state.onBypassWaiting = undefined;
                this._state.failedTasks = [];
                this._bypassPending = false;
                this._retryPending = false;
                this._resumePending = false;
            }
        }

        const handleGenerationEvent = (event: GenerationEventPayload) => {
            if (
                event.target.messageId !== this._state.messageId
                || event.target.swipeId !== this._state.swipeId
            ) {
                return;
            }
            if (event.trace?.offMainlineKind) {
                return;
            }

            const defaultBypass =
                !this._state.onBypassWaiting && store.services.bypassTurnBarriers
                    ? () => {
                        store.bypassTurnBarriers();
                    }
                    : undefined;

            if (event.kind === 'waiting_barrier') {
                const tasks = Array.isArray(event.waitingTasks)
                    ? event.waitingTasks
                        .filter((item) => item && typeof item.taskId === 'string')
                        .map((item) => ({
                            taskId: item.taskId,
                            label: item.label || t('后台任务'),
                            ...(item.phase ? { phase: item.phase } : {}),
                        }))
                    : [];
                if (tasks.length > 0) {
                    this.setState({
                        status: 'waiting',
                        stage: 'waiting_barrier',
                        stageLabel: undefined,
                        waitingTasks: tasks,
                        ...(defaultBypass ? { onBypassWaiting: defaultBypass } : {}),
                        summary: '',
                        retryAttempt: undefined,
                        retryMaxAttempts: undefined,
                        retryReason: undefined,
                    });
                } else if (this._state.status === 'waiting') {
                    this.setState({
                        status: 'retrieving',
                        stage: 'preparing',
                        stageLabel: undefined,
                        waitingTasks: [],
                        onBypassWaiting: undefined,
                        summary: '',
                    });
                }
                return;
            }

            if (event.kind === 'stage_changed') {
                if (event.phase === 'after_turn' || event.phase === 'maintenance') {
                    return;
                }
                const nextStage = event.stage;
                if (!nextStage || !VALID_CAPSULE_STAGES.has(nextStage)) {
                    return;
                }
                const nextStatus: CapsuleStatus =
                    nextStage === 'waiting_barrier'
                        ? 'waiting'
                        : nextStage === 'retrying'
                            ? 'retrying'
                            : nextStage === 'thinking' || nextStage === 'streaming'
                                ? 'streaming'
                                : 'retrieving';
                const waitingTasksPatch =
                    nextStage === 'waiting_barrier' && Array.isArray(event.waitingTasks)
                        ? {
                            waitingTasks: event.waitingTasks
                                .filter((item) => item && typeof item.taskId === 'string')
                                .map((item) => ({
                                    taskId: item.taskId,
                                    label: item.label || t('后台任务'),
                                    ...(item.phase ? { phase: item.phase } : {}),
                                })),
                            ...(defaultBypass ? { onBypassWaiting: defaultBypass } : {}),
                        }
                        : nextStage === 'waiting_barrier'
                            ? {
                                ...(defaultBypass ? { onBypassWaiting: defaultBypass } : {}),
                            }
                            : { waitingTasks: [], onBypassWaiting: undefined };
                const nextRound =
                    typeof event.round === 'number' && Number.isFinite(event.round) && event.round >= 1
                        ? Math.floor(event.round)
                        : nextStage === 'waiting_response'
                            ? 1
                            : this._state.round;
                this.setState({
                    status: nextStatus,
                    stage: nextStage,
                    stageDetail: event.stageDetail,
                    stageLabel: undefined,
                    round: nextRound,
                    currentStep: event.stageDetail,
                    ...waitingTasksPatch,
                    ...(nextStage !== 'retrying'
                        ? {
                            retryAttempt: undefined,
                            retryMaxAttempts: undefined,
                            retryReason: undefined,
                        }
                        : {}),
                    summary: '',
                });
                return;
            }

            if (event.kind === 'turn_retrying') {
                if (event.phase === 'after_turn' || event.phase === 'maintenance') {
                    return;
                }
                const nextRound =
                    typeof event.round === 'number' && Number.isFinite(event.round) && event.round >= 1
                        ? Math.floor(event.round)
                        : this._state.round;
                this.setState({
                    status: 'retrying',
                    stage: 'retrying',
                    stageLabel: undefined,
                    round: nextRound,
                    waitingTasks: [],
                    onBypassWaiting: undefined,
                    retryAttempt: event.retryAttempt ?? 1,
                    retryMaxAttempts: event.retryMaxAttempts,
                    retryReason: event.retryReason,
                    summary: '',
                });
                return;
            }

            if (
                event.kind === 'reasoning_delta'
                && event.phase !== 'after_turn'
                && event.phase !== 'maintenance'
                && (this._state.status === 'retrying'
                    || this._state.status === 'retrieving'
                    || this._state.status === 'streaming'
                    || this._state.status === 'waiting')
            ) {
                this.setState({
                    status: 'streaming',
                    stage: 'thinking',
                    stageLabel: undefined,
                    currentStep: 'Reasoning',
                    waitingTasks: [],
                    onBypassWaiting: undefined,
                    retryAttempt: undefined,
                    retryMaxAttempts: undefined,
                    retryReason: undefined,
                    summary: '',
                });
                return;
            }

            if (this._state.status === 'retrying') {
                if (event.kind === 'text_delta' || event.kind === 'output_preview') {
                    this.setState({
                        status: 'streaming',
                        stage: 'streaming',
                        stageLabel: undefined,
                        waitingTasks: [],
                        onBypassWaiting: undefined,
                        retryAttempt: undefined,
                        retryMaxAttempts: undefined,
                        retryReason: undefined,
                        summary: '',
                    });
                } else if (event.kind === 'tool_started') {
                    const toolName = event.toolStep?.toolName;
                    const isSubAgent = Boolean(toolName && isSubAgentToolName(toolName));
                    const toolRound =
                        typeof event.toolStep?.roundIndex === 'number'
                        && Number.isFinite(event.toolStep.roundIndex)
                        && event.toolStep.roundIndex >= 0
                            ? Math.floor(event.toolStep.roundIndex) + 1
                            : this._state.round;
                    this.setState({
                        status: 'retrieving',
                        stage: isSubAgent ? 'waiting_subagent' : 'executing_tools',
                        stageDetail: toolName,
                        stageLabel: undefined,
                        round: toolRound,
                        currentStep: toolName,
                        waitingTasks: [],
                        onBypassWaiting: undefined,
                        retryAttempt: undefined,
                        retryMaxAttempts: undefined,
                        retryReason: undefined,
                        summary: '',
                    });
                }
            }
        };

        const syncFromStore = () => {
            const snap = store.getSnapshot();
            const msgId = this._state.messageId;
            const swId = this._state.swipeId;
            const currentTarget: MessageTarget = { messageId: msgId, swipeId: swId };

            const matchingTasks = snap.backgroundTasks.filter(
                (task) => task.target.messageId === msgId && task.target.swipeId === swId,
            );
            const activeTasks = matchingTasks.filter(
                (task) => task.state === 'running' || task.state === 'queued',
            );
            const hasActiveTasks = activeTasks.length > 0;

            const derived = deriveCapsuleTraceState(snap.traces, currentTarget);
            const mainTrace = derived.latestMainTrace;
            const metricsTrace = mainTrace ?? derived.mainlineTraces[0];

            const unresolvedErroredTasks = deriveUnresolvedErroredBackgroundTasks(
                matchingTasks,
                derived.mainlineTraces,
            );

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
            const hasUnresolvedErrors = failedTasks.length > 0;
            const isLiveWaiting =
                this._state.status === 'waiting' && (this._state.waitingTasks?.length ?? 0) > 0;
            const isLiveMainInFlight =
                this._state.status === 'retrieving'
                || this._state.status === 'streaming'
                || this._state.status === 'retrying'
                || this._state.status === 'waiting';

            let derivedStatus: CapsuleStatus = this._state.status;
            const isOff = snap.settings.runMode === 'off';

            if (
                isOff
                && !hasActiveTasks
                && derived.runningTraces.length === 0
                && !hasUnresolvedErrors
                && derived.interruptedTraces.length === 0
            ) {
                derivedStatus = 'idle';
            } else if (mainTrace?.status === 'running') {
                if (this._state.status === 'retrying') {
                    derivedStatus = 'retrying';
                } else if (isLiveWaiting) {
                    derivedStatus = 'waiting';
                } else if (
                    this._state.status === 'retrieving'
                    || this._state.status === 'streaming'
                ) {
                    derivedStatus = this._state.status;
                } else if (hasActiveTasks) {
                    derivedStatus = 'background-running';
                } else {
                    derivedStatus = 'streaming';
                }
            } else if (mainTrace?.status === 'interrupted') {
                derivedStatus = 'interrupted';
            } else if (hasActiveTasks) {
                derivedStatus = isLiveWaiting ? 'waiting' : 'background-running';
            } else if (derived.runningTraces.length > 0) {
                const hasRunningBeforeTurn = derived.runningTraces.some(
                    (tr) => tr.phase === 'before_turn',
                );
                if (isLiveMainInFlight) {
                    derivedStatus = this._state.status;
                } else {
                    derivedStatus = hasRunningBeforeTurn ? 'retrieving' : 'background-running';
                }
            } else if (hasUnresolvedErrors) {
                derivedStatus = 'error';
            } else if (derived.interruptedTraces.length > 0) {
                derivedStatus = 'interrupted';
            } else if (derived.mainlineTraces.length > 0) {
                derivedStatus = derived.completedTraces.length > 0 ? 'done' : 'idle';
            } else if (matchingTasks.length > 0) {
                const hasCompletedTask = matchingTasks.some((task) => task.state === 'completed');
                if (
                    hasCompletedTask
                    && (this._state.status === 'background-running'
                        || this._state.status === 'error'
                        || this._state.status === 'done')
                ) {
                    derivedStatus = 'done';
                } else if (matchingTasks.every((task) => task.state === 'aborted')) {
                    derivedStatus = 'idle';
                }
            } else if (this._state.status === 'background-running') {
                derivedStatus = 'idle';
            }

            const clearRetryState = derivedStatus !== 'retrying';
            const clearWaitingState = derivedStatus !== 'waiting';
            const primaryInterrupted =
                mainTrace?.status === 'interrupted'
                    ? mainTrace
                    : derived.interruptedTraces[0];

            const nextErrorMessage =
                derivedStatus === 'error'
                    ? (failedTasks[0]?.error ?? mainTrace?.error ?? this._state.errorMessage)
                    : derivedStatus === 'interrupted'
                        ? (primaryInterrupted?.error ?? this._state.errorMessage)
                        : undefined;

            this.setState({
                theme: snap.themeMode === 'auto' ? snap.resolvedTheme : snap.themeMode,
                position: snap.settings.capsulePosition,
                persistMode: snap.settings.capsulePersistMode,
                backgroundTasks: matchingTasks,
                failedTasks: derivedStatus === 'error' ? failedTasks : [],
                status: derivedStatus,
                ...(clearRetryState
                    ? {
                        retryAttempt: undefined,
                        retryMaxAttempts: undefined,
                        retryReason: undefined,
                    }
                    : {}),
                ...(clearWaitingState
                    ? {
                        waitingTasks: [],
                        onBypassWaiting: undefined,
                    }
                    : {}),
                ...(derivedStatus === 'idle' || derivedStatus === 'done'
                    ? {
                        stage: undefined,
                        stageDetail: undefined,
                        stageLabel: undefined,
                        currentStep: '',
                    }
                    : {}),
                interruptedReason:
                    derivedStatus === 'interrupted'
                        ? (primaryInterrupted?.interruptedReason ?? this._state.interruptedReason)
                        : undefined,
                errorMessage: nextErrorMessage,
                stepCount: metricsTrace ? metricsTrace.toolSteps.length : this._state.stepCount,
                cacheHitRate: metricsTrace
                    ? metricsTrace.usage.cacheHitRate
                        ?? (metricsTrace.usage.inputTokens > 0
                            ? metricsTrace.usage.cachedTokens / metricsTrace.usage.inputTokens
                            : undefined)
                    : this._state.cacheHitRate,
            });
        };

        this._syncFromStoreFn = syncFromStore;
        syncFromStore();
        this._storeUnsubscribe = store.subscribe(syncFromStore);
        if (store.services?.subscribeEvents) {
            this._eventsUnsubscribe = store.services.subscribeEvents(handleGenerationEvent);
        }
        return () => {
            this.disconnectStore();
        };
    }

    /** Re-derive capsule state from the connected `AppStore`, if any. */
    refreshFromStore(): void {
        this._syncFromStoreFn?.();
    }

    /** Detach any active `AppStore` subscription bound via `connectStore`. */
    disconnectStore(): void {
        this._storeUnsubscribe?.();
        this._storeUnsubscribe = null;
        this._eventsUnsubscribe?.();
        this._eventsUnsubscribe = null;
        this._syncFromStoreFn = null;
    }

    private resolveStore(): AppStore | null {
        if (this._store) {
            return this._store;
        }
        try {
            return getDefaultAppStore();
        } catch {
            return null;
        }
    }

    private resolveTheme(): ResolvedTheme {
        if (this._state.theme === 'light' || this._state.theme === 'dark') {
            return this._state.theme;
        }
        return detectHostLuminanceFromCssVars(this);
    }

    private getActiveBackgroundTasks(): BackgroundTaskStatus[] {
        return this._state.backgroundTasks.filter(
            (task) => task.state === 'running' || task.state === 'queued',
        );
    }

    private initShadowDom(): void {
        const shadow = this._shadow;
        if (!shadow) {
            return;
        }

        const styleEl = document.createElement('style');
        styleEl.textContent = CAPSULE_STYLES;

        const shell = document.createElement('div');
        shell.className = 'cap-shell';

        const row = document.createElement('div');
        row.className = 'cap-row';

        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'cap-open-btn';
        openBtn.setAttribute('aria-label', t('打开 ST-Agentic 控制台查看生成日志'));

        const indicator = document.createElement('span');
        indicator.className = 'cap-indicator';

        const summary = document.createElement('span');
        summary.className = 'cap-summary';
        const summaryMain = document.createElement('span');
        summaryMain.className = 'cap-summary-main';
        const summaryMeta = document.createElement('span');
        summaryMeta.className = 'cap-summary-meta';
        summary.append(summaryMain, summaryMeta);

        openBtn.append(indicator, summary);
        openBtn.addEventListener('click', () => {
            const firstFailedRunId =
                this._state.status === 'error'
                    ? this._state.failedTasks?.find((item) => Boolean(item.runId))?.runId
                    : undefined;
            this.handleOpenConsole('logs', {
                messageId: this._state.messageId,
                swipeId: this._state.swipeId,
                ...(firstFailedRunId ? { logId: firstFailedRunId } : {}),
            });
        });

        const badges = document.createElement('div');
        badges.className = 'cap-badges';

        const taskArea = document.createElement('div');
        taskArea.className = 'cap-task-area';

        const bypassBtn = document.createElement('button');
        bypassBtn.type = 'button';
        bypassBtn.className = 'cap-bypass-btn';
        bypassBtn.setAttribute('data-action', 'bypass-waiting');
        bypassBtn.setAttribute('aria-label', t('跳过等待并立即开始生成'));
        bypassBtn.title = t('跳过当前等待，不取消后台任务，立即开始主回复生成');
        const bypassPill = document.createElement('span');
        bypassPill.className = 'cap-bypass-pill';
        bypassPill.textContent = t('立即开始');
        bypassBtn.appendChild(bypassPill);
        bypassBtn.hidden = true;
        bypassBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            void this.handleBypassWaiting();
        });

        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'cap-retry-btn';
        retryBtn.setAttribute('data-action', 'retry');
        retryBtn.setAttribute('aria-label', t('重试出错任务'));
        retryBtn.title = t('重试当前出错的任务');
        const retryPill = document.createElement('span');
        retryPill.className = 'cap-retry-pill';
        retryPill.textContent = t('重试');
        retryBtn.appendChild(retryPill);
        retryBtn.hidden = true;
        retryBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            void this.handleRetryFailed();
        });

        const resumeBtn = document.createElement('button');
        resumeBtn.type = 'button';
        resumeBtn.className = 'cap-resume-btn';
        resumeBtn.setAttribute('data-action', 'resume');
        resumeBtn.setAttribute('aria-label', t('继续生成回复'));
        resumeBtn.title = t('从中断点继续生成');
        const resumePill = document.createElement('span');
        resumePill.className = 'cap-resume-pill';
        resumePill.textContent = t('↻ 恢复');
        resumeBtn.appendChild(resumePill);
        resumeBtn.hidden = true;
        resumeBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            void this.handleResume();
        });

        row.append(openBtn, badges, taskArea, bypassBtn, retryBtn, resumeBtn);

        const panel = document.createElement('div');
        panel.className = 'cap-panel';
        panel.id = TASK_PANEL_ID;
        panel.setAttribute('role', 'list');
        panel.setAttribute('aria-label', t('后台任务列表'));
        panel.hidden = true;

        const progress = document.createElement('div');
        progress.className = 'cap-progress';
        progress.setAttribute('aria-hidden', 'true');

        const ctxMenu = document.createElement('div');
        ctxMenu.className = 'cap-ctx-menu';
        ctxMenu.setAttribute('role', 'menu');
        ctxMenu.setAttribute('aria-label', t('楼层状态胶囊快捷菜单'));
        ctxMenu.hidden = true;
        ctxMenu.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
        });

        shell.append(row, panel, progress);
        shadow.append(styleEl, shell, ctxMenu);

        this._shellEl = shell;
        this._openBtnEl = openBtn;
        this._indicatorEl = indicator;
        this._summaryMainEl = summaryMain;
        this._summaryMetaEl = summaryMeta;
        this._badgesEl = badges;
        this._bypassBtnEl = bypassBtn;
        this._bypassPillEl = bypassPill;
        this._retryBtnEl = retryBtn;
        this._retryPillEl = retryPill;
        this._resumeBtnEl = resumeBtn;
        this._resumePillEl = resumePill;
        this._taskAreaEl = taskArea;
        this._panelEl = panel;
        this._ctxMenuEl = ctxMenu;

        this.bindCapsuleContextGestures(shell);
    }

    private hasNonEmptyWindowSelection(): boolean {
        if (typeof window === 'undefined') {
            return false;
        }
        try {
            const sel = window.getSelection?.();
            return Boolean(sel && sel.toString().trim().length > 0);
        } catch {
            return false;
        }
    }

    private clearContextSuppress(): void {
        if (this._ctxSuppressTimer) {
            clearTimeout(this._ctxSuppressTimer);
            this._ctxSuppressTimer = null;
        }
        this._ctxSuppressCleanup?.();
        this._ctxSuppressCleanup = null;
        this._ctxSuppressActive = false;
    }

    private armContextSuppress(durationMs: number): void {
        this.clearContextSuppress();
        this._ctxSuppressActive = true;
        const block = (event: Event) => {
            if (!this._ctxSuppressActive) {
                return;
            }
            const target = event.target;
            if (target instanceof Element && target.closest('.cap-ctx-menu')) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
        };
        window.addEventListener('click', block, true);
        window.addEventListener('contextmenu', block, true);
        this._shadow?.addEventListener('click', block, true);
        this._shadow?.addEventListener('contextmenu', block, true);

        this._ctxSuppressCleanup = () => {
            window.removeEventListener('click', block, true);
            window.removeEventListener('contextmenu', block, true);
            this._shadow?.removeEventListener('click', block, true);
            this._shadow?.removeEventListener('contextmenu', block, true);
        };
        this._ctxSuppressTimer = setTimeout(() => {
            this.clearContextSuppress();
        }, durationMs);
    }

    private cancelContextHold(): void {
        if (this._ctxHoldTimer) {
            clearTimeout(this._ctxHoldTimer);
            this._ctxHoldTimer = null;
        }
        if (this._ctxHoldState) {
            this._ctxHoldState.cleanup?.();
            this._ctxHoldState.cleanup = null;
            if (!this._ctxHoldState.triggered) {
                this._ctxHoldState = null;
            }
        }
    }

    private bindCapsuleContextGestures(shell: HTMLDivElement): void {
        shell.addEventListener('contextmenu', (event: MouseEvent) => {
            if (this._ctxSuppressActive) {
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            if (event.shiftKey || this.hasNonEmptyWindowSelection()) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            const isKeyboard = event.clientX === 0 && event.clientY === 0;
            const rect = shell.getBoundingClientRect();
            const x = isKeyboard ? rect.left + Math.min(24, Math.max(8, rect.width / 2)) : event.clientX;
            const y = isKeyboard ? rect.bottom + 4 : event.clientY;
            this.openContextMenu(x, y);
        });

        shell.addEventListener('pointerdown', (event: PointerEvent) => {
            if (event.pointerType !== 'touch' && event.pointerType !== 'pen') {
                return;
            }
            if (event.isPrimary === false) {
                return;
            }
            this.cancelContextHold();
            this.clearContextSuppress();

            const pointerId = event.pointerId;
            const startX = event.clientX;
            const startY = event.clientY;
            const cancelOnScroll = () => this.cancelContextHold();
            window.addEventListener('scroll', cancelOnScroll, true);

            const cleanup = () => {
                window.removeEventListener('scroll', cancelOnScroll, true);
            };

            this._ctxHoldState = {
                pointerId,
                startX,
                startY,
                triggered: false,
                cleanup,
            };

            this._ctxHoldTimer = setTimeout(() => {
                const cur = this._ctxHoldState;
                if (!cur || cur.pointerId !== pointerId) {
                    return;
                }
                cur.cleanup?.();
                cur.cleanup = null;
                this._ctxHoldTimer = null;

                if (this.hasNonEmptyWindowSelection()) {
                    this._ctxHoldState = null;
                    return;
                }
                cur.triggered = true;
                this.armContextSuppress(5000);
                this.openContextMenu(startX, startY);
            }, 460);
        });

        shell.addEventListener('pointermove', (event: PointerEvent) => {
            const cur = this._ctxHoldState;
            if (!cur || cur.pointerId !== event.pointerId || cur.triggered) {
                return;
            }
            if (Math.hypot(event.clientX - cur.startX, event.clientY - cur.startY) > 8) {
                this.cancelContextHold();
            }
        });

        const finishTouch = (event: PointerEvent) => {
            const cur = this._ctxHoldState;
            if (!cur || cur.pointerId !== event.pointerId) {
                return;
            }
            if (this._ctxHoldTimer) {
                clearTimeout(this._ctxHoldTimer);
                this._ctxHoldTimer = null;
            }
            cur.cleanup?.();
            cur.cleanup = null;
            const wasTriggered = cur.triggered;
            this._ctxHoldState = null;
            if (wasTriggered) {
                this.armContextSuppress(650);
            }
        };

        shell.addEventListener('pointerup', finishTouch);
        shell.addEventListener('pointercancel', finishTouch);
    }

    private closeContextMenu(): void {
        if (!this._ctxMenuOpen) {
            return;
        }
        this._ctxMenuOpen = false;
        this._ctxCleanup?.();
        this._ctxCleanup = null;
        this._shellEl?.removeAttribute('data-context-open');
        if (this._ctxMenuEl) {
            this._ctxMenuEl.hidden = true;
            this._ctxMenuEl.replaceChildren();
        }
    }

    private openContextMenu(clientX: number, clientY: number): void {
        const menu = this._ctxMenuEl;
        const shell = this._shellEl;
        if (!menu || !shell) {
            return;
        }
        this.closeContextMenu();

        const store = this.resolveStore();
        const msgId = this._state.messageId;
        const swId = this._state.swipeId;
        const target: MessageTarget = { messageId: msgId, swipeId: swId };

        const snap = store?.getSnapshot();
        const derivedTraces = snap
            ? deriveCapsuleTraceState(snap.traces, target)
            : null;
        const mainTrace = derivedTraces?.latestMainTrace ?? derivedTraces?.mainlineTraces[0] ?? null;
        const activeTasks = this.getActiveBackgroundTasks();

        type CapMenuAction = {
            id: string;
            label: string;
            iconPaths: string[];
            danger?: boolean;
            disabled?: boolean;
            separatorBefore?: boolean;
            onSelect: () => void;
        };

        const items: CapMenuAction[] = [];

        if (
            this._state.status === 'waiting'
            && (Boolean(this._state.onBypassWaiting) || Boolean(store?.services.bypassTurnBarriers))
        ) {
            items.push({
                id: 'bypass_waiting',
                label: t('跳过等待，立即开始'),
                iconPaths: ['M6 3 20 12 6 21 6 3'],
                onSelect: () => {
                    void this.handleBypassWaiting();
                },
            });
        }

        const isRunningMain =
            mainTrace?.status === 'running'
            || this._state.status === 'streaming'
            || this._state.status === 'retrieving'
            || this._state.status === 'retrying'
            || this._state.status === 'waiting';

        if (isRunningMain && ((mainTrace && store?.services.stopTrace) || this._state.taskId)) {
            items.push({
                id: 'stop_generation',
                label: t('停止当前生成'),
                iconPaths: ['M6 6h12v12H6z'],
                danger: true,
                onSelect: () => {
                    if (mainTrace && store?.services.stopTrace) {
                        void Promise.resolve(store.services.stopTrace(mainTrace)).then((stopped) => {
                            store.pushToast(
                                stopped ? t('已发送停止信号') : t('当前任务已结束或无法停止'),
                                'warning',
                            );
                            void store.refreshTraces().catch(() => {});
                        });
                    } else if (this._state.taskId) {
                        this.handleCancelTask(this._state.taskId);
                    }
                },
            });
        }

        if (activeTasks.length === 1) {
            const task = activeTasks[0];
            items.push({
                id: 'cancel_task',
                label: t('取消后台任务：{label}', { label: task.label || t('后台任务') }),
                iconPaths: ['M18 6 6 18', 'm6 6 12 12'],
                danger: true,
                onSelect: () => this.handleCancelTask(task.taskId),
            });
        } else if (activeTasks.length > 1) {
            items.push({
                id: 'cancel_all_tasks',
                label: t('取消全部后台任务 ({count})', { count: activeTasks.length }),
                iconPaths: ['M18 6 6 18', 'm6 6 12 12'],
                danger: true,
                onSelect: () => {
                    for (const task of activeTasks) {
                        this.handleCancelTask(task.taskId);
                    }
                },
            });
        }

        if (this._state.status === 'error' && this.canRetryFailed()) {
            items.push({
                id: 'retry_failed_tasks',
                label:
                    (this._state.failedTasks?.length ?? 0) > 1
                        ? t('重试全部出错任务 ({count})', {
                            count: this._state.failedTasks!.length,
                        })
                        : t('重试出错任务'),
                iconPaths: [
                    'M23 4v6h-6',
                    'M1 20v-6h6',
                    'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15',
                ],
                onSelect: () => {
                    void this.handleRetryFailed();
                },
            });
        }

        const isRecoverableTrace = Boolean(
            mainTrace
            && (mainTrace.status === 'error'
                || mainTrace.status === 'interrupted'
                || mainTrace.status === 'aborted'),
        );
        const isRecoverableCapsule =
            this._state.status === 'interrupted'
            || (this._state.status === 'error' && mainTrace?.status === 'error');

        if (isRecoverableTrace || isRecoverableCapsule) {
            items.push({
                id: 'continue_turn',
                label: t('从断点继续'),
                iconPaths: ['M6 3 20 12 6 21 6 3'],
                disabled: this._state.status === 'interrupted' && this._state.canResume === false && !isRecoverableTrace,
                onSelect: () => {
                    if (mainTrace && store?.services.continueTrace) {
                        void store.services.continueTrace(mainTrace).then(() => {
                            void store.refreshTraces().catch(() => {});
                        });
                    } else {
                        void this.handleResume();
                    }
                },
            });

            if (mainTrace && store?.services.continueTrace) {
                const canRollback = Boolean(
                    mainTrace.hasRollbackableRound || mainTrace.toolSteps.length > 0,
                );
                items.push({
                    id: 'rollback_retry',
                    label: t('回退并重试'),
                    iconPaths: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
                    disabled: !canRollback,
                    onSelect: () => {
                        void store.services
                            .continueTrace?.(mainTrace, { rollbackLastToolRound: true })
                            .then(() => {
                                void store.refreshTraces().catch(() => {});
                            });
                    },
                });
            }

            if (mainTrace && store?.services.retryTrace) {
                items.push({
                    id: 'retry_turn',
                    label: t('从头重试'),
                    iconPaths: [
                        'M23 4v6h-6',
                        'M1 20v-6h6',
                        'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15',
                    ],
                    danger: true,
                    onSelect: () => {
                        void store.services.retryTrace?.(mainTrace).then(() => {
                            void store.refreshTraces().catch(() => {});
                        });
                    },
                });
            }
        }

        if (store) {
            items.push({
                id: 'rerun_after_turn',
                label: t('重新运行本楼层后置触发'),
                iconPaths: [
                    'M23 4v6h-6',
                    'M1 20v-6h6',
                    'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15',
                ],
                separatorBefore: items.length > 0,
                onSelect: () => {
                    void store.rerunAfterTurn(target).catch((err) => {
                        store.pushToast(
                            t('重新运行后置触发失败：{error}', {
                                error: err instanceof Error ? err.message : String(err),
                            }),
                            'error',
                        );
                    });
                },
            });
        }

        items.push(
            {
                id: 'open_logs',
                label: t('查看本楼层运行日志'),
                iconPaths: ['M4 17 10 11 4 5', 'M12 19h8'],
                separatorBefore: items.length > 0,
                onSelect: () => this.handleOpenConsole('logs', target),
            },
            {
                id: 'open_files',
                label: t('查看本楼层文件与变量'),
                iconPaths: [
                    'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z',
                ],
                onSelect: () => this.handleOpenConsole('files', target),
            },
            {
                id: 'open_output_diff',
                label: t('查看正文改动对比 (/output.md)'),
                iconPaths: [
                    'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z',
                    'M14 2v6h6',
                    'M8 13h8',
                    'M8 17h5',
                ],
                onSelect: () =>
                    this.handleOpenConsole('files', {
                        ...target,
                        filePath: '/output.md',
                        viewMode: 'diff',
                    }),
            },
            {
                id: 'open_assistant',
                label: t('打开助手工作台'),
                iconPaths: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
                onSelect: () => this.handleOpenConsole('assistant', target),
            },
        );

        menu.setAttribute('data-theme', this.resolveTheme());
        menu.setAttribute('aria-label', t('楼层状态胶囊快捷菜单'));
        menu.replaceChildren();

        const header = document.createElement('div');
        header.className = 'cap-ctx-header';
        header.textContent = t('#{messageId}#{swipeId} · 楼层快捷操作', {
            messageId: msgId,
            swipeId: swId,
        });
        menu.appendChild(header);

        for (const item of items) {
            if (item.separatorBefore) {
                const sep = document.createElement('div');
                sep.className = 'cap-ctx-sep';
                sep.setAttribute('role', 'separator');
                menu.appendChild(sep);
            }
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = item.danger ? 'cap-ctx-item cap-ctx-item-danger' : 'cap-ctx-item';
            btn.setAttribute('role', 'menuitem');
            btn.setAttribute('data-cap-ctx-item', item.id);
            if (item.disabled) {
                btn.disabled = true;
            }
            const iconWrap = document.createElement('span');
            iconWrap.className = 'cap-ctx-item-icon';
            iconWrap.setAttribute('aria-hidden', 'true');
            iconWrap.appendChild(createStrokeIcon(14, 1.9, item.iconPaths));

            const labelEl = document.createElement('span');
            labelEl.textContent = item.label;
            btn.append(iconWrap, labelEl);

            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                if (item.disabled) {
                    return;
                }
                this.closeContextMenu();
                item.onSelect();
            });
            menu.appendChild(btn);
        }

        shell.setAttribute('data-context-open', 'true');
        menu.hidden = false;
        this._ctxMenuOpen = true;

        // Probe fixed-position containing-block origin and clamp inside visualViewport.
        menu.style.position = 'fixed';
        menu.style.top = '0px';
        menu.style.left = '0px';
        const probe = menu.getBoundingClientRect();
        const viewportW = Math.min(
            window.innerWidth,
            window.visualViewport?.width ?? window.innerWidth,
        );
        const viewportH = Math.min(
            window.innerHeight,
            window.visualViewport?.height ?? window.innerHeight,
        );
        const margin = 8;
        const effW = Math.min(probe.width, Math.max(0, viewportW - margin * 2));
        const effH = Math.min(probe.height, Math.max(0, viewportH - margin * 2));

        let prefX = clientX;
        if (prefX + effW > viewportW - margin) {
            const flippedX = clientX - effW;
            prefX = flippedX >= margin ? flippedX : viewportW - effW - margin;
        }
        const clampedX = Math.min(Math.max(prefX, margin), Math.max(margin, viewportW - effW - margin));

        let prefY = clientY;
        if (prefY + effH > viewportH - margin) {
            const flippedY = clientY - effH;
            prefY = flippedY >= margin ? flippedY : viewportH - effH - margin;
        }
        const clampedY = Math.min(Math.max(prefY, margin), Math.max(margin, viewportH - effH - margin));

        menu.style.top = `${Math.round(clampedY - probe.top)}px`;
        menu.style.left = `${Math.round(clampedX - probe.left)}px`;

        const firstBtn = menu.querySelector<HTMLButtonElement>('button.cap-ctx-item:not(:disabled)');
        try {
            firstBtn?.focus({ preventScroll: true });
        } catch {
            // Ignore focus failures.
        }

        const isInsideCtxMenu = (event: Event) => {
            if (typeof event.composedPath === 'function') {
                const path = event.composedPath();
                if (path.length > 0) {
                    return path.includes(menu);
                }
            }
            return event.target instanceof Node ? menu.contains(event.target) : false;
        };

        const closeIfOutside = (event: Event) => {
            if (!isInsideCtxMenu(event)) {
                this.closeContextMenu();
            }
        };

        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                this.closeContextMenu();
                return;
            }
            if (
                event.key === 'ArrowDown'
                || event.key === 'ArrowUp'
                || event.key === 'Home'
                || event.key === 'End'
            ) {
                const btns = Array.from(
                    menu.querySelectorAll<HTMLButtonElement>('button.cap-ctx-item:not(:disabled)'),
                );
                if (btns.length === 0) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                const activeEl = this._shadow?.activeElement ?? document.activeElement;
                const curIdx = btns.findIndex((b) => b === activeEl);
                let nextIdx = 0;
                if (event.key === 'End') {
                    nextIdx = btns.length - 1;
                } else if (event.key === 'ArrowDown') {
                    nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % btns.length;
                } else if (event.key === 'ArrowUp') {
                    nextIdx = curIdx <= 0 ? btns.length - 1 : curIdx - 1;
                }
                btns[nextIdx]?.focus();
            }
        };

        const onResize = () => this.closeContextMenu();

        window.addEventListener('pointerdown', closeIfOutside, true);
        window.addEventListener('mousedown', closeIfOutside, true);
        window.addEventListener('click', closeIfOutside, true);
        window.addEventListener('contextmenu', closeIfOutside, true);
        window.addEventListener('scroll', closeIfOutside, true);
        window.addEventListener('resize', onResize);
        window.addEventListener('keydown', onKeyDown, true);
        this._shadow?.addEventListener('pointerdown', closeIfOutside, true);
        this._shadow?.addEventListener('click', closeIfOutside, true);
        this._shadow?.addEventListener('keydown', onKeyDown as EventListener, true);

        this._ctxCleanup = () => {
            window.removeEventListener('pointerdown', closeIfOutside, true);
            window.removeEventListener('mousedown', closeIfOutside, true);
            window.removeEventListener('click', closeIfOutside, true);
            window.removeEventListener('contextmenu', closeIfOutside, true);
            window.removeEventListener('scroll', closeIfOutside, true);
            window.removeEventListener('resize', onResize);
            window.removeEventListener('keydown', onKeyDown, true);
            this._shadow?.removeEventListener('pointerdown', closeIfOutside, true);
            this._shadow?.removeEventListener('click', closeIfOutside, true);
            this._shadow?.removeEventListener('keydown', onKeyDown as EventListener, true);
        };
    }

    private handleOpenConsole(tab: ConsoleTabId, deepLink: DeepLinkState): void {
        if (this._state.onOpenConsole) {
            this._state.onOpenConsole(tab, deepLink);
        } else {
            this.resolveStore()?.openConsole(tab, deepLink);
        }

        if (typeof CustomEvent !== 'undefined') {
            this.dispatchEvent(
                new CustomEvent('agentic-capsule-open', {
                    bubbles: true,
                    composed: true,
                    detail: { tab, ...deepLink },
                }),
            );
        }
    }

    private handleCancelTask(taskId: string): void {
        if (this._state.onCancelTask) {
            void this._state.onCancelTask(taskId);
        } else {
            const store = this.resolveStore();
            if (store) {
                void store.cancelBackgroundTask(taskId);
            }
        }

        // Optimistically update local task list so standalone capsules reflect cancellation immediately.
        const hasExplicitTask = this._state.backgroundTasks.some((t) => t.taskId === taskId);
        if (hasExplicitTask) {
            const nextTasks = this._state.backgroundTasks.map((t) =>
                t.taskId === taskId
                    ? { ...t, state: 'aborted' as const, endedAt: Date.now() }
                    : t,
            );
            const stillRunning = nextTasks.some(
                (t) => t.state === 'running' || t.state === 'queued',
            );
            this._state.backgroundTasks = nextTasks;
            if (!stillRunning && this._state.status === 'background-running') {
                const hasCompleted = nextTasks.some((t) => t.state === 'completed');
                this._state.status = hasCompleted ? 'done' : 'idle';
            }
        } else if (this._state.status === 'background-running') {
            this._state.status = 'idle';
        }

        if (typeof CustomEvent !== 'undefined') {
            this.dispatchEvent(
                new CustomEvent('agentic-capsule-cancel-task', {
                    bubbles: true,
                    composed: true,
                    detail: {
                        taskId,
                        messageId: this._state.messageId,
                        swipeId: this._state.swipeId,
                    },
                }),
            );
        }

        this.render();
        this.syncTicker();
    }

    private canBypassWaiting(): boolean {
        return Boolean(
            this._state.onBypassWaiting || this.resolveStore()?.services.bypassTurnBarriers,
        );
    }

    private async handleBypassWaiting(): Promise<void> {
        if (this._bypassPending || this._state.status !== 'waiting' || !this.canBypassWaiting()) {
            return;
        }
        this._bypassPending = true;
        if (this._bypassBtnEl) {
            this._bypassBtnEl.disabled = true;
        }
        try {
            if (typeof CustomEvent !== 'undefined') {
                this.dispatchEvent(
                    new CustomEvent('agentic-capsule-bypass-waiting', {
                        bubbles: true,
                        composed: true,
                        detail: {
                            messageId: this._state.messageId,
                            swipeId: this._state.swipeId,
                            waitingTasks: [...(this._state.waitingTasks ?? [])],
                        },
                    }),
                );
            }
            const result = this._state.onBypassWaiting
                ? this._state.onBypassWaiting()
                : this.resolveStore()?.bypassTurnBarriers();
            if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
                await result;
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            this.resolveStore()?.pushToast(t('跳过等待失败：{error}', { error: msg }), 'error');
        } finally {
            this._bypassPending = false;
            if (this._bypassBtnEl) {
                this._bypassBtnEl.disabled = false;
            }
            this.render();
        }
    }

    private canRetryFailed(): boolean {
        if (this._state.onRetryFailed) {
            return true;
        }
        const store = this.resolveStore();
        if (!store) {
            return false;
        }
        const failed = this._state.failedTasks ?? [];
        if (failed.length === 0) {
            return Boolean(store.services.rerunAfterTurn);
        }
        return failed.some((item) => {
            if (item.phase === 'after_turn') {
                return Boolean(store.services.rerunAfterTurn || store.services.retryTrace);
            }
            return Boolean(store.services.retryTrace);
        });
    }

    private async handleRetryFailed(): Promise<void> {
        if (this._retryPending || this._state.status !== 'error' || !this.canRetryFailed()) {
            return;
        }

        const target: MessageTarget = {
            messageId: this._state.messageId,
            swipeId: this._state.swipeId,
        };

        this._retryPending = true;
        if (this._retryBtnEl) {
            this._retryBtnEl.disabled = true;
        }

        try {
            if (typeof CustomEvent !== 'undefined') {
                this.dispatchEvent(
                    new CustomEvent('agentic-capsule-retry', {
                        bubbles: true,
                        composed: true,
                        detail: {
                            messageId: target.messageId,
                            swipeId: target.swipeId,
                            failedTasks: [...(this._state.failedTasks ?? [])],
                        },
                    }),
                );
            }

            if (this._state.onRetryFailed) {
                await this._state.onRetryFailed();
                return;
            }

            const store = this.resolveStore();
            if (!store) {
                return;
            }

            const derived = deriveCapsuleTraceState(store.getSnapshot().traces, target);
            const erroredTraces = derived.unresolvedErrorTraces;
            const afterTurnTriggerIds = new Set<string>();
            const otherTracesToRetry: AgentRunTrace[] = [];

            for (const tr of erroredTraces) {
                if (tr.phase === 'after_turn' && tr.triggerId) {
                    for (const id of tr.triggerId.split(',').map((s) => s.trim()).filter(Boolean)) {
                        afterTurnTriggerIds.add(id);
                    }
                } else if (tr.phase === 'after_turn' && !store.services.retryTrace) {
                    // Fallback: rerun all after_turn triggers on target.
                } else {
                    otherTracesToRetry.push(tr);
                }
            }

            if (afterTurnTriggerIds.size > 0) {
                await store.rerunAfterTurn(target, {
                    triggerIds: Array.from(afterTurnTriggerIds),
                    force: true,
                });
            }

            for (const tr of otherTracesToRetry) {
                if (store.services.retryTrace) {
                    await store.services.retryTrace(tr);
                }
            }

            if (afterTurnTriggerIds.size === 0 && otherTracesToRetry.length === 0) {
                await store.rerunAfterTurn(target, { force: true });
            }

            await store.refreshTraces().catch(() => {});
            this.refreshFromStore();
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            this.resolveStore()?.pushToast(t('重试任务失败：{error}', { error: msg }), 'error');
        } finally {
            this._retryPending = false;
            if (this._retryBtnEl) {
                this._retryBtnEl.disabled = false;
            }
            this.render();
        }
    }

    private async handleResume(): Promise<void> {
        if (
            this._resumePending
            || this._state.status !== 'interrupted'
            || this._state.canResume === false
        ) {
            return;
        }

        const target: MessageTarget = {
            messageId: this._state.messageId,
            swipeId: this._state.swipeId,
        };
        const reason = this._state.interruptedReason;

        this._resumePending = true;
        if (this._resumeBtnEl) {
            this._resumeBtnEl.disabled = true;
        }

        try {
            if (typeof CustomEvent !== 'undefined') {
                this.dispatchEvent(
                    new CustomEvent('agentic-capsule-resume', {
                        bubbles: true,
                        composed: true,
                        detail: {
                            messageId: target.messageId,
                            swipeId: target.swipeId,
                            reason,
                        },
                    }),
                );
            }

            if (this._state.onResume) {
                await this._state.onResume();
            } else {
                const store = this.resolveStore();
                if (store?.services.resumeTurn) {
                    await store.services.resumeTurn(target);
                } else if (store) {
                    await store.resumeTurn(target);
                }
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            this.resolveStore()?.pushToast(t('恢复生成失败：{error}', { error: msg }), 'error');
        } finally {
            this._resumePending = false;
            if (this._resumeBtnEl) {
                this._resumeBtnEl.disabled = false;
            }
            this.render();
        }
    }

    private syncTicker(): void {
        const hasActive = this.getActiveBackgroundTasks().length > 0;
        if (hasActive && this.isConnected) {
            if (!this._timerId) {
                this._timerId = setInterval(() => {
                    this.updateTimersOnly();
                }, 1000);
            }
        } else {
            this.stopTicker();
        }
    }

    private stopTicker(): void {
        if (this._timerId) {
            clearInterval(this._timerId);
            this._timerId = null;
        }
    }

    private updateTimersOnly(): void {
        if (!this._shellEl) {
            return;
        }
        const now = Date.now();
        this._shellEl.querySelectorAll<HTMLElement>('[data-started-at]').forEach((el) => {
            const startedAt = Number(el.dataset.startedAt);
            if (Number.isFinite(startedAt)) {
                el.textContent = formatElapsed(startedAt, now);
            }
        });
    }

    private render(): void {
        const status = this._state.status;
        const activeTasks = this.getActiveBackgroundTasks();
        const isRunning = activeTasks.length > 0 || RUNNING_STATUSES.has(status);
        const isActive = isRunning || status === 'interrupted' || status === 'error';

        const shouldHide =
            !isActive && (status === 'idle' || this._state.persistMode !== 'keep');
        this.hidden = shouldHide;
        if (typeof this.setAttribute === 'function') {
            this.setAttribute('data-hidden', shouldHide ? 'true' : 'false');
        }
        if (shouldHide) {
            this.closeContextMenu();
        }

        if (
            !this._shellEl
            || !this._indicatorEl
            || !this._summaryMainEl
            || !this._summaryMetaEl
            || !this._badgesEl
            || !this._resumeBtnEl
            || !this._taskAreaEl
            || !this._panelEl
            || !this._openBtnEl
        ) {
            return;
        }

        const resolvedTheme = this.resolveTheme();
        this._shellEl.setAttribute('data-theme', resolvedTheme);
        this._shellEl.setAttribute('data-status', status);
        this._shellEl.setAttribute('data-position', this._state.position);
        this._shellEl.setAttribute('data-active', isRunning ? 'true' : 'false');

        // Indicator: spinner while working, otherwise a status glyph.
        this._indicatorEl.replaceChildren();
        if (RUNNING_STATUSES.has(status)) {
            const spinner = document.createElement('span');
            spinner.className = 'cap-spinner';
            this._indicatorEl.appendChild(spinner);
        } else {
            this._indicatorEl.appendChild(createStatusIconSvg(status));
        }

        // Summary: bold headline + muted meta (single-line ellipsis on .cap-summary).
        const { main, meta } = buildSummaryParts(this._state);
        this._summaryMainEl.textContent = main;
        this._summaryMetaEl.textContent = meta;
        this._summaryMetaEl.hidden = meta.length === 0;
        const detailSuffix =
            status === 'interrupted' && this._state.errorMessage?.trim()
                ? ` (${this._state.errorMessage.trim()})`
                : '';
        this._openBtnEl.setAttribute('aria-label', t('打开 ST-Agentic 控制台查看生成日志'));
        this._openBtnEl.title = `#${this._state.messageId}#${this._state.swipeId} · ${main}${meta ? ` · ${meta}` : ''}${detailSuffix}`;

        // Dedicated one-shot bypass button when waiting on blocking tasks
        if (this._bypassBtnEl) {
            const showBypass = status === 'waiting' && this.canBypassWaiting();
            this._bypassBtnEl.hidden = !showBypass;
            this._bypassBtnEl.disabled = this._bypassPending;
            this._bypassBtnEl.setAttribute('aria-label', t('跳过等待并立即开始生成'));
            this._bypassBtnEl.title = t('跳过当前等待，不取消后台任务，立即开始主回复生成');
            if (this._bypassPillEl) {
                this._bypassPillEl.textContent = t('立即开始');
            }
        }

        // Dedicated retry action button when one or more tasks errored
        if (this._retryBtnEl) {
            const showRetry = status === 'error' && this.canRetryFailed();
            this._retryBtnEl.hidden = !showRetry;
            this._retryBtnEl.disabled = this._retryPending;
            this._retryBtnEl.setAttribute('aria-label', t('重试出错任务'));
            this._retryBtnEl.title = t('重试当前出错的任务');
            if (this._retryPillEl) {
                this._retryPillEl.textContent = t('重试');
            }
        }

        // Dedicated resume action button when interrupted
        const showResume = status === 'interrupted' && this._state.canResume !== false;
        this._resumeBtnEl.hidden = !showResume;
        this._resumeBtnEl.disabled = this._resumePending;
        this._resumeBtnEl.setAttribute('aria-label', t('继续生成回复'));
        this._resumeBtnEl.title = t('从中断点继续生成');
        if (this._resumePillEl) {
            this._resumePillEl.textContent = t('↻ 恢复');
        }
        this._panelEl.setAttribute('aria-label', t('后台任务列表'));
        this._ctxMenuEl?.setAttribute('aria-label', t('楼层状态胶囊快捷菜单'));

        // Quick badges (optional)
        this._badgesEl.replaceChildren();
        for (const badge of this._state.badges) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'cap-badge-btn';
            btn.title = badge.label;
            btn.setAttribute('aria-label', badge.label);
            const pill = document.createElement('span');
            pill.className = 'cap-badge-pill';
            if (badge.tone) {
                pill.setAttribute('data-tone', badge.tone);
            }
            const pillText = document.createElement('span');
            pillText.className = 'cap-badge-text';
            pillText.textContent = badge.label;
            pill.appendChild(pillText);
            btn.appendChild(pill);
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                this.handleOpenConsole(badge.tab ?? 'files', {
                    messageId: this._state.messageId,
                    swipeId: this._state.swipeId,
                    filePath: badge.filePath,
                    viewMode: badge.viewMode,
                });
            });
            this._badgesEl.appendChild(btn);
        }

        // Background tasks: one chip inline; 2+ collapse into a toggle with an expandable list.
        if (activeTasks.length <= 1) {
            this._tasksExpanded = false;
        }
        const focusKey = this.getFocusedKey();
        this._taskAreaEl.replaceChildren();
        this._panelEl.replaceChildren();

        if (activeTasks.length === 1) {
            this._taskAreaEl.appendChild(this.buildSingleTaskChip(activeTasks[0]));
        } else if (activeTasks.length > 1) {
            this._taskAreaEl.appendChild(this.buildTasksToggle(activeTasks));
            if (this._tasksExpanded) {
                for (const task of activeTasks) {
                    this._panelEl.appendChild(this.buildPanelItem(task));
                }
            }
        }
        this._panelEl.hidden = !(this._tasksExpanded && activeTasks.length > 1);
        this.restoreFocus(focusKey);
    }

    private getFocusedKey(): string | undefined {
        const active = this._shadow?.activeElement as HTMLElement | null | undefined;
        return active?.dataset?.focusKey;
    }

    private restoreFocus(key: string | undefined): void {
        if (!key || !this._shadow) {
            return;
        }
        const match = Array.from(
            this._shadow.querySelectorAll<HTMLElement>('[data-focus-key]'),
        ).find((el) => el.dataset.focusKey === key);
        match?.focus();
    }

    private buildTaskDot(task: BackgroundTaskStatus): HTMLSpanElement {
        const dot = document.createElement('span');
        dot.className = 'cap-task-dot';
        dot.setAttribute('data-state', task.state);
        dot.setAttribute('aria-hidden', 'true');
        return dot;
    }

    private buildTaskTimer(task: BackgroundTaskStatus): HTMLSpanElement {
        const timer = document.createElement('span');
        timer.className = 'cap-task-timer';
        if (task.state === 'queued') {
            timer.textContent = t('排队');
        } else {
            timer.dataset.startedAt = String(task.startedAt);
            timer.textContent = formatElapsed(task.startedAt);
        }
        return timer;
    }

    private buildCancelButton(task: BackgroundTaskStatus): HTMLButtonElement {
        const label = task.label || t('后台任务');
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'cap-cancel-btn';
        cancelBtn.setAttribute('data-task-id', task.taskId);
        cancelBtn.dataset.focusKey = `cancel:${task.taskId}`;
        cancelBtn.setAttribute('aria-label', t('取消后台任务 {label}', { label }));
        cancelBtn.title = t('仅中止该后台任务');

        const cancelPill = document.createElement('span');
        cancelPill.className = 'cap-cancel-pill';
        cancelPill.setAttribute('aria-hidden', 'true');
        cancelPill.appendChild(createStrokeIcon(11, 2.6, ['M18 6 6 18', 'm6 6 12 12']));

        cancelBtn.appendChild(cancelPill);
        cancelBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            this.handleCancelTask(task.taskId);
        });
        return cancelBtn;
    }

    private buildSingleTaskChip(task: BackgroundTaskStatus): HTMLDivElement {
        const label = task.label || t('后台任务');
        const group = document.createElement('div');
        group.className = 'cap-task-group';
        group.title = task.currentStep ? `${label}: ${task.currentStep}` : label;

        const text = document.createElement('span');
        text.className = 'cap-task-text';
        text.textContent = label;

        group.append(
            this.buildTaskDot(task),
            text,
            this.buildTaskTimer(task),
            this.buildCancelButton(task),
        );
        return group;
    }

    private buildTasksToggle(tasks: BackgroundTaskStatus[]): HTMLButtonElement {
        const expanded = this._tasksExpanded;
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'cap-tasks-toggle';
        toggle.dataset.focusKey = 'toggle';
        toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        toggle.setAttribute('aria-controls', TASK_PANEL_ID);
        toggle.setAttribute(
            'aria-label',
            expanded
                ? t('{count} 个后台任务运行中，收起列表', { count: tasks.length })
                : t('{count} 个后台任务运行中，展开列表', { count: tasks.length }),
        );
        toggle.title = tasks.map((task) => task.label || t('后台任务')).join('\n');

        const chip = document.createElement('span');
        chip.className = 'cap-task-group';

        const running = tasks.filter((task) => task.state === 'running');
        const lead = running[0] ?? tasks[0];

        const text = document.createElement('span');
        text.className = 'cap-task-text';
        text.textContent = t('{count} 个后台任务', { count: tasks.length });

        const timerSource =
            running.length > 0
                ? running.reduce((a, b) => (b.startedAt < a.startedAt ? b : a))
                : lead;

        const chevron = createStrokeIcon(12, 2.4, ['m6 9 6 6 6-6']);
        chevron.classList.add('cap-chevron');

        chip.append(this.buildTaskDot(lead), text, this.buildTaskTimer(timerSource), chevron);
        toggle.appendChild(chip);
        toggle.addEventListener('click', (event) => {
            event.stopPropagation();
            this._tasksExpanded = !this._tasksExpanded;
            this.render();
        });
        return toggle;
    }

    private buildPanelItem(task: BackgroundTaskStatus): HTMLDivElement {
        const label = task.label || t('后台任务');
        const item = document.createElement('div');
        item.className = 'cap-panel-item';
        item.setAttribute('role', 'listitem');
        item.setAttribute('data-state', task.state);
        item.title = task.currentStep ? `${label}: ${task.currentStep}` : label;

        const labelEl = document.createElement('span');
        labelEl.className = 'cap-panel-label';
        labelEl.textContent = label;

        const stepEl = document.createElement('span');
        stepEl.className = 'cap-panel-step';
        stepEl.textContent = task.currentStep ?? '';

        item.append(
            this.buildTaskDot(task),
            labelEl,
            stepEl,
            this.buildTaskTimer(task),
            this.buildCancelButton(task),
        );
        return item;
    }
}

/** Register the `<agentic-capsule>` autonomous custom element idempotently. */
export function registerAgenticCapsuleElement(tagName = 'agentic-capsule'): void {
    if (typeof customElements === 'undefined' || typeof HTMLElement === 'undefined') {
        return;
    }
    if (!customElements.get(tagName)) {
        customElements.define(tagName, AgenticCapsuleElement);
    }
}

/**
 * Mount or reposition an `<agentic-capsule>` inside a SillyTavern `.mes_block`
 * strictly OUTSIDE `.mes_text` (above or below depending on `position`).
 * Accepts either the outer `.mes` message element or `.mes_block` itself.
 */
export function placeAgenticCapsule(
    mesOrBlock: HTMLElement,
    capsule: HTMLElement,
    position: CapsulePosition = 'bottom',
): void {
    if (
        typeof capsule.getAttribute !== 'function'
        || capsule.getAttribute('position') !== position
    ) {
        capsule.setAttribute('position', position);
    }

    const mesBlock = mesOrBlock.classList?.contains('mes_block')
        ? mesOrBlock
        : mesOrBlock.querySelector<HTMLElement>('.mes_block');
    const targetContainer = mesBlock ?? mesOrBlock;

    const directMesText =
        (Array.from(targetContainer.children ?? []).find((child) =>
            child.classList?.contains('mes_text'),
        ) as HTMLElement | undefined) ?? null;
    const mesText = directMesText ?? targetContainer.querySelector<HTMLElement>('.mes_text');
    const anchorParent = mesText?.parentElement ?? targetContainer;

    if (mesText && mesText.parentElement === anchorParent) {
        if (position === 'top') {
            if (capsule.parentElement !== anchorParent || capsule.nextSibling !== mesText) {
                anchorParent.insertBefore(capsule, mesText);
            }
        } else if (capsule.parentElement !== anchorParent || mesText.nextSibling !== capsule) {
            if (mesText.nextSibling) {
                anchorParent.insertBefore(capsule, mesText.nextSibling);
            } else {
                anchorParent.appendChild(capsule);
            }
        }
        return;
    }

    if (position === 'top') {
        if (capsule.parentElement !== targetContainer || targetContainer.firstChild !== capsule) {
            targetContainer.prepend(capsule);
        }
    } else if (capsule.parentElement !== targetContainer || targetContainer.lastChild !== capsule) {
        targetContainer.appendChild(capsule);
    }
}
