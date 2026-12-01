import type { EjsEvaluateOptions, HostBridge } from '@/core/bridge';
import type {
    BarrierPolicy,
    LoreFileMountSpec,
    LoreFilePermission,
    LoreFileWriteMode,
    ParsedDecorator,
    RawLoreEntry,
    ToolVisibility,
} from '@/core/types';
import { normalizeVfsPath } from '@/core/utils';

/** Legacy ST-CustomGeneration `@@` decorators supported for lossless migration and parsing. */
export const LEGACY_DECORATORS = [
    '@@replace',
    '@@replace_before',
    '@@replace_diff',
    '@@replace_diff_before',
    '@@replace_search',
    '@@replace_search_before',
    '@@variables_json',
    '@@variables_json_before',
    '@@variables_yaml',
    '@@variables_yaml_before',
    '@@variables_jsonpatch',
    '@@variables_jsonpatch_before',
    '@@evaluate_ejs',
    '@@evaluate_ejs_before',
    '@@replace_ejs',
    '@@replace_ejs_before',
    '@@append_output',
    '@@append_output_before',
    '@@append_output_ejs',
    '@@append_output_ejs_before',
    '@@replace_output',
    '@@replace_output_before',
    '@@replace_output_ejs',
    '@@replace_output_ejs_before',
    '@@batch_order',
    '@@preset',
    '@@json_schema',
    '@@zod_schema',
    '@@agent',
    '@@skill',
] as const;

/** SillyTavern native World Info decorators. */
export const ST_NATIVE_DECORATORS = [
    '@@activate',
    '@@dont_activate',
] as const;

/** ST-Prompt-Template World Info decorators (16 total including @@activate / @@dont_activate). */
export const EJS_TEMPLATE_DECORATORS = [
    '@@if',
    '@@private',
    '@@preload',
    '@@only_preload',
    '@@dont_preload',
    '@@initial_variables',
    '@@always_enabled',
    '@@generate_before',
    '@@generate_after',
    '@@render_before',
    '@@render_after',
    '@@message_formatting',
    '@@iframe',
    '@@preprocessing',
    '@@dont_deactivate',
] as const;

/** New ST-Agentic structured decorators. */
export const AGENTIC_DECORATORS = [
    '@@trigger',
    '@@tool',
    '@@script',
    '@@group',
    '@@system',
    '@@file',
    '@@nowait',
    '@@noblock',
    '@@non_blocking',
] as const;

/** Standalone non-blocking trigger decorators (`@@nowait` and aliases). */
export const NON_BLOCKING_DECORATORS: ReadonlySet<string> = new Set([
    '@@nowait',
    '@@noblock',
    '@@non_blocking',
]);

/** Complete set of recognized `@@` decorator names. */
export const KNOWN_DECORATORS: ReadonlySet<string> = new Set([
    ...LEGACY_DECORATORS,
    ...ST_NATIVE_DECORATORS,
    ...EJS_TEMPLATE_DECORATORS,
    ...AGENTIC_DECORATORS,
]);

/**
 * ST-Agentic control & automation decorators that must never leak verbatim into
 * SillyTavern native prompt assembly when ST-Agentic is off, in companion mode,
 * or passing through a group/quiet generation.
 */
export const AGENTIC_CONTROL_DECORATORS: ReadonlySet<string> = new Set([
    ...LEGACY_DECORATORS,
    '@@trigger',
    '@@tool',
    '@@script',
    '@@group',
    '@@file',
    '@@nowait',
    '@@noblock',
    '@@non_blocking',
    // Legacy compatibility aliases
    '@@replace_prompt',
    '@@replace_pattern',
    '@@replace_user',
    '@@replace_ai',
    '@@variables',
    '@@initvar',
    '@@var',
]);

/**
 * ST-Agentic passive semantic markers whose decorator line should be stripped
 * before native SillyTavern generation while keeping the entry's body text.
 */
export const AGENTIC_PASSIVE_DECORATORS: ReadonlySet<string> = new Set([
    '@@system',
]);

/** Decorators whose argument payload should be kept verbatim without quote-stripping. */
const VERBATIM_ARG_DECORATORS = new Set(['@@json_schema', '@@zod_schema', '@@if', '@@iframe']);

const EJS_SPECIAL_DECORATORS = new Set([
    '@@initial_variables',
    '@@only_preload',
    '@@generate_before',
    '@@generate_after',
    '@@render_before',
    '@@render_after',
]);

const EJS_FORCE_DISABLED_DECORATORS = new Set([
    '@@dont_activate',
    '@@dont_deactivate',
]);

const COMMENT_SPECIAL_PATTERN = /\[(?:initialvariables|generate:[^\]]*|render:[^\]]*)\]|@INJECT\b/i;
const GENERATE_BEFORE_PATTERN = /\[generate:before\]/i;

const PARAM_KEY_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_.-]*$/;

function normalizeDecoratorName(name: string): string {
    return name.startsWith('@@') ? name : `@@${name}`;
}

interface TokenParseState {
    buffer: string;
    hasToken: boolean;
    startedQuoted: boolean;
    unquotedEqualsIndex: number;
}

function createEmptyTokenState(): TokenParseState {
    return {
        buffer: '',
        hasToken: false,
        startedQuoted: false,
        unquotedEqualsIndex: -1,
    };
}

function flushToken(
    state: TokenParseState,
    args: string[],
    params: Record<string, string>,
): void {
    if (!state.hasToken) {
        return;
    }

    const token = state.buffer;
    if (!state.startedQuoted && state.unquotedEqualsIndex > 0) {
        const key = token.slice(0, state.unquotedEqualsIndex);
        if (PARAM_KEY_PATTERN.test(key)) {
            params[key] = token.slice(state.unquotedEqualsIndex + 1);
            return;
        }
    }

    args.push(token);
}

/**
 * Split decorator arguments into positional `args` and `key=value` `params`,
 * supporting single/double quotes and backslash escapes while preserving verbatim JSON/Zod payloads.
 */
export function splitDecoratorArgs(
    rawArgs: string,
    decoratorName?: string,
): { args: string[]; params: Record<string, string> } {
    const trimmed = rawArgs.trim();
    if (!trimmed) {
        return { args: [], params: {} };
    }

    if (
        (decoratorName && VERBATIM_ARG_DECORATORS.has(decoratorName))
        || trimmed.startsWith('{')
        || trimmed.startsWith('[')
    ) {
        return { args: [trimmed], params: {} };
    }

    const args: string[] = [];
    const params: Record<string, string> = {};

    let state = createEmptyTokenState();
    let inDoubleQuotes = false;
    let inSingleQuotes = false;
    let isEscaped = false;

    for (let i = 0; i < trimmed.length; i += 1) {
        const ch = trimmed[i];

        if (isEscaped) {
            state.buffer += ch;
            state.hasToken = true;
            isEscaped = false;
            continue;
        }

        if (ch === '\\') {
            isEscaped = true;
            continue;
        }

        if (ch === '"' && !inSingleQuotes) {
            if (!state.hasToken) {
                state.startedQuoted = true;
            }
            inDoubleQuotes = !inDoubleQuotes;
            state.hasToken = true;
            continue;
        }

        if (ch === "'" && !inDoubleQuotes) {
            if (!state.hasToken) {
                state.startedQuoted = true;
            }
            inSingleQuotes = !inSingleQuotes;
            state.hasToken = true;
            continue;
        }

        if (/\s/.test(ch) && !inDoubleQuotes && !inSingleQuotes) {
            flushToken(state, args, params);
            state = createEmptyTokenState();
            continue;
        }

        if (
            ch === '='
            && !inDoubleQuotes
            && !inSingleQuotes
            && state.unquotedEqualsIndex === -1
        ) {
            state.unquotedEqualsIndex = state.buffer.length;
        }

        state.buffer += ch;
        state.hasToken = true;
    }

    if (isEscaped) {
        state.buffer += '\\';
        state.hasToken = true;
    }

    flushToken(state, args, params);
    return { args, params };
}

/** Parse a single decorator line (e.g. `@@trigger phase=after order=1`). */
export function parseDecoratorLine(line: string): ParsedDecorator | null {
    const trimmedEnd = line.replace(/\r$/, '');
    if (!trimmedEnd.startsWith('@@')) {
        return null;
    }

    const wsMatch = /\s/.exec(trimmedEnd);
    const splitIndex = wsMatch ? wsMatch.index : -1;
    const name = splitIndex === -1 ? trimmedEnd : trimmedEnd.slice(0, splitIndex);
    const rawArgs = splitIndex === -1 ? '' : trimmedEnd.slice(splitIndex + 1).trim();
    const { args, params } = splitDecoratorArgs(rawArgs, name);

    return {
        name,
        rawArgs,
        args,
        params,
    };
}

export interface DecoratorParseResult {
    decorators: ParsedDecorator[];
    cleanContent: string;
}

/**
 * Parse leading `@@` decorators from World Info content and return both
 * the structured `ParsedDecorator[]` list and the stripped body text.
 */
export function parseDecorators(content: string): DecoratorParseResult {
    if (!content || !content.startsWith('@@')) {
        return { decorators: [], cleanContent: content ?? '' };
    }

    const decorators: ParsedDecorator[] = [];
    let lineStart = 0;
    let bodyStart = 0;
    let fallbacked = false;

    while (lineStart < content.length) {
        if (!content.startsWith('@@', lineStart)) {
            break;
        }

        const rawLineEnd = content.indexOf('\n', lineStart);
        const lineEnd = rawLineEnd === -1 ? content.length : rawLineEnd;
        const nextLineStart = rawLineEnd === -1 ? content.length : rawLineEnd + 1;

        const line = content.slice(lineStart, lineEnd).replace(/\r$/, '');
        const isEscaped = line.startsWith('@@@');
        if (isEscaped && !fallbacked) {
            break;
        }

        const candidate = isEscaped ? line.slice(1) : line;
        const parsed = parseDecoratorLine(candidate);

        if (parsed && KNOWN_DECORATORS.has(parsed.name)) {
            decorators.push(parsed);
            fallbacked = false;
            bodyStart = nextLineStart;
        } else {
            fallbacked = true;
        }

        if (rawLineEnd === -1) {
            break;
        }
        lineStart = nextLineStart;
    }

    if (decorators.length === 0) {
        return { decorators: [], cleanContent: content };
    }

    return {
        decorators,
        cleanContent: content.slice(bodyStart),
    };
}

/**
 * Parser for World Info `@@` decorators supporting legacy `ST-CustomGeneration`
 * decorators and new `ST-Agentic` structured decorators (`@@trigger`, `@@tool`,
 * `@@script`, `@@group`, `@@system`).
 */
export class DecoratorParser {
    public static readonly KNOWN_DECORATORS = KNOWN_DECORATORS;

    public readonly decorators: ParsedDecorator[];
    public readonly cleanContent: string;

    constructor(input: string | Pick<RawLoreEntry, 'content' | 'decorators'>) {
        const result = typeof input === 'string'
            ? DecoratorParser.parse(input)
            : DecoratorParser.parseEntry(input);
        this.decorators = result.decorators;
        this.cleanContent = result.cleanContent;
    }

    public static parse(content: string): DecoratorParseResult {
        return parseDecorators(content);
    }

    public static parseEntry(
        entry: Pick<RawLoreEntry, 'content' | 'decorators'>,
    ): DecoratorParseResult {
        const fromContent = parseDecorators(entry.content ?? '');
        if (fromContent.decorators.length > 0) {
            return fromContent;
        }

        if (!entry.decorators || entry.decorators.length === 0) {
            return fromContent;
        }

        const parsedList: ParsedDecorator[] = [];
        for (const raw of entry.decorators) {
            const candidate = raw.startsWith('@@') ? raw : `@@${raw}`;
            const parsed = parseDecoratorLine(candidate);
            if (parsed) {
                parsedList.push(parsed);
            }
        }

        return {
            decorators: parsedList,
            cleanContent: entry.content ?? '',
        };
    }

    public static isKnownDecorator(name: string): boolean {
        return KNOWN_DECORATORS.has(normalizeDecoratorName(name));
    }

    public has(name: string): boolean {
        const target = normalizeDecoratorName(name);
        return this.decorators.some((d) => d.name === target);
    }

    public get(name: string): ParsedDecorator | undefined {
        const target = normalizeDecoratorName(name);
        return this.decorators.find((d) => d.name === target);
    }

    public getAll(name: string): ParsedDecorator[] {
        const target = normalizeDecoratorName(name);
        return this.decorators.filter((d) => d.name === target);
    }

    public args(name: string): string[] {
        return this.get(name)?.args ?? [];
    }

    public params(name: string): Record<string, string> {
        return this.get(name)?.params ?? {};
    }

    public rawArgs(name: string): string | undefined {
        return this.get(name)?.rawArgs;
    }
}

function resolveParsedDecorators(
    entry: Pick<RawLoreEntry, 'content' | 'decorators'>,
    decorators?: readonly ParsedDecorator[],
): readonly ParsedDecorator[] {
    return decorators ?? DecoratorParser.parseEntry(entry).decorators;
}

/**
 * Check whether an entry is an `ST-Prompt-Template` special entry that must be
 * excluded from normal context/VFS exposure (`@@render_*`, `@@generate_*`,
 * `@@only_preload`, `@@initial_variables`, `[InitialVariables]`, `[GENERATE:*]`,
 * `[RENDER:*]`, `@INJECT`).
 */
export function isEjsSpecialEntry(
    entry: Pick<RawLoreEntry, 'comment' | 'content' | 'decorators'>,
    decorators?: readonly ParsedDecorator[],
): boolean {
    const resolved = resolveParsedDecorators(entry, decorators);
    if (resolved.some((d) => EJS_SPECIAL_DECORATORS.has(d.name))) {
        return true;
    }
    if (COMMENT_SPECIAL_PATTERN.test(entry.comment ?? '')) {
        return true;
    }
    return false;
}

/** Check whether decorators force-disable this entry (`@@dont_activate` / `@@dont_deactivate`). */
export function isEjsForceDisabledEntry(decorators: readonly ParsedDecorator[]): boolean {
    return decorators.some((d) => EJS_FORCE_DISABLED_DECORATORS.has(d.name));
}

/** Check whether an entry is a `@@generate_before` / `[GENERATE:BEFORE]` entry. */
export function isEjsGenerateBeforeEntry(
    entry: Pick<RawLoreEntry, 'comment' | 'content' | 'decorators'>,
    decorators?: readonly ParsedDecorator[],
    cleanContent?: string,
): boolean {
    const resolved = resolveParsedDecorators(entry, decorators);
    if (resolved.some((d) => d.name === '@@generate_before')) {
        return true;
    }
    if (GENERATE_BEFORE_PATTERN.test(entry.comment ?? '')) {
        return true;
    }
    const body = cleanContent ?? DecoratorParser.parseEntry(entry).cleanContent;
    return GENERATE_BEFORE_PATTERN.test(body);
}

/**
 * Evaluate whether an entry is enabled under `ST-Prompt-Template` semantics,
 * honoring `@@always_enabled` and `invert_enabled` on special entries.
 */
export function isEjsEntryEnabled(
    entry: Pick<RawLoreEntry, 'disable' | 'comment' | 'content' | 'decorators'>,
    decorators?: readonly ParsedDecorator[],
    options?: { invertEnabled?: boolean },
): boolean {
    const resolved = resolveParsedDecorators(entry, decorators);
    if (isEjsForceDisabledEntry(resolved)) {
        return false;
    }
    if (resolved.some((d) => d.name === '@@always_enabled')) {
        return true;
    }
    if (options?.invertEnabled && isEjsSpecialEntry(entry, resolved)) {
        return Boolean(entry.disable);
    }
    return !entry.disable;
}

/** Extract all `@@if <expr>` condition expressions in declaration order. */
export function extractIfConditions(decorators: readonly ParsedDecorator[]): string[] {
    const conditions: string[] = [];
    for (const dec of decorators) {
        if (dec.name === '@@if') {
            const expr = dec.rawArgs.trim();
            if (expr) {
                conditions.push(expr);
            }
        }
    }
    return conditions;
}

/** Check whether `@@private` is declared on the entry. */
export function hasPrivateDecorator(decorators: readonly ParsedDecorator[]): boolean {
    return decorators.some((d) => d.name === '@@private');
}

const INLINE_NOWAIT_FLAG_TOKENS: ReadonlySet<string> = new Set([
    'nowait',
    'noblock',
    'non_blocking',
]);

function parseBarrierToken(raw: string | undefined): BarrierPolicy | undefined {
    if (raw === undefined) {
        return undefined;
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'turn' || normalized === 'self' || normalized === 'none') {
        return normalized;
    }
    return undefined;
}

/** Check whether a positional decorator argument is an inline non-blocking flag (`nowait`, `noblock`, `non_blocking`). */
export function isInlineBarrierFlagArg(arg: string): boolean {
    return INLINE_NOWAIT_FLAG_TOKENS.has(arg.trim().toLowerCase());
}

/** Extract the first positional tag argument from a trigger decorator, skipping inline non-blocking flags. */
export function extractDecoratorTagArg(dec: ParsedDecorator | undefined): string | undefined {
    if (!dec) {
        return undefined;
    }
    for (const arg of dec.args) {
        const trimmed = arg.trim();
        if (trimmed && !isInlineBarrierFlagArg(trimmed)) {
            return trimmed;
        }
    }
    return undefined;
}

/** Check whether standalone `@@nowait` (or aliases `@@noblock` / `@@non_blocking`) is declared on the entry. */
export function hasNoWaitDecorator(decorators: readonly ParsedDecorator[]): boolean {
    return decorators.some((d) => NON_BLOCKING_DECORATORS.has(d.name.toLowerCase()));
}

/**
 * Resolve the effective `BarrierPolicy` from trigger decorator inline parameters
 * (`barrier=self|none|turn`, `nowait`, `nowait=true|false|self|none`, `noblock`, `non_blocking`)
 * and standalone `@@nowait` / `@@noblock` / `@@non_blocking` decorators.
 */
export function resolveDecoratorBarrier(
    decorators: readonly ParsedDecorator[],
    primaryDecorators: readonly (ParsedDecorator | undefined)[],
    defaultBarrier: BarrierPolicy,
): BarrierPolicy {
    const nonBlockingDefault: BarrierPolicy = defaultBarrier === 'none' ? 'none' : 'self';

    for (const dec of primaryDecorators) {
        if (!dec) {
            continue;
        }
        const explicitBarrier = parseBarrierToken(getParamCaseInsensitive(dec.params, 'barrier'));
        if (explicitBarrier !== undefined) {
            return explicitBarrier;
        }
    }

    for (const dec of primaryDecorators) {
        if (!dec) {
            continue;
        }
        const rawNoWaitParam =
            getParamCaseInsensitive(dec.params, 'nowait')
            ?? getParamCaseInsensitive(dec.params, 'noblock')
            ?? getParamCaseInsensitive(dec.params, 'non_blocking');
        if (rawNoWaitParam !== undefined) {
            const explicitMode = parseBarrierToken(rawNoWaitParam);
            if (explicitMode !== undefined) {
                return explicitMode;
            }
            const boolVal = parseBooleanFlagValue(rawNoWaitParam);
            if (boolVal === true) {
                return nonBlockingDefault;
            }
            if (boolVal === false) {
                return defaultBarrier;
            }
        }
    }

    for (const dec of primaryDecorators) {
        if (!dec) {
            continue;
        }
        if (dec.args.some((arg) => isInlineBarrierFlagArg(arg))) {
            return nonBlockingDefault;
        }
    }

    for (const dec of decorators) {
        if (!NON_BLOCKING_DECORATORS.has(dec.name.toLowerCase())) {
            continue;
        }
        const explicitMode =
            parseBarrierToken(getParamCaseInsensitive(dec.params, 'barrier'))
            ?? parseBarrierToken(getParamCaseInsensitive(dec.params, 'mode'))
            ?? parseBarrierToken(dec.args[0]);
        if (explicitMode !== undefined) {
            return explicitMode;
        }
        const boolVal = parseBooleanFlagValue(dec.args[0]);
        if (boolVal === false) {
            return defaultBarrier;
        }
        return nonBlockingDefault;
    }

    return defaultBarrier;
}

const MAX_TOOL_DECORATOR_TIMEOUT_MS = 600_000;

export interface ParsedToolDecoratorMeta {
    name: string;
    visibility: ToolVisibility;
    allowNetwork: boolean;
    timeoutMs?: number;
    sourceWorld?: string;
}

function getParamCaseInsensitive(
    params: Record<string, string>,
    key: string,
): string | undefined {
    if (Object.hasOwn(params, key)) {
        return params[key];
    }
    const lowerKey = key.toLowerCase();
    for (const [k, v] of Object.entries(params)) {
        if (k.toLowerCase() === lowerKey) {
            return v;
        }
    }
    return undefined;
}

function parseToolVisibilityValue(raw: string | undefined): ToolVisibility | undefined {
    if (raw === undefined) {
        return undefined;
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'private' || normalized === 'lorebook') {
        return 'lorebook';
    }
    if (normalized === 'public') {
        return 'public';
    }
    return undefined;
}

function parseBooleanFlagValue(raw: string | undefined): boolean | undefined {
    if (raw === undefined) {
        return undefined;
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
        return true;
    }
    if (normalized === 'false' || normalized === '0' || normalized === 'no') {
        return false;
    }
    return undefined;
}

/**
 * Resolve the visibility (`'public'` or `'lorebook'`) of a `@@tool` decorator.
 * Recognizes `@@tool <name> private`, `@@tool <name> private=true`,
 * `@@tool <name> visibility=private` (or `visibility=lorebook`), and standalone
 * `@@private` declared alongside `@@tool <name>` in the same entry.
 */
export function resolveToolVisibility(
    toolDec: ParsedDecorator,
    allDecorators: readonly ParsedDecorator[] = [],
): ToolVisibility {
    const explicitVisibility = parseToolVisibilityValue(
        getParamCaseInsensitive(toolDec.params, 'visibility'),
    );
    if (explicitVisibility !== undefined) {
        return explicitVisibility;
    }

    const explicitPrivate = parseBooleanFlagValue(
        getParamCaseInsensitive(toolDec.params, 'private'),
    );
    if (explicitPrivate !== undefined) {
        return explicitPrivate ? 'lorebook' : 'public';
    }

    const lowerArgs = toolDec.args.map((arg) => arg.trim().toLowerCase());
    if (
        lowerArgs[0] === 'private'
        || lowerArgs.slice(1).some((arg) => arg === 'private' || arg === 'lorebook')
    ) {
        return 'lorebook';
    }
    if (lowerArgs.slice(1).some((arg) => arg === 'public')) {
        return 'public';
    }

    if (hasPrivateDecorator(allDecorators)) {
        return 'lorebook';
    }

    return 'public';
}

/**
 * Extract structured `@@tool` metadata (`name`, `visibility`, `allowNetwork`,
 * `timeoutMs`, `sourceWorld`) from a World Info entry and its parsed decorators.
 * Returns `null` when the entry does not declare `@@tool`.
 */
export function parseToolDecoratorMeta(
    entry: Pick<RawLoreEntry, 'world' | 'uid' | 'comment' | 'content' | 'decorators'>,
    decorators?: readonly ParsedDecorator[],
): ParsedToolDecoratorMeta | null {
    const resolved = resolveParsedDecorators(entry, decorators);
    const toolDec = resolved.find((d) => d.name === '@@tool');
    if (!toolDec) {
        return null;
    }

    const nameArg = toolDec.args.find((arg, idx) => {
        const lower = arg.trim().toLowerCase();
        if (idx === 0) {
            return lower !== 'private';
        }
        return lower !== 'private' && lower !== 'lorebook' && lower !== 'public';
    });
    const explicitNameParam = getParamCaseInsensitive(toolDec.params, 'name')?.trim();
    const name = (nameArg || explicitNameParam || entry.comment || `lore_tool_${entry.uid}`).trim();

    const allowNetworkParam = getParamCaseInsensitive(toolDec.params, 'allowNetwork');
    const allowNetwork =
        allowNetworkParam === undefined
            ? true
            : allowNetworkParam.trim().toLowerCase() !== 'false';

    const rawTimeout =
        getParamCaseInsensitive(toolDec.params, 'timeoutMs')
        ?? getParamCaseInsensitive(toolDec.params, 'timeout');
    const parsedTimeout = rawTimeout !== undefined ? Number(rawTimeout) : NaN;
    const timeoutMs =
        Number.isFinite(parsedTimeout) && parsedTimeout > 0
            ? Math.min(Math.max(1, Math.floor(parsedTimeout)), MAX_TOOL_DECORATOR_TIMEOUT_MS)
            : undefined;

    const visibility = resolveToolVisibility(toolDec, resolved);
    const sourceWorld = entry.world?.trim() || undefined;

    return {
        name,
        visibility,
        allowNetwork,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(sourceWorld ? { sourceWorld } : {}),
    };
}

export type LoreFileParseResult =
    | { ok: true; spec: LoreFileMountSpec }
    | { ok: false; error: string };

const RESERVED_EXACT_FILE_PATHS: ReadonlySet<string> = new Set([
    '/',
    '/output.md',
    '/state/variables.json',
    '/state/global_variables.json',
    '/state/chat_variables.json',
    '/chat/variables.json',
    '/global/variables.json',
    '/state/last_user.md',
    '/state/last_assistant.md',
    '/state',
    '/chat',
    '/character',
    '/persona',
    '/skills',
    '/preset',
    '/global',
    '/side',
    '/docs',
    '/history',
    '/lorebooks',
]);

const RESERVED_FILE_PATH_PREFIXES = ['/docs/', '/history/', '/lorebooks/'] as const;

/** Check whether a normalized VFS path is reserved and disallowed as a `@@file` mount target. */
export function isReservedFileMountPath(normalizedPath: string): boolean {
    const lower = normalizedPath.toLowerCase();
    if (RESERVED_EXACT_FILE_PATHS.has(lower)) {
        return true;
    }
    return RESERVED_FILE_PATH_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function parseLoreFilePermission(raw: string | undefined): LoreFilePermission | null {
    if (raw === undefined) {
        return 'r';
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'r' || normalized === 'rw' || normalized === 'w') {
        return normalized;
    }
    return null;
}

function parseLoreFileWriteMode(raw: string | undefined): LoreFileWriteMode | null {
    if (raw === undefined) {
        return 'overlay';
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'overlay' || normalized === 'permanent') {
        return normalized;
    }
    return null;
}

function resolveDecoratorListInput(
    input: Pick<RawLoreEntry, 'content' | 'decorators'> | readonly ParsedDecorator[],
): readonly ParsedDecorator[] {
    return Array.isArray(input)
        ? input
        : DecoratorParser.parseEntry(input as Pick<RawLoreEntry, 'content' | 'decorators'>).decorators;
}

/**
 * Parse and validate a `@@file` decorator from parsed decorators or a `RawLoreEntry`.
 * Returns `null` when no `@@file` decorator is present, `{ ok: false, error }` when
 * invalid (missing path, `..` traversal, reserved path, or unknown `perm`/`write`),
 * or `{ ok: true, spec }` when valid.
 */
export function parseFileDecoratorDetailed(
    input: Pick<RawLoreEntry, 'content' | 'decorators'> | readonly ParsedDecorator[],
): LoreFileParseResult | null {
    const decorators = resolveDecoratorListInput(input);
    const fileDec = decorators.find((d) => d.name === '@@file');
    if (!fileDec) {
        return null;
    }

    const rawPath = (
        getParamCaseInsensitive(fileDec.params, 'path')
        ?? fileDec.args[0]
        ?? ''
    ).trim();
    if (!rawPath) {
        return { ok: false, error: '@@file requires a non-empty VFS path.' };
    }
    if (rawPath.endsWith('/') || rawPath.endsWith('\\')) {
        return {
            ok: false,
            error: `@@file path must point to a file, not a directory: "${rawPath}".`,
        };
    }

    let normalizedPath: string;
    try {
        normalizedPath = normalizeVfsPath(rawPath);
    } catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : `Invalid @@file path: "${rawPath}".`,
        };
    }

    if (isReservedFileMountPath(normalizedPath)) {
        return {
            ok: false,
            error: `@@file cannot mount at reserved system path "${normalizedPath}".`,
        };
    }

    const rawPerm =
        getParamCaseInsensitive(fileDec.params, 'perm')
        ?? getParamCaseInsensitive(fileDec.params, 'mode');
    const perm = parseLoreFilePermission(rawPerm);
    if (!perm) {
        return {
            ok: false,
            error: `Invalid @@file perm/mode "${rawPerm}"; expected "r", "rw", or "w".`,
        };
    }

    const rawWrite =
        getParamCaseInsensitive(fileDec.params, 'write')
        ?? getParamCaseInsensitive(fileDec.params, 'persist');
    const writeMode = parseLoreFileWriteMode(rawWrite);
    if (!writeMode) {
        return {
            ok: false,
            error: `Invalid @@file write/persist "${rawWrite}"; expected "overlay" or "permanent".`,
        };
    }

    return {
        ok: true,
        spec: {
            path: normalizedPath,
            perm,
            writeMode,
        },
    };
}

/** Return the validated `LoreFileMountSpec` for an entry/decorators, or `null` if absent or invalid. */
export function parseFileDecorator(
    input: Pick<RawLoreEntry, 'content' | 'decorators'> | readonly ParsedDecorator[],
): LoreFileMountSpec | null {
    const result = parseFileDecoratorDetailed(input);
    return result?.ok ? result.spec : null;
}

/** Check whether an entry/decorators declares a valid `@@file` mount. */
export function hasFileDecorator(
    input: Pick<RawLoreEntry, 'content' | 'decorators'> | readonly ParsedDecorator[],
): boolean {
    return parseFileDecorator(input) !== null;
}

/**
 * Split raw World Info content into its exact leading `@@` decorator header lines
 * (preserving original line endings and sibling decorators) and the body text.
 */
export function splitLeadingDecoratorHeader(
    rawContent: string,
    preparsedDecorators?: readonly string[],
): { header: string; body: string } {
    const content = rawContent ?? '';
    if (!content.startsWith('@@')) {
        if (preparsedDecorators && preparsedDecorators.length > 0) {
            const lines = preparsedDecorators
                .map((d) => d.trim())
                .filter(Boolean)
                .map((d) => (d.startsWith('@@') ? d : `@@${d}`));
            return {
                header: lines.length > 0 ? `${lines.join('\n')}\n` : '',
                body: content,
            };
        }
        return { header: '', body: content };
    }

    let lineStart = 0;
    let bodyStart = 0;
    let fallbacked = false;
    let foundAny = false;

    while (lineStart < content.length) {
        if (!content.startsWith('@@', lineStart)) {
            break;
        }

        const rawLineEnd = content.indexOf('\n', lineStart);
        const lineEnd = rawLineEnd === -1 ? content.length : rawLineEnd;
        const nextLineStart = rawLineEnd === -1 ? content.length : rawLineEnd + 1;

        const line = content.slice(lineStart, lineEnd).replace(/\r$/, '');
        const isEscaped = line.startsWith('@@@');
        if (isEscaped && !fallbacked) {
            break;
        }

        const candidate = isEscaped ? line.slice(1) : line;
        const parsed = parseDecoratorLine(candidate);

        if (parsed && KNOWN_DECORATORS.has(parsed.name)) {
            foundAny = true;
            fallbacked = false;
            bodyStart = nextLineStart;
        } else {
            fallbacked = true;
        }

        if (rawLineEnd === -1) {
            break;
        }
        lineStart = nextLineStart;
    }

    if (!foundAny) {
        return { header: '', body: content };
    }

    return {
        header: content.slice(0, bodyStart),
        body: content.slice(bodyStart),
    };
}

/** Combine a preserved leading `@@` decorator header block with new body content. */
export function composeWithDecoratorHeader(header: string, newBody: string): string {
    if (!header) {
        return newBody;
    }
    if (header.endsWith('\n')) {
        return `${header}${newBody}`;
    }
    if (!newBody) {
        return header;
    }
    const lineEnding = header.includes('\r\n') ? '\r\n' : '\n';
    return `${header}${lineEnding}${newBody}`;
}

/**
 * Evaluate `@@if <expr>` conditions using `HostBridge.evaluateOptionalEjs`.
 * Degrades gracefully by returning `true` (and emitting a deduplicated warning) when
 * `ST-Prompt-Template` is unavailable or when an expression fails to evaluate.
 */
export async function evaluateIfConditions(
    conditions: readonly string[],
    hostBridge: Pick<HostBridge, 'evaluateOptionalEjs' | 'reportCompatWarning'> | undefined,
    vars: Record<string, unknown>,
    options?: EjsEvaluateOptions,
): Promise<boolean> {
    if (!conditions || conditions.length === 0) {
        return true;
    }

    if (!hostBridge?.evaluateOptionalEjs) {
        hostBridge?.reportCompatWarning?.(
            'ejs_missing_for_if',
            '检测到世界书包含 @@if 条件装饰器，但未安装或未启用 ST-Prompt-Template；条件将按兼容降级模式默认放行。',
        );
        return true;
    }

    for (const expr of conditions) {
        const trimmedExpr = expr.trim();
        if (!trimmedExpr) {
            continue;
        }
        try {
            const evaluated = await hostBridge.evaluateOptionalEjs(
                `<%- !!(${trimmedExpr}) %>`,
                vars,
                options,
            );
            if (evaluated.trim() === 'false') {
                return false;
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            hostBridge.reportCompatWarning?.(
                `ejs_if_eval_error:${trimmedExpr}`,
                `@@if 条件表达式 (${trimmedExpr}) 求值出错，已降级放行：${msg}`,
            );
        }
    }

    return true;
}

const INITVAR_TAG_PATTERN = /\[initvar\]/i;
const LEADING_INITVAR_TAG_PATTERN = /^\s*\[initvar\]/i;

function extractLeadingDecoratorToken(line: string): string {
    const trimmedEnd = line.replace(/\r$/, '');
    const wsIdx = trimmedEnd.search(/\s/);
    return (wsIdx === -1 ? trimmedEnd : trimmedEnd.slice(0, wsIdx)).toLowerCase();
}

/**
 * Determine whether a raw World Info entry is an ST-Agentic control entry
 * (`@@trigger`, `@@tool`, `@@script`, `@@group`, `@@agent`, `@@skill`,
 * `@@replace*`, `@@variables*`, `@@evaluate_ejs*`, `@@*_output*`,
 * `@@json_schema`, `@@zod_schema`, `@@batch_order`, `@@preset`, `[InitVar]`)
 * that must be excluded from SillyTavern's native WI prompt assembly.
 */
export function isAgenticControlEntry(
    entry: Pick<RawLoreEntry, 'comment' | 'content' | 'decorators'>,
): boolean {
    const parsed = DecoratorParser.parseEntry(entry);
    if (parsed.decorators.some((d) => AGENTIC_CONTROL_DECORATORS.has(d.name.toLowerCase()))) {
        return true;
    }

    const content = entry.content ?? '';
    if (content.startsWith('@@')) {
        let lineStart = 0;
        let fallbacked = false;
        while (lineStart < content.length) {
            if (!content.startsWith('@@', lineStart)) {
                break;
            }
            const rawLineEnd = content.indexOf('\n', lineStart);
            const lineEnd = rawLineEnd === -1 ? content.length : rawLineEnd;
            const line = content.slice(lineStart, lineEnd).replace(/\r$/, '');
            const isEscaped = line.startsWith('@@@');
            if (isEscaped && !fallbacked) {
                break;
            }
            const candidate = isEscaped ? line.slice(1) : line;
            const token = extractLeadingDecoratorToken(candidate);
            if (AGENTIC_CONTROL_DECORATORS.has(token)) {
                return true;
            }
            if (!KNOWN_DECORATORS.has(token)) {
                fallbacked = true;
            } else {
                fallbacked = false;
            }
            if (rawLineEnd === -1) {
                break;
            }
            lineStart = rawLineEnd + 1;
        }
    }

    if (entry.decorators) {
        for (const raw of entry.decorators) {
            const candidate = raw.startsWith('@@') ? raw : `@@${raw}`;
            const token = extractLeadingDecoratorToken(candidate);
            if (AGENTIC_CONTROL_DECORATORS.has(token)) {
                return true;
            }
        }
    }

    if (
        INITVAR_TAG_PATTERN.test(entry.comment ?? '')
        || LEADING_INITVAR_TAG_PATTERN.test(parsed.cleanContent)
    ) {
        return true;
    }

    return false;
}

/**
 * Strip ST-Agentic passive header decorators (e.g. `@@system`) from leading decorator
 * lines so they do not render as raw text in SillyTavern native generation, while
 * keeping sibling decorators (`@@if`, `@@private`, `@@activate`, etc.) and body intact.
 */
export function stripAgenticPassiveDecorators(
    content: string,
): { content: string; stripped: boolean } {
    if (!content || !content.startsWith('@@')) {
        return { content, stripped: false };
    }

    const keptHeaderSlices: string[] = [];
    let stripped = false;
    let lineStart = 0;

    while (lineStart < content.length) {
        if (!content.startsWith('@@', lineStart)) {
            break;
        }
        const rawLineEnd = content.indexOf('\n', lineStart);
        const lineEnd = rawLineEnd === -1 ? content.length : rawLineEnd;
        const nextLineStart = rawLineEnd === -1 ? content.length : rawLineEnd + 1;
        const rawLineNoNl = content.slice(lineStart, lineEnd);
        const line = rawLineNoNl.replace(/\r$/, '');

        if (line.startsWith('@@@')) {
            break;
        }

        const token = extractLeadingDecoratorToken(line);
        if (AGENTIC_PASSIVE_DECORATORS.has(token)) {
            stripped = true;
        } else {
            keptHeaderSlices.push(content.slice(lineStart, nextLineStart));
        }

        lineStart = nextLineStart;
    }

    if (!stripped) {
        return { content, stripped: false };
    }

    return {
        content: keptHeaderSlices.join('') + content.slice(lineStart),
        stripped: true,
    };
}
