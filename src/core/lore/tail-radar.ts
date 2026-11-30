import type { HostBridge, HostWorldInfoSettings, PromptInjectionSession } from '@/core/bridge';
import type {
    ClassifiedLoreEntry,
    MessageTarget,
    RadarCandidate,
    RadarScanResult,
    RawLoreEntry,
    SideClueDoc,
    SideClueRadarCandidate,
    SideClueRadarScanResult,
} from '@/core/types';
import { classifyEntry, WORLD_INFO_LOGIC } from './classifier';
import { parseFileDecorator } from './decorators';
import {
    LoreReadEvaluator,
    type LoreEvaluateOptions,
    type LoreOverrideResolver,
    type LoreOverrideSource,
    type LoreReadEvaluatorOptions,
    type LoreReadRegexCallback,
    type LoreReadResult,
} from './read-evaluator';

export const DEFAULT_RADAR_TOP_K = 20;
export const DEFAULT_SCAN_DEPTH = 2;
export const DEFAULT_MAX_RECURSION_CAP = 16;

const VALID_REGEX_FLAGS = /^[gimsuydv]*$/;

/** Deterministic mulberry32 PRNG for reproducible probability & inclusion-group tests. */
export function createSeededRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Additional character / persona / author's note text sources honored by ST World Info `match*` flags. */
export interface RadarExtraMatchSources {
    personaDescription?: string;
    characterDescription?: string;
    characterPersonality?: string;
    characterDepthPrompt?: string;
    scenario?: string;
    creatorNotes?: string;
    authorsNote?: string;
}

export interface LoreTimedEffectRecord {
    entryKey: string;
    activatedTurn: number;
    stickyUntil: number;
    cooldownUntil: number;
    messageId?: number;
    swipeId?: number;
}

export interface LoreTimedEffectState {
    isSticky: boolean;
    isOnCooldown: boolean;
}

/**
 * Branch-aware SillyTavern World Info timed-effect tracker (`sticky` & `cooldown`).
 * Records activations per `(entryKey, turn, messageId?, swipeId?)` and supports
 * causal pruning on `swipe` / `regenerate`.
 */
export class LoreTimedEffectTracker {
    private records: LoreTimedEffectRecord[] = [];

    public getState(
        entryKey: string,
        currentTurn: number,
        target?: MessageTarget,
        activeSwipeByMessage?: ReadonlyMap<number, number>,
    ): LoreTimedEffectState {
        let latest: LoreTimedEffectRecord | undefined;

        for (const rec of this.records) {
            if (rec.entryKey !== entryKey) {
                continue;
            }
            if (target !== undefined && rec.messageId !== undefined) {
                if (rec.messageId >= target.messageId) {
                    continue;
                }
                if (
                    activeSwipeByMessage
                    && activeSwipeByMessage.has(rec.messageId)
                    && rec.swipeId !== undefined
                    && activeSwipeByMessage.get(rec.messageId) !== rec.swipeId
                ) {
                    continue;
                }
            } else if (rec.activatedTurn >= currentTurn) {
                continue;
            }

            if (
                !latest
                || rec.activatedTurn > latest.activatedTurn
                || (rec.activatedTurn === latest.activatedTurn
                    && (rec.messageId ?? -1) >= (latest.messageId ?? -1))
            ) {
                latest = rec;
            }
        }

        if (!latest) {
            return { isSticky: false, isOnCooldown: false };
        }
        if (latest.stickyUntil >= currentTurn) {
            return { isSticky: true, isOnCooldown: false };
        }
        if (latest.cooldownUntil >= currentTurn) {
            return { isSticky: false, isOnCooldown: true };
        }
        return { isSticky: false, isOnCooldown: false };
    }

    public recordActivation(params: {
        entryKey: string;
        currentTurn: number;
        sticky?: number | null;
        cooldown?: number | null;
        target?: MessageTarget;
    }): void {
        const stickyTurns = Math.max(0, Math.trunc(params.sticky ?? 0));
        const cooldownTurns = Math.max(0, Math.trunc(params.cooldown ?? 0));
        if (stickyTurns <= 0 && cooldownTurns <= 0) {
            return;
        }

        const stickyUntil = stickyTurns > 0 ? params.currentTurn + stickyTurns : -1;
        const deactivationTurn = stickyTurns > 0 ? params.currentTurn + stickyTurns : params.currentTurn;
        const cooldownUntil = cooldownTurns > 0 ? deactivationTurn + cooldownTurns : -1;

        const messageId = params.target?.messageId;
        const swipeId = params.target?.swipeId;

        this.records = this.records.filter((rec) => {
            if (rec.entryKey !== params.entryKey) {
                return true;
            }
            if (messageId !== undefined && rec.messageId !== undefined) {
                return !(rec.messageId === messageId && rec.swipeId === swipeId);
            }
            return rec.activatedTurn !== params.currentTurn;
        });

        this.records.push({
            entryKey: params.entryKey,
            activatedTurn: params.currentTurn,
            stickyUntil,
            cooldownUntil,
            ...(messageId !== undefined ? { messageId } : {}),
            ...(swipeId !== undefined ? { swipeId } : {}),
        });
    }

    public clearTarget(target: MessageTarget): void {
        this.records = this.records.filter(
            (rec) => !(rec.messageId === target.messageId && rec.swipeId === target.swipeId),
        );
    }

    public pruneFromMessage(messageId: number): void {
        if (!Number.isInteger(messageId) || messageId < 0) {
            return;
        }
        this.records = this.records.filter(
            (rec) => rec.messageId === undefined || rec.messageId < messageId,
        );
    }

    public clear(): void {
        this.records = [];
    }

    public snapshot(): readonly LoreTimedEffectRecord[] {
        return this.records.map((rec) => ({ ...rec }));
    }
}

export interface TailRadarDefaults {
    topK?: number;
    defaultScanDepth?: number;
    defaultCaseSensitive?: boolean;
    defaultMatchWholeWords?: boolean;
    recursive?: boolean;
    maxRecursionSteps?: number;
    useGroupScoring?: boolean;
    timedEffectTracker?: LoreTimedEffectTracker;
}

export interface RadarScanInput {
    /** Latest user input (or combined scan text when `recentMessages` is omitted). */
    input: string;
    /** Optional prior context messages ordered oldest-to-newest (combined with `input` up to `scanDepth`). */
    recentMessages?: string[];
    /** Default scan depth when an entry does not specify `scanDepth` (falls back to `worldInfoSettings.scanDepth` or `2`). */
    defaultScanDepth?: number;
    /** Persistent agent Read-Set mapping VFS path -> last observed `xxHash`. */
    readSet?: ReadonlyMap<string, string>;
    /** Maximum number of candidates emitted in `<lore-hint>` (default `20`). */
    topK?: number;
    /** Causal message target for `worldinfo` override & timed-effect branch resolution. */
    target?: MessageTarget;
    /** Variable snapshot for macro / optional EJS evaluation. */
    vars?: Record<string, unknown>;
    /** Macro overrides for keyword and entry evaluation. */
    macroOverrides?: Record<string, string>;
    /** Isolated prompt injection session shared across the turn. */
    injectionSession?: PromptInjectionSession;
    /** Per-scan override content resolver. */
    getOverride?: LoreOverrideResolver;
    /** Per-scan override map/record. */
    overrides?: LoreOverrideSource;
    /** Per-scan `lore_read` regex callback. */
    applyLoreReadRegex?: LoreReadRegexCallback;
    /** Default case sensitivity when `entry.caseSensitive` is null/undefined. */
    defaultCaseSensitive?: boolean;
    /** Default whole-word matching when `entry.matchWholeWords` is null/undefined. */
    defaultMatchWholeWords?: boolean;
    /** Global ST World Info settings override (defaults to `HostBridge.getWorldInfoSettings?.()`). */
    worldInfoSettings?: Partial<HostWorldInfoSettings>;
    /** Override global recursive scanning (`worldInfoSettings.recursive`). */
    recursive?: boolean;
    /** Override global max recursion steps (`0` = unlimited up to safety cap). */
    maxRecursionSteps?: number;
    /** Override global inclusion-group scoring (`worldInfoSettings.useGroupScoring`). */
    useGroupScoring?: boolean;
    /** Additional character/persona/scenario/notes sources for entry `match*` flags. */
    extraMatchSources?: RadarExtraMatchSources;
    /** Generation action type for `entry.triggers` filtering (default `'normal'`). */
    generationType?: string;
    /** Current chat message depth / turn count for `delay`, `sticky`, and `cooldown` timed effects. */
    chatDepth?: number;
    /** Branch-aware timed-effect state tracker for `sticky` and `cooldown`. */
    timedEffectTracker?: LoreTimedEffectTracker;
    /** Whether to persist new timed-effect activations into `timedEffectTracker` (default `true`). */
    commitTimedEffects?: boolean;
    /** Deterministic PRNG callback returning `[0, 1)` for probability & inclusion-group rolls. */
    random?: () => number;
    /** Optional numeric seed for built-in mulberry32 deterministic PRNG (ignored when `random` is given). */
    randomSeed?: number;
    /** Whether the reading agent can edit the scanned path (`editable` metadata). */
    canEditPath?: (path: string) => boolean;
    /** Whether the reading agent can write the scanned path (`writable` metadata). */
    canWritePath?: (path: string) => boolean;
    sessionId?: string;
    agentId?: string;
    phase?: string;
    sessionBag?: Record<string, unknown>;
}

export interface SideClueRadarScanInput {
    /** Latest user input (or combined scan text when `recentMessages` is omitted). */
    input: string;
    /** Optional prior context messages ordered oldest-to-newest (combined with `input` up to `scanDepth`). */
    recentMessages?: string[];
    /** Default scan depth when a clue does not specify `meta.scanDepth` (default `2`). */
    defaultScanDepth?: number;
    /** Persistent agent Read-Set mapping VFS path -> last observed `xxHash`. */
    readSet?: ReadonlyMap<string, string>;
    /** Maximum number of candidates emitted in `<side-hint>` (default `20`). */
    topK?: number;
    /** Variable snapshot for macro substitution in keywords. */
    vars?: Record<string, unknown>;
    /** Macro overrides for keyword substitution. */
    macroOverrides?: Record<string, string>;
    /** Default case sensitivity for plain keyword matching (default `false`). */
    defaultCaseSensitive?: boolean;
    /** Default whole-word matching for plain keyword matching (default `false`). */
    defaultMatchWholeWords?: boolean;
}

interface KeywordMatchDetail {
    keyword: string;
    matchedLength: number;
}

interface EntryMatchResult {
    matchedKeywords: string[];
    specificity: number;
    score: number;
}

interface PassCandidate {
    entryKey: string;
    classified: ClassifiedLoreEntry;
    match: EntryMatchResult;
    evaluated: LoreReadResult;
    fromSticky: boolean;
    groups: string[];
}

function isClassifiedEntry(
    item: ClassifiedLoreEntry | RawLoreEntry,
): item is ClassifiedLoreEntry {
    return 'entry' in item && 'category' in item && 'vfsPath' in item;
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeEntryKey(entry: Pick<RawLoreEntry, 'world' | 'uid'>): string {
    return `${entry.world}\0${entry.uid}`;
}

function parseEntryGroups(entry: Pick<RawLoreEntry, 'group'>): string[] {
    if (!entry.group || !entry.group.trim()) {
        return [];
    }
    return entry.group
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean);
}

function isDelayedUntilRecursion(val: boolean | number | undefined): boolean {
    if (typeof val === 'number') {
        return val > 0;
    }
    return Boolean(val);
}

function minRecursionStepRequired(val: boolean | number | undefined): number {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        return Math.trunc(val);
    }
    if (val === true) {
        return 1;
    }
    return 0;
}

function entryMatchesGenerationType(entry: RawLoreEntry, generationType: string): boolean {
    if (!Array.isArray(entry.triggers) || entry.triggers.length === 0) {
        return true;
    }
    const normalizedTriggers = entry.triggers
        .map((t) => (typeof t === 'string' ? t.trim().toLowerCase() : ''))
        .filter(Boolean);
    if (normalizedTriggers.length === 0) {
        return true;
    }
    return normalizedTriggers.includes(generationType);
}

function buildEntryExtraHaystack(
    entry: RawLoreEntry,
    sources?: RadarExtraMatchSources,
): string {
    if (!sources) {
        return '';
    }
    const parts: string[] = [];
    if (entry.matchPersonaDescription && sources.personaDescription?.trim()) {
        parts.push(sources.personaDescription);
    }
    if (entry.matchCharacterDescription && sources.characterDescription?.trim()) {
        parts.push(sources.characterDescription);
    }
    if (entry.matchCharacterPersonality && sources.characterPersonality?.trim()) {
        parts.push(sources.characterPersonality);
    }
    if (entry.matchCharacterDepthPrompt) {
        if (sources.characterDepthPrompt?.trim()) {
            parts.push(sources.characterDepthPrompt);
        }
        if (sources.authorsNote?.trim()) {
            parts.push(sources.authorsNote);
        }
    }
    if (entry.matchScenario && sources.scenario?.trim()) {
        parts.push(sources.scenario);
    }
    if (entry.matchCreatorNotes && sources.creatorNotes?.trim()) {
        parts.push(sources.creatorNotes);
    }
    return parts.join('\n');
}

/**
 * Parse a SillyTavern slash-delimited regex keyword such as `/银莲花|lotus/i`.
 * Returns `null` if the string is not a valid regex literal.
 */
export function parseLoreRegex(input: string): RegExp | null {
    if (typeof input !== 'string' || !input.startsWith('/')) {
        return null;
    }

    let endSlashPos = -1;
    for (let i = 1; i < input.length; i += 1) {
        if (input[i] === '/') {
            let backslashes = 0;
            let j = i - 1;
            while (j >= 0 && input[j] === '\\') {
                backslashes += 1;
                j -= 1;
            }
            if (backslashes % 2 === 0) {
                endSlashPos = i;
                break;
            }
        }
    }

    if (endSlashPos <= 1) {
        return null;
    }

    const rawPattern = input.slice(1, endSlashPos);
    const flags = input.slice(endSlashPos + 1);
    if (!VALID_REGEX_FLAGS.test(flags)) {
        return null;
    }

    const pattern = rawPattern.replace(/\\\//g, '/');
    // Strip `g` flag so `.exec()` remains stateless across scans.
    const safeFlags = flags.replace(/g/g, '');

    try {
        return new RegExp(pattern, safeFlags);
    } catch {
        return null;
    }
}

function matchKeywordText(
    haystack: string,
    rawNeedle: string,
    caseSensitive: boolean,
    matchWholeWords: boolean,
): KeywordMatchDetail | null {
    const trimmedNeedle = rawNeedle.trim();
    if (!trimmedNeedle) {
        return null;
    }

    const regex = parseLoreRegex(trimmedNeedle);
    if (regex) {
        regex.lastIndex = 0;
        const execMatch = regex.exec(haystack);
        if (!execMatch) {
            return null;
        }
        return {
            keyword: trimmedNeedle,
            matchedLength: Math.max(1, execMatch[0].length),
        };
    }

    const normalizedHaystack = caseSensitive ? haystack : haystack.toLowerCase();
    const normalizedNeedle = caseSensitive ? trimmedNeedle : trimmedNeedle.toLowerCase();

    if (matchWholeWords) {
        const words = normalizedNeedle.split(/\s+/);
        if (words.length > 1) {
            if (normalizedHaystack.includes(normalizedNeedle)) {
                return { keyword: trimmedNeedle, matchedLength: trimmedNeedle.length };
            }
            return null;
        }

        const wordBoundaryRegex = new RegExp(`(?:^|\\W)(${escapeRegExp(normalizedNeedle)})(?:$|\\W)`);
        if (wordBoundaryRegex.test(normalizedHaystack)) {
            return { keyword: trimmedNeedle, matchedLength: trimmedNeedle.length };
        }
        return null;
    }

    if (normalizedHaystack.includes(normalizedNeedle)) {
        return { keyword: trimmedNeedle, matchedLength: trimmedNeedle.length };
    }
    return null;
}

function matchSingleKeyword(
    haystack: string,
    rawNeedle: string,
    entry: RawLoreEntry,
    defaultCaseSensitive: boolean,
    defaultMatchWholeWords: boolean,
): KeywordMatchDetail | null {
    const caseSensitive = entry.caseSensitive ?? defaultCaseSensitive;
    const matchWholeWords = Boolean(entry.matchWholeWords ?? defaultMatchWholeWords);
    return matchKeywordText(haystack, rawNeedle, caseSensitive, matchWholeWords);
}

function buildHaystack(
    input: string,
    recentMessages: readonly string[] | undefined,
    entryScanDepth: number | null | undefined,
    defaultScanDepth: number,
): string {
    const depth = entryScanDepth ?? defaultScanDepth;
    if (depth <= 0) {
        return '';
    }
    if (!recentMessages || recentMessages.length === 0) {
        return input;
    }

    const combined = input ? [...recentMessages, input] : [...recentMessages];
    return combined.slice(-depth).join('\n');
}

function buildMacroOverridesFromVars(
    vars: Record<string, unknown> | undefined,
    macroOverrides: Record<string, string> | undefined,
): Record<string, string> | undefined {
    if (!vars && !macroOverrides) {
        return undefined;
    }

    const merged: Record<string, string> = {};
    if (vars) {
        for (const [k, v] of Object.entries(vars)) {
            if (v === undefined || v === null) {
                merged[`var:${k}`] = '';
            } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                merged[`var:${k}`] = String(v);
            } else {
                merged[`var:${k}`] = JSON.stringify(v);
            }
        }
    }
    if (macroOverrides) {
        Object.assign(merged, macroOverrides);
    }
    return merged;
}

function pickWeightedCandidate(
    competitors: readonly PassCandidate[],
    randomFn: () => number,
): PassCandidate {
    const ordered = [...competitors].sort((a, b) =>
        a.classified.vfsPath.localeCompare(b.classified.vfsPath),
    );
    const totalWeight = ordered.reduce(
        (sum, item) => sum + Math.max(0, item.classified.entry.groupWeight ?? 100),
        0,
    );
    if (totalWeight <= 0) {
        return [...ordered].sort(
            (a, b) =>
                (b.classified.entry.order ?? 0) - (a.classified.entry.order ?? 0)
                || b.match.specificity - a.match.specificity
                || a.classified.vfsPath.localeCompare(b.classified.vfsPath),
        )[0];
    }

    let roll = Math.min(0.9999999999, Math.max(0, randomFn())) * totalWeight;
    for (const candidate of ordered) {
        const weight = Math.max(0, candidate.classified.entry.groupWeight ?? 100);
        if (weight <= 0) {
            continue;
        }
        if (roll < weight) {
            return candidate;
        }
        roll -= weight;
    }
    return ordered[ordered.length - 1];
}

function resolveInclusionGroupsForPass(
    passMatches: readonly PassCandidate[],
    claimedGroups: Set<string>,
    defaultUseGroupScoring: boolean,
    randomFn: () => number,
): PassCandidate[] {
    const winners: PassCandidate[] = [];
    const grouped: PassCandidate[] = [];

    for (const candidate of passMatches) {
        if (candidate.groups.length === 0) {
            winners.push(candidate);
        } else {
            grouped.push(candidate);
        }
    }

    if (grouped.length === 0) {
        return winners;
    }

    const allGroups = new Set<string>();
    for (const candidate of grouped) {
        for (const group of candidate.groups) {
            if (!claimedGroups.has(group)) {
                allGroups.add(group);
            }
        }
    }

    const sortedGroups = Array.from(allGroups).sort((a, b) => a.localeCompare(b));
    const wonKeys = new Set<string>();

    for (const group of sortedGroups) {
        if (claimedGroups.has(group)) {
            continue;
        }
        const competitors = grouped.filter(
            (candidate) =>
                candidate.groups.includes(group)
                && !wonKeys.has(candidate.entryKey)
                && candidate.groups.every((g) => !claimedGroups.has(g)),
        );
        if (competitors.length === 0) {
            continue;
        }

        let winner: PassCandidate;
        if (competitors.length === 1) {
            winner = competitors[0];
        } else {
            const overrideCompetitors = competitors.filter(
                (c) => Boolean(c.classified.entry.groupOverride),
            );
            if (overrideCompetitors.length > 0) {
                winner = [...overrideCompetitors].sort(
                    (a, b) =>
                        (b.classified.entry.order ?? 0) - (a.classified.entry.order ?? 0)
                        || b.match.specificity - a.match.specificity
                        || a.classified.vfsPath.localeCompare(b.classified.vfsPath),
                )[0];
            } else {
                const scoringActive = competitors.some((c) => {
                    const flag = c.classified.entry.useGroupScoring;
                    return flag === true || (flag == null && defaultUseGroupScoring);
                });
                if (scoringActive) {
                    const maxScore = Math.max(...competitors.map((c) => c.match.score));
                    const topScorers = competitors.filter((c) => c.match.score === maxScore);
                    winner =
                        topScorers.length === 1
                            ? topScorers[0]
                            : pickWeightedCandidate(topScorers, randomFn);
                } else {
                    winner = pickWeightedCandidate(competitors, randomFn);
                }
            }
        }

        winners.push(winner);
        wonKeys.add(winner.entryKey);
        for (const g of winner.groups) {
            claimedGroups.add(g);
        }
    }

    return winners;
}

/** Format `<lore-hint>` XML block with entry titles, anti-hallucination guidance, and optional overflow notice. */
export function formatLoreHintXml(
    candidates: readonly RadarCandidate[],
    overflowCount: number,
): string {
    if (candidates.length === 0 && overflowCount <= 0) {
        return '';
    }

    const lines: string[] = [
        '<lore-hint>',
        '以下条目字面匹配本轮输入（可能存在日常词误报，仅在剧情确实需要时按需 read_file，无关请直接忽略）：',
    ];

    for (const candidate of candidates) {
        const titleLabel = candidate.title
            ? `${candidate.title} (${candidate.path})`
            : candidate.path;
        if (candidate.status === 'unread') {
            const keywordsLabel = candidate.matchedKeywords.map((kw) => `"${kw}"`).join(', ');
            lines.push(`- [未读] ${titleLabel} (命中: ${keywordsLabel}, ~${candidate.charCount}字)`);
        } else {
            lines.push(`- [已更新] ${titleLabel} (~${candidate.charCount}字)`);
        }
    }

    if (overflowCount > 0) {
        lines.push(`+${overflowCount} 条更多候选匹配，如有需要请调用 search_files 检索`);
    }

    lines.push('</lore-hint>');
    return lines.join('\n');
}

/** Format compact `<side-hint>` XML block for matched `/side/*` radar clues. */
export function formatSideHintXml(
    candidates: readonly SideClueRadarCandidate[],
    overflowCount: number,
): string {
    if (candidates.length === 0 && overflowCount <= 0) {
        return '';
    }

    const lines: string[] = [
        '<side-hint>',
        '以下线外伏笔线索匹配本轮对话（仅在剧情需要时按需 read_file 查阅，无关请直接忽略）：',
    ];

    for (const candidate of candidates) {
        const summaryPart = candidate.summary ? ` — ${candidate.summary}` : '';
        if (candidate.status === 'unread') {
            const keywordsLabel = candidate.matchedKeywords.map((kw) => `"${kw}"`).join(', ');
            lines.push(`- [未读] ${candidate.title} (${candidate.path})${summaryPart} (命中: ${keywordsLabel})`);
        } else {
            lines.push(`- [已更新] ${candidate.title} (${candidate.path})${summaryPart}`);
        }
    }

    if (overflowCount > 0) {
        lines.push(`+${overflowCount} 条更多线外线索匹配，如有需要请调用 search_files 检索 /side/*`);
    }

    lines.push('</side-hint>');
    return lines.join('\n');
}

/**
 * SillyTavern-faithful tail-only deduplicated World Info & `/side/*` radar:
 * scans Category ③ (`on_demand_archive`) entries honoring ST scanDepth, selectiveLogic,
 * regex, recursion, inclusion groups, probability, timed effects (`sticky`/`cooldown`/`delay`),
 * extra match sources, and `triggers`, then performs `Read-Set` `xxHash` dirty-checking,
 * enforces the Top-K cap (default 20), and produces `<lore-hint>` XML guidance.
 */
export class TailRadar {
    private readonly evaluator: LoreReadEvaluator;
    private readonly defaults: {
        topK: number;
        defaultScanDepth: number;
        defaultCaseSensitive: boolean;
        defaultMatchWholeWords: boolean;
        recursive: boolean;
        maxRecursionSteps: number;
        useGroupScoring: boolean;
        timedEffectTracker?: LoreTimedEffectTracker;
    };

    constructor(evaluator: LoreReadEvaluator, defaults: TailRadarDefaults = {}) {
        this.evaluator = evaluator;
        this.defaults = {
            topK: defaults.topK ?? DEFAULT_RADAR_TOP_K,
            defaultScanDepth: defaults.defaultScanDepth ?? DEFAULT_SCAN_DEPTH,
            defaultCaseSensitive: defaults.defaultCaseSensitive ?? false,
            defaultMatchWholeWords: defaults.defaultMatchWholeWords ?? false,
            recursive: defaults.recursive ?? false,
            maxRecursionSteps: defaults.maxRecursionSteps ?? 0,
            useGroupScoring: defaults.useGroupScoring ?? false,
            ...(defaults.timedEffectTracker ? { timedEffectTracker: defaults.timedEffectTracker } : {}),
        };
    }

    public static fromBridge(
        hostBridge: HostBridge,
        evaluatorOptions?: LoreReadEvaluatorOptions,
        radarDefaults?: TailRadarDefaults,
    ): TailRadar {
        return new TailRadar(new LoreReadEvaluator(hostBridge, evaluatorOptions), radarDefaults);
    }

    /** Return the default branch-aware timed-effect tracker bound to this radar, if any. */
    public getTimedEffectTracker(): LoreTimedEffectTracker | undefined {
        return this.defaults.timedEffectTracker;
    }

    /** Bind or replace the default branch-aware timed-effect tracker used when `scan()` omits `timedEffectTracker`. */
    public setTimedEffectTracker(tracker?: LoreTimedEffectTracker): void {
        if (tracker) {
            this.defaults.timedEffectTracker = tracker;
        } else {
            delete this.defaults.timedEffectTracker;
        }
    }

    public async scan(
        entries: readonly (ClassifiedLoreEntry | RawLoreEntry)[],
        inputOrOptions: string | RadarScanInput,
    ): Promise<RadarScanResult> {
        const scanOptions: RadarScanInput = typeof inputOrOptions === 'string'
            ? { input: inputOrOptions }
            : inputOrOptions;

        const hostWiSettings =
            scanOptions.worldInfoSettings ?? this.evaluator.hostBridge.getWorldInfoSettings?.();

        const topK = Math.max(0, scanOptions.topK ?? this.defaults.topK);
        const defaultScanDepth =
            scanOptions.defaultScanDepth
            ?? hostWiSettings?.scanDepth
            ?? this.defaults.defaultScanDepth;
        const defaultCaseSensitive =
            scanOptions.defaultCaseSensitive
            ?? hostWiSettings?.caseSensitive
            ?? this.defaults.defaultCaseSensitive;
        const defaultMatchWholeWords =
            scanOptions.defaultMatchWholeWords
            ?? hostWiSettings?.matchWholeWords
            ?? this.defaults.defaultMatchWholeWords;
        const recursiveEnabled =
            scanOptions.recursive
            ?? hostWiSettings?.recursive
            ?? this.defaults.recursive;
        const configuredMaxRecursion =
            scanOptions.maxRecursionSteps
            ?? hostWiSettings?.maxRecursionSteps
            ?? this.defaults.maxRecursionSteps;
        const maxRecursionSteps = !recursiveEnabled
            ? 0
            : configuredMaxRecursion > 0
                ? Math.trunc(configuredMaxRecursion)
                : DEFAULT_MAX_RECURSION_CAP;
        const defaultUseGroupScoring =
            scanOptions.useGroupScoring
            ?? hostWiSettings?.useGroupScoring
            ?? this.defaults.useGroupScoring;
        const generationType = (scanOptions.generationType ?? 'normal').trim().toLowerCase();
        const tracker = scanOptions.timedEffectTracker ?? this.defaults.timedEffectTracker;
        const commitTimedEffects = scanOptions.commitTimedEffects !== false;
        const randomFn =
            scanOptions.random
            ?? (scanOptions.randomSeed !== undefined
                ? createSeededRandom(scanOptions.randomSeed)
                : Math.random);

        const chatDepth =
            scanOptions.chatDepth !== undefined
                ? Math.max(0, Math.trunc(scanOptions.chatDepth))
                : scanOptions.target !== undefined
                    ? scanOptions.target.messageId + 1
                    : (scanOptions.recentMessages?.length ?? 0) + (scanOptions.input ? 1 : 0);

        const activeSwipeByMessage = new Map<number, number>();
        if (tracker && scanOptions.target !== undefined) {
            const chatList = this.evaluator.hostBridge.getChat();
            for (let idx = 0; idx < chatList.length; idx += 1) {
                activeSwipeByMessage.set(idx, chatList[idx]?.swipeId ?? 0);
            }
        }

        const keywordMacroOverrides = buildMacroOverridesFromVars(
            scanOptions.vars,
            scanOptions.macroOverrides,
        );

        const evaluateOpts: LoreEvaluateOptions = {
            target: scanOptions.target,
            vars: scanOptions.vars,
            macroOverrides: scanOptions.macroOverrides,
            injectionSession: scanOptions.injectionSession,
            getOverride: scanOptions.getOverride,
            overrides: scanOptions.overrides,
            applyLoreReadRegex: scanOptions.applyLoreReadRegex,
        };

        const archiveEntries: ClassifiedLoreEntry[] = [];
        for (const item of entries) {
            const classified = isClassifiedEntry(item) ? item : classifyEntry(item);
            if (classified.category !== 'on_demand_archive' || classified.entry.disable) {
                continue;
            }
            if (parseFileDecorator(classified.decorators)?.perm === 'w') {
                continue;
            }
            archiveEntries.push(classified);
        }

        const baseHaystackCache = new Map<string, string>();
        const getBaseHaystack = (entryKey: string, entry: RawLoreEntry): string => {
            const cached = baseHaystackCache.get(entryKey);
            if (cached !== undefined) {
                return cached;
            }
            const chatHaystack = buildHaystack(
                scanOptions.input,
                scanOptions.recentMessages,
                entry.scanDepth,
                defaultScanDepth,
            );
            const extraHaystack = buildEntryExtraHaystack(entry, scanOptions.extraMatchSources);
            const combined =
                chatHaystack && extraHaystack
                    ? `${chatHaystack}\n${extraHaystack}`
                    : (chatHaystack || extraHaystack);
            baseHaystackCache.set(entryKey, combined);
            return combined;
        };

        const activated = new Map<string, PassCandidate>();
        const claimedGroups = new Set<string>();
        const failedProbSet = new Set<string>();
        const skippedConditionSet = new Set<string>();

        const passesProbability = (entry: RawLoreEntry, entryKey: string): boolean => {
            if (failedProbSet.has(entryKey)) {
                return false;
            }
            if (entry.useProbability === false) {
                return true;
            }
            if (entry.probability === undefined || entry.probability === null) {
                return true;
            }
            const prob = Number(entry.probability);
            if (!Number.isFinite(prob) || prob >= 100) {
                return true;
            }
            if (prob <= 0) {
                failedProbSet.add(entryKey);
                return false;
            }
            if (entry.useProbability === true || prob < 100) {
                const passed = randomFn() * 100 < prob;
                if (!passed) {
                    failedProbSet.add(entryKey);
                }
                return passed;
            }
            return true;
        };

        let recursionBuffer: string[] = [];

        for (let step = 0; step <= maxRecursionSteps; step += 1) {
            if (step > 0 && recursionBuffer.length === 0) {
                break;
            }
            const recurseText = step > 0 ? recursionBuffer.join('\n') : '';
            const passMatches: PassCandidate[] = [];

            for (const classified of archiveEntries) {
                const entry = classified.entry;
                const entryKey = makeEntryKey(entry);
                if (activated.has(entryKey) || skippedConditionSet.has(entryKey)) {
                    continue;
                }
                if (!entryMatchesGenerationType(entry, generationType)) {
                    continue;
                }

                const groups = parseEntryGroups(entry);
                if (groups.some((g) => claimedGroups.has(g))) {
                    continue;
                }

                const timedState = tracker
                    ? tracker.getState(entryKey, chatDepth, scanOptions.target, activeSwipeByMessage)
                    : { isSticky: false, isOnCooldown: false };

                if (timedState.isOnCooldown) {
                    continue;
                }
                if (
                    !timedState.isSticky
                    && entry.delay != null
                    && entry.delay > 0
                    && chatDepth < entry.delay
                ) {
                    continue;
                }

                const delayed = isDelayedUntilRecursion(entry.delayUntilRecursion);
                const minStep = minRecursionStepRequired(entry.delayUntilRecursion);
                if (step === 0) {
                    if (!timedState.isSticky && delayed) {
                        continue;
                    }
                } else {
                    if (entry.excludeRecursion) {
                        continue;
                    }
                    if (minStep > step) {
                        continue;
                    }
                }

                let match: EntryMatchResult | null = null;
                let fromSticky = false;

                if (step === 0 && timedState.isSticky) {
                    fromSticky = true;
                    match = {
                        matchedKeywords: ['sticky'],
                        specificity: 1,
                        score: 1,
                    };
                } else {
                    if (!Array.isArray(entry.keys) || entry.keys.length === 0) {
                        continue;
                    }
                    const baseHaystack = getBaseHaystack(entryKey, entry);
                    const haystack =
                        step === 0
                            ? baseHaystack
                            : baseHaystack
                                ? `${baseHaystack}\n${recurseText}`
                                : recurseText;
                    if (!haystack) {
                        continue;
                    }
                    match = this.matchEntry(
                        entry,
                        haystack,
                        defaultCaseSensitive,
                        defaultMatchWholeWords,
                        keywordMacroOverrides,
                    );
                    if (!match) {
                        continue;
                    }
                    if (!passesProbability(entry, entryKey)) {
                        continue;
                    }
                }

                const evaluated = await this.evaluator.evaluate(classified, {
                    ...evaluateOpts,
                    dryRun: true,
                    source: 'lore_radar',
                    editable: scanOptions.canEditPath?.(classified.vfsPath) ?? false,
                    writable: scanOptions.canWritePath?.(classified.vfsPath) ?? false,
                    ...(scanOptions.sessionId !== undefined ? { sessionId: scanOptions.sessionId } : {}),
                    ...(scanOptions.agentId !== undefined ? { agentId: scanOptions.agentId } : {}),
                    ...(scanOptions.phase !== undefined ? { phase: scanOptions.phase } : {}),
                    ...(scanOptions.sessionBag !== undefined ? { sessionBag: scanOptions.sessionBag } : {}),
                });
                if (evaluated.conditionSkipped) {
                    skippedConditionSet.add(entryKey);
                    continue;
                }

                passMatches.push({
                    entryKey,
                    classified,
                    match,
                    evaluated,
                    fromSticky,
                    groups,
                });
            }

            if (passMatches.length === 0) {
                break;
            }

            const passWinners = resolveInclusionGroupsForPass(
                passMatches,
                claimedGroups,
                defaultUseGroupScoring,
                randomFn,
            );
            if (passWinners.length === 0) {
                break;
            }

            const nextRecursionBuffer: string[] = [];
            for (const winner of passWinners) {
                activated.set(winner.entryKey, winner);
                if (!winner.classified.entry.preventRecursion && winner.evaluated.text.trim()) {
                    nextRecursionBuffer.push(winner.evaluated.text);
                }
            }
            recursionBuffer = nextRecursionBuffer;
        }

        if (tracker && commitTimedEffects) {
            for (const winner of activated.values()) {
                if (winner.fromSticky) {
                    continue;
                }
                tracker.recordActivation({
                    entryKey: winner.entryKey,
                    currentTurn: chatDepth,
                    sticky: winner.classified.entry.sticky,
                    cooldown: winner.classified.entry.cooldown,
                    target: scanOptions.target,
                });
            }
        }

        const rawCandidates: RadarCandidate[] = [];
        for (const winner of activated.values()) {
            const { classified, match, evaluated } = winner;
            const entry = classified.entry;
            const previousHash = scanOptions.readSet?.get(classified.vfsPath);

            if (previousHash !== undefined && previousHash === evaluated.contentHash) {
                // Silent suppression: Read-Set already holds identical rendered text.
                continue;
            }

            const status: 'unread' | 'updated' = previousHash === undefined ? 'unread' : 'updated';
            const secondaryKeys = (entry.keysecondary ?? [])
                .map((k) => k.trim())
                .filter(Boolean);

            rawCandidates.push({
                path: classified.vfsPath,
                world: entry.world,
                uid: entry.uid,
                title: entry.comment?.trim() || classified.slug || String(entry.uid),
                status,
                matchedKeywords: match.matchedKeywords,
                ...(secondaryKeys.length > 0 ? { secondaryKeys } : {}),
                charCount: evaluated.charCount,
                contentHash: evaluated.contentHash,
                order: entry.order ?? 0,
                specificity: match.specificity,
            });
        }

        rawCandidates.sort(
            (a, b) =>
                b.specificity - a.specificity
                || b.order - a.order
                || a.path.localeCompare(b.path),
        );

        const totalMatched = rawCandidates.length;
        const candidates = rawCandidates.slice(0, topK);
        const overflowCount = Math.max(0, totalMatched - candidates.length);
        const hintXml = formatLoreHintXml(candidates, overflowCount);

        return {
            candidates,
            totalMatched,
            overflowCount,
            hintXml,
        };
    }

    /**
     * Synchronously scan `/side/*` clue documents for `delivery === 'radar_hint'` matches.
     *
     * Reuses `parseLoreRegex` and `Read-Set` `xxHash` dirty-checking:
     * - Emits `<side-hint>` only for active (`status !== 'resolved'`) `radar_hint` clues whose
     *   keywords (and optional `secondaryKeys`) match AND are unread or updated since last read.
     * - Stays 100% silent when already read with an unchanged `contentHash`.
     * - `delivery === 'none'`, `'vfs_only'`, and `'next_turn_brief'` never trigger radar hints.
     */
    public scanSideClues(
        clues: readonly SideClueDoc[],
        inputOrOptions: string | SideClueRadarScanInput,
    ): SideClueRadarScanResult {
        const scanOptions: SideClueRadarScanInput = typeof inputOrOptions === 'string'
            ? { input: inputOrOptions }
            : inputOrOptions;

        const hostWiSettings = this.evaluator.hostBridge.getWorldInfoSettings?.();
        const topK = Math.max(0, scanOptions.topK ?? this.defaults.topK);
        const defaultScanDepth =
            scanOptions.defaultScanDepth
            ?? hostWiSettings?.scanDepth
            ?? this.defaults.defaultScanDepth;
        const defaultCaseSensitive =
            scanOptions.defaultCaseSensitive
            ?? hostWiSettings?.caseSensitive
            ?? this.defaults.defaultCaseSensitive;
        const defaultMatchWholeWords =
            scanOptions.defaultMatchWholeWords
            ?? hostWiSettings?.matchWholeWords
            ?? this.defaults.defaultMatchWholeWords;
        const keywordMacroOverrides = buildMacroOverridesFromVars(
            scanOptions.vars,
            scanOptions.macroOverrides,
        );

        const rawCandidates: SideClueRadarCandidate[] = [];

        for (const clue of clues) {
            const meta = clue.meta;
            if (meta.delivery !== 'radar_hint' || meta.status === 'resolved') {
                continue;
            }
            if (!Array.isArray(meta.keywords) || meta.keywords.length === 0) {
                continue;
            }

            const haystack = buildHaystack(
                scanOptions.input,
                scanOptions.recentMessages,
                meta.scanDepth,
                defaultScanDepth,
            );
            if (!haystack) {
                continue;
            }

            const match = this.matchSideClue(
                clue,
                haystack,
                defaultCaseSensitive,
                defaultMatchWholeWords,
                keywordMacroOverrides,
            );
            if (!match) {
                continue;
            }

            const previousHash = scanOptions.readSet?.get(clue.path);
            if (previousHash !== undefined && previousHash === clue.contentHash) {
                // Silent suppression: Read-Set already holds identical clue content.
                continue;
            }

            const status: 'unread' | 'updated' = previousHash === undefined ? 'unread' : 'updated';

            rawCandidates.push({
                path: clue.path,
                id: meta.id,
                title: meta.title?.trim() || meta.id || clue.path,
                summary: meta.summary?.trim() ?? '',
                status,
                matchedKeywords: match.matchedKeywords,
                contentHash: clue.contentHash,
                order: meta.order ?? 0,
                specificity: match.specificity,
            });
        }

        rawCandidates.sort(
            (a, b) =>
                b.specificity - a.specificity
                || b.order - a.order
                || a.path.localeCompare(b.path),
        );

        const totalMatched = rawCandidates.length;
        const candidates = rawCandidates.slice(0, topK);
        const overflowCount = Math.max(0, totalMatched - candidates.length);
        const hintXml = formatSideHintXml(candidates, overflowCount);

        return {
            candidates,
            totalMatched,
            overflowCount,
            hintXml,
        };
    }

    private matchSideClue(
        clue: SideClueDoc,
        haystack: string,
        defaultCaseSensitive: boolean,
        defaultMatchWholeWords: boolean,
        macroOverrides?: Record<string, string>,
    ): EntryMatchResult | null {
        const primaryMatches: KeywordMatchDetail[] = [];

        for (const rawKey of clue.meta.keywords) {
            const substituted = this.evaluator.hostBridge
                .substituteMacros(rawKey, macroOverrides)
                .trim();
            if (!substituted) {
                continue;
            }

            const matched = matchKeywordText(
                haystack,
                substituted,
                defaultCaseSensitive,
                defaultMatchWholeWords,
            );
            if (matched) {
                primaryMatches.push(matched);
            }
        }

        if (primaryMatches.length === 0) {
            return null;
        }

        const activeSecondary = (clue.meta.secondaryKeys ?? [])
            .map((key) => this.evaluator.hostBridge.substituteMacros(key, macroOverrides).trim())
            .filter(Boolean);

        const secondaryMatches: KeywordMatchDetail[] = [];
        if (activeSecondary.length > 0) {
            for (const secKey of activeSecondary) {
                const matched = matchKeywordText(
                    haystack,
                    secKey,
                    defaultCaseSensitive,
                    defaultMatchWholeWords,
                );
                if (matched) {
                    secondaryMatches.push(matched);
                }
            }
            if (secondaryMatches.length === 0) {
                return null;
            }
        }

        const allMatches = secondaryMatches.length > 0
            ? [...primaryMatches, ...secondaryMatches]
            : primaryMatches;

        const seenKeywords = new Set<string>();
        const matchedKeywords: string[] = [];
        let specificity = 0;

        for (const item of allMatches) {
            if (!seenKeywords.has(item.keyword)) {
                seenKeywords.add(item.keyword);
                matchedKeywords.push(item.keyword);
                specificity += item.matchedLength;
            }
        }

        if (matchedKeywords.length > 1) {
            specificity += matchedKeywords.length;
        }

        return {
            matchedKeywords,
            specificity,
            score: matchedKeywords.length,
        };
    }

    private matchEntry(
        entry: RawLoreEntry,
        haystack: string,
        defaultCaseSensitive: boolean,
        defaultMatchWholeWords: boolean,
        macroOverrides?: Record<string, string>,
    ): EntryMatchResult | null {
        return matchLoreEntryKeywords(entry, haystack, {
            defaultCaseSensitive,
            defaultMatchWholeWords,
            substituteMacros: (text, overrides) =>
                this.evaluator.hostBridge.substituteMacros(text, overrides),
            macroOverrides,
        });
    }
}

export interface MatchLoreKeywordsOptions {
    defaultCaseSensitive?: boolean;
    defaultMatchWholeWords?: boolean;
    substituteMacros?: (text: string, overrides?: Record<string, string>) => string;
    macroOverrides?: Record<string, string>;
}

/**
 * Match a World Info entry's primary/secondary keywords against a haystack string,
 * honoring `caseSensitive`, `matchWholeWords`, regex `/.../flags`, and `selectiveLogic`.
 */
export function matchLoreEntryKeywords(
    entry: RawLoreEntry,
    haystack: string,
    options: MatchLoreKeywordsOptions = {},
): EntryMatchResult | null {
    const defaultCaseSensitive = options.defaultCaseSensitive ?? false;
    const defaultMatchWholeWords = options.defaultMatchWholeWords ?? false;
    const sub = options.substituteMacros ?? ((text: string) => text);
    const macroOverrides = options.macroOverrides;

    const primaryMatches: KeywordMatchDetail[] = [];

    for (const rawKey of entry.keys) {
        const substituted = sub(rawKey, macroOverrides).trim();
        if (!substituted) {
            continue;
        }

        const matched = matchSingleKeyword(
            haystack,
            substituted,
            entry,
            defaultCaseSensitive,
            defaultMatchWholeWords,
        );
        if (matched) {
            primaryMatches.push(matched);
        }
    }

    if (primaryMatches.length === 0) {
        return null;
    }

    const activeSecondary = (entry.keysecondary ?? [])
        .map((key) => sub(key, macroOverrides).trim())
        .filter(Boolean);

    const hasSecondary = Boolean(entry.selective && activeSecondary.length > 0);
    const positiveSecondaryMatches: KeywordMatchDetail[] = [];

    if (hasSecondary) {
        const logic = entry.selectiveLogic ?? WORLD_INFO_LOGIC.AND_ANY;
        let matchedCount = 0;

        for (const secKey of activeSecondary) {
            const matched = matchSingleKeyword(
                haystack,
                secKey,
                entry,
                defaultCaseSensitive,
                defaultMatchWholeWords,
            );
            if (matched) {
                matchedCount += 1;
                positiveSecondaryMatches.push(matched);
            }
        }

        const passed = evaluateSelectiveLogic(logic, matchedCount, activeSecondary.length);
        if (!passed) {
            return null;
        }
    }

    const isPositiveSecondary =
        hasSecondary
        && (entry.selectiveLogic === undefined
            || entry.selectiveLogic === WORLD_INFO_LOGIC.AND_ANY
            || entry.selectiveLogic === WORLD_INFO_LOGIC.AND_ALL);

    const allMatches = isPositiveSecondary
        ? [...primaryMatches, ...positiveSecondaryMatches]
        : primaryMatches;

    const seenKeywords = new Set<string>();
    const matchedKeywords: string[] = [];
    let specificity = 0;

    for (const item of allMatches) {
        if (!seenKeywords.has(item.keyword)) {
            seenKeywords.add(item.keyword);
            matchedKeywords.push(item.keyword);
            specificity += item.matchedLength;
        }
    }

    if (matchedKeywords.length > 1) {
        specificity += matchedKeywords.length;
    }

    return {
        matchedKeywords,
        specificity,
        score: matchedKeywords.length,
    };
}

function evaluateSelectiveLogic(
    logic: number,
    matchedCount: number,
    totalSecondary: number,
): boolean {
    switch (logic) {
        case WORLD_INFO_LOGIC.AND_ANY:
            return matchedCount > 0;
        case WORLD_INFO_LOGIC.NOT_ALL:
            return matchedCount < totalSecondary;
        case WORLD_INFO_LOGIC.NOT_ANY:
            return matchedCount === 0;
        case WORLD_INFO_LOGIC.AND_ALL:
            return matchedCount === totalSecondary;
        default:
            return matchedCount > 0;
    }
}
