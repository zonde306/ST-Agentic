import {
    addCopyToCodeBlocks,
    addOneMessage,
    appendMediaToMessage,
    characters,
    chat,
    chat_metadata,
    deleteMessage,
    getCharacterCardFields,
    getCurrentChatId,
    isChatSaving,
    messageFormatting,
    name1,
    name2,
    refreshSwipeButtons,
    saveChatConditional,
    saveChatDebounced,
    saveSettingsDebounced,
    substituteParams,
    syncMesToSwipe,
    this_chid,
    updateMessageBlock,
    updateViewMessageIds,
} from '@st/script.js';
import * as stScriptModule from '@st/script.js';
import { MEDIA_SOURCE, MEDIA_TYPE } from '@st/scripts/constants.js';
import { eventSource, event_types } from '@st/scripts/events.js';
import { extension_settings, saveMetadataDebounced } from '@st/scripts/extensions.js';
import { selected_group } from '@st/scripts/group-chats.js';
import { user_avatar } from '@st/scripts/personas.js';
import { power_user } from '@st/scripts/power-user.js';
import { updateReasoningUI } from '@st/scripts/reasoning.js';
import { getCharaFilename } from '@st/scripts/utils.js';
import {
    loadWorldInfo,
    METADATA_KEY,
    selected_world_info,
    world_info,
} from '@st/scripts/world-info.js';
import * as stWorldInfoModule from '@st/scripts/world-info.js';

import {
    type CreateChatMessageInput,
    type CreateChatMessageOptions,
    type DeleteChatMessageOptions,
    type DeletedChatMessageSnapshot,
    type EjsEvaluateOptions,
    type EjsFeaturesSnapshot,
    type HostAdminBridge,
    type HostAuthorBridge,
    type HostBridge,
    type HostIdentity,
    type OutputPostprocessHookPayload,
    type OutputProcessInput,
    type OutputProcessResult,
    PROMPT_TRANSFORM_EVENTS,
    type PromptInjectionSession,
    type PromptPreprocessHookPayload,
    type PromptTransformInput,
    type PromptTransformResult,
    type PromptTransformTurnLifecyclePayload,
    type RefreshMessageViewOptions,
    type SerializedPromptInjected,
    type WriteChatMessageOptions,
    createNoopOutputProcessResult,
    createNoopPromptTransformResult,
    createOutputProcessPayload,
    createPromptTransformPayload,
    finalizeOutputProcessPayload,
    finalizePromptTransformPayload,
} from '@/core/bridge';
import { resolveActivePreset } from '@/core/config';
import { AUTO_PROMPT_MACRO_ALIAS_LOWER_SET } from '@/core/context';
import { applyRegexRules } from '@/core/regex';
import type { ChatDataStore } from '@/core/store';
import type {
    ChatAuthorsNote,
    ChatCharacterOverrides,
    ChatMessageSnapshot,
    HostWorldInfoSettings,
    MediaAttachment,
    MessageTarget,
    RawLoreEntry,
    RegexRule,
    ReloadDisplayedMessagesOptions,
    ReloadDisplayedMessagesResult,
    Settings,
    SwipeDataSnapshot,
} from '@/core/types';
import { hashText } from '@/core/utils';
import { detectHostLuminanceFromCssVars } from '@/ui/store';

import {
    AGENTIC_RERENDER_EVENT_TYPE,
    emitMessageRenderedEvent,
    isInternalMessageRenderEmit,
} from './render-events';
import { STAdminBridge } from './st-admin-bridge';
import { STAuthorBridge, convertRawStLoreEntry } from './st-author-bridge';

export const DEFAULT_EXTENSION_SETTINGS_KEY = 'Agentic';
export {
    AGENTIC_RERENDER_EVENT_TYPE,
    emitMessageRenderedEvent,
    isInternalMessageRenderEmit,
};

const VALID_MACRO_IDENTIFIER = /^[a-zA-Z][\w-_]*$/;
const GETVAR_MACRO_PATTERN = /\{\{getvar::([^}]+)\}\}/gi;
const OUTLET_MACRO_PATTERN = /\{\{\s*outlet::([^}]+?)\s*\}\}/gi;
const FILE_MACRO_PATTERN = /\{\{file::([^}]+)\}\}/gi;
const SINGLE_MACRO_TOKEN_PATTERN = /\{\{([^{}]+)\}\}/g;
const PRE_SUBSTITUTE_OVERRIDE_KEYS = new Set(['lastgenerationtype']);
const INLINE_DOUBLE_COLON_MUTATION_RE = /\{\{\s*(?:set|add|inc|dec)var\s*::\s*([^:}]+?)(?:\s*::|\s*\}\})/gi;
const INLINE_SINGLE_COLON_MUTATION_RE = /\{\{\s*(?:set|add|inc|dec)var\s*:\s*([^:}]+?)(?:\s*:|\s*\}\})/gi;
const INLINE_SHORTHAND_MUTATION_RE = /\{\{\s*\.([a-zA-Z_][\w-]*)\s*(?:\+\+|--|[+?-]?=|\|\|=)/g;

function extractInlineMutatedVarNames(text: string): Set<string> {
    const names = new Set<string>();
    if (!text || !text.includes('{{')) {
        return names;
    }
    INLINE_DOUBLE_COLON_MUTATION_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INLINE_DOUBLE_COLON_MUTATION_RE.exec(text)) !== null) {
        const name = match[1]?.trim();
        if (name) {
            names.add(name);
        }
    }
    INLINE_SINGLE_COLON_MUTATION_RE.lastIndex = 0;
    while ((match = INLINE_SINGLE_COLON_MUTATION_RE.exec(text)) !== null) {
        const name = match[1]?.trim();
        if (name) {
            names.add(name);
        }
    }
    INLINE_SHORTHAND_MUTATION_RE.lastIndex = 0;
    while ((match = INLINE_SHORTHAND_MUTATION_RE.exec(text)) !== null) {
        const name = match[1]?.trim();
        if (name) {
            names.add(name);
        }
    }
    return names;
}

const CHARACTER_NON_SETTING_KEYS = new Set(['name', 'avatar']);

export type EvaluateOptionalEjsHook = (
    text: string,
    vars: Record<string, unknown>,
    options?: EjsEvaluateOptions,
) => Promise<string>;

export type CreatePromptInjectionSessionHook = (
    initialSnapshot?: SerializedPromptInjected,
) => { session: PromptInjectionSession; mode: 'native' | 'fallback' };

export type GetEjsFeaturesHook = () => EjsFeaturesSnapshot | null;

export type ReportCompatWarningHook = (code: string, message: string) => void;

export type ExecuteSlashCommandHook = (
    command: string,
    signal?: AbortSignal,
) => Promise<string>;

export interface STHostBridgeOptions {
    extensionKey?: string;
    getStore?: () => ChatDataStore | undefined;
    getSettings?: () => Settings | undefined;
    resolveFileMacroSync?: (path: string) => string;
    evaluateOptionalEjs?: EvaluateOptionalEjsHook;
    createPromptInjectionSession?: CreatePromptInjectionSessionHook;
    getEjsFeatures?: GetEjsFeaturesHook;
    reportCompatWarning?: ReportCompatWarningHook;
    executeSlashCommand?: ExecuteSlashCommandHook;
    setFloatingPrompt?: () => void;
}

function parseNumericUid(rawUid: unknown, fallback: number): number {
    if (typeof rawUid === 'number' && Number.isFinite(rawUid)) {
        return rawUid;
    }
    if (typeof rawUid === 'string') {
        const parsed = Number.parseInt(rawUid, 10);
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }
    return fallback;
}

function cloneChatSnapshot(raw: unknown, index: number): ChatMessageSnapshot {
    const msg = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const swipes = Array.isArray(msg.swipes)
        ? msg.swipes.map((item) => String(item ?? ''))
        : undefined;
    const swipeInfo = Array.isArray(msg.swipe_info)
        ? (msg.swipe_info.map((info) =>
              info && typeof info === 'object' ? { ...(info as Record<string, unknown>) } : {},
          ) as SwipeDataSnapshot[])
        : undefined;
    const extra =
        msg.extra && typeof msg.extra === 'object'
            ? { ...(msg.extra as Record<string, unknown>) }
            : undefined;
    const variables = Array.isArray(msg.variables)
        ? (msg.variables as Record<string, unknown>[])
        : undefined;

    return {
        id: index,
        name: typeof msg.name === 'string' ? msg.name : '',
        isUser: Boolean(msg.is_user),
        ...(msg.is_system !== undefined ? { isSystem: Boolean(msg.is_system) } : {}),
        mes: typeof msg.mes === 'string' ? msg.mes : String(msg.mes ?? ''),
        swipeId: typeof msg.swipe_id === 'number' ? msg.swipe_id : 0,
        ...(swipes ? { swipes } : {}),
        ...(swipeInfo ? { swipeInfo } : {}),
        ...(typeof msg.send_date === 'string' || typeof msg.send_date === 'number'
            ? { sendDate: msg.send_date }
            : {}),
        ...(extra ? { extra } : {}),
        ...(variables ? { variables } : {}),
    };
}

function convertStLoreEntry(worldName: string, rawInput: unknown, fallbackIndex: number): RawLoreEntry {
    return convertRawStLoreEntry(worldName, rawInput, fallbackIndex);
}

function resolveMediaType(mediaType?: MediaAttachment['type']): string {
    switch (mediaType) {
        case 'video':
            return MEDIA_TYPE?.VIDEO ?? 'video';
        case 'audio':
            return MEDIA_TYPE?.AUDIO ?? 'audio';
        case 'image':
        default:
            return MEDIA_TYPE?.IMAGE ?? 'image';
    }
}

function collectDisplayRegexRules(settings?: Settings): RegexRule[] {
    if (!settings) {
        return [];
    }
    const preset = resolveActivePreset(settings);
    return Array.isArray(preset?.regexRules) ? preset.regexRules : [];
}

function wrapWithJQuery(element: HTMLElement): JQuery<HTMLElement> | null {
    const jq = (globalThis as { $?: (target: HTMLElement) => JQuery<HTMLElement> }).$;
    if (typeof jq === 'function') {
        return jq(element);
    }
    return null;
}

function cloneHostValue<T>(value: T): T {
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    try {
        return structuredClone(value);
    } catch {
        return JSON.parse(JSON.stringify(value)) as T;
    }
}

function getOptionalModuleExport<T = unknown>(mod: unknown, key: string): T | undefined {
    if (!mod || typeof mod !== 'object') {
        return undefined;
    }
    try {
        if (!(key in (mod as Record<string, unknown>))) {
            return undefined;
        }
        return (mod as Record<string, unknown>)[key] as T | undefined;
    } catch {
        return undefined;
    }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto === null) {
        return true;
    }
    return (
        Object.prototype.toString.call(value) === '[object Object]' &&
        Object.getPrototypeOf(proto) === null
    );
}

function isNonEmptyPlainRecord(value: unknown): value is Record<string, unknown> {
    return isPlainRecord(value) && Object.keys(value).length > 0;
}

function replaceRecordInPlace(
    target: Record<string, unknown>,
    next: Record<string, unknown>,
): void {
    for (const key of Object.keys(target)) {
        if (!Object.hasOwn(next, key)) {
            delete target[key];
        }
    }
    for (const [key, value] of Object.entries(next)) {
        target[key] = cloneHostValue(value);
    }
}

function getDisplayedChatFirstId(): number | null {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
        return null;
    }
    const ids = Array.from(document.querySelectorAll<HTMLElement>('#chat .mes'))
        .map((el) => Number(el.getAttribute('mesid')))
        .filter((id) => Number.isFinite(id));
    return ids.length > 0 ? Math.min(...ids) : null;
}

function renumberDisplayedChatMessages(startIndex: number): void {
    if (typeof updateViewMessageIds === 'function') {
        // SillyTavern's JS lacks a @param JSDoc for `startIndex`, inferring `null | undefined`.
        (updateViewMessageIds as unknown as (startIndex?: number | null) => void)(startIndex);
        return;
    }
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
        return;
    }
    const elements = Array.from(document.querySelectorAll<HTMLElement>('#chat .mes'));
    elements.forEach((el, index) => {
        const nextId = startIndex + index;
        el.setAttribute('mesid', String(nextId));
        const idEl = el.querySelector<HTMLElement>('.mesIDDisplay');
        if (idEl) {
            idEl.textContent = `#${nextId}`;
        }
        el.classList.toggle('last_mes', index === elements.length - 1);
    });
}

function createHostAbortError(signal: AbortSignal | undefined, fallbackMessage: string): Error {
    const reason = signal?.reason;
    if (reason instanceof Error) {
        if (reason.name === 'AbortError') {
            return reason;
        }
        const err = new Error(reason.message || fallbackMessage, { cause: reason });
        err.name = 'AbortError';
        return err;
    }
    const err = new Error(typeof reason === 'string' && reason.trim() ? reason : fallbackMessage);
    err.name = 'AbortError';
    return err;
}

function raceHostPromiseWithAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal | undefined,
    fallbackMessage: string,
): Promise<T> {
    if (!signal) {
        return promise;
    }
    if (signal.aborted) {
        promise.catch(() => {});
        return Promise.reject(createHostAbortError(signal, fallbackMessage));
    }

    promise.catch(() => {});

    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
            if (settled) {
                return;
            }
            settled = true;
            reject(createHostAbortError(signal, fallbackMessage));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            (val) => {
                if (settled) {
                    return;
                }
                settled = true;
                signal.removeEventListener('abort', onAbort);
                resolve(val);
            },
            (err) => {
                if (settled) {
                    return;
                }
                settled = true;
                signal.removeEventListener('abort', onAbort);
                reject(err);
            },
        );
    });
}

/**
 * Thin SillyTavern implementation of `HostBridge`.
 * Isolates all `@st/*` runtime dependencies behind the core bridge contract.
 */
export class STHostBridge implements HostBridge {
    private readonly extensionKey: string;
    private getStoreFn?: () => ChatDataStore | undefined;
    private getSettingsFn?: () => Settings | undefined;
    private resolveFileMacroSyncFn?: (path: string) => string;
    private setFloatingPromptFn?: () => void;
    private onAgenticSettingsReloadFn?: () => Promise<void> | void;
    private cachedLorebooks = new Map<string, RawLoreEntry[]>();
    private promptTransformDepth = 0;
    private outputProcessDepth = 0;
    private promptPreprocessDepth = 0;
    private outputPostprocessDepth = 0;
    private saveChatEpoch = 0;
    private saveChatDirty = false;
    private saveChatScope: {
        epoch: number;
        chatKey: string | null;
        metadataRef: unknown;
    } | null = null;
    private saveChatFlushPromise: Promise<void> | null = null;
    private extensionSaveDirty = false;
    private extensionSaveFlushPromise: Promise<void> | null = null;

    evaluateOptionalEjs?: EvaluateOptionalEjsHook;
    createPromptInjectionSession?: CreatePromptInjectionSessionHook;
    getEjsFeatures?: GetEjsFeaturesHook;
    reportCompatWarning?: ReportCompatWarningHook;
    executeSlashCommand?: ExecuteSlashCommandHook;
    readonly author: HostAuthorBridge;
    readonly admin: HostAdminBridge;

    constructor(options: STHostBridgeOptions = {}) {
        this.extensionKey = options.extensionKey ?? DEFAULT_EXTENSION_SETTINGS_KEY;
        this.getStoreFn = options.getStore;
        this.getSettingsFn = options.getSettings;
        this.resolveFileMacroSyncFn = options.resolveFileMacroSync;
        this.setFloatingPromptFn = options.setFloatingPrompt;
        if (options.evaluateOptionalEjs) {
            this.evaluateOptionalEjs = options.evaluateOptionalEjs;
        }
        if (options.createPromptInjectionSession) {
            this.createPromptInjectionSession = options.createPromptInjectionSession;
        }
        if (options.getEjsFeatures) {
            this.getEjsFeatures = options.getEjsFeatures;
        }
        if (options.reportCompatWarning) {
            this.reportCompatWarning = options.reportCompatWarning;
        }
        if (options.executeSlashCommand) {
            this.executeSlashCommand = options.executeSlashCommand;
        }
        this.author = new STAuthorBridge({
            getSettings: () => this.getSettingsFn?.(),
            getStore: () => this.getStoreFn?.(),
            onLorebookChanged: () => {
                this.clearLorebookCache();
            },
        });
        this.admin = new STAdminBridge({
            getExecuteSlashCommand: () => this.executeSlashCommand,
            onAgenticSettingsPatched: () => this.onAgenticSettingsReloadFn?.(),
            reloadDisplayedMessages: (opts) => this.reloadDisplayedMessages(opts),
        });
    }

    /** Register a callback invoked when STAdminBridge patches extension_settings.Agentic. */
    setAgenticSettingsReloadHook(hook: () => Promise<void> | void): void {
        this.onAgenticSettingsReloadFn = hook;
    }

    /** Attach `ChatDataStore` after bridge construction. */
    setStore(store: ChatDataStore): void {
        this.getStoreFn = () => store;
    }

    /** Retrieve the attached `ChatDataStore`, if configured. */
    getStore(): ChatDataStore | undefined {
        return this.getStoreFn?.();
    }

    /** Attach a reactive settings getter after bridge construction. */
    setSettingsGetter(getter: () => Settings | undefined): void {
        this.getSettingsFn = getter;
    }

    /** Register synchronous `{{file::path}}` resolver fallback. */
    setFileMacroResolver(resolver: (path: string) => string): void {
        this.resolveFileMacroSyncFn = resolver;
    }

    /** Attach optional host bridges (`ejs-adapter`, `slash-bridge`) without static imports. */
    setOptionalHooks(hooks: {
        evaluateOptionalEjs?: EvaluateOptionalEjsHook;
        createPromptInjectionSession?: CreatePromptInjectionSessionHook;
        getEjsFeatures?: GetEjsFeaturesHook;
        reportCompatWarning?: ReportCompatWarningHook;
        executeSlashCommand?: ExecuteSlashCommandHook;
    }): void {
        if (hooks.evaluateOptionalEjs) {
            this.evaluateOptionalEjs = hooks.evaluateOptionalEjs;
        }
        if (hooks.createPromptInjectionSession) {
            this.createPromptInjectionSession = hooks.createPromptInjectionSession;
        }
        if (hooks.getEjsFeatures) {
            this.getEjsFeatures = hooks.getEjsFeatures;
        }
        if (hooks.reportCompatWarning) {
            this.reportCompatWarning = hooks.reportCompatWarning;
        }
        if (hooks.executeSlashCommand) {
            this.executeSlashCommand = hooks.executeSlashCommand;
        }
    }

    /** Return cached lorebook snapshot map from the latest `listEnabledLorebooks()` scan. */
    getCachedLorebooks(): Map<string, RawLoreEntry[]> {
        return new Map(this.cachedLorebooks);
    }

    /** Clear cached lorebook snapshots and return how many books were cleared. */
    clearLorebookCache(): number {
        const count = this.cachedLorebooks.size;
        this.cachedLorebooks.clear();
        return count;
    }

    /**
     * Safely read SillyTavern's `oai_settings.send_if_empty` text if available on the host,
     * returning `''` when unavailable or blank.
     */
    getSendIfEmpty(): string {
        try {
            const holder = globalThis as {
                SillyTavern?: {
                    getContext?: () =>
                        | {
                              chatCompletionSettings?: { send_if_empty?: unknown };
                              oai_settings?: { send_if_empty?: unknown };
                          }
                        | undefined;
                };
                oai_settings?: { send_if_empty?: unknown };
            };
            const stCtx = holder.SillyTavern?.getContext?.();
            const ctxSettings = stCtx?.chatCompletionSettings ?? stCtx?.oai_settings;
            if (ctxSettings && typeof ctxSettings === 'object') {
                return typeof ctxSettings.send_if_empty === 'string'
                    ? ctxSettings.send_if_empty.trim()
                    : '';
            }
            if (holder.oai_settings && typeof holder.oai_settings === 'object') {
                return typeof holder.oai_settings.send_if_empty === 'string'
                    ? holder.oai_settings.send_if_empty.trim()
                    : '';
            }
            if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
                const textarea = document.querySelector<HTMLTextAreaElement>(
                    '#send_if_empty_textarea',
                );
                if (typeof textarea?.value === 'string') {
                    return textarea.value.trim();
                }
            }
        } catch {
            // Ignore host inspection errors and fall back to empty string.
        }
        return '';
    }

    getChat(): ChatMessageSnapshot[] {
        if (!Array.isArray(chat)) {
            return [];
        }
        return chat.map((entry, idx) => cloneChatSnapshot(entry, idx));
    }

    getMetadata(): Record<string, unknown> {
        if (chat_metadata && typeof chat_metadata === 'object') {
            return chat_metadata as Record<string, unknown>;
        }
        return {};
    }

    saveChatDebounced(): void {
        saveChatDebounced();
    }

    getChatId(): string | null {
        return this.captureActiveChatKey();
    }

    private captureActiveChatKey(): string | null {
        const currentId = typeof getCurrentChatId === 'function' ? getCurrentChatId() : undefined;
        if (typeof currentId === 'string' && currentId) {
            const scopePrefix = selected_group
                ? `group:${String(selected_group)}`
                : `char:${String(this_chid ?? '')}`;
            return `${scopePrefix}:${currentId}`;
        }
        const chid = Number(this_chid);
        if (Number.isInteger(chid) && chid >= 0 && Array.isArray(characters)) {
            const chatFile = characters[chid]?.chat;
            if (typeof chatFile === 'string' && chatFile) {
                return `char:${chid}:${chatFile}`;
            }
        }
        return null;
    }

    private captureSaveScope(): {
        epoch: number;
        chatKey: string | null;
        metadataRef: unknown;
    } {
        return {
            epoch: this.saveChatEpoch,
            chatKey: this.captureActiveChatKey(),
            metadataRef: chat_metadata,
        };
    }

    private isSameSaveScope(scope: {
        epoch: number;
        chatKey: string | null;
        metadataRef: unknown;
    }): boolean {
        return (
            scope.epoch === this.saveChatEpoch
            && scope.chatKey === this.captureActiveChatKey()
            && scope.metadataRef === chat_metadata
        );
    }

    /**
     * Invalidate any queued `saveChatNow()` flush when SillyTavern switches chats
     * so stale metadata cannot be written into a newly loaded chat.
     */
    notifyChatChanged(): void {
        this.saveChatEpoch += 1;
        this.saveChatDirty = false;
        this.saveChatScope = null;
    }

    /**
     * Report whether an immediate or SillyTavern-level chat save is currently pending/in-flight.
     */
    hasPendingChatSave(): boolean {
        return this.saveChatDirty || this.saveChatFlushPromise !== null || Boolean(isChatSaving);
    }

    async saveChatNow(): Promise<void> {
        if (typeof saveChatConditional !== 'function') {
            saveChatDebounced();
            return;
        }

        const scope = this.captureSaveScope();
        this.saveChatDirty = true;
        this.saveChatScope = scope;

        if (!this.saveChatFlushPromise) {
            const flushPromise = Promise.resolve().then(async () => {
                try {
                    while (this.saveChatDirty) {
                        const activeScope = this.saveChatScope;
                        this.saveChatDirty = false;
                        if (!activeScope || !this.isSameSaveScope(activeScope)) {
                            continue;
                        }
                        const deadline = Date.now() + 15_000;
                        while (Boolean(isChatSaving) && Date.now() < deadline) {
                            if (!this.isSameSaveScope(activeScope)) {
                                break;
                            }
                            await new Promise<void>((resolve) => setTimeout(resolve, 50));
                        }
                        if (!this.isSameSaveScope(activeScope) || Boolean(isChatSaving)) {
                            continue;
                        }
                        await saveChatConditional();
                    }
                } finally {
                    if (this.saveChatFlushPromise === flushPromise) {
                        this.saveChatFlushPromise = null;
                    }
                }
            });
            this.saveChatFlushPromise = flushPromise;
        }

        await this.saveChatFlushPromise;
    }

    readMessageVariables(target: MessageTarget): Record<string, unknown> | null {
        if (
            !Array.isArray(chat) ||
            !Number.isInteger(target.messageId) ||
            target.messageId < 0 ||
            target.messageId >= chat.length ||
            !Number.isInteger(target.swipeId) ||
            target.swipeId < 0
        ) {
            return null;
        }
        const msg = chat[target.messageId] as Record<string, unknown> | undefined;
        const variables = msg?.variables;
        if (!Array.isArray(variables) || target.swipeId >= variables.length) {
            return null;
        }
        const slot = variables[target.swipeId];
        return isNonEmptyPlainRecord(slot) ? cloneHostValue(slot) : null;
    }

    writeMessageVariables(target: MessageTarget, vars: Record<string, unknown> | null): boolean {
        if (
            !Array.isArray(chat) ||
            !Number.isInteger(target.messageId) ||
            target.messageId < 0 ||
            target.messageId >= chat.length ||
            !Number.isInteger(target.swipeId) ||
            target.swipeId < 0
        ) {
            return false;
        }
        const msg = chat[target.messageId] as Record<string, unknown> | undefined;
        if (!msg) {
            return false;
        }
        const variables = Array.isArray(msg.variables)
            ? (msg.variables as unknown[])
            : ((msg.variables = []) as unknown[]);
        while (variables.length <= target.swipeId) {
            variables.push({});
        }
        variables[target.swipeId] = isPlainRecord(vars) ? cloneHostValue(vars) : {};
        saveChatDebounced();
        return true;
    }

    readChatVariables(): Record<string, unknown> {
        const meta = chat_metadata as Record<string, unknown> | undefined;
        return isPlainRecord(meta?.variables) ? cloneHostValue(meta.variables) : {};
    }

    writeChatVariables(vars: Record<string, unknown>): void {
        if (!chat_metadata || typeof chat_metadata !== 'object') {
            return;
        }
        const meta = chat_metadata as Record<string, unknown>;
        const target = isPlainRecord(meta.variables)
            ? meta.variables
            : ((meta.variables = {}) as Record<string, unknown>);
        replaceRecordInPlace(target, isPlainRecord(vars) ? vars : {});
        if (typeof saveMetadataDebounced === 'function') {
            saveMetadataDebounced();
        } else {
            saveChatDebounced();
        }
    }

    readGlobalVariables(): Record<string, unknown> {
        const ext = extension_settings as Record<string, unknown> | undefined;
        const varsContainer = ext?.variables as Record<string, unknown> | undefined;
        return isPlainRecord(varsContainer?.global)
            ? cloneHostValue(varsContainer.global)
            : {};
    }

    writeGlobalVariables(vars: Record<string, unknown>): void {
        const ext = extension_settings as Record<string, unknown> | undefined;
        if (!ext || typeof ext !== 'object') {
            return;
        }
        const varsContainer = isPlainRecord(ext.variables)
            ? ext.variables
            : ((ext.variables = {}) as Record<string, unknown>);
        const globalObj = isPlainRecord(varsContainer.global)
            ? varsContainer.global
            : ((varsContainer.global = {}) as Record<string, unknown>);
        replaceRecordInPlace(globalObj, isPlainRecord(vars) ? vars : {});
        this.extensionSaveDirty = true;
        saveSettingsDebounced();
    }

    readChatMessage(target: MessageTarget): string | null {
        if (
            !Array.isArray(chat) ||
            !Number.isInteger(target.messageId) ||
            target.messageId < 0 ||
            target.messageId >= chat.length ||
            !Number.isInteger(target.swipeId) ||
            target.swipeId < 0
        ) {
            return null;
        }
        const msg = chat[target.messageId] as Record<string, unknown> | undefined;
        if (!msg) {
            return null;
        }
        if (Array.isArray(msg.swipes) && target.swipeId < msg.swipes.length) {
            const rawSwipe = msg.swipes[target.swipeId];
            return typeof rawSwipe === 'string' ? rawSwipe : '';
        }
        if (target.swipeId === 0 && (!Array.isArray(msg.swipes) || msg.swipes.length === 0)) {
            return typeof msg.mes === 'string' ? msg.mes : '';
        }
        return null;
    }

    readChatMessageDisplayText(target: MessageTarget): string | null {
        const raw = this.readChatMessage(target);
        if (raw === null) {
            return null;
        }
        const msg = chat[target.messageId] as Record<string, unknown>;
        return this.computeDisplayText(msg, raw);
    }

    async writeChatMessage(
        target: MessageTarget,
        content: string,
        options?: WriteChatMessageOptions,
    ): Promise<void> {
        if (
            !Array.isArray(chat) ||
            !Number.isInteger(target.messageId) ||
            target.messageId < 0 ||
            target.messageId >= chat.length ||
            !Number.isInteger(target.swipeId) ||
            target.swipeId < 0
        ) {
            return;
        }
        const msg = chat[target.messageId] as Record<string, unknown> | undefined;
        if (!msg) {
            return;
        }

        const swipes = Array.isArray(msg.swipes)
            ? (msg.swipes as unknown[])
            : ((msg.swipes = [typeof msg.mes === 'string' ? msg.mes : '']) as unknown[]);
        const swipeInfo = Array.isArray(msg.swipe_info)
            ? (msg.swipe_info as Array<Record<string, unknown>>)
            : ((msg.swipe_info = []) as Array<Record<string, unknown>>);

        while (swipes.length <= target.swipeId) {
            swipes.push('');
        }
        while (swipeInfo.length <= target.swipeId) {
            swipeInfo.push({});
        }

        swipes[target.swipeId] = content;

        const activeSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
        const isActiveSwipe = activeSwipeId === target.swipeId;
        if (isActiveSwipe) {
            msg.mes = content;
            this.renderDisplayView(target.messageId, msg, content);
        }

        saveChatDebounced();

        if (options?.emitEvent && event_types.MESSAGE_UPDATED) {
            await eventSource.emit(event_types.MESSAGE_UPDATED, target.messageId);
        }

        const shouldEmitRenderEvent =
            isActiveSwipe
            && (options?.emitRenderEvent === true
                || (options?.emitEvent === true && options?.emitRenderEvent !== false));
        if (shouldEmitRenderEvent) {
            await emitMessageRenderedEvent(target.messageId, msg);
        }
    }

    async createChatMessage(
        input: CreateChatMessageInput,
        options?: CreateChatMessageOptions,
    ): Promise<ChatMessageSnapshot> {
        if (!Array.isArray(chat)) {
            throw new Error('SillyTavern chat array is not available.');
        }

        const targetIndex = input.insertAt === undefined ? chat.length : Math.floor(input.insertAt);
        if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex > chat.length) {
            throw new Error(
                `Invalid insertAt index ${String(input.insertAt)} for chat length ${chat.length}.`,
            );
        }

        const identity = this.getActiveIdentity();
        const isUser = input.role === 'user';
        const isSystem = input.hidden !== undefined ? Boolean(input.hidden) : input.role === 'system';
        const resolvedName =
            input.name?.trim()
            || (isUser
                ? identity.userName || 'User'
                : input.role === 'system'
                  ? 'System'
                  : identity.charName || 'Assistant');
        const sendDate = input.sendDate ?? new Date().toISOString();
        const swipes =
            Array.isArray(input.swipes) && input.swipes.length > 0
                ? input.swipes.map((s) => String(s ?? ''))
                : [input.content];
        const swipeId =
            input.swipeId !== undefined && Number.isInteger(input.swipeId)
                ? Math.max(0, Math.min(input.swipeId, swipes.length - 1))
                : 0;
        const activeMes = swipes[swipeId] ?? input.content;

        let rawMsg: Record<string, unknown>;
        if (input.rawFields && typeof input.rawFields === 'object') {
            rawMsg = cloneHostValue(input.rawFields);
            if (typeof rawMsg.name !== 'string') {
                rawMsg.name = resolvedName;
            }
            if (rawMsg.is_user === undefined) {
                rawMsg.is_user = isUser;
            }
            if (rawMsg.is_system === undefined) {
                rawMsg.is_system = isSystem;
            }
            if (typeof rawMsg.mes !== 'string') {
                rawMsg.mes = activeMes;
            }
            if (rawMsg.send_date === undefined) {
                rawMsg.send_date = sendDate;
            }
        } else {
            const extra =
                input.extra && typeof input.extra === 'object' ? cloneHostValue(input.extra) : {};
            const swipeInfo: Array<Record<string, unknown>> = Array.isArray(input.swipeInfo)
                ? input.swipeInfo.map((info) =>
                      info && typeof info === 'object'
                          ? cloneHostValue(info as Record<string, unknown>)
                          : {},
                  )
                : [];
            while (swipeInfo.length < swipes.length) {
                swipeInfo.push({
                    send_date: sendDate,
                    extra: cloneHostValue(extra),
                });
            }

            rawMsg = {
                name: resolvedName,
                is_user: isUser,
                is_system: isSystem,
                send_date: sendDate,
                mes: activeMes,
                swipe_id: swipeId,
                swipes,
                swipe_info: swipeInfo,
                extra,
                ...(Array.isArray(input.variables)
                    ? { variables: cloneHostValue(input.variables) }
                    : {}),
            };
        }

        const isAppend = targetIndex === chat.length;
        const hasQuerySelector =
            typeof document !== 'undefined' && typeof document.querySelector === 'function';
        const firstDisplayedId = !isAppend && hasQuerySelector ? getDisplayedChatFirstId() : null;
        const hasAnchorEl =
            !isAppend && hasQuerySelector
                ? Boolean(document.querySelector(`#chat .mes[mesid="${targetIndex}"]`))
                : false;

        if (isAppend) {
            chat.push(rawMsg);
        } else {
            chat.splice(targetIndex, 0, rawMsg);
        }

        if (chat_metadata && typeof chat_metadata === 'object') {
            (chat_metadata as Record<string, unknown>).tainted = true;
        }

        // Update ST chat DOM in-place without reloadCurrentChat() (which emits CHAT_CHANGED and aborts the assistant).
        if (isAppend) {
            if (typeof addOneMessage === 'function') {
                addOneMessage(rawMsg, { scroll: true, showSwipes: true });
            }
        } else if (typeof document !== 'undefined') {
            if (hasAnchorEl) {
                if (typeof addOneMessage === 'function') {
                    addOneMessage(rawMsg, {
                        insertBefore: targetIndex,
                        forceId: targetIndex,
                        scroll: false,
                        showSwipes: true,
                    });
                }
                renumberDisplayedChatMessages(firstDisplayedId ?? targetIndex);
            } else if (firstDisplayedId !== null && targetIndex < firstDisplayedId) {
                renumberDisplayedChatMessages(firstDisplayedId + 1);
            } else if (typeof addOneMessage === 'function') {
                addOneMessage(rawMsg, {
                    forceId: targetIndex,
                    scroll: false,
                    showSwipes: true,
                });
            }
        } else {
            if (typeof addOneMessage === 'function') {
                addOneMessage(rawMsg, {
                    insertBefore: targetIndex,
                    forceId: targetIndex,
                    scroll: false,
                    showSwipes: true,
                });
            }
            renumberDisplayedChatMessages(0);
        }

        if (collectDisplayRegexRules(this.getSettingsFn?.()).length > 0) {
            this.renderDisplayView(
                targetIndex,
                rawMsg,
                typeof rawMsg.mes === 'string' ? rawMsg.mes : '',
            );
        }

        saveChatDebounced();

        if (options?.emitEvent !== false && typeof eventSource?.emit === 'function') {
            if (rawMsg.is_user) {
                if (event_types?.MESSAGE_SENT) {
                    await eventSource.emit(event_types.MESSAGE_SENT, targetIndex);
                }
            } else if (event_types?.MESSAGE_RECEIVED) {
                // Intentionally emit MESSAGE_RECEIVED (not CHARACTER_MESSAGE_RENDERED) so post-turn companion agents do not fire.
                await eventSource.emit(event_types.MESSAGE_RECEIVED, targetIndex, 'extension');
            }
        }

        return cloneChatSnapshot(rawMsg, targetIndex);
    }

    async deleteChatMessage(
        messageId: number,
        options?: DeleteChatMessageOptions,
    ): Promise<DeletedChatMessageSnapshot | null> {
        if (
            !Array.isArray(chat) ||
            !Number.isInteger(messageId) ||
            messageId < 0 ||
            messageId >= chat.length
        ) {
            return null;
        }
        const rawMsg = chat[messageId] as Record<string, unknown> | undefined;
        if (!rawMsg) {
            return null;
        }

        const snapshot = cloneChatSnapshot(rawMsg, messageId);
        const rawMessage = cloneHostValue(rawMsg);

        const mesEl =
            typeof document !== 'undefined' && typeof document.querySelector === 'function'
                ? document.querySelector<HTMLElement>(`#chat .mes[mesid="${messageId}"]`)
                : null;

        if (mesEl && options?.emitEvent !== false && typeof deleteMessage === 'function') {
            const prevLen = chat.length;
            await deleteMessage(messageId, undefined, false, false);
            if (chat.length === prevLen - 1) {
                return { messageId, snapshot, rawMessage };
            }
        }

        const firstDisplayedId =
            typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
                ? getDisplayedChatFirstId()
                : null;

        chat.splice(messageId, 1);

        if (typeof document !== 'undefined') {
            mesEl?.remove();
            if (firstDisplayedId !== null) {
                const nextStart =
                    messageId < firstDisplayedId
                        ? Math.max(0, firstDisplayedId - 1)
                        : firstDisplayedId;
                renumberDisplayedChatMessages(nextStart);
            }
        }

        if (chat_metadata && typeof chat_metadata === 'object') {
            (chat_metadata as Record<string, unknown>).tainted = true;
        }
        if (typeof refreshSwipeButtons === 'function') {
            refreshSwipeButtons();
        }
        saveChatDebounced();

        if (
            options?.emitEvent !== false &&
            event_types?.MESSAGE_DELETED &&
            typeof eventSource?.emit === 'function'
        ) {
            await eventSource.emit(event_types.MESSAGE_DELETED, chat.length);
        }

        return { messageId, snapshot, rawMessage };
    }

    getActiveIdentity(): HostIdentity {
        const currentChar = this.getActiveCharacter();
        const charFile =
            typeof getCharaFilename === 'function' ? getCharaFilename(this_chid) : '';
        const characterAvatar =
            (typeof currentChar?.avatar === 'string' && currentChar.avatar) || charFile || '';

        return {
            userName: typeof name1 === 'string' && name1 ? name1 : 'User',
            charName:
                (typeof name2 === 'string' && name2) ||
                (typeof currentChar?.name === 'string' ? currentChar.name : '') ||
                '',
            characterAvatar,
            personaAvatar: typeof user_avatar === 'string' ? user_avatar : '',
        };
    }

    getCharacterFields(): Record<string, string> {
        const result: Record<string, string> = {};
        const currentChar = this.getActiveCharacter();
        const v2 = (currentChar?.data && typeof currentChar.data === 'object'
            ? currentChar.data
            : {}) as Record<string, unknown>;
        const extensions = (v2.extensions && typeof v2.extensions === 'object'
            ? v2.extensions
            : {}) as Record<string, unknown>;
        const depthPrompt = (extensions.depth_prompt && typeof extensions.depth_prompt === 'object'
            ? extensions.depth_prompt
            : {}) as Record<string, unknown>;
        const sdPrompt = (extensions.sd_character_prompt && typeof extensions.sd_character_prompt === 'object'
            ? extensions.sd_character_prompt
            : {}) as Record<string, unknown>;

        const numericChid = Number(this_chid);
        const cardFields =
            typeof getCharacterCardFields === 'function'
                ? ((getCharacterCardFields({
                      chid: Number.isInteger(numericChid) && numericChid >= 0 ? numericChid : undefined,
                  }) as
                      | Record<string, unknown>
                      | undefined) ?? {})
                : {};

        const pickString = (...candidates: unknown[]): string => {
            for (const candidate of candidates) {
                if (typeof candidate === 'string' && candidate.trim().length > 0) {
                    return candidate;
                }
            }
            for (const candidate of candidates) {
                if (typeof candidate === 'string') {
                    return candidate;
                }
            }
            return '';
        };

        const chatMeta = (chat_metadata && typeof chat_metadata === 'object'
            ? chat_metadata
            : {}) as Record<string, unknown>;
        const pickChatOverride = (value: unknown): string | undefined =>
            typeof value === 'string' && value.trim().length > 0 ? value : undefined;

        const mapped: Record<string, string> = {
            description: pickString(v2.description, currentChar?.description, cardFields.description),
            personality: pickString(v2.personality, currentChar?.personality, cardFields.personality),
            scenario: pickString(
                pickChatOverride(chatMeta.scenario),
                v2.scenario,
                currentChar?.scenario,
                cardFields.scenario,
            ),
            mes_example: pickString(
                pickChatOverride(chatMeta.mes_example),
                v2.mes_example,
                currentChar?.mes_example,
                cardFields.mesExamples,
            ),
            creator_notes: pickString(v2.creator_notes, currentChar?.creatorcomment),
            system_prompt: pickString(
                pickChatOverride(chatMeta.system_prompt),
                v2.system_prompt,
                cardFields.system,
            ),
            post_history_instructions: pickString(
                v2.post_history_instructions,
                cardFields.jailbreak,
            ),
            depth_prompt: pickString(depthPrompt.prompt, cardFields.charDepthPrompt),
            sd_character_prompt: pickString(sdPrompt.positive),
        };

        for (const [key, value] of Object.entries(mapped)) {
            if (!CHARACTER_NON_SETTING_KEYS.has(key) && value.length > 0) {
                result[key] = value;
            }
        }

        return result;
    }

    getPersonaDescription(): string {
        const personaMap = power_user?.persona_descriptions as
            | Record<string, { description?: unknown } | undefined>
            | undefined;
        const avatarKey = typeof user_avatar === 'string' ? user_avatar : '';
        const selected = avatarKey ? personaMap?.[avatarKey] : undefined;
        if (typeof selected?.description === 'string') {
            return selected.description;
        }
        return typeof power_user?.persona_description === 'string'
            ? power_user.persona_description
            : '';
    }

    async listEnabledLorebooks(): Promise<Map<string, RawLoreEntry[]>> {
        const enabledNames = this.collectEnabledLorebookNames();
        const result = new Map<string, RawLoreEntry[]>();
        const nextCache = new Map<string, RawLoreEntry[]>();

        await Promise.all(
            enabledNames.map(async (bookName) => {
                try {
                    const data = (await loadWorldInfo(bookName)) as
                        | { entries?: Record<string, unknown> | unknown[] }
                        | null
                        | undefined;
                    if (!data?.entries) {
                        result.set(bookName, []);
                        nextCache.set(bookName, []);
                        return;
                    }

                    const entries: RawLoreEntry[] = Array.isArray(data.entries)
                        ? data.entries.map((entry, index) =>
                              convertStLoreEntry(bookName, entry, index),
                          )
                        : Object.entries(data.entries).map(([uidKey, entry], index) =>
                              convertStLoreEntry(
                                  bookName,
                                  entry,
                                  parseNumericUid(uidKey, index),
                              ),
                          );

                    result.set(bookName, entries);
                    nextCache.set(bookName, entries);
                } catch (error) {
                    console.warn(`[ST-Agentic] Failed to load lorebook "${bookName}":`, error);
                }
            }),
        );

        this.cachedLorebooks = nextCache;
        return result;
    }

    getWorldInfoSettings(): HostWorldInfoSettings {
        let snapshot: Record<string, unknown> | undefined;
        const getSettingsFn = getOptionalModuleExport<unknown>(
            stWorldInfoModule,
            'getWorldInfoSettings',
        );
        if (typeof getSettingsFn === 'function') {
            try {
                const raw = (getSettingsFn as () => unknown)();
                if (isPlainRecord(raw)) {
                    snapshot = raw;
                }
            } catch {
                // Fall back to direct module properties & ST defaults.
            }
        }

        const readField = (key: string): unknown =>
            snapshot && Object.prototype.hasOwnProperty.call(snapshot, key)
                ? snapshot[key]
                : getOptionalModuleExport<unknown>(stWorldInfoModule, key);

        const readNum = (key: string, fallback: number): number => {
            const val = readField(key);
            if (typeof val === 'number' && Number.isFinite(val)) {
                return val;
            }
            if (typeof val === 'string' && val.trim() !== '') {
                const parsed = Number(val);
                if (Number.isFinite(parsed)) {
                    return parsed;
                }
            }
            return fallback;
        };
        const readBool = (key: string, fallback: boolean): boolean => {
            const val = readField(key);
            return typeof val === 'boolean' ? val : fallback;
        };

        return {
            scanDepth: Math.max(0, Math.trunc(readNum('world_info_depth', 2))),
            recursive: readBool('world_info_recursive', false),
            maxRecursionSteps: Math.max(0, Math.trunc(readNum('world_info_max_recursion_steps', 0))),
            caseSensitive: readBool('world_info_case_sensitive', false),
            matchWholeWords: readBool('world_info_match_whole_words', false),
            useGroupScoring: readBool('world_info_use_group_scoring', false),
            minActivations: Math.max(0, Math.trunc(readNum('world_info_min_activations', 0))),
            minActivationsDepthMax: Math.max(
                0,
                Math.trunc(readNum('world_info_min_activations_depth_max', 0)),
            ),
            budgetPercent: Math.max(0, readNum('world_info_budget', 25)),
            budgetCap: Math.max(0, Math.trunc(readNum('world_info_budget_cap', 0))),
        };
    }

    readAuthorsNote(): ChatAuthorsNote {
        const meta = this.getMetadata();
        const extRoot = extension_settings as Record<string, unknown> | undefined;
        const extNote = isPlainRecord(extRoot?.note) ? extRoot.note : {};

        const readInt = (primary: unknown, secondary: unknown, fallback: number): number => {
            if (typeof primary === 'number' && Number.isFinite(primary)) {
                return Math.trunc(primary);
            }
            if (typeof primary === 'string' && primary.trim() !== '') {
                const parsed = Number(primary);
                if (Number.isFinite(parsed)) {
                    return Math.trunc(parsed);
                }
            }
            if (typeof secondary === 'number' && Number.isFinite(secondary)) {
                return Math.trunc(secondary);
            }
            return fallback;
        };

        return {
            prompt:
                typeof meta.note_prompt === 'string'
                    ? meta.note_prompt
                    : typeof extNote.default === 'string'
                      ? extNote.default
                      : '',
            interval: Math.max(0, readInt(meta.note_interval, extNote.defaultInterval, 1)),
            depth: Math.max(0, readInt(meta.note_depth, extNote.defaultDepth, 4)),
            position: readInt(meta.note_position, extNote.defaultPosition, 1),
            role: readInt(meta.note_role, extNote.defaultRole, 0),
        };
    }

    async writeAuthorsNote(note: Partial<ChatAuthorsNote>): Promise<void> {
        if (chat_metadata && typeof chat_metadata === 'object') {
            const meta = chat_metadata as Record<string, unknown>;
            if (note.prompt !== undefined) {
                meta.note_prompt = String(note.prompt);
            }
            if (note.interval !== undefined && Number.isFinite(Number(note.interval))) {
                meta.note_interval = Math.max(0, Math.trunc(Number(note.interval)));
            }
            if (note.depth !== undefined && Number.isFinite(Number(note.depth))) {
                meta.note_depth = Math.max(0, Math.trunc(Number(note.depth)));
            }
            if (note.position !== undefined && Number.isFinite(Number(note.position))) {
                meta.note_position = Math.trunc(Number(note.position));
            }
            if (note.role !== undefined && Number.isFinite(Number(note.role))) {
                meta.note_role = Math.trunc(Number(note.role));
            }
        }

        const current = this.readAuthorsNote();

        if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
            const promptEl = document.querySelector<HTMLTextAreaElement | HTMLInputElement>(
                '#extension_floating_prompt',
            );
            if (promptEl) {
                promptEl.value = current.prompt;
            }
            const intervalEl = document.querySelector<HTMLInputElement>('#extension_floating_interval');
            if (intervalEl) {
                intervalEl.value = String(current.interval);
            }
            const depthEl = document.querySelector<HTMLInputElement>('#extension_floating_depth');
            if (depthEl) {
                depthEl.value = String(current.depth);
            }
            const roleEl = document.querySelector<HTMLSelectElement | HTMLInputElement>(
                '#extension_floating_role',
            );
            if (roleEl) {
                roleEl.value = String(current.role);
            }
            const posRadio = document.querySelector<HTMLInputElement>(
                `input[name="extension_floating_position"][value="${current.position}"]`,
            );
            if (posRadio) {
                posRadio.checked = true;
            }
        }

        let calledSetFloatingPrompt = false;
        if (typeof this.setFloatingPromptFn === 'function') {
            this.setFloatingPromptFn();
            calledSetFloatingPrompt = true;
        } else {
            const globalFn = (globalThis as { setFloatingPrompt?: unknown }).setFloatingPrompt;
            if (typeof globalFn === 'function') {
                try {
                    (globalFn as () => void)();
                    calledSetFloatingPrompt = true;
                } catch {
                    // Ignore host floating prompt sync errors.
                }
            }
        }

        if (!calledSetFloatingPrompt && typeof window !== 'undefined') {
            try {
                const authorsNoteUrl = '/scripts/authors-note.js';
                const authorsNoteMod = (await import(
                    /* webpackIgnore: true */ authorsNoteUrl
                )) as {
                    setFloatingPrompt?: () => void;
                };
                if (typeof authorsNoteMod?.setFloatingPrompt === 'function') {
                    authorsNoteMod.setFloatingPrompt();
                    calledSetFloatingPrompt = true;
                }
            } catch {
                // Ignore when ST authors-note module is unavailable in headless/test runs.
            }
        }

        if (!calledSetFloatingPrompt) {
            const ctxSetExtPrompt = (
                globalThis as {
                    SillyTavern?: { getContext?: () => { setExtensionPrompt?: unknown } | undefined };
                }
            ).SillyTavern?.getContext?.()?.setExtensionPrompt;
            const setExtPromptFn =
                getOptionalModuleExport<unknown>(stScriptModule, 'setExtensionPrompt')
                ?? ctxSetExtPrompt;
            if (typeof setExtPromptFn === 'function') {
                const extRoot = extension_settings as Record<string, unknown> | undefined;
                const extNote = isPlainRecord(extRoot?.note) ? extRoot.note : {};
                const enabled = current.interval > 0;
                (
                    setExtPromptFn as (
                        key: string,
                        value: string,
                        position: number,
                        depth: number,
                        scan?: boolean,
                        role?: number,
                    ) => void
                )(
                    '2_floating_prompt',
                    enabled ? current.prompt : '',
                    enabled ? current.position : -1,
                    current.depth,
                    Boolean(extNote.allowWIScan),
                    current.role,
                );
            }
        }

        if (typeof saveMetadataDebounced === 'function') {
            saveMetadataDebounced();
        } else {
            const saveMetadataFn = getOptionalModuleExport<unknown>(stScriptModule, 'saveMetadata');
            if (typeof saveMetadataFn === 'function') {
                await (saveMetadataFn as () => Promise<void> | void)();
            } else {
                saveChatDebounced();
            }
        }
    }

    readChatCharacterOverrides(): ChatCharacterOverrides {
        const meta = this.getMetadata();
        const result: ChatCharacterOverrides = {};
        if (typeof meta.system_prompt === 'string' && meta.system_prompt.length > 0) {
            result.system_prompt = meta.system_prompt;
        }
        if (typeof meta.scenario === 'string' && meta.scenario.length > 0) {
            result.scenario = meta.scenario;
        }
        if (typeof meta.mes_example === 'string' && meta.mes_example.length > 0) {
            result.mes_example = meta.mes_example;
        }
        return result;
    }

    async writeChatCharacterOverrides(overrides: Partial<ChatCharacterOverrides>): Promise<void> {
        if (chat_metadata && typeof chat_metadata === 'object') {
            const meta = chat_metadata as Record<string, unknown>;
            if (overrides.system_prompt !== undefined) {
                meta.system_prompt = String(overrides.system_prompt);
            }
            if (overrides.scenario !== undefined) {
                meta.scenario = String(overrides.scenario);
            }
            if (overrides.mes_example !== undefined) {
                meta.mes_example = String(overrides.mes_example);
            }
        }

        const saveMetadataFn = getOptionalModuleExport<unknown>(stScriptModule, 'saveMetadata');
        if (typeof saveMetadataFn === 'function') {
            await (saveMetadataFn as () => Promise<void> | void)();
        } else if (typeof saveMetadataDebounced === 'function') {
            saveMetadataDebounced();
        } else {
            saveChatDebounced();
        }
    }

    getChatWorldName(): string | null {
        const meta = this.getMetadata();
        const metadataKey = typeof METADATA_KEY === 'string' && METADATA_KEY ? METADATA_KEY : 'world_info';
        const raw = meta[metadataKey];
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        return trimmed || null;
    }

    async setChatWorldName(bookName: string | null): Promise<void> {
        const metadataKey = typeof METADATA_KEY === 'string' && METADATA_KEY ? METADATA_KEY : 'world_info';
        const trimmed = typeof bookName === 'string' ? bookName.trim() : '';

        if (chat_metadata && typeof chat_metadata === 'object') {
            const meta = chat_metadata as Record<string, unknown>;
            if (trimmed) {
                meta[metadataKey] = trimmed;
            } else {
                delete meta[metadataKey];
            }
        }

        if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
            document.querySelectorAll<HTMLElement>('.chat_lorebook_button').forEach((btn) => {
                btn.classList?.toggle?.('world_set', Boolean(trimmed));
            });
        }

        this.clearLorebookCache();

        const saveMetadataFn = getOptionalModuleExport<unknown>(stScriptModule, 'saveMetadata');
        if (typeof saveMetadataFn === 'function') {
            await (saveMetadataFn as () => Promise<void> | void)();
        } else if (typeof saveMetadataDebounced === 'function') {
            saveMetadataDebounced();
        } else {
            saveChatDebounced();
        }
    }

    substituteMacros(text: string, overrides?: Record<string, string>): string {
        if (!text) {
            return '';
        }
        if (!text.includes('{{')) {
            return text;
        }

        let working = text;
        const dynamicMacros: Record<string, string> = {};
        const fallbackMap = new Map<string, string>();
        const preSubstituteMap = new Map<string, string>();

        if (overrides) {
            const presentTemplateMacros = new Set<string>();
            for (const match of working.matchAll(SINGLE_MACRO_TOKEN_PATTERN)) {
                presentTemplateMacros.add(match[1].trim().toLowerCase());
            }

            const varOverrides = new Map<string, string>();
            const outletOverrides = new Map<string, string>();
            let hasOutletTable = false;
            for (const [key, value] of Object.entries(overrides)) {
                if (key === '__has_outlet_table__') {
                    hasOutletTable = value === '1';
                    continue;
                }
                if (key.startsWith('outlet:')) {
                    outletOverrides.set(key.slice(7), value);
                    continue;
                }
                if (key.startsWith('var:')) {
                    varOverrides.set(key.slice(4), value);
                    continue;
                }
                const lowerKey = key.toLowerCase();
                if (AUTO_PROMPT_MACRO_ALIAS_LOWER_SET.has(lowerKey)) {
                    if (presentTemplateMacros.has(lowerKey)) {
                        fallbackMap.set(lowerKey, value);
                    }
                    continue;
                }
                if (PRE_SUBSTITUTE_OVERRIDE_KEYS.has(lowerKey)) {
                    preSubstituteMap.set(lowerKey, value);
                    continue;
                }
                if (VALID_MACRO_IDENTIFIER.test(key)) {
                    dynamicMacros[key] = value;
                }
                if (presentTemplateMacros.has(lowerKey)) {
                    fallbackMap.set(lowerKey, value);
                }
            }

            if (hasOutletTable || outletOverrides.size > 0) {
                working = working.replace(OUTLET_MACRO_PATTERN, (_full, rawOutletKey: string) => {
                    const key = rawOutletKey.trim();
                    return outletOverrides.get(key) ?? '';
                });
            }

            if (varOverrides.size > 0) {
                const inlineMutated = extractInlineMutatedVarNames(working);
                working = working.replace(GETVAR_MACRO_PATTERN, (full, rawVarName: string) => {
                    const name = rawVarName.trim();
                    if (inlineMutated.has(name)) {
                        return full;
                    }
                    return varOverrides.has(name) ? (varOverrides.get(name) ?? '') : full;
                });
            }

            if (preSubstituteMap.size > 0 && working.includes('{{')) {
                working = working.replace(SINGLE_MACRO_TOKEN_PATTERN, (match, rawKey: string) => {
                    const lower = rawKey.trim().toLowerCase();
                    return preSubstituteMap.has(lower) ? (preSubstituteMap.get(lower) ?? '') : match;
                });
            }
        }

        const hasDynamicMacros = Object.keys(dynamicMacros).length > 0;
        if (!hasDynamicMacros) {
            working = substituteParams(working);
        } else if (substituteParams.length >= 2) {
            working = (substituteParams as (...args: unknown[]) => string)(
                working,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                dynamicMacros,
            );
        } else {
            working = substituteParams(working, { dynamicMacros });
        }

        if (this.resolveFileMacroSyncFn && FILE_MACRO_PATTERN.test(working)) {
            FILE_MACRO_PATTERN.lastIndex = 0;
            const resolveFile = this.resolveFileMacroSyncFn;
            working = working.replace(FILE_MACRO_PATTERN, (_full, rawPath: string) =>
                resolveFile(rawPath.trim()),
            );
        }

        if (fallbackMap.size > 0 && working.includes('{{')) {
            working = working.replace(SINGLE_MACRO_TOKEN_PATTERN, (match, rawKey: string) => {
                const lower = rawKey.trim().toLowerCase();
                return fallbackMap.has(lower) ? (fallbackMap.get(lower) ?? '') : match;
            });
        }

        return working;
    }

    async attachMediaToMessage(target: MessageTarget, media: MediaAttachment): Promise<void> {
        if (!Array.isArray(chat) || target.messageId < 0 || target.messageId >= chat.length) {
            return;
        }

        const msg = chat[target.messageId] as Record<string, unknown> | undefined;
        if (!msg) {
            return;
        }

        const extraSource =
            media.extra && typeof media.extra.source === 'string'
                ? media.extra.source
                : undefined;
        const stMedia = {
            url: media.url,
            type: resolveMediaType(media.type),
            title: media.caption ?? media.name ?? '',
            source: extraSource ?? MEDIA_SOURCE?.GENERATED ?? 'generated',
        };

        const activeSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
        const swipeInfoList = Array.isArray(msg.swipe_info)
            ? (msg.swipe_info as Array<Record<string, unknown>>)
            : undefined;

        if (swipeInfoList && target.swipeId >= 0 && target.swipeId < swipeInfoList.length) {
            const targetSwipeInfo = (swipeInfoList[target.swipeId] ??= {});
            const swipeExtra = ((targetSwipeInfo.extra ??= {}) as Record<string, unknown>);
            const swipeMedia = Array.isArray(swipeExtra.media)
                ? (swipeExtra.media as Array<{ url?: string }>)
                : ((swipeExtra.media = []) as Array<{ url?: string }>);
            if (!swipeMedia.some((item) => item.url === stMedia.url)) {
                swipeMedia.push({ ...stMedia });
            }
        }

        if (activeSwipeId !== target.swipeId) {
            saveChatDebounced();
            return;
        }

        const msgExtra = ((msg.extra ??= {}) as Record<string, unknown>);
        const mediaList = Array.isArray(msgExtra.media)
            ? (msgExtra.media as Array<{ url?: string }>)
            : ((msgExtra.media = []) as Array<{ url?: string }>);

        if (mediaList.some((item) => item.url === stMedia.url)) {
            return;
        }

        mediaList.push(stMedia);

        if (typeof document !== 'undefined' && typeof appendMediaToMessage === 'function') {
            const mesElement = document.querySelector<HTMLElement>(
                `#chat .mes[mesid="${target.messageId}"]`,
            );
            const jqElement = mesElement ? wrapWithJQuery(mesElement) : null;
            if (jqElement) {
                appendMediaToMessage(msg, jqElement);
            }
        }

        if (typeof syncMesToSwipe === 'function') {
            syncMesToSwipe();
        }
        saveChatDebounced();
    }

    async refreshMessageView(
        target: MessageTarget,
        options?: RefreshMessageViewOptions,
    ): Promise<void> {
        if (!Array.isArray(chat) || target.messageId < 0 || target.messageId >= chat.length) {
            return;
        }

        const msg = chat[target.messageId] as Record<string, unknown> | undefined;
        if (!msg) {
            return;
        }

        const activeSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
        if (activeSwipeId !== target.swipeId) {
            return;
        }

        const swipes = Array.isArray(msg.swipes) ? (msg.swipes as unknown[]) : undefined;
        if (
            swipes
            && swipes.length > 0
            && (target.swipeId < 0 || target.swipeId >= swipes.length)
        ) {
            return;
        }
        const swipeRaw =
            swipes && target.swipeId >= 0 && target.swipeId < swipes.length
                ? swipes[target.swipeId]
                : undefined;
        const baseText =
            typeof swipeRaw === 'string'
                ? swipeRaw
                : typeof msg.mes === 'string'
                  ? msg.mes
                  : '';

        const displayText = this.computeDisplayText(msg, baseText);
        if (options?.onlyIfTransformed && displayText === baseText) {
            return;
        }

        const _k = `m${target.messageId}`;
        const _g = (globalThis as Record<string, unknown>);
        const _m = (_g.__dbgRefresh ??= {}) as Record<string, number>;
        _m[_k] = (_m[_k] ?? 0) + 1;
        console.log('[ST-Agentic][dbg] refresh#', _k, _m[_k], 'emit=', options?.emitRenderEvent,
            'onlyIfTransformed=', options?.onlyIfTransformed,
            'stack=', new Error().stack?.split('\n').slice(2, 7).map((l) => l.trim()).join(' <- '));
        this.renderDisplayView(target.messageId, msg, baseText, displayText);
        if (options?.emitRenderEvent) {
            await emitMessageRenderedEvent(target.messageId, msg);
            // Third-party renderers keep live DOM (iframes) inside `.mes_text` and cache the
            // container nodes they mounted into, keyed by messageId. Rebuilding the markup
            // invalidates those cached nodes while the renderer still believes the floor is
            // already mounted, so it silently skips re-rendering. Re-inserting the floor element
            // is the same signal SillyTavern itself produces when it swaps a message block, which
            // renderers already listen for and handle by remounting the floor from scratch.
            this.reinsertMessageElementForRemount(target.messageId);
        }
    }

    /**
     * Detach and re-attach a single `.mes` element so DOM-observing renderers treat the floor as
     * freshly mounted (mirrors SillyTavern's own message-block replacement).
     */
    private reinsertMessageElementForRemount(messageId: number): void {
        if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
            return;
        }
        const mesElement = document.querySelector<HTMLElement>(`#chat .mes[mesid="${messageId}"]`);
        const parent = mesElement?.parentElement;
        if (!mesElement || !parent) {
            return;
        }
        if (!mesElement.querySelector('.TH-render, iframe')) {
            return;
        }
        const counts = () => ({
            pre: mesElement.querySelectorAll('.mes_text pre').length,
            iframe: mesElement.querySelectorAll('.mes_text iframe').length,
            thRender: mesElement.querySelectorAll('.TH-render').length,
        });
        console.log('[ST-Agentic][dbg] before-reinsert', messageId, counts());
        const nextSibling = mesElement.nextSibling;
        parent.removeChild(mesElement);
        parent.insertBefore(mesElement, nextSibling);
        console.log('[ST-Agentic][dbg] after-reinsert', messageId, counts());
        requestAnimationFrame(() => {
            console.log('[ST-Agentic][dbg] reinsert+rAF', messageId, counts());
            setTimeout(() => console.log('[ST-Agentic][dbg] reinsert+300', messageId, counts()), 300);
        });
    }

    async refreshRenderedMessageView(
        target: MessageTarget,
        options?: RefreshMessageViewOptions,
    ): Promise<void> {
        await this.refreshMessageView(target, {
            ...options,
            emitRenderEvent: options?.emitRenderEvent ?? true,
        });
    }

    async reloadDisplayedMessages(
        options?: ReloadDisplayedMessagesOptions,
    ): Promise<ReloadDisplayedMessagesResult> {
        if (!Array.isArray(chat) || chat.length === 0) {
            return {
                reloadedIds: [],
                skippedIds: Array.isArray(options?.messageIds) ? [...options.messageIds] : [],
                emittedEvents: 0,
            };
        }

        const limit =
            typeof options?.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
                ? Math.min(100, Math.floor(options.limit))
                : 50;
        const emitUpdateEvent = options?.emitUpdateEvent !== false;

        let candidateIds: number[] = [];
        if (Array.isArray(options?.messageIds) && options.messageIds.length > 0) {
            const seen = new Set<number>();
            for (const rawId of options.messageIds) {
                if (typeof rawId === 'number' && Number.isInteger(rawId) && !seen.has(rawId)) {
                    seen.add(rawId);
                    candidateIds.push(rawId);
                }
            }
        } else {
            if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
                const domIds = Array.from(document.querySelectorAll<HTMLElement>('#chat .mes[mesid]'))
                    .map((el) => Number.parseInt(el.getAttribute('mesid') ?? '', 10))
                    .filter((id) => Number.isInteger(id) && id >= 0 && id < chat.length)
                    .sort((a, b) => a - b);
                if (domIds.length > 0) {
                    candidateIds = Array.from(new Set(domIds)).slice(-limit);
                }
            }
            if (candidateIds.length === 0) {
                const start = Math.max(0, chat.length - limit);
                for (let id = start; id < chat.length; id += 1) {
                    candidateIds.push(id);
                }
            }
        }

        const reloadedIds: number[] = [];
        const skippedIds: number[] = [];
        let emittedEvents = 0;

        for (const messageId of candidateIds) {
            if (!Number.isInteger(messageId) || messageId < 0 || messageId >= chat.length) {
                skippedIds.push(messageId);
                continue;
            }
            const msg = chat[messageId] as Record<string, unknown> | undefined;
            if (!msg) {
                skippedIds.push(messageId);
                continue;
            }
            const swipeId = typeof msg.swipe_id === 'number' && msg.swipe_id >= 0 ? msg.swipe_id : 0;
            await this.refreshMessageView({ messageId, swipeId });
            reloadedIds.push(messageId);

            // Emit MESSAGE_UPDATED (NEVER CHARACTER_MESSAGE_RENDERED or CHAT_CHANGED)
            // so JS-Slash-Runner re-mounts frontend iframes without firing after_turn hooks.
            if (emitUpdateEvent && event_types?.MESSAGE_UPDATED && typeof eventSource?.emit === 'function') {
                await eventSource.emit(event_types.MESSAGE_UPDATED, messageId);
                emittedEvents += 1;
            }
        }

        return {
            reloadedIds,
            skippedIds,
            emittedEvents,
        };
    }

    private computeDisplayText(msg: Record<string, unknown>, rawText: string): string {
        const settings = this.getSettingsFn?.();
        const regexRules = collectDisplayRegexRules(settings);
        const sender = msg.is_user ? 'user' : 'assistant';
        return regexRules.length > 0
            ? this.substituteMacros(
                  applyRegexRules(rawText, regexRules, {
                      stage: 'display',
                      sender,
                  }),
              )
            : rawText;
    }

    /**
     * Render raw markdown into `.mes_text` with transient `display`-stage regexes and macros.
     * Never writes transformed HTML/display text back to `msg.mes` or `msg.swipes`.
     */
    private renderDisplayView(
        messageId: number,
        msg: Record<string, unknown>,
        rawText: string,
        precomputedDisplayText?: string,
    ): void {
        const displayText = precomputedDisplayText ?? this.computeDisplayText(msg, rawText);

        if (typeof document === 'undefined') {
            return;
        }

        const mesElement = document.querySelector<HTMLElement>(
            `#chat .mes[mesid="${messageId}"]`,
        );
        if (!mesElement) {
            return;
        }

        const rawMesSnapshot = msg.mes;
        const mesTextEl = mesElement.querySelector<HTMLElement>('.mes_text');
        let rendered = false;
        if (mesTextEl && typeof messageFormatting === 'function') {
            // Full replace (never patch): a partial update leaves extension-rendered DOM inside
            // `.mes_text` (e.g. `<div class="TH-render">` wrappers holding live iframes) without its
            // `<pre>` source, so the next render event duplicates the iframe instead of re-mounting it.
            const html = messageFormatting(
                displayText,
                typeof msg.name === 'string' ? msg.name : '',
                Boolean(msg.is_system),
                Boolean(msg.is_user),
                messageId,
            );
            mesTextEl.innerHTML = html;
            rendered = true;
        } else if (typeof updateMessageBlock === 'function') {
            const displayProxy = {
                ...msg,
                mes: displayText,
                extra: {
                    ...((msg.extra as Record<string, unknown> | undefined) ?? {}),
                    display_text: displayText,
                },
            };
            updateMessageBlock(messageId, displayProxy, { rerenderMessage: true });
            rendered = true;
            if (msg.mes !== rawMesSnapshot) {
                msg.mes = rawMesSnapshot;
            }
        }

        if (rendered) {
            // Host-side re-renders (`message_formatting` regex, `MESSAGE_UPDATED` listeners such as
            // JS-Slash-Runner) read `extra.display_text` first, so a stale value would resurrect the
            // pre-write HTML. Keep the field in sync with what was just rendered.
            const msgExtra = ((msg.extra ??= {}) as Record<string, unknown>);
            if (msgExtra.display_text !== displayText) {
                msgExtra.display_text = displayText;
            }
        }

        if (typeof updateReasoningUI === 'function') {
            updateReasoningUI(mesElement);
        }
        if (typeof addCopyToCodeBlocks === 'function') {
            const hasUncopiedCodeBlock = Array.from(
                mesElement.querySelectorAll('pre code'),
            ).some((codeEl) => !codeEl.querySelector('.code-copy'));
            if (!rendered || hasUncopiedCodeBlock) {
                addCopyToCodeBlocks(mesElement);
            }
        }
    }

    async loadExtensionData<T>(key: string, fallback: T): Promise<T> {
        const extSettings = extension_settings as Record<string, unknown>;
        const bucket = extSettings?.[this.extensionKey] as
            | Record<string, unknown>
            | undefined;
        if (!bucket || !(key in bucket) || bucket[key] === undefined) {
            return fallback;
        }
        return bucket[key] as T;
    }

    async saveExtensionData<T>(key: string, value: T): Promise<void> {
        const extSettings = extension_settings as Record<string, unknown>;
        if (!extSettings[this.extensionKey] || typeof extSettings[this.extensionKey] !== 'object') {
            extSettings[this.extensionKey] = {};
        }
        (extSettings[this.extensionKey] as Record<string, unknown>)[key] = value;
        this.extensionSaveDirty = true;
        saveSettingsDebounced();
    }

    /**
     * Report whether an `extension_settings` write is currently pending or being flushed.
     */
    hasPendingExtensionSave(): boolean {
        return this.extensionSaveDirty || this.extensionSaveFlushPromise !== null;
    }

    private resolveImmediateSaveSettings(): (() => Promise<void> | void) | undefined {
        const fromModule = getOptionalModuleExport<() => Promise<void> | void>(
            stScriptModule,
            'saveSettings',
        );
        if (typeof fromModule === 'function') {
            return fromModule;
        }
        try {
            const holder = globalThis as {
                SillyTavern?: {
                    getContext?: () => { saveSettings?: unknown } | undefined;
                };
            };
            const fromContext = holder.SillyTavern?.getContext?.()?.saveSettings;
            if (typeof fromContext === 'function') {
                return fromContext as () => Promise<void> | void;
            }
        } catch {
            // Ignore host context lookup failures and fall back to debounced save.
        }
        return undefined;
    }

    /**
     * Immediately flush `extension_settings` via SillyTavern's `saveSettings()` export
     * (falling back to `saveSettingsDebounced()` when unavailable), coalescing overlapping
     * flush requests cleanly.
     */
    async flushExtensionData(): Promise<void> {
        const saveSettingsFn = this.resolveImmediateSaveSettings();
        if (!saveSettingsFn) {
            this.extensionSaveDirty = false;
            saveSettingsDebounced();
            return;
        }

        this.extensionSaveDirty = true;

        if (!this.extensionSaveFlushPromise) {
            const flushPromise = Promise.resolve().then(async () => {
                try {
                    while (this.extensionSaveDirty) {
                        this.extensionSaveDirty = false;
                        const latestSaveFn = this.resolveImmediateSaveSettings() ?? saveSettingsFn;
                        await latestSaveFn();
                    }
                } finally {
                    if (this.extensionSaveFlushPromise === flushPromise) {
                        this.extensionSaveFlushPromise = null;
                    }
                }
            });
            this.extensionSaveFlushPromise = flushPromise;
        }

        await this.extensionSaveFlushPromise;
    }

    hashText(text: string): Promise<string> {
        return hashText(text);
    }

    getHostLuminance(): 'dark' | 'light' {
        return detectHostLuminanceFromCssVars();
    }

    emitHostEvent(event: string, payload?: unknown): void {
        if (typeof eventSource?.emit === 'function') {
            void eventSource.emit(event, payload);
        }
    }

    private hasHostEventListeners(eventName: string): boolean {
        if (typeof eventSource?.emit !== 'function') {
            return false;
        }
        const eventsMap = (eventSource as { events?: Record<string, unknown> }).events;
        if (!eventsMap || typeof eventsMap !== 'object') {
            return true;
        }
        const listeners = eventsMap[eventName];
        return Array.isArray(listeners) && listeners.length > 0;
    }

    private resolveLatestChatTarget(): MessageTarget | undefined {
        const chatList = this.getChat();
        if (chatList.length === 0) {
            return undefined;
        }
        const lastIdx = chatList.length - 1;
        return {
            messageId: lastIdx,
            swipeId: chatList[lastIdx]?.swipeId ?? 0,
        };
    }

    async transformPromptText(input: PromptTransformInput): Promise<PromptTransformResult> {
        if (!this.hasHostEventListeners(PROMPT_TRANSFORM_EVENTS.TRANSFORM)) {
            return createNoopPromptTransformResult(input.text);
        }
        if (this.promptTransformDepth >= 8) {
            return {
                text: input.text,
                changed: false,
                cacheable: false,
                cacheKeys: {},
                cacheDisableReasons: ['reentrancy_limit'],
                handledSyntaxes: new Set<string>(),
                errors: [],
            };
        }

        const fallbackTarget =
            input.meta.target === undefined && input.meta.messageId === undefined
                ? this.resolveLatestChatTarget()
                : undefined;
        const normalizedInput: PromptTransformInput = fallbackTarget
            ? {
                  ...input,
                  meta: {
                      ...input.meta,
                      target: fallbackTarget,
                      messageId: fallbackTarget.messageId,
                      swipeId: fallbackTarget.swipeId,
                  },
              }
            : input;

        const payload = createPromptTransformPayload(normalizedInput);
        this.promptTransformDepth += 1;
        try {
            await raceHostPromiseWithAbort(
                Promise.resolve(eventSource.emit(PROMPT_TRANSFORM_EVENTS.TRANSFORM, payload)),
                input.signal,
                'Prompt transform aborted',
            );
        } finally {
            this.promptTransformDepth -= 1;
        }
        return finalizePromptTransformPayload(payload, input.text);
    }

    async processOutputText(input: OutputProcessInput): Promise<OutputProcessResult> {
        if (!this.hasHostEventListeners(PROMPT_TRANSFORM_EVENTS.OUTPUT_PROCESS)) {
            return createNoopOutputProcessResult(input.text);
        }
        if (this.outputProcessDepth >= 8) {
            return createNoopOutputProcessResult(input.text);
        }

        const fallbackTarget =
            input.meta.target === undefined && input.meta.messageId === undefined
                ? this.resolveLatestChatTarget()
                : undefined;
        const normalizedInput: OutputProcessInput = fallbackTarget
            ? {
                  ...input,
                  meta: {
                      ...input.meta,
                      target: fallbackTarget,
                      messageId: fallbackTarget.messageId,
                      swipeId: fallbackTarget.swipeId,
                  },
              }
            : input;

        const payload = createOutputProcessPayload(normalizedInput);
        this.outputProcessDepth += 1;
        try {
            await raceHostPromiseWithAbort(
                Promise.resolve(eventSource.emit(PROMPT_TRANSFORM_EVENTS.OUTPUT_PROCESS, payload)),
                input.signal,
                'Output process aborted',
            );
        } finally {
            this.outputProcessDepth -= 1;
        }
        return finalizeOutputProcessPayload(payload, input.text);
    }

    hasPromptPreprocessListeners(): boolean {
        return this.hasHostEventListeners(PROMPT_TRANSFORM_EVENTS.PROMPT_PREPROCESS);
    }

    async preprocessPromptMessages(payload: PromptPreprocessHookPayload): Promise<void> {
        if (!this.hasPromptPreprocessListeners()) {
            return;
        }
        if (this.promptPreprocessDepth >= 8) {
            return;
        }
        this.promptPreprocessDepth += 1;
        try {
            await raceHostPromiseWithAbort(
                Promise.resolve(eventSource.emit(PROMPT_TRANSFORM_EVENTS.PROMPT_PREPROCESS, payload)),
                payload.signal,
                'Prompt preprocess aborted',
            );
        } finally {
            this.promptPreprocessDepth -= 1;
        }
    }

    hasOutputPostprocessListeners(): boolean {
        return this.hasHostEventListeners(PROMPT_TRANSFORM_EVENTS.OUTPUT_POSTPROCESS);
    }

    async postprocessOutputResponse(payload: OutputPostprocessHookPayload): Promise<void> {
        if (!this.hasOutputPostprocessListeners()) {
            return;
        }
        if (this.outputPostprocessDepth >= 8) {
            return;
        }
        this.outputPostprocessDepth += 1;
        try {
            await raceHostPromiseWithAbort(
                Promise.resolve(eventSource.emit(PROMPT_TRANSFORM_EVENTS.OUTPUT_POSTPROCESS, payload)),
                payload.signal,
                'Output postprocess aborted',
            );
        } finally {
            this.outputPostprocessDepth -= 1;
        }
    }

    async notifyPromptTransformTurnStart(
        payload: PromptTransformTurnLifecyclePayload,
    ): Promise<void> {
        if (!this.hasHostEventListeners(PROMPT_TRANSFORM_EVENTS.TURN_START)) {
            return;
        }
        const fallbackTarget =
            payload.target === undefined && payload.messageId === undefined
                ? this.resolveLatestChatTarget()
                : undefined;
        const target = payload.target ?? fallbackTarget;
        const resolvedMessageId = payload.messageId ?? target?.messageId;
        const resolvedSwipeId = payload.swipeId ?? target?.swipeId;
        await eventSource.emit(PROMPT_TRANSFORM_EVENTS.TURN_START, {
            ...payload,
            ...(target ? { target } : {}),
            ...(resolvedMessageId !== undefined ? { messageId: resolvedMessageId } : {}),
            ...(resolvedSwipeId !== undefined ? { swipeId: resolvedSwipeId } : {}),
        });
    }

    async notifyPromptTransformTurnEnd(
        payload: PromptTransformTurnLifecyclePayload,
    ): Promise<void> {
        if (!this.hasHostEventListeners(PROMPT_TRANSFORM_EVENTS.TURN_END)) {
            return;
        }
        const fallbackTarget =
            payload.target === undefined && payload.messageId === undefined
                ? this.resolveLatestChatTarget()
                : undefined;
        const target = payload.target ?? fallbackTarget;
        const resolvedMessageId = payload.messageId ?? target?.messageId;
        const resolvedSwipeId = payload.swipeId ?? target?.swipeId;
        await eventSource.emit(PROMPT_TRANSFORM_EVENTS.TURN_END, {
            ...payload,
            ...(target ? { target } : {}),
            ...(resolvedMessageId !== undefined ? { messageId: resolvedMessageId } : {}),
            ...(resolvedSwipeId !== undefined ? { swipeId: resolvedSwipeId } : {}),
        });
    }

    private getActiveCharacter(): Record<string, unknown> | undefined {
        const index = Number(this_chid);
        if (
            !Array.isArray(characters) ||
            !Number.isInteger(index) ||
            index < 0 ||
            index >= characters.length
        ) {
            return undefined;
        }
        return characters[index] as Record<string, unknown> | undefined;
    }

    private collectEnabledLorebookNames(): string[] {
        const seen = new Set<string>();
        const ordered: string[] = [];

        const pushBook = (name: unknown) => {
            if (typeof name === 'string') {
                const trimmed = name.trim();
                if (trimmed && !seen.has(trimmed)) {
                    seen.add(trimmed);
                    ordered.push(trimmed);
                }
            }
        };

        if (Array.isArray(selected_world_info)) {
            for (const name of selected_world_info) {
                pushBook(name);
            }
        }

        const currentChar = this.getActiveCharacter();
        const v2 = (currentChar?.data && typeof currentChar.data === 'object'
            ? currentChar.data
            : {}) as Record<string, unknown>;
        const extensions = (v2.extensions && typeof v2.extensions === 'object'
            ? v2.extensions
            : {}) as Record<string, unknown>;
        pushBook(extensions.world);

        const wiConfig = world_info as Record<string, unknown> | undefined;
        const charLoreList = wiConfig?.charLore as
            | Array<{ name?: string; extraBooks?: unknown[] }>
            | undefined;
        if (Array.isArray(charLoreList) && currentChar) {
            const charFile =
                typeof getCharaFilename === 'function' ? getCharaFilename(this_chid) : '';
            const avatarBase =
                typeof currentChar.avatar === 'string'
                    ? currentChar.avatar.replace(/\.[^/.]+$/, '')
                    : '';
            const match = charLoreList.find(
                (entry) =>
                    (charFile && entry.name === charFile) ||
                    (avatarBase && entry.name === avatarBase),
            );
            if (Array.isArray(match?.extraBooks)) {
                for (const extraName of match.extraBooks) {
                    pushBook(extraName);
                }
            }
        }

        const chatMeta = chat_metadata as Record<string, unknown> | undefined;
        if (chatMeta && METADATA_KEY) {
            pushBook(chatMeta[METADATA_KEY]);
        }

        const personaMap = power_user?.persona_descriptions as
            | Record<string, { lorebook?: unknown } | undefined>
            | undefined;
        const avatarKey = typeof user_avatar === 'string' ? user_avatar : '';
        if (avatarKey && personaMap?.[avatarKey]?.lorebook) {
            pushBook(personaMap[avatarKey]?.lorebook);
        }

        return ordered;
    }
}
