import {
    activateSendButtons,
    chat,
    deactivateSendButtons,
    hideSwipeButtons,
    setExternalAbortController,
    showSwipeButtons,
} from '@st/script.js';
import { eventSource, event_types } from '@st/scripts/events.js';
import { selected_group } from '@st/scripts/group-chats.js';

import { isAbortError as isCoreAbortError } from '@/core/tools';
import {
    AgentExecutionError,
    type GenerationAction,
    MaxToolRoundsError,
    type PipelineOrchestrator,
    type ResumeTurnInput,
    type RunTurnInput,
    type RunTurnResult,
    TurnInterruptedError,
} from '@/core/triggers';
import type {
    GenerationStage,
    InterruptedReason,
    MessageTarget,
    Settings,
    ToolStepLog,
    WaitingBarrierTaskInfo,
} from '@/core/types';
import { extractSubAgentDisplayLabel, isSubAgentToolName } from '@/ui/capsule';
import { t } from '@/ui/i18n';
import type { AppStore } from '@/ui/store';

import type { STHostBridge } from './st-bridge';
import {
    restorePreAbortedSwipeView,
    StreamRenderer,
    type StreamRendererDependencies,
} from './stream-renderer';

const TAKEOVER_ACTIONS = new Set<GenerationAction>([
    'normal',
    'regenerate',
    'swipe',
    'continue',
]);

const PENDING_MAIN_GEN_FLIGHT_FALLBACK_MS = 15_000;
const SWIPING_WATCHDOG_MS = 300;

export type STGenerateInterceptor = (
    chatArg: unknown[],
    contextSize: number,
    abort: (quiet?: boolean) => void,
    type?: string,
) => void | Promise<void>;

export interface ResumeTakeoverOptions {
    rollbackLastToolRound?: boolean;
    initialStepCount?: number;
}

export interface AgenticInterceptorOptions {
    bridge: STHostBridge;
    orchestrator: PipelineOrchestrator;
    getSettings: () => Settings | undefined;
    getAppStore?: () => AppStore | undefined;
    registerGlobal?: boolean;
}

export interface AgenticInterceptorHandle {
    interceptor: STGenerateInterceptor;
    isTakeoverActive(): boolean;
    abortActiveTakeover(reason?: string): boolean;
    resumeTakeoverTurn(target: MessageTarget, options?: ResumeTakeoverOptions): Promise<void>;
    retryTakeoverTurn(target: MessageTarget): Promise<void>;
    dispose(): void;
}

interface ActiveTakeoverSession {
    controller: AbortController;
    action: GenerationAction;
    targetMessageId?: number;
    renderer?: StreamRenderer;
    releaseGuard: () => void;
    released?: boolean;
    userStopped?: boolean;
}

function normalizeTakeoverAction(rawType?: string): GenerationAction | null {
    const normalized = (rawType ?? '').trim().toLowerCase();
    if (!normalized) {
        return 'normal';
    }
    if (TAKEOVER_ACTIONS.has(normalized as GenerationAction)) {
        return normalized as GenerationAction;
    }
    return null;
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
    if (signal.aborted) {
        return true;
    }
    if (error instanceof DOMException && error.name === 'AbortError') {
        return true;
    }
    return error instanceof Error && error.name === 'AbortError';
}

function resolveStepRound(step: ToolStepLog): number | undefined {
    return typeof step.roundIndex === 'number'
        && Number.isFinite(step.roundIndex)
        && step.roundIndex >= 0
        ? Math.floor(step.roundIndex) + 1
        : undefined;
}

function resolveToolStepDetailLabel(step: ToolStepLog): string | undefined {
    if (!isSubAgentToolName(step.toolName)) {
        return undefined;
    }
    let argsObj: Record<string, unknown> | null = null;
    if (step.args && typeof step.args === 'object' && !Array.isArray(step.args)) {
        argsObj = step.args as Record<string, unknown>;
    } else if (typeof step.args === 'string' && step.args.trim().startsWith('{')) {
        try {
            const parsed: unknown = JSON.parse(step.args);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                argsObj = parsed as Record<string, unknown>;
            }
        } catch {
            // Ignore malformed JSON while extracting display label.
        }
    }
    if (argsObj) {
        for (const key of ['agentName', 'label', 'name', 'agentId', 'agentProfileId', 'agent'] as const) {
            const val = argsObj[key];
            if (typeof val === 'string' && val.trim()) {
                return val.trim();
            }
        }
    }
    if (/^delegate_agent_/i.test(step.toolName.trim())) {
        const stripped = extractSubAgentDisplayLabel(step.toolName);
        if (stripped && stripped !== step.toolName.trim()) {
            return stripped;
        }
    }
    return undefined;
}

function resolveCacheHitRate(usage?: {
    inputTokens: number;
    cachedTokens: number;
    cacheHitRate?: number;
}): number | undefined {
    if (!usage) {
        return undefined;
    }
    if (typeof usage.cacheHitRate === 'number' && Number.isFinite(usage.cacheHitRate)) {
        return usage.cacheHitRate;
    }
    if (usage.inputTokens > 0) {
        return usage.cachedTokens / usage.inputTokens;
    }
    return undefined;
}

function readSendTextareaValue(): string {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
        return '';
    }
    const textarea = document.querySelector('#send_textarea') as { value?: unknown } | null;
    return typeof textarea?.value === 'string' ? textarea.value : '';
}

function eventTargetMatchesId(target: EventTarget | null, id: string): boolean {
    if (!target || typeof target !== 'object') {
        return false;
    }
    const candidate = target as {
        id?: unknown;
        closest?: (selector: string) => unknown;
    };
    if (candidate.id === id) {
        return true;
    }
    if (typeof candidate.closest === 'function') {
        return Boolean(candidate.closest(`#${id}`));
    }
    return false;
}

function eventTargetMatchesStopButton(target: EventTarget | null): boolean {
    if (!target || typeof target !== 'object') {
        return false;
    }
    const candidate = target as {
        id?: unknown;
        classList?: { contains?: (cls: string) => boolean };
        closest?: (selector: string) => unknown;
    };
    if (candidate.id === 'mes_stop' || candidate.classList?.contains?.('mes_stop')) {
        return true;
    }
    if (typeof candidate.closest === 'function') {
        return Boolean(candidate.closest('.mes_stop, #mes_stop'));
    }
    return false;
}

function clampChatSwipeBounds(messageId?: number): void {
    if (!Array.isArray(chat) || chat.length === 0) {
        return;
    }
    const idx =
        typeof messageId === 'number'
        && Number.isInteger(messageId)
        && messageId >= 0
        && messageId < chat.length
            ? messageId
            : chat.length - 1;
    const msg = chat[idx] as Record<string, unknown> | undefined;
    if (!msg || msg.is_user || msg.is_system) {
        return;
    }
    if (!Array.isArray(msg.swipes) || msg.swipes.length === 0) {
        msg.swipes = [typeof msg.mes === 'string' ? msg.mes : ''];
    }
    const swipes = msg.swipes as unknown[];
    if (!Array.isArray(msg.swipe_info)) {
        msg.swipe_info = swipes.map(() => ({}));
    } else {
        const swipeInfo = msg.swipe_info as unknown[];
        while (swipeInfo.length < swipes.length) {
            swipeInfo.push({});
        }
    }
    const rawSwipeId =
        typeof msg.swipe_id === 'number' && Number.isFinite(msg.swipe_id)
            ? Math.trunc(msg.swipe_id)
            : 0;
    const clamped = Math.max(0, Math.min(rawSwipeId, swipes.length - 1));
    msg.swipe_id = clamped;
    if (typeof swipes[clamped] === 'string' && typeof msg.mes !== 'string') {
        msg.mes = swipes[clamped];
    }
}

function clearStaleSendButtonDisplayNone(): void {
    if (typeof document === 'undefined') {
        return;
    }
    const selectors = ['#send_but', '#mes_continue', '#mes_impersonate'];
    if (typeof document.querySelectorAll === 'function') {
        const nodes = document.querySelectorAll(selectors.join(', '));
        for (const el of Array.from(nodes)) {
            (el as { classList?: { remove?: (cls: string) => void } })?.classList?.remove?.(
                'displayNone',
            );
        }
        return;
    }
    if (typeof document.querySelector === 'function') {
        for (const sel of selectors) {
            const el = document.querySelector(sel) as
                | { classList?: { remove?: (cls: string) => void } }
                | null;
            el?.classList?.remove?.('displayNone');
        }
    }
}

function isLastChatMessageAssistant(): boolean {
    if (!Array.isArray(chat) || chat.length === 0) {
        return false;
    }
    const last = chat[chat.length - 1] as { is_user?: unknown; is_system?: unknown } | undefined;
    return Boolean(last && !last.is_user && !last.is_system);
}

function isLastChatMessageUser(): boolean {
    if (!Array.isArray(chat) || chat.length === 0) {
        return false;
    }
    const last = chat[chat.length - 1] as { is_user?: unknown } | undefined;
    return last?.is_user === true;
}

function resolveTurnUserInput(
    action: GenerationAction,
    messageId: number,
    fallbackUserName: string,
): { userInput: string | undefined; userName: string } {
    if (action === 'continue' || !Array.isArray(chat) || chat.length === 0) {
        return { userInput: undefined, userName: fallbackUserName };
    }
    const startIdx = Math.min(chat.length - 1, messageId - 1);
    for (let i = startIdx; i >= 0; i -= 1) {
        const candidate = chat[i] as
            | { is_user?: unknown; is_system?: unknown; mes?: unknown; name?: unknown }
            | undefined;
        if (!candidate || candidate.is_system) {
            continue;
        }
        if (candidate.is_user && typeof candidate.mes === 'string') {
            return {
                userInput: candidate.mes,
                userName: typeof candidate.name === 'string' ? candidate.name : fallbackUserName,
            };
        }
        return { userInput: undefined, userName: fallbackUserName };
    }
    return { userInput: undefined, userName: fallbackUserName };
}

function isTargetBindableOrRecreateable(target: MessageTarget): boolean {
    if (
        !Array.isArray(chat)
        || !Number.isInteger(target.messageId)
        || target.messageId < 0
        || target.messageId > chat.length
        || !Number.isInteger(target.swipeId)
        || target.swipeId < 0
    ) {
        return false;
    }
    if (target.messageId < chat.length && !chat[target.messageId]) {
        return false;
    }
    return true;
}

function createGenerationUiGuard(): () => void {
    if (typeof document === 'undefined' || !document.body) {
        return () => {};
    }

    let active = true;
    // Scoped CSS on body[data-agentic-takeover="true"] prevents 0ms button flicker while ST unwinds unblockGeneration().
    document.body.dataset.agenticTakeover = 'true';
    document.body.dataset.generating = 'true';

    return () => {
        if (!active) {
            return;
        }
        active = false;
        delete document.body.dataset.agenticTakeover;
    };
}

/**
 * Create and register `globalThis.Agentic_interceptor` alongside the `GENERATION_STOPPED` (`#mes_stop`)
 * handler for `takeover` single-chat generation.
 */
export function createAgenticInterceptor(
    options: AgenticInterceptorOptions,
): AgenticInterceptorHandle {
    const { bridge, orchestrator, getSettings, getAppStore, registerGlobal = true } = options;

    let activeSession: ActiveTakeoverSession | null = null;
    let pendingEmptySendTrigger = false;
    let pendingMainGenFlight = false;
    let pendingMainGenFlightTimer: ReturnType<typeof setTimeout> | null = null;
    let preInterceptorAborted = false;
    let swipingWatchdogTimer: ReturnType<typeof setTimeout> | null = null;

    const isTakeoverSingleChat = (): boolean => {
        const settings = getSettings();
        return Boolean(settings && settings.runMode === 'takeover' && !selected_group);
    };

    const clearSwipingWatchdog = (): void => {
        if (swipingWatchdogTimer !== null) {
            clearTimeout(swipingWatchdogTimer);
            swipingWatchdogTimer = null;
        }
    };

    const scheduleSwipingWatchdog = (): void => {
        clearSwipingWatchdog();
        swipingWatchdogTimer = setTimeout(() => {
            swipingWatchdogTimer = null;
            if (activeSession !== null || pendingMainGenFlight) {
                return;
            }
            if (typeof document !== 'undefined' && document.body?.dataset) {
                if (document.body.dataset.swiping) {
                    delete document.body.dataset.swiping;
                    if (typeof showSwipeButtons === 'function') {
                        showSwipeButtons();
                    }
                    if (isTakeoverSingleChat()) {
                        clearStaleSendButtonDisplayNone();
                    }
                }
                if (document.body.dataset.generating) {
                    delete document.body.dataset.generating;
                }
                if (document.body.dataset.agenticTakeover) {
                    delete document.body.dataset.agenticTakeover;
                }
            }
        }, SWIPING_WATCHDOG_MS);
        (swipingWatchdogTimer as { unref?: () => void }).unref?.();
    };

    const restoreHostGenerationUi = (restoreOptions?: {
        isSwipeAbort?: boolean;
        messageId?: number;
    }): void => {
        if (restoreOptions?.isSwipeAbort) {
            clampChatSwipeBounds(restoreOptions.messageId);
        }
        if (typeof document !== 'undefined' && document.body?.dataset) {
            delete document.body.dataset.agenticTakeover;
            delete document.body.dataset.generating;
        }
        if (typeof setExternalAbortController === 'function') {
            setExternalAbortController(undefined);
        }
        if (typeof activateSendButtons === 'function') {
            activateSendButtons();
        }
        if (typeof showSwipeButtons === 'function') {
            showSwipeButtons();
        }
        if (isTakeoverSingleChat()) {
            clearStaleSendButtonDisplayNone();
        }
        if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
            const mesStop = document.querySelector('#mes_stop') as
                | { style?: { display?: string } }
                | null;
            if (mesStop?.style && mesStop.style.display && mesStop.style.display !== 'none') {
                mesStop.style.display = 'none';
            }
        }
        scheduleSwipingWatchdog();
    };

    const clearPendingMainGenFlight = (): void => {
        pendingMainGenFlight = false;
        if (pendingMainGenFlightTimer !== null) {
            clearTimeout(pendingMainGenFlightTimer);
            pendingMainGenFlightTimer = null;
        }
    };

    const markPendingMainGenFlight = (): void => {
        clearPendingMainGenFlight();
        pendingMainGenFlight = true;
        pendingMainGenFlightTimer = setTimeout(() => {
            pendingMainGenFlight = false;
            pendingMainGenFlightTimer = null;
        }, PENDING_MAIN_GEN_FLIGHT_FALLBACK_MS);
        (pendingMainGenFlightTimer as { unref?: () => void }).unref?.();
    };

    const clearEmptySendTrigger = (): void => {
        pendingEmptySendTrigger = false;
    };

    const markEmptySendTrigger = (): void => {
        pendingEmptySendTrigger = true;
    };

    const consumeEmptySendTrigger = (): boolean => {
        const triggered = pendingEmptySendTrigger;
        clearEmptySendTrigger();
        return triggered;
    };

    const isSendReentryBlocked = (): boolean =>
        activeSession !== null || (isTakeoverSingleChat() && pendingMainGenFlight);

    const blockReentryEvent = (event: Event, notifyToast: boolean): void => {
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
        event.stopPropagation?.();
        if (notifyToast) {
            getAppStore?.()?.pushToast(
                '当前正在生成回复，请等待完成或点击停止后再发送。',
                'warning',
            );
        }
    };

    const lockHostGenerationUi = (session: ActiveTakeoverSession): void => {
        clearSwipingWatchdog();
        if (typeof document !== 'undefined' && document.body?.dataset) {
            document.body.dataset.agenticTakeover = 'true';
            document.body.dataset.generating = 'true';
        }
        if (typeof setExternalAbortController === 'function') {
            setExternalAbortController(session.controller);
        }
        if (typeof deactivateSendButtons === 'function') {
            deactivateSendButtons();
        }
        if (typeof hideSwipeButtons === 'function') {
            hideSwipeButtons();
        }
    };

    const handleUserStopSignal = (
        reason = 'Stopped by user',
        options?: { recoverStuckUi?: boolean },
    ): boolean => {
        const current = activeSession;
        if (current) {
            const alreadyStopped = Boolean(current.userStopped);
            current.userStopped = true;
            current.renderer?.cancelPendingFlush();
            if (!current.controller.signal.aborted) {
                current.controller.abort(reason);
            }
            if (!alreadyStopped) {
                // Optimistically restore host UI in the same tick without waiting for async unwind.
                restoreHostGenerationUi();
            }
            return true;
        }

        if (pendingMainGenFlight) {
            preInterceptorAborted = true;
            clearEmptySendTrigger();
            restoreHostGenerationUi();
            return true;
        }

        if (
            options?.recoverStuckUi
            && typeof document !== 'undefined'
            && (
                document.body?.dataset?.agenticTakeover === 'true'
                || document.body?.dataset?.swiping === 'true'
            )
        ) {
            restoreHostGenerationUi();
            return true;
        }

        return false;
    };

    const onDocumentPointerOrClickCapture = (event: Event): void => {
        const target = event.target;
        if (event.type === 'click' && eventTargetMatchesStopButton(target)) {
            handleUserStopSignal('Stopped by user', { recoverStuckUi: true });
            return;
        }
        if (
            eventTargetMatchesId(target, 'option_continue')
            || eventTargetMatchesId(target, 'mes_continue')
            || eventTargetMatchesId(target, 'option_regenerate')
        ) {
            clearEmptySendTrigger();
            return;
        }
        if (eventTargetMatchesId(target, 'send_but')) {
            if (isSendReentryBlocked()) {
                blockReentryEvent(event, event.type === 'click');
                return;
            }
            if (readSendTextareaValue().trim().length === 0) {
                markEmptySendTrigger();
            } else {
                clearEmptySendTrigger();
            }
        }
    };

    const onDocumentKeyDownCapture = (event: Event): void => {
        const keyEvent = event as KeyboardEvent;
        if (
            !eventTargetMatchesId(event.target, 'send_textarea')
            || keyEvent.key !== 'Enter'
            || keyEvent.shiftKey
            || keyEvent.altKey
            || keyEvent.isComposing
        ) {
            return;
        }
        if (isSendReentryBlocked()) {
            blockReentryEvent(event, true);
            return;
        }
        const targetVal = (event.target as { value?: unknown } | null)?.value;
        const currentText = typeof targetVal === 'string' ? targetVal : readSendTextareaValue();
        if (currentText.trim().length === 0) {
            markEmptySendTrigger();
        } else {
            clearEmptySendTrigger();
        }
    };

    const hasDocumentEventListeners =
        typeof document !== 'undefined' && typeof document.addEventListener === 'function';
    if (hasDocumentEventListeners) {
        document.addEventListener('pointerdown', onDocumentPointerOrClickCapture, true);
        document.addEventListener('click', onDocumentPointerOrClickCapture, true);
        document.addEventListener('keydown', onDocumentKeyDownCapture, true);
    }

    const abortActiveTakeover = (reason = 'Generation stopped'): boolean =>
        handleUserStopSignal(reason);

    const onGenerationStarted = (type: unknown, _genOptions?: unknown, dryRun?: unknown) => {
        if (dryRun === true || !isTakeoverSingleChat()) {
            return;
        }
        const rawAction = normalizeTakeoverAction(typeof type === 'string' ? type : undefined);
        if (!rawAction) {
            return;
        }
        if (rawAction === 'regenerate' || rawAction === 'swipe') {
            clearEmptySendTrigger();
        }
        if (!activeSession) {
            preInterceptorAborted = false;
        }
        // Slash commands entered in #send_textarea are intercepted by ST's processCommands() before
        // GENERATION_AFTER_COMMANDS and never enter Agentic_interceptor; wait for GENERATION_AFTER_COMMANDS
        // before latching pendingMainGenFlight for slash-prefixed inputs.
        if (
            (rawAction === 'normal' || rawAction === 'continue')
            && readSendTextareaValue().trim().startsWith('/')
        ) {
            return;
        }
        markPendingMainGenFlight();
    };

    const onGenerationAfterCommands = (
        type: unknown,
        _genOptions?: unknown,
        dryRun?: unknown,
    ) => {
        if (dryRun === true || !isTakeoverSingleChat()) {
            return;
        }
        const rawAction = normalizeTakeoverAction(typeof type === 'string' ? type : undefined);
        if (!rawAction) {
            return;
        }
        markPendingMainGenFlight();
    };

    const onGenerationEnded = () => {
        const current = activeSession;
        if (!current || current.released || current.userStopped || current.controller.signal.aborted) {
            clearPendingMainGenFlight();
            clearEmptySendTrigger();
            return;
        }
        // Background Generate('quiet') calls unblockGeneration -> activateSendButtons -> hideStopButton
        // -> GENERATION_ENDED while takeover is still running. Re-assert takeover UI lock immediately
        // and again on microtask after activateSendButtons finishes removing data-generating.
        lockHostGenerationUi(current);
        queueMicrotask(() => {
            if (
                activeSession === current
                && !current.released
                && !current.userStopped
                && !current.controller.signal.aborted
            ) {
                lockHostGenerationUi(current);
            }
        });
    };

    const onGenerationStopped = () => {
        clearEmptySendTrigger();
        handleUserStopSignal('Stopped by user', { recoverStuckUi: true });
    };

    const onChatChanged = () => {
        preInterceptorAborted = false;
        clearPendingMainGenFlight();
        clearEmptySendTrigger();
    };

    const hostEventsMap = event_types as Record<string, string | undefined>;
    const eventRegistrations: Array<[string | undefined, (...args: unknown[]) => unknown]> = [
        [hostEventsMap.GENERATION_STARTED, onGenerationStarted],
        [hostEventsMap.GENERATION_AFTER_COMMANDS, onGenerationAfterCommands],
        [hostEventsMap.GENERATION_ENDED, onGenerationEnded],
        [hostEventsMap.GENERATION_STOPPED, onGenerationStopped],
        [hostEventsMap.CHAT_CHANGED, onChatChanged],
    ];
    const maybeMakeFirst = (
        eventSource as unknown as {
            makeFirst?: (event: string, listener: (...args: unknown[]) => unknown) => void;
        }
    )?.makeFirst;
    for (const [eventName, listener] of eventRegistrations) {
        if (!eventName) {
            continue;
        }
        if (
            eventName === hostEventsMap.GENERATION_STOPPED
            && typeof maybeMakeFirst === 'function'
        ) {
            maybeMakeFirst.call(eventSource, eventName, listener);
        } else if (typeof eventSource?.on === 'function') {
            eventSource.on(eventName, listener);
        }
    }

    const createRendererDeps = (): StreamRendererDependencies => ({
        getSettings,
        getStore: () => orchestrator.store,
        getAppStore,
        substituteMacros: (text, overrides) => bridge.substituteMacros(text, overrides),
        identity: bridge.getActiveIdentity(),
    });

    const invokeBypassTurnBarriers = (): boolean => {
        if (typeof orchestrator.bypassTurnBarriers === 'function') {
            return Boolean(orchestrator.bypassTurnBarriers());
        }
        return Boolean(getAppStore?.()?.bypassTurnBarriers());
    };

    const forwardStageChanged = (
        activeRenderer: StreamRenderer,
        info: {
            stage: GenerationStage;
            stageDetail?: string;
            round?: number;
            waitingTasks?: WaitingBarrierTaskInfo[];
        },
    ): void => {
        if (info.stage === 'waiting_barrier') {
            activeRenderer.setWaitingBarriers(info.waitingTasks ?? [], () => {
                invokeBypassTurnBarriers();
            });
            return;
        }
        activeRenderer.setStage(info.stage, info.stageDetail, info.round);
    };

    const finalizeTurnSession = async (
        activeRenderer: StreamRenderer,
        result: RunTurnResult,
    ): Promise<void> => {
        const backgroundHandles = result.afterTurnTasks ?? [];
        await activeRenderer.finalize({
            finalText: result.content,
            reasoningText: result.reasoningContent,
            hasBackgroundTasks: backgroundHandles.length > 0,
            stepCount: result.mainRun.rounds,
            cacheHitRate: resolveCacheHitRate(result.mainRun.usage),
        });

        if (backgroundHandles.length > 0) {
            let remaining = backgroundHandles.length;
            let failedCount = 0;
            let lastErrorMessage = '';
            for (const handle of backgroundHandles) {
                void handle.promise
                    .catch((err) => {
                        if (isCoreAbortError(err)) {
                            return;
                        }
                        failedCount += 1;
                        lastErrorMessage = err instanceof Error ? err.message : String(err);
                    })
                    .finally(() => {
                        remaining = Math.max(0, remaining - 1);
                        activeRenderer.updateBackgroundStatus(
                            remaining,
                            failedCount > 0
                                ? { hasError: true, errorMessage: lastErrorMessage || undefined }
                                : undefined,
                        );
                    });
            }
        }
    };

    const handleTurnSessionError = async (
        error: unknown,
        controller: AbortController,
        renderer: StreamRenderer | undefined,
        failurePrefix: string,
    ): Promise<void> => {
        if (error instanceof TurnInterruptedError) {
            if (renderer) {
                await renderer.markInterrupted({
                    reason: error.reason,
                    errorMessage: error.causeError,
                    currentOutput: error.salvagedOutput,
                    stepCount: error.trace.toolSteps.length,
                    cacheHitRate: resolveCacheHitRate(error.trace.usage),
                    onResume: () => resumeTakeoverTurn(renderer.target),
                });
            }
            if (error.reason === 'error') {
                const detail = error.causeError ?? error.message;
                getAppStore?.()?.pushToast(
                    `生成因错误中断（已保存断点，可点击恢复）：${detail}`,
                    'warning',
                );
            }
            return;
        }

        const checkpointedExecError =
            (error instanceof MaxToolRoundsError || error instanceof AgentExecutionError)
            && error.checkpoint
                ? error
                : undefined;
        if (checkpointedExecError) {
            const reason: InterruptedReason = isAbortError(error, controller.signal)
                ? 'user_stop'
                : 'error';
            if (renderer) {
                const hostOut = renderer.getCommittedHostOutput();
                const currentOutput =
                    hostOut.trim().length > 0 ? hostOut : renderer.getAccumulatedText();
                await renderer.markInterrupted({
                    reason,
                    errorMessage: checkpointedExecError.message,
                    currentOutput,
                    stepCount: checkpointedExecError.trace.toolSteps.length,
                    cacheHitRate: resolveCacheHitRate(checkpointedExecError.trace.usage),
                    onResume: () => resumeTakeoverTurn(renderer.target),
                });
            }
            if (reason === 'error') {
                getAppStore?.()?.pushToast(
                    `生成因错误中断（已保存断点，可点击恢复）：${checkpointedExecError.message}`,
                    'warning',
                );
            }
            return;
        }

        const existingCp = renderer
            ? orchestrator.trajectoryStore?.getInterruptedCheckpoint?.(renderer.target)
            : undefined;
        if (renderer && existingCp) {
            const reason: InterruptedReason = isAbortError(error, controller.signal)
                ? 'user_stop'
                : 'error';
            const errorMessage = error instanceof Error ? error.message : String(error);
            const hostOut = renderer.getCommittedHostOutput();
            const currentOutput =
                hostOut.trim().length > 0 ? hostOut : renderer.getAccumulatedText();
            await renderer.markInterrupted({
                reason,
                errorMessage,
                currentOutput,
                stepCount: existingCp.priorToolSteps?.length,
                onResume: () => resumeTakeoverTurn(renderer.target),
            });
            if (reason === 'error') {
                getAppStore?.()?.pushToast(
                    `生成因错误中断（已保存断点，可点击恢复）：${errorMessage}`,
                    'warning',
                );
            }
            return;
        }

        if (renderer) {
            orchestrator.store.rollbackStagedData(renderer.target);
        }
        if (isAbortError(error, controller.signal)) {
            await renderer?.abort({ wasUserStop: true, reason: 'Stopped by user' });
        } else {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[ST-Agentic] ${failurePrefix}:`, error);
            getAppStore?.()?.pushToast(`${failurePrefix}: ${message}`, 'error');
            await renderer?.abort({ errorMessage: message });
        }
    };

    const handlePostRunAbort = async (
        activeRenderer: StreamRenderer,
        result: RunTurnResult,
    ): Promise<void> => {
        const hostOut = activeRenderer.getCommittedHostOutput();
        if (result.content.trim().length > 0 && hostOut.trim().length === 0) {
            activeRenderer.setOutputPreview(result.content);
        }
        if (result.content.trim().length === 0 && hostOut.trim().length === 0) {
            orchestrator.store.rollbackStagedData(activeRenderer.target);
        }
        await activeRenderer.abort({
            wasUserStop: true,
            reason: 'Generation stopped',
        });
        fireNonBlockingHostAbortHook(activeRenderer.target, 'Generation stopped');
    };

    const fireNonBlockingHostAbortHook = (target: MessageTarget, reason: string): void => {
        void orchestrator
            .dispatchHostEvent?.('turn_aborted', {
                target: { ...target },
                messageId: target.messageId,
                swipeId: target.swipeId,
                phase: 'main_turn',
                reason,
                error: reason,
            })
            ?.catch?.(() => {});
    };

    const resolveResumeInitialStepCount = (
        target: MessageTarget,
        opts?: ResumeTakeoverOptions,
    ): number | undefined => {
        if (
            typeof opts?.initialStepCount === 'number'
            && Number.isFinite(opts.initialStepCount)
            && opts.initialStepCount >= 0
        ) {
            return Math.floor(opts.initialStepCount);
        }
        const cp = orchestrator.trajectoryStore?.getInterruptedCheckpoint?.(target);
        if (!cp) {
            return undefined;
        }
        if (
            opts?.rollbackLastToolRound
            && Array.isArray(cp.previousRoundSnapshot?.toolStepsSnapshot)
        ) {
            return cp.previousRoundSnapshot.toolStepsSnapshot.length;
        }
        if (Array.isArray(cp.priorToolSteps)) {
            return cp.priorToolSteps.length;
        }
        return undefined;
    };

    const releaseSession = (session: ActiveTakeoverSession): void => {
        session.released = true;
        session.releaseGuard();
        if (activeSession === session) {
            activeSession = null;
        }
        const isSwipeAbort =
            session.action === 'swipe'
            && (Boolean(session.userStopped) || session.controller.signal.aborted);
        restoreHostGenerationUi({
            isSwipeAbort,
            messageId: session.renderer?.target.messageId ?? session.targetMessageId,
        });
    };

    const resumeTakeoverTurn = async (
        target: MessageTarget,
        resumeOptions?: ResumeTakeoverOptions,
    ): Promise<void> => {
        if (activeSession) {
            getAppStore?.()?.pushToast('当前已有生成任务正在运行，请等待或停止后再恢复。', 'warning');
            return;
        }
        if (!isTargetBindableOrRecreateable(target)) {
            getAppStore?.()?.pushToast('无法恢复：目标消息不存在。', 'error');
            return;
        }

        const controller = new AbortController();
        const releaseGuard = createGenerationUiGuard();
        const session: ActiveTakeoverSession = {
            controller,
            action: 'continue',
            targetMessageId: target.messageId,
            releaseGuard,
        };
        activeSession = session;
        lockHostGenerationUi(session);

        let renderer: StreamRenderer | undefined;

        try {
            const initialStepCount = resolveResumeInitialStepCount(target, resumeOptions);
            const activeRenderer = StreamRenderer.bindExisting(target, createRendererDeps(), {
                ...(initialStepCount !== undefined ? { initialStepCount } : {}),
            });
            renderer = activeRenderer;
            session.renderer = activeRenderer;

            if (controller.signal.aborted) {
                await activeRenderer.abort({ wasUserStop: true, reason: 'Stopped before resume' });
                fireNonBlockingHostAbortHook(activeRenderer.target, 'Stopped before resume');
                return;
            }

            activeRenderer.setStage('preparing', t('正在恢复生成...'));
            getAppStore?.()?.setActiveTarget(target);

            const resumeInput: ResumeTurnInput & ResumeTakeoverOptions = {
                target,
                signal: controller.signal,
                stream: true,
                onTextDelta: (delta) => activeRenderer.appendTextDelta(delta),
                onOutputPreview: (preview) => activeRenderer.setOutputPreview(preview),
                onReasoningDelta: (delta) => activeRenderer.appendReasoningDelta(delta),
                onToolStart: (step: ToolStepLog) =>
                    activeRenderer.onToolStart(
                        step.toolName,
                        resolveToolStepDetailLabel(step),
                        resolveStepRound(step),
                    ),
                onToolComplete: (step: ToolStepLog) =>
                    activeRenderer.onToolComplete(step.toolName, resolveStepRound(step)),
                onWaitingBarriers: (tasks) =>
                    activeRenderer.setWaitingBarriers(tasks, () => {
                        invokeBypassTurnBarriers();
                    }),
                onStageChanged: (info) => forwardStageChanged(activeRenderer, info),
                ...(resumeOptions?.rollbackLastToolRound !== undefined
                    ? { rollbackLastToolRound: resumeOptions.rollbackLastToolRound }
                    : {}),
            };
            const result = await orchestrator.resumeTurn(resumeInput);

            if (controller.signal.aborted) {
                await handlePostRunAbort(activeRenderer, result);
                return;
            }

            await finalizeTurnSession(activeRenderer, result);
        } catch (error) {
            await handleTurnSessionError(
                error,
                controller,
                renderer,
                t('恢复生成失败'),
            );
        } finally {
            releaseSession(session);
        }
    };

    const retryTakeoverTurn = async (target: MessageTarget): Promise<void> => {
        if (activeSession) {
            getAppStore?.()?.pushToast('当前已有生成任务正在运行，请等待或停止后再重试。', 'warning');
            return;
        }
        if (!isTargetBindableOrRecreateable(target)) {
            getAppStore?.()?.pushToast('无法重试：目标消息不存在。', 'error');
            return;
        }

        const controller = new AbortController();
        const releaseGuard = createGenerationUiGuard();
        const session: ActiveTakeoverSession = {
            controller,
            action: 'regenerate',
            targetMessageId: target.messageId,
            releaseGuard,
        };
        activeSession = session;
        lockHostGenerationUi(session);

        let renderer: StreamRenderer | undefined;

        try {
            const floorWasPopped = target.messageId === chat.length;
            const existingMsg = !floorWasPopped
                ? (chat[target.messageId] as Record<string, unknown> | undefined)
                : undefined;
            const existingSwipesLen = Array.isArray(existingMsg?.swipes)
                ? existingMsg.swipes.length
                : 1;
            const runAction: GenerationAction = floorWasPopped
                ? 'normal'
                : target.swipeId > 0
                    || existingSwipesLen > 1
                    || target.messageId < chat.length - 1
                  ? 'swipe'
                  : 'regenerate';
            const rendererAction: GenerationAction = floorWasPopped ? 'normal' : 'regenerate';

            // Clear any stale staged writes and interrupted checkpoint for both popped and in-place retries.
            orchestrator.store.rollbackStagedData(target);
            orchestrator.trajectoryStore?.clearInterruptedCheckpoint?.(target);

            const rendererDeps = createRendererDeps();
            const activeRenderer = StreamRenderer.bindExisting(target, rendererDeps, {
                action: rendererAction,
                resetContent: !floorWasPopped,
            });
            renderer = activeRenderer;
            session.renderer = activeRenderer;

            if (controller.signal.aborted) {
                await activeRenderer.abort({ wasUserStop: true, reason: 'Stopped before retry' });
                fireNonBlockingHostAbortHook(activeRenderer.target, 'Stopped before retry');
                return;
            }

            activeRenderer.setStage('preparing', t('正在重新生成...'));
            getAppStore?.()?.setActiveTarget(activeRenderer.target);

            const { userInput, userName } = resolveTurnUserInput(
                runAction,
                activeRenderer.target.messageId,
                rendererDeps.identity.userName,
            );

            const retryRunInput: RunTurnInput = {
                action: runAction,
                target: activeRenderer.target,
                userInput,
                userName,
                turnNumber: activeRenderer.target.messageId + 1,
                signal: controller.signal,
                stream: true,
                onTextDelta: (delta) => activeRenderer.appendTextDelta(delta),
                onOutputPreview: (preview) => activeRenderer.setOutputPreview(preview),
                onReasoningDelta: (delta) => activeRenderer.appendReasoningDelta(delta),
                onToolStart: (step: ToolStepLog) =>
                    activeRenderer.onToolStart(
                        step.toolName,
                        resolveToolStepDetailLabel(step),
                        resolveStepRound(step),
                    ),
                onToolComplete: (step: ToolStepLog) =>
                    activeRenderer.onToolComplete(step.toolName, resolveStepRound(step)),
                onWaitingBarriers: (tasks) =>
                    activeRenderer.setWaitingBarriers(tasks, () => {
                        invokeBypassTurnBarriers();
                    }),
                onStageChanged: (info) => forwardStageChanged(activeRenderer, info),
            };
            const result = await orchestrator.runTurn(retryRunInput);

            if (controller.signal.aborted) {
                await handlePostRunAbort(activeRenderer, result);
                return;
            }

            await finalizeTurnSession(activeRenderer, result);
        } catch (error) {
            await handleTurnSessionError(
                error,
                controller,
                renderer,
                t('重新生成失败'),
            );
        } finally {
            releaseSession(session);
        }
    };

    const executeTakeoverTurn = async (
        action: GenerationAction,
        session: ActiveTakeoverSession,
    ): Promise<void> => {
        const { controller } = session;
        lockHostGenerationUi(session);

        let renderer: StreamRenderer | undefined;

        try {
            const rendererDeps = createRendererDeps();
            const activeRenderer = StreamRenderer.beginPlaceholder(action, rendererDeps);
            renderer = activeRenderer;
            session.renderer = activeRenderer;
            session.targetMessageId = activeRenderer.target.messageId;

            if (controller.signal.aborted) {
                await activeRenderer.abort({ wasUserStop: true, reason: 'Stopped before start' });
                fireNonBlockingHostAbortHook(activeRenderer.target, 'Stopped before start');
                return;
            }

            activeRenderer.setStage('preparing');
            getAppStore?.()?.setActiveTarget(activeRenderer.target);

            const { userInput, userName } = resolveTurnUserInput(
                action,
                activeRenderer.target.messageId,
                rendererDeps.identity.userName,
            );

            const runInput: RunTurnInput = {
                action,
                target: activeRenderer.target,
                previousSwipeId: activeRenderer.previousSwipeId,
                userInput,
                userName,
                existingContent: action === 'continue' ? activeRenderer.existingContent : undefined,
                turnNumber: activeRenderer.target.messageId + 1,
                signal: controller.signal,
                stream: true,
                onTextDelta: (delta) => activeRenderer.appendTextDelta(delta),
                onOutputPreview: (preview) => activeRenderer.setOutputPreview(preview),
                onReasoningDelta: (delta) => activeRenderer.appendReasoningDelta(delta),
                onToolStart: (step: ToolStepLog) =>
                    activeRenderer.onToolStart(
                        step.toolName,
                        resolveToolStepDetailLabel(step),
                        resolveStepRound(step),
                    ),
                onToolComplete: (step: ToolStepLog) =>
                    activeRenderer.onToolComplete(step.toolName, resolveStepRound(step)),
                onWaitingBarriers: (tasks) =>
                    activeRenderer.setWaitingBarriers(tasks, () => {
                        invokeBypassTurnBarriers();
                    }),
                onStageChanged: (info) => forwardStageChanged(activeRenderer, info),
            };
            const result = await orchestrator.runTurn(runInput);

            if (controller.signal.aborted) {
                await handlePostRunAbort(activeRenderer, result);
                return;
            }

            await finalizeTurnSession(activeRenderer, result);
        } catch (error) {
            await handleTurnSessionError(
                error,
                controller,
                renderer,
                t('生成回复失败'),
            );
        } finally {
            releaseSession(session);
        }
    };

    const interceptor: STGenerateInterceptor = async (
        _chatArg,
        _contextSize,
        abort,
        type,
    ) => {
        const settings = getSettings();
        if (!settings || settings.runMode !== 'takeover') {
            return;
        }
        if (selected_group) {
            return;
        }

        const rawAction = normalizeTakeoverAction(type);
        if (!rawAction) {
            return;
        }

        const wasPreAborted = preInterceptorAborted;
        preInterceptorAborted = false;
        clearPendingMainGenFlight();

        if (wasPreAborted) {
            clearEmptySendTrigger();
            abort(true);
            const tailMsgId = Array.isArray(chat) && chat.length > 0 ? chat.length - 1 : 0;
            const tailSwipeRaw = (chat[tailMsgId] as { swipe_id?: unknown } | undefined)?.swipe_id;
            const tailSwipeId =
                typeof tailSwipeRaw === 'number' && Number.isInteger(tailSwipeRaw) && tailSwipeRaw >= 0
                    ? tailSwipeRaw
                    : 0;
            restoreHostGenerationUi({
                isSwipeAbort: rawAction === 'swipe',
                messageId: Array.isArray(chat) && chat.length > 0 ? tailMsgId : undefined,
            });
            if (rawAction === 'swipe' && Array.isArray(chat) && chat.length > 0) {
                restorePreAbortedSwipeView(tailMsgId);
            }
            fireNonBlockingHostAbortHook(
                { messageId: tailMsgId, swipeId: tailSwipeId },
                'Stopped before interceptor',
            );
            return;
        }

        const triggeredByEmptySend = consumeEmptySendTrigger();
        // Hard invariant: never run 'continue' when the tail message is a user message (always allocate
        // a new assistant floor). Also normalize ST's continue_on_send rewrite on an empty send over an
        // assistant tail back to 'normal' instead of overwriting the previous assistant floor in-place.
        const action: GenerationAction =
            rawAction === 'continue'
            && (
                isLastChatMessageUser()
                || (
                    triggeredByEmptySend
                    && isLastChatMessageAssistant()
                    && readSendTextareaValue().trim().length === 0
                )
            )
                ? 'normal'
                : rawAction;

        if (activeSession) {
            abort(true);
            return;
        }

        const controller = new AbortController();
        const releaseGuard = createGenerationUiGuard();
        const session: ActiveTakeoverSession = {
            controller,
            action,
            targetMessageId:
                action === 'swipe' || action === 'continue'
                    ? Math.max(0, chat.length - 1)
                    : chat.length,
            releaseGuard,
        };
        activeSession = session;

        if (typeof setExternalAbortController === 'function') {
            setExternalAbortController(controller);
        }

        // Prevent native ST API execution while preserving native chat/DOM state.
        abort(true);

        // Await takeover turn inside the interceptor so ST's Generate() (and callers such as
        // swipe()'s endSwipe() and sendTextareaMessage()) stays pending until completion/abort.
        await executeTakeoverTurn(action, session);
    };

    if (registerGlobal) {
        (globalThis as Record<string, unknown>).Agentic_interceptor = interceptor;
    }

    return {
        interceptor,
        isTakeoverActive: () => activeSession !== null,
        abortActiveTakeover,
        resumeTakeoverTurn,
        retryTakeoverTurn,
        dispose() {
            preInterceptorAborted = false;
            clearSwipingWatchdog();
            clearPendingMainGenFlight();
            clearEmptySendTrigger();
            if (
                hasDocumentEventListeners
                && typeof document !== 'undefined'
                && typeof document.removeEventListener === 'function'
            ) {
                document.removeEventListener('pointerdown', onDocumentPointerOrClickCapture, true);
                document.removeEventListener('click', onDocumentPointerOrClickCapture, true);
                document.removeEventListener('keydown', onDocumentKeyDownCapture, true);
            }
            abortActiveTakeover('Interceptor disposed');
            clearSwipingWatchdog();
            if (typeof eventSource?.removeListener === 'function') {
                for (const [eventName, listener] of eventRegistrations) {
                    if (eventName) {
                        eventSource.removeListener(eventName, listener);
                    }
                }
            }
            if (registerGlobal) {
                const holder = globalThis as Record<string, unknown>;
                if (holder.Agentic_interceptor === interceptor) {
                    delete holder.Agentic_interceptor;
                }
            }
        },
    };
}
