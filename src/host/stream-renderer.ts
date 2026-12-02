import {
    addCopyToCodeBlocks,
    addOneMessage,
    chat,
    ensureSwipes,
    getGeneratingApi,
    getGeneratingModel,
    messageFormatting,
    refreshSwipeButtons,
    saveChatConditional,
    saveChatDebounced,
    scrollChatToBottom,
    showSwipeButtons,
    syncMesToSwipe,
    syncSwipeToMes,
    updateMessageBlock,
    updateSwipeCounter,
} from '@st/script.js';
import { eventSource, event_types } from '@st/scripts/events.js';
import { power_user } from '@st/scripts/power-user.js';
import { parseReasoningFromString, ReasoningType, updateReasoningUI } from '@st/scripts/reasoning.js';
import { getMessageTimeStamp } from '@st/scripts/RossAscends-mods.js';

import type { HostIdentity } from '@/core/bridge';
import { resolveActivePreset } from '@/core/config';
import { applyRegexRules } from '@/core/regex';
import type { ChatDataStore } from '@/core/store';
import type { GenerationAction } from '@/core/triggers';
import type {
    CapsulePosition,
    GenerationEventPayload,
    InterruptedReason,
    MessageTarget,
    RegexRule,
    Settings,
} from '@/core/types';
import {
    AgenticCapsuleElement,
    extractSubAgentDisplayLabel,
    formatBriefRetryReason,
    isSubAgentToolName,
    placeAgenticCapsule,
    registerAgenticCapsuleElement,
} from '@/ui/capsule';
import { t } from '@/ui/i18n';
import type { AppStore } from '@/ui/store';

import { emitMessageRenderedEvent } from './st-bridge';

export interface StreamRendererDependencies {
    getSettings: () => Settings | undefined;
    getStore: () => ChatDataStore | undefined;
    getAppStore?: () => AppStore | undefined;
    substituteMacros: (text: string, overrides?: Record<string, string>) => string;
    identity: HostIdentity;
}

export interface StreamSessionFinalizeOptions {
    finalText: string;
    reasoningText?: string;
    hasBackgroundTasks?: boolean;
    stepCount?: number;
    cacheHitRate?: number;
}

export interface StreamSessionAbortOptions {
    reason?: string;
    errorMessage?: string;
    wasUserStop?: boolean;
    onResume?: () => void | Promise<void>;
}

export interface StreamSessionInterruptedOptions {
    reason: InterruptedReason;
    errorMessage?: string;
    currentOutput: string;
    stepCount?: number;
    cacheHitRate?: number;
    onResume?: () => void | Promise<void>;
}

export interface StreamSessionRetryingOptions {
    attempt: number;
    maxAttempts?: number;
    delayMs?: number;
    reason?: string;
    rollbackPreviewText?: string;
}

export type StreamStage =
    | 'preparing'
    | 'before_turn'
    | 'waiting_response'
    | 'waiting_tool_response'
    | 'thinking'
    | 'preparing_tools'
    | 'executing_tools'
    | 'waiting_subagent'
    | 'streaming'
    | 'retrying';

export interface StreamBackgroundStatusOptions {
    hasError?: boolean;
    errorMessage?: string;
}

export interface StreamBindExistingOptions {
    action?: GenerationAction;
    /** Clear existing text/reasoning on the bound swipe slot before streaming/retrying. */
    resetContent?: boolean;
    /** Prior tool step count carried over when resuming from an interrupted checkpoint. */
    initialStepCount?: number;
}

const OUTPUT_MUTATION_TOOLS = new Set([
    'write_file',
    'append_file',
    'edit_file',
    'delete_file',
    'append_reply_view',
    'replace_reply_view',
]);

interface ExtractedDisplayParts {
    visibleText: string;
    reasoningText: string;
}

function formatInterruptedSummary(reason: InterruptedReason, errorMessage?: string): string {
    switch (reason) {
        case 'user_stop':
            return t('已手动停止，可继续生成');
        case 'length':
            return t('输出达到长度上限，可继续生成');
        case 'empty_output':
            return t('回复已中断，可继续生成');
        case 'error':
            if (errorMessage && /max[_ ]?tool[_ ]?rounds|工具调用.*上限/i.test(errorMessage)) {
                return t('工具调用达到上限，可继续执行');
            }
            return t('回复已中断，可继续生成');
    }
}

function getReasoningMarkers(): { prefix: string; suffix: string } {
    const reasoningCfg = (power_user?.reasoning ?? {}) as {
        prefix?: unknown;
        suffix?: unknown;
    };
    const prefix =
        typeof reasoningCfg.prefix === 'string' && reasoningCfg.prefix.length > 0
            ? reasoningCfg.prefix
            : '<think>';
    const suffix =
        typeof reasoningCfg.suffix === 'string' && reasoningCfg.suffix.length > 0
            ? reasoningCfg.suffix
            : '</think>';
    return { prefix, suffix };
}

function splitStreamingReasoning(rawText: string, explicitReasoning: string): ExtractedDisplayParts {
    const { prefix, suffix } = getReasoningMarkers();
    if (!rawText) {
        return { visibleText: '', reasoningText: explicitReasoning };
    }

    if (typeof parseReasoningFromString === 'function') {
        const parsed = parseReasoningFromString(rawText, { strict: false }) as
            | { reasoning?: string; content?: string }
            | null
            | undefined;
        if (parsed && typeof parsed.content === 'string') {
            let content = parsed.content;
            let reasoning = parsed.reasoning ?? '';

            // Handle in-progress unclosed thinking block while streaming.
            const openIdx = content.indexOf(prefix);
            if (openIdx !== -1 && content.indexOf(suffix, openIdx + prefix.length) === -1) {
                const pendingThought = content.slice(openIdx + prefix.length).trimStart();
                content = content.slice(0, openIdx).trimEnd();
                reasoning = reasoning ? `${reasoning}\n${pendingThought}` : pendingThought;
            }

            const combinedReasoning = [explicitReasoning, reasoning]
                .map((part) => part.trim())
                .filter(Boolean)
                .join('\n\n');
            return { visibleText: content, reasoningText: combinedReasoning };
        }
    }

    let visible = rawText;
    const blocks: string[] = [];
    let searchFrom = 0;
    while (searchFrom < visible.length) {
        const start = visible.indexOf(prefix, searchFrom);
        if (start === -1) {
            break;
        }
        const end = visible.indexOf(suffix, start + prefix.length);
        if (end === -1) {
            blocks.push(visible.slice(start + prefix.length).trim());
            visible = visible.slice(0, start);
            break;
        }
        blocks.push(visible.slice(start + prefix.length, end).trim());
        visible = visible.slice(0, start) + visible.slice(end + suffix.length);
        searchFrom = start;
    }

    const combinedReasoning = [explicitReasoning, ...blocks]
        .map((part) => part.trim())
        .filter(Boolean)
        .join('\n\n');

    return {
        visibleText: blocks.length > 0 ? visible.trimStart() : visible,
        reasoningText: combinedReasoning,
    };
}

function collectDisplayRules(settings?: Settings): RegexRule[] {
    if (!settings) {
        return [];
    }
    const preset = resolveActivePreset(settings);
    return Array.isArray(preset?.regexRules) ? preset.regexRules : [];
}

function resolveCapsulePosition(settings?: Settings): CapsulePosition {
    return settings?.capsulePosition ?? 'bottom';
}

function resolveModelLabel(settings?: Settings): string {
    const hostModel = typeof getGeneratingModel === 'function' ? getGeneratingModel() : '';
    if (hostModel) {
        return hostModel;
    }
    if (settings) {
        const preset = resolveActivePreset(settings);
        const connId = preset?.agents?.[preset.mainAgentId]?.connectionId ?? settings.currentConnectionId;
        const conn = settings.connections?.[connId];
        if (conn?.model) {
            return conn.model;
        }
    }
    return 'agentic';
}

function getMesElement(messageId: number): HTMLElement | null {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
        return null;
    }
    return document.querySelector<HTMLElement>(`#chat .mes[mesid="${messageId}"]`);
}

function parseMesId(el: HTMLElement): number | null {
    if (typeof el.getAttribute !== 'function') {
        return null;
    }
    const raw = el.getAttribute('mesid');
    if (raw === null || raw === '') {
        return null;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function getDirectMesElements(chatContainer: HTMLElement): HTMLElement[] {
    const children = chatContainer.children;
    if (children && children.length > 0) {
        return Array.from(children).filter((child): child is HTMLElement => {
            const el = child as HTMLElement;
            return Boolean(
                el.classList?.contains?.('mes')
                || (typeof el.getAttribute === 'function' && el.getAttribute('mesid') !== null),
            );
        });
    }
    if (typeof chatContainer.querySelectorAll === 'function') {
        return Array.from(chatContainer.querySelectorAll<HTMLElement>('.mes')).filter(
            (el) => !el.parentElement || el.parentElement === chatContainer,
        );
    }
    return [];
}

/**
 * Verify `#chat > .mes` DOM order against numeric `mesid` attributes and minimally realign any
 * misplaced elements (e.g. if a user message jumped above a previous assistant message or the
 * target placeholder mounted out of order).
 */
function ensureMesDomOrder(targetMessageId: number): void {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
        return;
    }
    const chatContainer = document.querySelector<HTMLElement>('#chat');
    if (!chatContainer || typeof chatContainer.insertBefore !== 'function') {
        return;
    }

    const directMes = getDirectMesElements(chatContainer);
    const targetEl = getMesElement(targetMessageId);
    const seen = new Set<HTMLElement>();
    const numbered: Array<{ id: number; el: HTMLElement }> = [];

    let prevId = -1;
    let needsRealign = false;
    for (const el of directMes) {
        const id = parseMesId(el);
        if (id === null || seen.has(el)) {
            continue;
        }
        seen.add(el);
        if (id < prevId) {
            needsRealign = true;
        }
        prevId = id;
        numbered.push({ id, el });
    }

    if (targetEl && !seen.has(targetEl)) {
        const id = parseMesId(targetEl) ?? targetMessageId;
        numbered.push({ id, el: targetEl });
        needsRealign = true;
    }

    if (!needsRealign || numbered.length <= 1) {
        return;
    }

    const sorted = [...numbered].sort((a, b) => a.id - b.id);
    const tailAnchor =
        directMes.length > 0 ? (directMes[directMes.length - 1]?.nextSibling ?? null) : null;
    const lastSortedEl = sorted[sorted.length - 1].el;

    if (
        lastSortedEl.parentElement !== chatContainer
        || directMes[directMes.length - 1] !== lastSortedEl
    ) {
        chatContainer.insertBefore(lastSortedEl, tailAnchor);
    }

    for (let i = sorted.length - 2; i >= 0; i -= 1) {
        const cur = sorted[i].el;
        const next = sorted[i + 1].el;
        const liveChildren = Array.from(chatContainer.children ?? []);
        const curPos = liveChildren.indexOf(cur);
        const nextPos = liveChildren.indexOf(next);
        if (
            cur.parentElement !== chatContainer
            || curPos === -1
            || (nextPos !== -1 && curPos > nextPos)
        ) {
            chatContainer.insertBefore(cur, next);
        }
    }

    const lastIdx = sorted.length - 1;
    for (let i = 0; i < sorted.length; i += 1) {
        const cls = sorted[i].el.classList;
        if (cls) {
            if (i === lastIdx) {
                cls.add?.('last_mes');
            } else {
                cls.remove?.('last_mes');
            }
        }
    }
}

function removeMesElement(messageId: number): void {
    const el = getMesElement(messageId);
    el?.remove();
}

/**
 * Manages 0ms native SillyTavern `.mes` placeholder creation, `requestAnimationFrame`-throttled
 * markdown & reasoning updates, final persistence, and `<agentic-capsule>` lifecycle during takeover turns.
 */
export class StreamRenderer {
    readonly target: MessageTarget;
    readonly action: GenerationAction;
    readonly previousSwipeId?: number;
    readonly existingContent: string;

    private readonly deps: StreamRendererDependencies;
    private readonly createdNewMessage: boolean;
    private readonly previousChatSwipeMes?: string;
    private readonly previousChatSwipeInfo?: Record<string, unknown>;
    private readonly startedAt = Date.now();

    private currentRoundText = '';
    private outputPreviewText = '';
    private hasOutputPreview = false;
    private explicitReasoningText = '';
    private pendingToolReset = false;
    private reasoningStartMs?: number;
    private reasoningEndMs?: number;
    private stepCount = 0;
    private currentRound = 1;

    private rafHandle: number | null = null;
    private needsFlush = false;
    private finalized = false;
    private domSyncedHostText: string | null = null;

    private capsuleEl: AgenticCapsuleElement | null = null;
    private capsuleDisconnect?: () => void;
    private eventsUnsubscribe?: () => void;
    private hostMessageEventUnsubscribe?: () => void;

    private constructor(
        deps: StreamRendererDependencies,
        target: MessageTarget,
        action: GenerationAction,
        createdNewMessage: boolean,
        existingContent: string,
        previousSwipeId?: number,
        previousChatSwipeMes?: string,
        previousChatSwipeInfo?: Record<string, unknown>,
        initialStepCount = 0,
    ) {
        this.deps = deps;
        this.target = target;
        this.action = action;
        this.createdNewMessage = createdNewMessage;
        this.existingContent = existingContent;
        this.previousSwipeId = previousSwipeId;
        this.previousChatSwipeMes = previousChatSwipeMes;
        this.previousChatSwipeInfo = previousChatSwipeInfo;
        this.stepCount =
            Number.isFinite(initialStepCount) && initialStepCount > 0
                ? Math.floor(initialStepCount)
                : 0;

        this.mountCapsule();
        this.attachEventListener();
    }

    /**
     * Create or bind the native SillyTavern `.mes` block at 0ms before generation begins.
     */
    static beginPlaceholder(
        action: GenerationAction,
        deps: StreamRendererDependencies,
        explicitPreviousSwipeId?: number,
    ): StreamRenderer {
        const chatList = Array.isArray(chat) ? chat : [];
        const settings = deps.getSettings();
        const modelTag = resolveModelLabel(settings);
        const apiTag =
            (typeof getGeneratingApi === 'function' ? getGeneratingApi() : '') || 'agentic';

        // Hard invariant: never stream assistant 'continue' text into a trailing user message.
        const lastChatMsg =
            chatList.length > 0
                ? (chatList[chatList.length - 1] as { is_user?: unknown } | undefined)
                : undefined;
        const effectiveAction: GenerationAction =
            action === 'continue' && (chatList.length === 0 || lastChatMsg?.is_user === true)
                ? 'normal'
                : action;

        if (effectiveAction === 'continue' && chatList.length > 0) {
            const messageId = chatList.length - 1;
            const msg = chatList[messageId] as Record<string, unknown>;
            const swipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
            const swipes = Array.isArray(msg.swipes) ? (msg.swipes as unknown[]) : undefined;
            const swipeRaw =
                swipes && swipeId >= 0 && swipeId < swipes.length ? swipes[swipeId] : undefined;
            const existingContent =
                typeof swipeRaw === 'string'
                    ? swipeRaw
                    : typeof msg.mes === 'string'
                      ? msg.mes
                      : '';
            ensureMesDomOrder(messageId);
            const renderer = new StreamRenderer(
                deps,
                { messageId, swipeId },
                effectiveAction,
                false,
                existingContent,
            );
            if (!existingContent) {
                renderer.renderToDom(msg, '', '', false, false);
            }
            return renderer;
        }

        if (effectiveAction === 'swipe' && chatList.length > 0) {
            const messageId = chatList.length - 1;
            const msg = chatList[messageId] as Record<string, unknown>;
            if (typeof ensureSwipes === 'function') {
                ensureSwipes(msg);
            }
            const swipes = Array.isArray(msg.swipes)
                ? (msg.swipes as string[])
                : ((msg.swipes = [String(msg.mes ?? '')]) as string[]);
            const swipeInfo = Array.isArray(msg.swipe_info)
                ? (msg.swipe_info as Array<Record<string, unknown>>)
                : ((msg.swipe_info = [{}]) as Array<Record<string, unknown>>);

            const targetSwipeId =
                typeof msg.swipe_id === 'number' && msg.swipe_id >= 0
                    ? msg.swipe_id
                    : swipes.length;
            const prevSwipeId =
                explicitPreviousSwipeId !== undefined
                    ? explicitPreviousSwipeId
                    : Math.max(0, targetSwipeId - 1);

            const prevMes =
                typeof swipes[prevSwipeId] === 'string'
                    ? swipes[prevSwipeId]
                    : typeof msg.mes === 'string'
                      ? msg.mes
                      : '';
            const prevInfo = swipeInfo[prevSwipeId]
                ? { ...swipeInfo[prevSwipeId] }
                : undefined;

            while (swipes.length <= targetSwipeId) {
                swipes.push('');
            }
            while (swipeInfo.length <= targetSwipeId) {
                swipeInfo.push({});
            }

            const msgExtra = ((msg.extra ??= {}) as Record<string, unknown>);
            delete msgExtra.display_text;
            delete msgExtra.reasoning;
            delete msgExtra.reasoning_type;
            delete msgExtra.reasoning_duration;
            msgExtra.api = apiTag;
            msgExtra.model = modelTag;

            swipes[targetSwipeId] = '';
            swipeInfo[targetSwipeId] = {
                send_date: typeof getMessageTimeStamp === 'function' ? getMessageTimeStamp() : Date.now(),
                gen_started: new Date().toISOString(),
                extra: {
                    api: apiTag,
                    model: modelTag,
                },
            };
            msg.mes = '';
            msg.swipe_id = targetSwipeId;

            if (typeof updateReasoningUI === 'function') {
                const mesEl = getMesElement(messageId);
                if (mesEl) {
                    (updateReasoningUI as (el: HTMLElement, opts?: { reset?: boolean }) => void)(
                        mesEl,
                        { reset: true },
                    );
                }
            }

            if (typeof updateMessageBlock === 'function') {
                const rawMes = msg.mes;
                updateMessageBlock(
                    messageId,
                    {
                        ...msg,
                        mes: '',
                        extra: {
                            ...((msg.extra as Record<string, unknown> | undefined) ?? {}),
                            display_text: '...',
                        },
                    },
                    { rerenderMessage: true },
                );
                if (msg.mes !== rawMes) {
                    msg.mes = rawMes;
                }
            }
            if (typeof updateSwipeCounter === 'function') {
                void updateSwipeCounter(messageId);
            }

            ensureMesDomOrder(messageId);
            const renderer = new StreamRenderer(
                deps,
                { messageId, swipeId: targetSwipeId },
                effectiveAction,
                false,
                '',
                prevSwipeId,
                prevMes,
                prevInfo,
            );
            if (typeof updateMessageBlock !== 'function') {
                renderer.renderToDom(msg, '', '', false, false);
            }
            return renderer;
        }

        // 'normal' or 'regenerate': append new native assistant message + placeholder DOM at 0ms.
        const messageId = chatList.length;
        const timestamp = typeof getMessageTimeStamp === 'function' ? getMessageTimeStamp() : Date.now();
        const extra = {
            api: apiTag,
            model: modelTag,
        };
        const placeholder: Record<string, unknown> = {
            name: deps.identity.charName || 'Assistant',
            is_user: false,
            is_system: false,
            send_date: timestamp,
            mes: '',
            swipes: [''],
            swipe_id: 0,
            swipe_info: [
                {
                    send_date: timestamp,
                    gen_started: new Date().toISOString(),
                    extra: { ...extra },
                },
            ],
            extra,
        };

        chatList.push(placeholder);
        if (typeof addOneMessage === 'function') {
            addOneMessage(placeholder, {
                type: 'normal',
                showSwipes: false,
                scroll: true,
            });
        }
        ensureMesDomOrder(messageId);

        const renderer = new StreamRenderer(
            deps,
            { messageId, swipeId: 0 },
            effectiveAction,
            true,
            '',
        );
        renderer.renderToDom(placeholder, '', '', false, false);
        return renderer;
    }

    /**
     * Bind to an existing SillyTavern message & swipe in-place (for interrupted checkpoint resume or retry).
     * If the target floor was popped after a round-0 empty error (`target.messageId === chat.length`),
     * automatically recreates the assistant placeholder floor before binding.
     */
    static bindExisting(
        target: MessageTarget,
        deps: StreamRendererDependencies,
        options: StreamBindExistingOptions = {},
    ): StreamRenderer {
        const chatList = Array.isArray(chat) ? chat : [];
        const initialStepCount =
            typeof options.initialStepCount === 'number'
            && Number.isFinite(options.initialStepCount)
            && options.initialStepCount > 0
                ? Math.floor(options.initialStepCount)
                : 0;

        if (
            Number.isInteger(target.messageId)
            && target.messageId === chatList.length
            && Number.isInteger(target.swipeId)
            && target.swipeId >= 0
        ) {
            const settings = deps.getSettings();
            const modelTag = resolveModelLabel(settings);
            const apiTag =
                (typeof getGeneratingApi === 'function' ? getGeneratingApi() : '') || 'agentic';
            const timestamp =
                typeof getMessageTimeStamp === 'function' ? getMessageTimeStamp() : Date.now();
            const extra = {
                api: apiTag,
                model: modelTag,
            };
            const swipes = Array.from({ length: target.swipeId + 1 }, () => '');
            const swipeInfo = Array.from({ length: target.swipeId + 1 }, (_, idx) =>
                idx === target.swipeId
                    ? {
                          send_date: timestamp,
                          gen_started: new Date().toISOString(),
                          extra: { ...extra },
                      }
                    : {},
            );
            const placeholder: Record<string, unknown> = {
                name: deps.identity.charName || 'Assistant',
                is_user: false,
                is_system: false,
                send_date: timestamp,
                mes: '',
                swipes,
                swipe_id: target.swipeId,
                swipe_info: swipeInfo,
                extra,
            };

            chatList.push(placeholder);
            if (typeof addOneMessage === 'function') {
                addOneMessage(placeholder, {
                    type: 'normal',
                    showSwipes: false,
                    scroll: true,
                });
            }
            ensureMesDomOrder(target.messageId);

            const renderer = new StreamRenderer(
                deps,
                { messageId: target.messageId, swipeId: target.swipeId },
                options.action ?? 'normal',
                true,
                '',
                undefined,
                undefined,
                undefined,
                initialStepCount,
            );
            renderer.renderToDom(placeholder, '', '', false, false);
            return renderer;
        }

        const msg =
            target.messageId >= 0 && target.messageId < chatList.length
                ? (chatList[target.messageId] as Record<string, unknown> | undefined)
                : undefined;

        if (msg && Number.isInteger(target.swipeId) && target.swipeId >= 0) {
            if (Array.isArray(msg.swipes) && target.swipeId >= msg.swipes.length) {
                const swipesArr = msg.swipes as unknown[];
                while (swipesArr.length <= target.swipeId) {
                    swipesArr.push('');
                }
                const swipeInfoArr = Array.isArray(msg.swipe_info)
                    ? (msg.swipe_info as Array<Record<string, unknown>>)
                    : ((msg.swipe_info = []) as Array<Record<string, unknown>>);
                while (swipeInfoArr.length <= target.swipeId) {
                    swipeInfoArr.push({});
                }
            }
        }

        const swipes = msg && Array.isArray(msg.swipes) ? (msg.swipes as unknown[]) : undefined;
        const swipeRaw =
            swipes && target.swipeId >= 0 && target.swipeId < swipes.length
                ? swipes[target.swipeId]
                : undefined;
        const rawExistingContent =
            typeof swipeRaw === 'string'
                ? swipeRaw
                : typeof msg?.mes === 'string'
                  ? msg.mes
                  : '';

        if (msg && options.resetContent) {
            if (swipes && target.swipeId >= 0 && target.swipeId < swipes.length) {
                swipes[target.swipeId] = '';
            }
            const activeSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
            if (activeSwipeId === target.swipeId) {
                msg.mes = '';
                const msgExtra = ((msg.extra ??= {}) as Record<string, unknown>);
                delete msgExtra.display_text;
                delete msgExtra.reasoning;
                delete msgExtra.reasoning_type;
                delete msgExtra.reasoning_duration;
                if (typeof updateReasoningUI === 'function') {
                    const mesEl = getMesElement(target.messageId);
                    if (mesEl) {
                        (updateReasoningUI as (el: HTMLElement, opts?: { reset?: boolean }) => void)(
                            mesEl,
                            { reset: true },
                        );
                    }
                }
            }
        }

        const existingContent = options.resetContent ? '' : rawExistingContent;
        const activeSwipeId = typeof msg?.swipe_id === 'number' ? msg.swipe_id : 0;
        const renderer = new StreamRenderer(
            deps,
            { messageId: target.messageId, swipeId: target.swipeId },
            options.action ?? 'continue',
            false,
            existingContent,
            undefined,
            undefined,
            undefined,
            initialStepCount,
        );
        if (msg && activeSwipeId === target.swipeId && (options.resetContent || !existingContent)) {
            renderer.renderToDom(msg, '', '', false, false);
        }
        return renderer;
    }

    /** Immediately cancel any scheduled rAF streaming flush (used on optimistic user stop). */
    cancelPendingFlush(): void {
        this.cancelScheduledFlush();
    }

    /**
     * Show waiting-barrier status on `<agentic-capsule>` when main generation is blocked
     * by prior `barrier: 'turn'` tasks, with an optional one-shot `[立即开始]` bypass handler.
     */
    setWaitingBarriers(
        tasks: Array<{ taskId: string; label: string }>,
        onBypass?: () => void,
    ): void {
        if (this.finalized) {
            return;
        }
        const normalized = tasks
            .filter((item) => item && typeof item.taskId === 'string')
            .map((item) => ({
                taskId: item.taskId,
                label: item.label?.trim() || t('后台任务'),
            }));
        if (normalized.length === 0) {
            const curStatus =
                typeof this.capsuleEl?.getState === 'function'
                    ? this.capsuleEl.getState().status
                    : undefined;
            if (curStatus === 'waiting') {
                this.setStage('preparing');
            }
            return;
        }
        const fallbackBypass = this.deps.getAppStore?.()?.services.bypassTurnBarriers;
        const resolvedBypass = onBypass ?? (fallbackBypass ? () => {
            fallbackBypass();
        } : undefined);
        this.capsuleEl?.setState({
            status: 'waiting',
            stage: 'waiting_barrier',
            stageLabel: undefined,
            waitingTasks: normalized,
            onBypassWaiting: resolvedBypass,
            currentStep: '',
            stepCount: this.stepCount,
            summary: '',
            retryAttempt: undefined,
            retryMaxAttempts: undefined,
            retryReason: undefined,
        });
    }

    /**
     * Update `<agentic-capsule>` with a structured generation stage and plain localized label.
     */
    setStage(stage: StreamStage, detail?: string, round?: number): void {
        if (this.finalized) {
            return;
        }
        if (typeof round === 'number' && Number.isFinite(round) && round >= 1) {
            this.currentRound = Math.floor(round);
        } else if (stage === 'waiting_response') {
            this.currentRound = 1;
        }
        const trimmedDetail = detail?.trim() ?? '';
        let status: 'retrieving' | 'streaming' | 'retrying' = 'retrieving';
        let currentStep = '';
        const roundForState = this.currentRound;

        switch (stage) {
            case 'preparing':
                status = 'retrieving';
                currentStep = trimmedDetail || t('正在准备请求...');
                break;
            case 'before_turn':
                status = 'retrieving';
                currentStep = trimmedDetail
                    ? t('正在执行前置任务 · {label}', { label: trimmedDetail })
                    : t('正在执行前置任务');
                break;
            case 'waiting_response':
                status = 'retrieving';
                currentStep =
                    roundForState > 1
                        ? t('等待第 {round} 轮响应', { round: roundForState })
                        : t('等待首轮响应');
                break;
            case 'waiting_tool_response': {
                status = 'retrieving';
                const resolvedRound =
                    typeof round === 'number' && Number.isFinite(round) && round >= 2
                        ? Math.floor(round)
                        : roundForState >= 2
                            ? roundForState
                            : undefined;
                currentStep = resolvedRound
                    ? t('等待第 {round} 轮响应', { round: resolvedRound })
                    : t('等待下一轮响应');
                break;
            }
            case 'thinking':
                status = 'streaming';
                currentStep = t('正在思考');
                break;
            case 'preparing_tools':
                status = 'retrieving';
                currentStep = trimmedDetail
                    ? t('正在准备调用 {tool}', { tool: trimmedDetail })
                    : t('正在准备调用工具');
                break;
            case 'executing_tools':
                status = 'retrieving';
                currentStep = trimmedDetail
                    ? t('执行工具 {tool} 中', { tool: trimmedDetail })
                    : t('执行工具中');
                break;
            case 'waiting_subagent':
                status = 'retrieving';
                currentStep = trimmedDetail
                    ? t('等待子任务完成 · {label}', { label: trimmedDetail })
                    : t('等待子任务完成');
                break;
            case 'streaming':
                status = 'streaming';
                currentStep = t('正在生成回复');
                break;
            case 'retrying':
                status = 'retrying';
                currentStep = t('第 {attempt} 次重试，原因 {reason}', {
                    attempt: 1,
                    reason: formatBriefRetryReason(trimmedDetail),
                });
                break;
        }

        this.capsuleEl?.setState({
            status,
            stage,
            stageDetail: trimmedDetail || undefined,
            stageLabel: undefined,
            round: roundForState,
            waitingTasks: [],
            onBypassWaiting: undefined,
            currentStep,
            stepCount: this.stepCount,
            summary: '',
            ...(stage !== 'retrying'
                ? {
                    retryAttempt: undefined,
                    retryMaxAttempts: undefined,
                    retryReason: undefined,
                }
                : {}),
        });
    }

    /** Update `<agentic-capsule>` state during `before_turn` retrieval. */
    setRetrievingStatus(stepLabel?: string): void {
        if (this.finalized) {
            return;
        }
        const trimmed = stepLabel?.trim() ?? '';
        if (
            !trimmed
            || trimmed === 'Preparing context'
            || trimmed === 'Preparing turn context'
            || trimmed === 'Starting turn'
            || trimmed === 'Takeover · Preparing prompt & tools...'
        ) {
            this.setStage('preparing');
            return;
        }
        if (trimmed === 'Resuming turn') {
            this.setStage('preparing', t('正在恢复生成...'));
            return;
        }
        if (trimmed === 'Retrying turn') {
            this.setStage('preparing', t('正在重新生成...'));
            return;
        }
        this.capsuleEl?.setState({
            status: 'retrieving',
            stage: 'preparing',
            stageLabel: undefined,
            waitingTasks: [],
            onBypassWaiting: undefined,
            currentStep: trimmed,
            stepCount: this.stepCount,
            summary: '',
            retryAttempt: undefined,
            retryMaxAttempts: undefined,
            retryReason: undefined,
        });
    }

    /**
     * Handle live `GenerationEventPayload` notifications (e.g. `turn_retrying`, `waiting_barrier`,
     * `stage_changed`) bound to this renderer's `(messageId, swipeId)` target.
     */
    handleGenerationEvent(event: GenerationEventPayload): void {
        if (this.finalized) {
            return;
        }
        if (
            event.target.messageId !== this.target.messageId
            || event.target.swipeId !== this.target.swipeId
        ) {
            return;
        }
        if (event.kind === 'turn_retrying') {
            if (event.phase === 'after_turn' || event.phase === 'maintenance') {
                return;
            }
            this.onTurnRetrying({
                attempt: event.retryAttempt ?? 1,
                maxAttempts: event.retryMaxAttempts,
                delayMs: event.retryDelayMs,
                reason: event.retryReason,
            });
            return;
        }
        if (event.kind === 'waiting_barrier') {
            this.setWaitingBarriers(Array.isArray(event.waitingTasks) ? event.waitingTasks : []);
            return;
        }
        if (event.kind === 'stage_changed') {
            if (event.phase === 'after_turn' || event.phase === 'maintenance') {
                return;
            }
            if (event.stage === 'waiting_barrier') {
                this.setWaitingBarriers(
                    Array.isArray(event.waitingTasks) ? event.waitingTasks : [],
                );
            } else if (event.stage) {
                this.setStage(event.stage, event.stageDetail, event.round);
            }
        }
    }

    /**
     * Surface transient single-round auto-retry status inside `<agentic-capsule>` and
     * roll back any dirty streaming preview until the next retry chunk arrives.
     */
    onTurnRetrying(options: StreamSessionRetryingOptions): void {
        if (this.finalized) {
            return;
        }
        const attempt = Math.max(1, Math.floor(options.attempt));
        const maxAttempts =
            typeof options.maxAttempts === 'number' && options.maxAttempts > 0
                ? Math.floor(options.maxAttempts)
                : undefined;
        const retryStep = t('第 {attempt} 次重试，原因 {reason}', {
            attempt,
            reason: formatBriefRetryReason(options.reason),
        });

        this.currentRoundText = '';
        this.pendingToolReset = false;
        if (options.rollbackPreviewText !== undefined) {
            this.outputPreviewText = options.rollbackPreviewText;
            this.hasOutputPreview = true;
            this.domSyncedHostText = null;
        }

        this.capsuleEl?.setState({
            status: 'retrying',
            stage: 'retrying',
            stageLabel: undefined,
            round: this.currentRound,
            waitingTasks: [],
            onBypassWaiting: undefined,
            currentStep: retryStep,
            summary: '',
            stepCount: this.stepCount,
            retryAttempt: attempt,
            retryMaxAttempts: maxAttempts,
            retryReason: options.reason,
        });
        this.scheduleFlush();
    }

    /** Push an incremental full `/output.md` preview extracted from streaming tool arguments. */
    setOutputPreview(fullPreviewText: string): void {
        if (this.finalized) {
            return;
        }
        this.outputPreviewText = fullPreviewText;
        this.hasOutputPreview = true;
        this.capsuleEl?.setState({
            status: 'streaming',
            stage: 'streaming',
            stageLabel: undefined,
            waitingTasks: [],
            onBypassWaiting: undefined,
            currentStep: t('正在生成回复'),
            stepCount: this.stepCount,
            summary: '',
            retryAttempt: undefined,
            retryMaxAttempts: undefined,
            retryReason: undefined,
        });
        if (this.domSyncedHostText !== null && fullPreviewText === this.domSyncedHostText) {
            return;
        }
        this.domSyncedHostText = null;
        this.scheduleFlush();
    }

    /** Push an incremental model text chunk and schedule a `requestAnimationFrame` DOM update. */
    appendTextDelta(delta: string): void {
        if (this.finalized || !delta) {
            return;
        }
        if (this.pendingToolReset) {
            this.currentRoundText = '';
            this.pendingToolReset = false;
        }
        this.currentRoundText += delta;
        if (!this.hasOutputPreview) {
            this.domSyncedHostText = null;
        }
        this.capsuleEl?.setState({
            status: 'streaming',
            stage: 'streaming',
            stageLabel: undefined,
            waitingTasks: [],
            onBypassWaiting: undefined,
            currentStep: t('正在生成回复'),
            stepCount: this.stepCount,
            summary: '',
            retryAttempt: undefined,
            retryMaxAttempts: undefined,
            retryReason: undefined,
        });
        this.scheduleFlush();
    }

    /** Push an incremental model reasoning chunk and update reasoning UI on next frame. */
    appendReasoningDelta(delta: string): void {
        if (this.finalized || !delta) {
            return;
        }
        if (this.reasoningStartMs === undefined) {
            this.reasoningStartMs = Date.now();
        }
        this.reasoningEndMs = Date.now();
        this.explicitReasoningText += delta;
        this.capsuleEl?.setState({
            status: 'streaming',
            stage: 'thinking',
            stageLabel: undefined,
            waitingTasks: [],
            onBypassWaiting: undefined,
            currentStep: t('正在思考'),
            stepCount: this.stepCount,
            summary: '',
            retryAttempt: undefined,
            retryMaxAttempts: undefined,
            retryReason: undefined,
        });
        this.scheduleFlush();
    }

    /** Handle tool start mid-turn: mark round reset boundary and reflect active tool in capsule. */
    onToolStart(toolName: string, detailLabel?: string, round?: number): void {
        if (this.finalized) {
            return;
        }
        if (typeof round === 'number' && Number.isFinite(round) && round >= 1) {
            this.currentRound = Math.floor(round);
        }
        if (OUTPUT_MUTATION_TOOLS.has(toolName)) {
            this.cancelScheduledFlush();
        }
        this.stepCount += 1;
        this.pendingToolReset = true;
        const isSubAgent = isSubAgentToolName(toolName);
        const displayLabel =
            detailLabel?.trim() || (isSubAgent ? extractSubAgentDisplayLabel(toolName) : toolName);
        this.capsuleEl?.setState({
            status: 'retrieving',
            stage: isSubAgent ? 'waiting_subagent' : 'executing_tools',
            stageDetail: displayLabel,
            stageLabel: undefined,
            round: this.currentRound,
            waitingTasks: [],
            onBypassWaiting: undefined,
            currentStep: isSubAgent
                ? t('等待子任务完成 · {label}', { label: displayLabel })
                : t('执行工具 {tool} 中', { tool: displayLabel }),
            stepCount: this.stepCount,
            summary: '',
            retryAttempt: undefined,
            retryMaxAttempts: undefined,
            retryReason: undefined,
        });
    }

    /** Handle tool completion mid-turn. */
    onToolComplete(toolName: string, round?: number): void {
        if (this.finalized) {
            return;
        }
        const nextRound = Math.max(
            2,
            (typeof round === 'number' && Number.isFinite(round) && round >= 1
                ? Math.floor(round)
                : this.currentRound) + 1,
        );
        this.currentRound = nextRound;
        if (OUTPUT_MUTATION_TOOLS.has(toolName)) {
            // Cancel any queued streaming preview frame so it cannot overwrite freshly rendered host DOM/iframes.
            this.cancelScheduledFlush();
            const msg = this.getChatMessage();
            if (msg) {
                const activeSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
                const swipes = Array.isArray(msg.swipes) ? (msg.swipes as unknown[]) : undefined;
                const latest =
                    swipes && this.target.swipeId >= 0 && this.target.swipeId < swipes.length
                        ? swipes[this.target.swipeId]
                        : msg.mes;
                if (typeof latest === 'string') {
                    if (activeSwipeId === this.target.swipeId) {
                        this.domSyncedHostText = latest;
                    }
                    if (latest.length > 0) {
                        this.outputPreviewText = latest;
                        this.hasOutputPreview = true;
                    } else if (this.hasOutputPreview) {
                        this.outputPreviewText = '';
                    }
                }
            }
        }
        this.capsuleEl?.setState({
            status: 'retrieving',
            stage: 'waiting_tool_response',
            stageDetail: undefined,
            stageLabel: undefined,
            round: nextRound,
            waitingTasks: [],
            onBypassWaiting: undefined,
            currentStep: t('等待第 {round} 轮响应', { round: nextRound }),
            stepCount: this.stepCount,
            summary: '',
            retryAttempt: undefined,
            retryMaxAttempts: undefined,
            retryReason: undefined,
        });
    }

    /** Sync `<agentic-capsule>` background task indicator after `after_turn` is dispatched. */
    updateBackgroundStatus(
        activeCount: number,
        options?: StreamBackgroundStatusOptions,
    ): void {
        if (!this.capsuleEl) {
            return;
        }
        if (activeCount > 0) {
            this.capsuleEl.setState({
                status: 'background-running',
                stage: undefined,
                stageLabel: undefined,
                waitingTasks: [],
                onBypassWaiting: undefined,
                currentStep: t('正在处理 {count} 个后台任务', { count: activeCount }),
            });
        } else if (this.finalized) {
            if (options?.hasError) {
                this.capsuleEl.setState({
                    status: 'error',
                    stage: undefined,
                    stageLabel: undefined,
                    currentStep: '',
                    ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
                });
            } else {
                const curStatus =
                    typeof this.capsuleEl.getState === 'function'
                        ? this.capsuleEl.getState().status
                        : undefined;
                if (curStatus !== 'error') {
                    this.capsuleEl.setState({
                        status: 'done',
                        stage: undefined,
                        stageLabel: undefined,
                        currentStep: '',
                    });
                }
            }
            if (typeof this.capsuleEl.refreshFromStore === 'function') {
                this.capsuleEl.refreshFromStore();
            }
        }
    }

    /** Return streamed raw text captured so far (or full `/output.md` preview when active). */
    getAccumulatedText(): string {
        if (this.hasOutputPreview) {
            return this.outputPreviewText;
        }
        if (this.action === 'continue') {
            return `${this.existingContent}${this.currentRoundText}`;
        }
        return this.currentRoundText;
    }

    /** Read `/output.md` content already committed into the host target message/swipe slot. */
    getCommittedHostOutput(): string {
        return this.readHostTargetOutput();
    }

    private readHostTargetOutput(msg?: Record<string, unknown>): string {
        const targetMsg = msg ?? this.getChatMessage();
        if (!targetMsg) {
            return '';
        }
        const swipes = Array.isArray(targetMsg.swipes) ? (targetMsg.swipes as unknown[]) : undefined;
        if (this.action === 'swipe') {
            if (
                swipes
                && this.target.swipeId >= 0
                && this.target.swipeId < swipes.length
                && typeof swipes[this.target.swipeId] === 'string'
            ) {
                return swipes[this.target.swipeId] as string;
            }
            return '';
        }
        if (
            swipes
            && this.target.swipeId >= 0
            && this.target.swipeId < swipes.length
            && typeof swipes[this.target.swipeId] === 'string'
        ) {
            return swipes[this.target.swipeId] as string;
        }
        return typeof targetMsg.mes === 'string' ? targetMsg.mes : '';
    }

    /**
     * Commit the final assistant text, persist chat & swipe state, render `display` regex/overrides,
     * and emit native SillyTavern events.
     */
    async finalize(options: StreamSessionFinalizeOptions): Promise<void> {
        if (this.finalized) {
            return;
        }
        this.finalized = true;
        this.cancelScheduledFlush();

        const msg = this.getChatMessage();
        if (msg) {
            this.ensureMesElementAttached(msg, { scroll: false });
            const explicitTrimmed = this.explicitReasoningText.trim();
            const finalReasoningTrimmed = (options.reasoningText ?? '').trim();
            const mergedReasoning = !explicitTrimmed
                ? finalReasoningTrimmed
                : !finalReasoningTrimmed || explicitTrimmed.endsWith(finalReasoningTrimmed)
                  ? explicitTrimmed
                  : `${explicitTrimmed}\n\n${finalReasoningTrimmed}`;

            const { visibleText, reasoningText } = splitStreamingReasoning(
                options.finalText,
                mergedReasoning,
            );

            await this.persistCommittedOutput(msg, visibleText, reasoningText, {
                showSwipeFallback: true,
            });

            const eventName =
                this.action === 'continue'
                    ? event_types.MESSAGE_UPDATED
                    : event_types.MESSAGE_RECEIVED;
            if (eventName) {
                await eventSource.emit(eventName, this.target.messageId, this.action);
            }
            if (event_types.CHARACTER_MESSAGE_RENDERED) {
                await eventSource.emit(
                    event_types.CHARACTER_MESSAGE_RENDERED,
                    this.target.messageId,
                    this.action,
                );
            }
        }

        if (typeof scrollChatToBottom === 'function') {
            scrollChatToBottom();
        }

        this.ensureCapsuleMounted();
        this.capsuleEl?.setState({
            status: options.hasBackgroundTasks ? 'background-running' : 'done',
            stage: undefined,
            stageLabel: undefined,
            round: undefined,
            waitingTasks: [],
            onBypassWaiting: undefined,
            currentStep: options.hasBackgroundTasks ? t('正在处理后台任务') : '',
            stepCount: options.stepCount ?? this.stepCount,
            ...(options.cacheHitRate !== undefined ? { cacheHitRate: options.cacheHitRate } : {}),
            canResume: false,
            interruptedReason: undefined,
            retryAttempt: undefined,
            retryMaxAttempts: undefined,
            retryReason: undefined,
            summary: '',
            errorMessage: '',
            onResume: undefined,
        });
        if (!options.hasBackgroundTasks && typeof this.capsuleEl?.refreshFromStore === 'function') {
            this.capsuleEl.refreshFromStore();
        }
        this.detachEventListener();
    }

    /**
     * Persist salvaged `/output.md` content, render final DOM state, and switch `<agentic-capsule>`
     * to `'interrupted'` with an interactive resume callback.
     */
    async markInterrupted(options: StreamSessionInterruptedOptions): Promise<void> {
        if (this.finalized) {
            return;
        }
        this.finalized = true;
        this.cancelScheduledFlush();

        const isUserStop = options.reason === 'user_stop';
        const msg = this.getChatMessage();
        if (msg) {
            this.ensureMesElementAttached(msg, { scroll: false });
            const effectiveOutput =
                options.currentOutput.trim().length > 0
                    ? options.currentOutput
                    : this.readHostTargetOutput(msg);
            const { visibleText, reasoningText } = splitStreamingReasoning(
                effectiveOutput,
                this.explicitReasoningText,
            );
            await this.persistCommittedOutput(msg, visibleText, reasoningText, {
                showSwipeFallback: true,
                nonBlockingSave: isUserStop,
            });
            if (visibleText.trim().length > 0) {
                if (isUserStop) {
                    void emitMessageRenderedEvent(this.target.messageId, msg).catch(() => {});
                } else {
                    await emitMessageRenderedEvent(this.target.messageId, msg);
                }
            }
        }

        if (typeof scrollChatToBottom === 'function') {
            scrollChatToBottom();
        }

        this.ensureCapsuleMounted();
        this.capsuleEl?.setState({
            status: 'interrupted',
            stage: undefined,
            stageLabel: undefined,
            round: undefined,
            waitingTasks: [],
            onBypassWaiting: undefined,
            canResume: true,
            interruptedReason: options.reason,
            summary: formatInterruptedSummary(options.reason, options.errorMessage),
            currentStep: '',
            errorMessage: options.errorMessage ?? '',
            retryAttempt: undefined,
            retryMaxAttempts: undefined,
            retryReason: undefined,
            stepCount: options.stepCount ?? this.stepCount,
            ...(options.cacheHitRate !== undefined ? { cacheHitRate: options.cacheHitRate } : {}),
            ...(options.onResume ? { onResume: options.onResume } : {}),
        });
        this.detachEventListener();
    }

    /**
     * Abort streaming gracefully: keep partial text if generated (or on `continue`),
     * otherwise cleanly revert the empty placeholder or failed swipe.
     */
    async abort(options: StreamSessionAbortOptions = {}): Promise<void> {
        if (this.finalized) {
            return;
        }
        this.finalized = true;
        this.cancelScheduledFlush();

        const isUserStop = Boolean(options.wasUserStop);
        const partialRaw = this.hasOutputPreview ? this.outputPreviewText : this.currentRoundText;
        const msg = this.getChatMessage();
        const hostOutput = msg ? this.readHostTargetOutput(msg) : '';
        const effectivePartialRaw = partialRaw.trim().length > 0 ? partialRaw : hostOutput;
        const hasPartialText = effectivePartialRaw.trim().length > 0;

        if (this.action === 'continue') {
            if (msg) {
                const combined = this.hasOutputPreview
                    ? partialRaw
                    : partialRaw.trim().length > 0
                      ? `${this.existingContent}${partialRaw}`
                      : hostOutput.trim().length > 0
                        ? hostOutput
                        : this.existingContent;
                const { visibleText, reasoningText } = splitStreamingReasoning(
                    combined,
                    this.explicitReasoningText,
                );
                await this.persistCommittedOutput(msg, visibleText, reasoningText, {
                    nonBlockingSave: isUserStop,
                });
                if (visibleText.trim().length > 0) {
                    if (isUserStop) {
                        void emitMessageRenderedEvent(this.target.messageId, msg).catch(() => {});
                    } else {
                        await emitMessageRenderedEvent(this.target.messageId, msg);
                    }
                }
            }
        } else if (hasPartialText && msg) {
            const { visibleText, reasoningText } = splitStreamingReasoning(
                effectivePartialRaw,
                this.explicitReasoningText,
            );
            await this.persistCommittedOutput(msg, visibleText, reasoningText, {
                showSwipeFallback: this.action === 'swipe',
                nonBlockingSave: isUserStop,
            });
            if (this.action === 'swipe') {
                if (typeof updateSwipeCounter === 'function') {
                    if (isUserStop) {
                        void Promise.resolve(updateSwipeCounter(this.target.messageId)).catch(() => {});
                    } else {
                        await updateSwipeCounter(this.target.messageId);
                    }
                }
                if (typeof refreshSwipeButtons === 'function') {
                    refreshSwipeButtons(true);
                }
            }
            if (visibleText.trim().length > 0) {
                const renderType = this.action === 'swipe' ? 'swipe' : undefined;
                if (isUserStop) {
                    void emitMessageRenderedEvent(this.target.messageId, msg, renderType).catch(() => {});
                } else {
                    await emitMessageRenderedEvent(this.target.messageId, msg, renderType);
                }
            }
        } else if (this.createdNewMessage) {
            if (Array.isArray(chat) && this.target.messageId === chat.length - 1) {
                chat.pop();
            }
            removeMesElement(this.target.messageId);
            this.detachEventListener();
            this.detachStoreListener();
            this.capsuleEl?.remove();
            this.capsuleEl = null;
            if (typeof showSwipeButtons === 'function') {
                showSwipeButtons();
            }
            return;
        } else if (this.action === 'swipe' && msg) {
            this.revertAbortedSwipe(msg);
            if (typeof updateSwipeCounter === 'function') {
                if (isUserStop) {
                    void Promise.resolve(updateSwipeCounter(this.target.messageId)).catch(() => {});
                } else {
                    await updateSwipeCounter(this.target.messageId);
                }
            }
            if (typeof refreshSwipeButtons === 'function') {
                refreshSwipeButtons(true);
            }
            if (typeof showSwipeButtons === 'function') {
                showSwipeButtons();
            }
            const prevSwipeId = this.previousSwipeId ?? 0;
            const revertedTarget: MessageTarget = {
                messageId: this.target.messageId,
                swipeId: prevSwipeId,
            };
            const appStore = this.deps.getAppStore?.();
            appStore?.setActiveTarget(revertedTarget);
            this.ensureCapsuleMounted();
            if (this.capsuleEl) {
                this.capsuleEl.setState({
                    status: 'idle',
                    stage: undefined,
                    stageLabel: undefined,
                    round: undefined,
                    waitingTasks: [],
                    onBypassWaiting: undefined,
                    currentStep: '',
                    summary: '',
                    errorMessage: '',
                    canResume: false,
                    interruptedReason: undefined,
                    retryAttempt: undefined,
                    retryMaxAttempts: undefined,
                    retryReason: undefined,
                    onResume: undefined,
                });
                if (appStore) {
                    this.capsuleDisconnect?.();
                    this.capsuleDisconnect = this.capsuleEl.connectStore(appStore, revertedTarget);
                }
            }
            this.detachEventListener();
            const swipeEventName = (event_types as Record<string, string | undefined>)?.MESSAGE_SWIPED;
            if (swipeEventName && typeof eventSource?.emit === 'function') {
                if (isUserStop) {
                    void eventSource.emit(swipeEventName, this.target.messageId).catch(() => {});
                } else {
                    await eventSource.emit(swipeEventName, this.target.messageId);
                }
            }
            if (isUserStop) {
                void emitMessageRenderedEvent(this.target.messageId, msg, 'swipe').catch(() => {});
            } else {
                await emitMessageRenderedEvent(this.target.messageId, msg, 'swipe');
            }
            return;
        }

        if (typeof showSwipeButtons === 'function') {
            showSwipeButtons();
        }

        this.ensureCapsuleMounted();
        if (this.capsuleEl) {
            if (options.onResume) {
                const interruptReason: InterruptedReason = isUserStop ? 'user_stop' : 'error';
                this.capsuleEl.setState({
                    status: 'interrupted',
                    stage: undefined,
                    stageLabel: undefined,
                    round: undefined,
                    waitingTasks: [],
                    onBypassWaiting: undefined,
                    canResume: true,
                    interruptedReason: interruptReason,
                    summary: formatInterruptedSummary(interruptReason, options.errorMessage),
                    errorMessage: options.errorMessage ?? '',
                    currentStep: '',
                    retryAttempt: undefined,
                    retryMaxAttempts: undefined,
                    retryReason: undefined,
                    stepCount: this.stepCount,
                    onResume: options.onResume,
                });
            } else if (options.errorMessage) {
                this.capsuleEl.setState({
                    status: 'error',
                    stage: undefined,
                    stageLabel: undefined,
                    round: undefined,
                    waitingTasks: [],
                    onBypassWaiting: undefined,
                    errorMessage: options.errorMessage,
                    currentStep: '',
                    summary: '',
                    retryAttempt: undefined,
                    retryMaxAttempts: undefined,
                    retryReason: undefined,
                    stepCount: this.stepCount,
                });
            } else {
                this.capsuleEl.setState({
                    status: options.wasUserStop ? 'idle' : 'done',
                    stage: undefined,
                    stageLabel: undefined,
                    round: undefined,
                    waitingTasks: [],
                    onBypassWaiting: undefined,
                    currentStep: '',
                    summary: '',
                    retryAttempt: undefined,
                    retryMaxAttempts: undefined,
                    retryReason: undefined,
                    stepCount: this.stepCount,
                });
                if (typeof this.capsuleEl.refreshFromStore === 'function') {
                    this.capsuleEl.refreshFromStore();
                }
            }
        }
        this.detachEventListener();
    }

    private getChatMessage(): Record<string, unknown> | undefined {
        if (!Array.isArray(chat)) {
            return undefined;
        }
        return chat[this.target.messageId] as Record<string, unknown> | undefined;
    }

    private mountCapsule(): void {
        if (typeof document === 'undefined') {
            return;
        }
        const mesElement = getMesElement(this.target.messageId);
        if (!mesElement) {
            return;
        }

        registerAgenticCapsuleElement();
        const existing = mesElement.querySelector<AgenticCapsuleElement>('agentic-capsule');
        const capsule =
            existing ?? (document.createElement('agentic-capsule') as AgenticCapsuleElement);
        placeAgenticCapsule(mesElement, capsule, resolveCapsulePosition(this.deps.getSettings()));

        const appStore = this.deps.getAppStore?.();
        if (appStore) {
            this.capsuleDisconnect?.();
            this.capsuleDisconnect = capsule.connectStore(appStore, this.target);
        }

        capsule.setState({
            status: 'retrieving',
            stage: 'preparing',
            stageLabel: undefined,
            waitingTasks: [],
            onBypassWaiting: undefined,
            currentStep: t('正在准备请求...'),
            stepCount: this.stepCount,
            canResume: false,
            interruptedReason: undefined,
            retryAttempt: undefined,
            retryMaxAttempts: undefined,
            retryReason: undefined,
            summary: '',
            errorMessage: '',
            onResume: undefined,
        });
        this.capsuleEl = capsule;
    }

    private attachEventListener(): void {
        this.detachEventListener();
        const appStore = this.deps.getAppStore?.();
        if (appStore?.services?.subscribeEvents) {
            this.eventsUnsubscribe = appStore.services.subscribeEvents((event) => {
                this.handleGenerationEvent(event);
            });
        }

        if (typeof eventSource?.on === 'function') {
            const onHostMessageEvent = (messageId: unknown) => {
                if (this.finalized || messageId !== this.target.messageId) {
                    return;
                }
                // Drop any queued rAF streaming preview frame so it never clobbers host/extension renders (e.g. JS-Slash-Runner iframes).
                this.cancelScheduledFlush();
                const msg = this.getChatMessage();
                if (msg) {
                    const activeSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
                    if (activeSwipeId === this.target.swipeId) {
                        const swipes = Array.isArray(msg.swipes) ? (msg.swipes as unknown[]) : undefined;
                        const latest =
                            swipes && this.target.swipeId >= 0 && this.target.swipeId < swipes.length
                                ? swipes[this.target.swipeId]
                                : msg.mes;
                        if (typeof latest === 'string') {
                            this.domSyncedHostText = latest;
                        }
                    }
                }
            };
            const registeredEvents: string[] = [];
            for (const eventName of [
                event_types.MESSAGE_UPDATED,
                event_types.CHARACTER_MESSAGE_RENDERED,
            ]) {
                if (eventName) {
                    eventSource.on(eventName, onHostMessageEvent);
                    registeredEvents.push(eventName);
                }
            }
            if (registeredEvents.length > 0) {
                this.hostMessageEventUnsubscribe = () => {
                    if (typeof eventSource?.removeListener !== 'function') {
                        return;
                    }
                    for (const eventName of registeredEvents) {
                        eventSource.removeListener(eventName, onHostMessageEvent);
                    }
                };
            }
        }
    }

    private async persistCommittedOutput(
        msg: Record<string, unknown>,
        visibleText: string,
        reasoningText: string,
        options?: { showSwipeFallback?: boolean; nonBlockingSave?: boolean },
    ): Promise<void> {
        if (this.action === 'swipe') {
            msg.swipe_id = this.target.swipeId;
        }
        this.commitSwipeAndMetadata(msg, visibleText, reasoningText);
        const activeSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
        if (activeSwipeId === this.target.swipeId) {
            msg.mes = visibleText;
            this.renderToDom(msg, visibleText, reasoningText, true, true);
            if (typeof syncMesToSwipe === 'function') {
                syncMesToSwipe(this.target.messageId);
            }
        }

        if (typeof updateSwipeCounter === 'function') {
            if (options?.nonBlockingSave) {
                void Promise.resolve(updateSwipeCounter(this.target.messageId)).catch(() => {});
            } else {
                await updateSwipeCounter(this.target.messageId);
            }
        }
        if (typeof refreshSwipeButtons === 'function') {
            refreshSwipeButtons(true);
        } else if (options?.showSwipeFallback && typeof showSwipeButtons === 'function') {
            showSwipeButtons();
        }

        if (options?.nonBlockingSave) {
            if (typeof saveChatDebounced === 'function') {
                saveChatDebounced();
            }
        } else if (typeof saveChatConditional === 'function') {
            await saveChatConditional();
        } else if (typeof saveChatDebounced === 'function') {
            saveChatDebounced();
        }
    }

    private ensureMesElementAttached(
        msg: Record<string, unknown>,
        options?: { scroll?: boolean },
    ): { mesElement: HTMLElement | null; remounted: boolean } {
        if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
            return { mesElement: null, remounted: false };
        }
        let mesElement = getMesElement(this.target.messageId);
        if (mesElement && mesElement.isConnected !== false) {
            ensureMesDomOrder(this.target.messageId);
            return { mesElement, remounted: false };
        }
        const chatContainer = document.querySelector<HTMLElement>('#chat');
        if (
            chatContainer
            && Array.isArray(chat)
            && chat[this.target.messageId]
            && typeof addOneMessage === 'function'
        ) {
            addOneMessage(msg, {
                type: 'normal',
                forceId: this.target.messageId,
                showSwipes: false,
                scroll: options?.scroll ?? false,
            });
            ensureMesDomOrder(this.target.messageId);
            mesElement = getMesElement(this.target.messageId);
            if (mesElement && (!this.capsuleEl || this.capsuleEl.isConnected === false)) {
                this.mountCapsule();
            }
            return { mesElement, remounted: true };
        }
        return { mesElement, remounted: false };
    }

    private ensureCapsuleMounted(): void {
        if (!this.capsuleEl || this.capsuleEl.isConnected === false) {
            this.mountCapsule();
        }
    }

    private detachEventListener(): void {
        this.eventsUnsubscribe?.();
        this.eventsUnsubscribe = undefined;
        this.hostMessageEventUnsubscribe?.();
        this.hostMessageEventUnsubscribe = undefined;
    }

    private detachStoreListener(): void {
        this.capsuleDisconnect?.();
        this.capsuleDisconnect = undefined;
        this.detachEventListener();
    }

    private scheduleFlush(): void {
        this.needsFlush = true;
        if (this.rafHandle !== null) {
            return;
        }
        const schedule =
            typeof requestAnimationFrame === 'function'
                ? requestAnimationFrame
                : (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16) as unknown as number;

        this.rafHandle = schedule(() => {
            this.rafHandle = null;
            if (!this.needsFlush || this.finalized) {
                return;
            }
            this.needsFlush = false;
            this.flushStreamingFrame();
        });
    }

    private cancelScheduledFlush(): void {
        if (this.rafHandle === null) {
            return;
        }
        if (typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this.rafHandle);
        } else {
            clearTimeout(this.rafHandle);
        }
        this.rafHandle = null;
        this.needsFlush = false;
    }

    private flushStreamingFrame(): void {
        const msg = this.getChatMessage();
        if (!msg) {
            return;
        }
        const activeSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
        if (activeSwipeId !== this.target.swipeId) {
            return;
        }
        const { remounted } = this.ensureMesElementAttached(msg, { scroll: false });
        if (remounted) {
            this.domSyncedHostText = null;
        }
        const rawCombined = this.getAccumulatedText();
        const { visibleText, reasoningText } = splitStreamingReasoning(
            rawCombined,
            this.explicitReasoningText,
        );
        this.commitReasoningFields(msg, reasoningText);
        if (this.domSyncedHostText !== null && visibleText === this.domSyncedHostText) {
            if (reasoningText && typeof updateReasoningUI === 'function') {
                const mesElement = getMesElement(this.target.messageId);
                if (mesElement) {
                    updateReasoningUI(mesElement);
                }
            }
            return;
        }
        this.domSyncedHostText = null;
        this.renderToDom(msg, visibleText, reasoningText, false, false);
    }

    private commitReasoningFields(msg: Record<string, unknown>, reasoningText: string): void {
        if (!reasoningText) {
            return;
        }
        const extra = ((msg.extra ??= {}) as Record<string, unknown>);
        extra.reasoning = reasoningText;
        extra.reasoning_type = this.explicitReasoningText.trim()
            ? (ReasoningType?.Model ?? 'model')
            : (ReasoningType?.Parsed ?? 'parsed');
        if (this.reasoningStartMs !== undefined) {
            extra.reasoning_duration = Math.max(
                0,
                (this.reasoningEndMs ?? Date.now()) - this.reasoningStartMs,
            );
        }
    }

    private commitSwipeAndMetadata(
        msg: Record<string, unknown>,
        visibleText: string,
        reasoningText: string,
    ): void {
        this.commitReasoningFields(msg, reasoningText);

        const swipes = Array.isArray(msg.swipes)
            ? (msg.swipes as string[])
            : ((msg.swipes = []) as string[]);
        while (swipes.length <= this.target.swipeId) {
            swipes.push('');
        }
        swipes[this.target.swipeId] = visibleText;

        const swipeInfo = Array.isArray(msg.swipe_info)
            ? (msg.swipe_info as Array<Record<string, unknown>>)
            : ((msg.swipe_info = []) as Array<Record<string, unknown>>);
        while (swipeInfo.length <= this.target.swipeId) {
            swipeInfo.push({});
        }

        const existingInfo = swipeInfo[this.target.swipeId] ?? {};
        swipeInfo[this.target.swipeId] = {
            ...existingInfo,
            send_date: existingInfo.send_date ?? msg.send_date ?? Date.now(),
            gen_started: existingInfo.gen_started ?? new Date(this.startedAt).toISOString(),
            gen_finished: new Date().toISOString(),
            extra: {
                ...((existingInfo.extra as Record<string, unknown> | undefined) ?? {}),
                ...((msg.extra as Record<string, unknown> | undefined) ?? {}),
            },
        };
    }

    private renderToDom(
        msg: Record<string, unknown>,
        visibleText: string,
        reasoningText: string,
        addCopyButtons: boolean,
        isFinal: boolean = true,
    ): void {
        const mesElement = getMesElement(this.target.messageId);
        if (!mesElement) {
            return;
        }

        const baseDisplayText =
            !isFinal && !visibleText && !reasoningText
                ? '...'
                : visibleText;

        const displayRules = collectDisplayRules(this.deps.getSettings());
        const formattedInput =
            displayRules.length > 0
                ? this.deps.substituteMacros(
                      applyRegexRules(baseDisplayText, displayRules, {
                          stage: 'display',
                          sender: 'assistant',
                      }),
                  )
                : baseDisplayText;

        const mesTextEl = mesElement.querySelector<HTMLElement>('.mes_text');
        if (mesTextEl && typeof messageFormatting === 'function') {
            const html = messageFormatting(
                formattedInput,
                typeof msg.name === 'string' ? msg.name : this.deps.identity.charName,
                Boolean(msg.is_system),
                Boolean(msg.is_user),
                this.target.messageId,
            );
            mesTextEl.innerHTML = html;
        } else if (typeof updateMessageBlock === 'function') {
            const rawSnapshot = msg.mes;
            updateMessageBlock(
                this.target.messageId,
                {
                    ...msg,
                    mes: formattedInput,
                    extra: {
                        ...((msg.extra as Record<string, unknown> | undefined) ?? {}),
                        display_text: formattedInput,
                    },
                },
                { rerenderMessage: true },
            );
            if (msg.mes !== rawSnapshot) {
                msg.mes = rawSnapshot;
            }
        }

        if (reasoningText && typeof updateReasoningUI === 'function') {
            updateReasoningUI(mesElement);
        }
        if (addCopyButtons && typeof addCopyToCodeBlocks === 'function') {
            addCopyToCodeBlocks(mesElement);
        }
    }

    private revertAbortedSwipe(msg: Record<string, unknown>): void {
        const rawPrevSwipeId = this.previousSwipeId ?? 0;
        const swipes = Array.isArray(msg.swipes)
            ? (msg.swipes as string[])
            : ((msg.swipes = [typeof msg.mes === 'string' ? msg.mes : '']) as string[]);
        const swipeInfo = Array.isArray(msg.swipe_info)
            ? (msg.swipe_info as Array<Record<string, unknown>>)
            : ((msg.swipe_info = swipes.map(() => ({}))) as Array<Record<string, unknown>>);

        if (this.target.swipeId === swipes.length - 1 && swipes.length > 1) {
            swipes.pop();
        }
        if (this.target.swipeId === swipeInfo.length - 1 && swipeInfo.length > 1) {
            swipeInfo.pop();
        }
        if (swipes.length === 0) {
            swipes.push(this.previousChatSwipeMes ?? (typeof msg.mes === 'string' ? msg.mes : ''));
        }
        while (swipeInfo.length < swipes.length) {
            swipeInfo.push({});
        }

        const prevSwipeId = Math.max(0, Math.min(Math.trunc(rawPrevSwipeId), swipes.length - 1));
        msg.swipe_id = prevSwipeId;
        if (this.previousChatSwipeMes !== undefined) {
            msg.mes = this.previousChatSwipeMes;
            swipes[prevSwipeId] = this.previousChatSwipeMes;
        } else if (typeof swipes[prevSwipeId] === 'string') {
            msg.mes = swipes[prevSwipeId];
        }
        if (this.previousChatSwipeInfo && prevSwipeId < swipeInfo.length) {
            swipeInfo[prevSwipeId] = this.previousChatSwipeInfo;
        }

        if (typeof syncSwipeToMes === 'function') {
            syncSwipeToMes(this.target.messageId, prevSwipeId);
        }

        const mesElement = getMesElement(this.target.messageId);
        if (mesElement && typeof msg.mes === 'string') {
            this.renderToDom(
                msg,
                msg.mes,
                typeof (msg.extra as Record<string, unknown> | undefined)?.reasoning === 'string'
                    ? String((msg.extra as Record<string, unknown>).reasoning)
                    : '',
                true,
                true,
            );
        }
    }
}

/**
 * Restore message text, DOM block, and emit native swipe/render events when a swipe takeover
 * was aborted before `StreamRenderer.beginPlaceholder()` ran (e.g. `preInterceptorAborted`).
 */
export function restorePreAbortedSwipeView(messageId: number): void {
    if (!Array.isArray(chat) || messageId < 0 || messageId >= chat.length) {
        return;
    }
    const msg = chat[messageId] as Record<string, unknown> | undefined;
    if (!msg || msg.is_user || msg.is_system) {
        return;
    }
    const swipes = Array.isArray(msg.swipes) ? (msg.swipes as unknown[]) : undefined;
    const rawSwipeId =
        typeof msg.swipe_id === 'number' && Number.isFinite(msg.swipe_id)
            ? Math.trunc(msg.swipe_id)
            : 0;
    const clampedSwipeId =
        swipes && swipes.length > 0 ? Math.max(0, Math.min(rawSwipeId, swipes.length - 1)) : 0;
    msg.swipe_id = clampedSwipeId;
    if (swipes && typeof swipes[clampedSwipeId] === 'string') {
        msg.mes = swipes[clampedSwipeId];
    }
    if (typeof syncSwipeToMes === 'function') {
        syncSwipeToMes(messageId, clampedSwipeId);
    }
    if (typeof updateMessageBlock === 'function') {
        updateMessageBlock(messageId, msg, { rerenderMessage: true });
    }
    const swipeEventName = (event_types as Record<string, string | undefined>)?.MESSAGE_SWIPED;
    if (swipeEventName && typeof eventSource?.emit === 'function') {
        void eventSource.emit(swipeEventName, messageId).catch(() => {});
    }
    void emitMessageRenderedEvent(messageId, msg, 'swipe').catch(() => {});
}
