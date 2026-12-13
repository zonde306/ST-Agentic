import type { CanonicalMessage } from '@/core/types';
import type { Layer1TurnGroup } from './watermark-compactor';
import { estimateMessageTokens, estimateStringTokens, groupLayer1Turns } from './watermark-compactor';
import { isContextBlockMessage } from './block-format';

/**
 * Compression planning for `sessionMode: 'agentic'` (see `docs/AGENTIC_SESSION_MODE_PLAN.md` §12.3).
 *
 * This module is the SINGLE decision outlet for "what may be folded": the model-facing
 * `compress_context` tool, the deterministic high-watermark compactor, and the console all
 * read the same plan. It is a pure, I/O-free function — it never touches `TrajectoryStore`,
 * VFS, or the host bridge — so it can be unit-tested with plain arrays.
 *
 * Unit projection rules (in priority order):
 *  1. Layer 0 (tools / system base / system rules / core manifest / `prefix` blocks) is a
 *     frozen byte prefix: `forbidden`.
 *  2. Layer 2 (current user input, turn brief, tail radar, `tail` blocks) changes every
 *     turn: `forbidden`.
 *  3. The most recent `keepRecentTurns` Layer 1 turns and the in-flight turn are the
 *     protected zone: `forbidden`.
 *  4. A unit whose `tool_calls -> tool` chain is not fully contained (including chains that
 *     straddle into Layer 0 / Layer 2, e.g. a `custom` PromptBlock that injects a fake
 *     assistant/tool pair) is `forbidden`: folding it would orphan a tool result.
 *  5. A unit that hit a protocol keyword (`finish_turn`, `/output.md`, ...) is `guard` —
 *     foldable, but the model loses the protocol if it folds it.
 *  6. A unit that contains tool calls / tool results or reasoning text is `lossy`.
 *  7. Everything else is `safe`.
 */

/** Where a compressible unit came from. */
export type CompressionUnitSource = 'layer0' | 'layer1_turn' | 'layer2_tail';

/** How safe it is to fold a unit. */
export type CompressionUnitRisk = 'safe' | 'lossy' | 'guard' | 'forbidden';

export interface CompressionUnitRefRange {
    start: string;
    end: string;
}

export interface CompressionUnit {
    /** Model-facing unit handle, re-minted on every plan (`u01`, `u02`, ...). Never stable across turns. */
    unitId: string;
    source: CompressionUnitSource;
    refs: CompressionUnitRefRange;
    roles: string[];
    messageCount: number;
    tokens: number;
    /** Estimated size after folding (summary floor + block header). Equals `tokens` when `forbidden`. */
    tokensAfterFold: number;
    risk: CompressionUnitRisk;
    /** Human-readable justification for `guard` / `forbidden`; absent for `safe` / `lossy`. */
    reason?: string;
    /** Whether the original messages remain recoverable after folding (`false` when blocked). */
    recoverable: boolean;
    /** First 120 characters of the unit's leading text content. */
    preview: string;
}

export interface CompressionPlanTotals {
    totalTokens: number;
    layer0Tokens: number;
    layer1Tokens: number;
    layer2Tokens: number;
    foldableTokens: number;
    tokensAfterFoldingAll: number;
    foldableMessageCount: number;
}

export interface CompressionPlan {
    /** Monotonic per-assembly counter; `compress_context` rejects unit ids from an older generation. */
    generation: number;
    units: CompressionUnit[];
    totals: CompressionPlanTotals;
    protectedRefs: CompressionUnitRefRange[];
    /**
     * Every Layer 1 slot's ref, continuing the numbering past messages that were already folded
     * (Layer 1 is a *slice* of the thread, so its slot i is not thread ref mNNNNN i+1).
     */
    refsByIndex?: string[];
    /** Header slots at the Layer 1 head that planning actually used (folding must agree). */
    headerCount?: number;
    /** Non-fatal notes (e.g. "Layer 0 contains a dynamic macro; move `{{agenticBlocks}}` to a tail block"). */
    notes: string[];
}

export interface PlanCompressionUnitsInput {
    /** Stable `mNNNNN` refs aligned index-by-index with `layer1Messages`. */
    layer1Refs: readonly string[];
    layer1Messages: readonly CanonicalMessage[];
    layer0Messages?: readonly CanonicalMessage[];
    layer2Messages?: readonly CanonicalMessage[];
    /** Trailing Layer 1 turns kept unfoldable (default 2). */
    keepRecentTurns?: number;
    /**
     * Pre-computed turn grouping (`groupLayer1Turns`). Planning and folding MUST share one grouping:
     * `groupLayer1Turns` swallows a following header into a header group when the last header leaves a
     * `tool_calls` open, so recomputing it inside the planner can disagree with the caller by one slot.
     */
    layer1Turns?: readonly Layer1TurnGroup[];
    /** Explicit header count at the Layer 1 head (`<context-block>` / archive index / summary). */
    compactionHeaderCount?: number;
    /** Extra protocol keywords that upgrade a unit to `guard` (merged with the defaults). */
    guardPatterns?: readonly string[];
    /** Patterns whose match makes a unit `forbidden` outright. */
    forbidPatterns?: readonly string[];
    /** Estimated summary length floor per unit, in tokens (default 150). */
    summaryFloorTokens?: number;
    /** Plan generation counter (default 1). */
    generation?: number;
    /**
     * Ranges that a committed block already covers. A turn whose refs fall inside one is the MIRRORED
     * server-side copy of a folded range (the fold replaced the thread message but the UI appended a
     * copy), so it must not be offered again.
     */
    foldedRanges?: ReadonlyArray<{ start: number; end: number }>;
}

export const DEFAULT_COMPRESSION_KEEP_RECENT_TURNS = 2;
export const DEFAULT_SUMMARY_FLOOR_TOKENS = 150;
/** Approximate token cost of one `<context-block …>` carrier line. */
export const BLOCK_HEADER_TOKENS = 24;
const PREVIEW_MAX_CHARS = 120;

/**
 * Protocol keywords: folding a unit that mentions them may make the model forget how it is
 * supposed to finish a turn. `guard` is a WARNING, not a veto — agentic sessions on long
 * chats with rigid protocol presets would otherwise never be compressible.
 */
export const DEFAULT_GUARD_PATTERNS: readonly string[] = [
    'finish_turn',
    'write_file',
    'append_file',
    'edit_file',
    '/output.md',
    'Output Protocol',
    'output protocol',
    '<think',
    '{{systemRules}}',
    '{{coreManifest}}',
];

/** Whether `ref` (`mNNNNN`) falls inside a numeric range. */
function startsInside(ref: string, range: { start: number; end: number }): boolean {
    const numeric = Number(ref.slice(1));
    return Number.isFinite(numeric) && numeric >= range.start && numeric <= range.end;
}

function collectTextFragments(message: CanonicalMessage): string {
    const parts: string[] = [];
    if (typeof message.content === 'string') {
        parts.push(message.content);
    } else if (Array.isArray(message.content)) {
        for (const part of message.content) {
            if (part.type === 'text') {
                parts.push(part.text);
            }
        }
    }
    if (message.reasoningContent) {
        parts.push(message.reasoningContent);
    }
    if (message.toolCalls?.length) {
        for (const call of message.toolCalls) {
            parts.push(call.name);
            parts.push(call.arguments);
        }
    }
    if (message.toolName) {
        parts.push(message.toolName);
    }
    return parts.join('\n');
}

function buildPreview(messages: readonly CanonicalMessage[]): string {
    for (const message of messages) {
        const text = collectTextFragments(message).replace(/\s+/g, ' ').trim();
        if (text) {
            return text.length > PREVIEW_MAX_CHARS ? `${text.slice(0, PREVIEW_MAX_CHARS)}…` : text;
        }
    }
    return '';
}

function sumTokens(messages: readonly CanonicalMessage[]): number {
    let total = 0;
    for (const message of messages) {
        total += estimateMessageTokens(message);
    }
    return total;
}

function uniqueRoles(messages: readonly CanonicalMessage[]): string[] {
    const seen = new Set<string>();
    const roles: string[] = [];
    for (const message of messages) {
        if (!seen.has(message.role)) {
            seen.add(message.role);
            roles.push(message.role);
        }
    }
    return roles;
}

function matchAny(text: string, patterns: readonly string[]): string | undefined {
    for (const pattern of patterns) {
        if (!pattern) {
            continue;
        }
        if (text.includes(pattern)) {
            return pattern;
        }
    }
    return undefined;
}

function isToolChainIncomplete(
    messages: readonly CanonicalMessage[],
    openResultIds: ReadonlySet<string>,
    danglingResultIds: ReadonlySet<string>,
): string | undefined {
    // A unit may not START with a `tool` result whose `tool_calls` lives outside it.
    for (const message of messages) {
        if (message.role === 'tool') {
            const id = message.toolCallId;
            return id
                ? `以 tool_result(${id}) 开头，但其 assistant.tool_calls 不在该单元内`
                : '以 tool_result 开头，但其 assistant.tool_calls 不在该单元内';
        }
        break;
    }
    // ...and may not contain tool calls whose results live outside it.
    for (const message of messages) {
        if (!message.toolCalls?.length) {
            continue;
        }
        for (const call of message.toolCalls) {
            if (call.id && danglingResultIds.has(call.id)) {
                return `tool_calls(${call.id}) 的 tool_result 不在该单元内`;
            }
        }
    }
    if (openResultIds.size === 0) {
        return undefined;
    }
    const [firstOpen] = openResultIds;
    return `tool_calls(${firstOpen}) 的 tool_result 不在该单元内`;
}

function collectToolCallNames(messages: readonly CanonicalMessage[]): Set<string> {
    const names = new Set<string>();
    for (const message of messages) {
        for (const call of message.toolCalls ?? []) {
            if (call.name) {
                names.add(call.name);
            }
        }
    }
    return names;
}

function collectToolResultIds(messages: readonly CanonicalMessage[]): Set<string> {
    const ids = new Set<string>();
    for (const message of messages) {
        if (message.role === 'tool' && message.toolCallId) {
            ids.add(message.toolCallId);
        }
    }
    return ids;
}

function collectToolCallIds(messages: readonly CanonicalMessage[]): Set<string> {
    const ids = new Set<string>();
    for (const message of messages) {
        if (message.toolCalls?.length) {
            for (const call of message.toolCalls) {
                if (call.id) {
                    ids.add(call.id);
                }
            }
        }
    }
    return ids;
}

function diffSets(ids: ReadonlySet<string>, known: ReadonlySet<string>): Set<string> {
    const out = new Set<string>();
    for (const id of ids) {
        if (!known.has(id)) {
            out.add(id);
        }
    }
    return out;
}

/** Classify a fully-projected Layer 1 turn (structural checks already passed). */
function classifyTurn(
    messages: readonly CanonicalMessage[],
    tokens: number,
    options: {
        guardPatterns: readonly string[];
        forbidPatterns: readonly string[];
        summaryFloorTokens: number;
    },
): { risk: CompressionUnitRisk; reason?: string; tokensAfterFold: number } {
    const text = messages.map(collectTextFragments).join('\n');
    const forbiddenHit = matchAny(text, options.forbidPatterns);
    if (forbiddenHit) {
        return {
            risk: 'forbidden',
            reason: `命中禁止折叠规则 "${forbiddenHit}"`,
            tokensAfterFold: tokens,
        };
    }
    const tokensAfterFold = Math.min(tokens, options.summaryFloorTokens + BLOCK_HEADER_TOKENS);
    const guardHit = matchAny(text, options.guardPatterns);
    if (guardHit) {
        return {
            risk: 'guard',
            reason: `含协议性内容 "${guardHit}"：折叠后模型可能忘记该协议（仍可折叠）`,
            tokensAfterFold,
        };
    }
    const hasTool = messages.some(
        (m) => m.role === 'tool' || (m.toolCalls?.length ?? 0) > 0 || Boolean(m.toolName),
    );
    const hasReasoning = messages.some((m) => Boolean(m.reasoningContent));
    if (hasTool || hasReasoning) {
        return { risk: 'lossy', tokensAfterFold };
    }
    return { risk: 'safe', tokensAfterFold };
}

function buildLayer0Unit(params: {
    layer0Messages: readonly CanonicalMessage[];
}): CompressionUnit | null {
    if (params.layer0Messages.length === 0) {
        return null;
    }
    const tokens = sumTokens(params.layer0Messages);
    return {
        unitId: 'u00',
        source: 'layer0',
        refs: { start: 'm0000', end: 'm0000' },
        roles: uniqueRoles(params.layer0Messages),
        messageCount: params.layer0Messages.length,
        tokens,
        tokensAfterFold: tokens,
        risk: 'forbidden',
        reason: 'Layer 0 静态前缀（tools / systemBase / 系统规则 / coreManifest / prefix 块），折叠即破缓存',
        recoverable: false,
        preview: buildPreview(params.layer0Messages),
    };
}

function buildLayer2Unit(params: {
    layer2Messages: readonly CanonicalMessage[];
}): CompressionUnit | null {
    if (params.layer2Messages.length === 0) {
        return null;
    }
    const tokens = sumTokens(params.layer2Messages);
    return {
        unitId: 'tail',
        source: 'layer2_tail',
        refs: { start: 'm0000', end: 'm0000' },
        roles: uniqueRoles(params.layer2Messages),
        messageCount: params.layer2Messages.length,
        tokens,
        tokensAfterFold: tokens,
        risk: 'forbidden',
        reason: 'Layer 2 尾部动态区（本轮输入 / turn-brief / lore-hint / tail 块），逐轮变化',
        recoverable: false,
        preview: buildPreview(params.layer2Messages),
    };
}

/**
 * Project Layer 1 + Layer 0 + Layer 2 into a compressible-unit plan.
 *
 * The returned `unitId`s are re-minted on every call: only `refs` (`mNNNNN`) are stable.
 */
export function planCompressionUnits(input: PlanCompressionUnitsInput): CompressionPlan {
    const keepRecentTurns = Math.max(
        0,
        Math.floor(input.keepRecentTurns ?? DEFAULT_COMPRESSION_KEEP_RECENT_TURNS),
    );
    const summaryFloorTokens = Math.max(
        0,
        Math.floor(input.summaryFloorTokens ?? DEFAULT_SUMMARY_FLOOR_TOKENS),
    );
    const guardPatterns = [...DEFAULT_GUARD_PATTERNS, ...(input.guardPatterns ?? [])];
    const forbidPatterns = [...(input.forbidPatterns ?? [])];
    const notes: string[] = [];

    const layer1Messages = input.layer1Messages;
    const layer1Refs = input.layer1Refs;
    if (layer1Refs.length !== layer1Messages.length) {
        throw new Error(
            `planCompressionUnits: layer1Refs (${layer1Refs.length}) must align with `
            + `layer1Messages (${layer1Messages.length})`,
        );
    }

    const units: CompressionUnit[] = [];
    const layer0Unit = buildLayer0Unit({ layer0Messages: input.layer0Messages ?? [] });
    if (layer0Unit) {
        units.push(layer0Unit);
    }

    const grouped = input.layer1Turns
        ? {
            headerMessages: layer1Messages.slice(
                0,
                Math.max(0, Math.min(layer1Messages.length, input.compactionHeaderCount ?? 0)),
            ),
            turns: input.layer1Turns,
        }
        : groupLayer1Turns(layer1Messages, input.compactionHeaderCount);
    const { headerMessages, turns } = grouped;

    const layer0Messages = input.layer0Messages ?? [];
    const layer2Messages = input.layer2Messages ?? [];
    const layer0ToolCallIds = collectToolCallIds(layer0Messages);
    const layer0ToolResultIds = collectToolResultIds(layer0Messages);
    const layer2ToolCallIds = collectToolCallIds(layer2Messages);
    const layer2ToolResultIds = collectToolResultIds(layer2Messages);
    // Names of tools whose calls cross the Layer 0 / Layer 2 boundary. Call ids are not
    // guaranteed to embed the tool name, so the name check is the reliable signal; the id
    // substring check covers ids that do (e.g. `call_init_context_00`).
    const boundaryToolNames: string[] = [];
    for (const message of [...layer0Messages, ...layer2Messages]) {
        for (const call of message.toolCalls ?? []) {
            if (!call.name) {
                continue;
            }
            if (!(layer0ToolResultIds.has(call.id) || layer2ToolResultIds.has(call.id))) {
                if (!boundaryToolNames.includes(call.name)) {
                    boundaryToolNames.push(call.name);
                }
            }
        }
    }

    // Tool chains that leave Layer 1 are only satisfiable by the boundary layers; a chain that
    // crosses a boundary can never be folded because the halves would be separated.
    const boundaryDangling = new Set<string>();
    for (const id of diffSets(layer0ToolCallIds, layer0ToolResultIds)) {
        boundaryDangling.add(id);
    }
    for (const id of diffSets(layer0ToolResultIds, layer0ToolCallIds)) {
        boundaryDangling.add(`result:${id}`);
    }
    for (const id of diffSets(layer2ToolCallIds, layer2ToolResultIds)) {
        boundaryDangling.add(id);
    }
    for (const id of diffSets(layer2ToolResultIds, layer2ToolCallIds)) {
        boundaryDangling.add(`result:${id}`);
    }

    // The caller's `compactionHeaderCount` is authoritative: `groupLayer1Turns` folds a pending
    // `tool_calls` into the header group, which would otherwise shift every unit by one slot.
    const headerCount = Math.max(
        0,
        Math.min(
            layer1Messages.length,
            Math.trunc(input.compactionHeaderCount ?? headerMessages.length),
        ),
    );
    const protectedFrom = Math.max(
        headerCount,
        layer1Messages.length - countTrailingTurnMessages(turns, keepRecentTurns),
    );

    const protectedRanges: CompressionUnitRefRange[] = [];
    const refAt = (index: number): string => layer1Refs[index] ?? 'm0000';

    let nextUnitIndex = 1;
    const mintUnitId = (): string => {
        const id = `u${String(nextUnitIndex).padStart(2, '0')}`;
        nextUnitIndex += 1;
        return id;
    };

    if (headerCount > 0) {
        protectedRanges.push({ start: refAt(0), end: refAt(headerCount - 1) });
    }

    for (const turn of turns) {
        const startIndex = headerCount + turnStartOffset(turns, turn.index);
        const endIndex = startIndex + turn.messages.length - 1;
        // A `<context-block>` header pushed by the agentic compactor is a RECORD, not a turn: it is
        // already folded and not the model's to fold again.
        //
        // A turn that carries the ref of a committed block is the MIRRORED server-side copy of a range
        // the fold already replaced (the fold cannot delete it — it deletes one occurrence). Offering it
        // again would delete the mirror while looking like a successful fold.
        const turnStartRef = layer1Refs[startIndex];
        const turnEndRef = layer1Refs[endIndex];
        const mirrored = turnStartRef !== undefined && turnEndRef !== undefined
            && (input.foldedRanges ?? []).some((range) => startsInside(turnStartRef, range)
                && startsInside(turnEndRef, range));
        if ((turn.messages.length > 0 && isContextBlockMessage(turn.messages[0])) || mirrored) {
            protectedRanges.push({ start: refAt(startIndex), end: refAt(endIndex) });
            continue;
        }
        const tokens = sumTokens(turn.messages);
        const unitId = mintUnitId();
        const refs: CompressionUnitRefRange = { start: refAt(startIndex), end: refAt(endIndex) };

        if (startIndex >= protectedFrom && !turnHasDanglingToolChain(turn.messages)) {
            units.push({
                unitId,
                source: 'layer1_turn',
                refs,
                roles: uniqueRoles(turn.messages),
                messageCount: turn.messages.length,
                tokens,
                tokensAfterFold: tokens,
                risk: 'forbidden',
                reason: `最近 ${keepRecentTurns} 轮保护区`,
                recoverable: false,
                preview: buildPreview(turn.messages),
            });
            protectedRanges.push(refs);
            continue;
        }

        const openIds = diffSets(collectToolCallIds(turn.messages), collectToolResultIds(turn.messages));
        // A turn whose tool chain continues into Layer 0 / Layer 2 (agentic `context` /
        // `finish_turn` protocol tools) can never be folded: the other half lives outside.
        const boundaryToolHit = [...collectToolCallNames(turn.messages)].find((name) =>
            boundaryToolNames.includes(name),
        );
        const boundaryProblem = boundaryToolHit
            ? `tool_calls(${boundaryToolHit}) 的对端位于 Layer 0 / Layer 2 边界之外`
            : openIds.size > 0 && boundaryDangling.has([...openIds][0])
                ? `tool_calls(${[...openIds][0]}) 的对端位于 Layer 0 / Layer 2 边界之外`
                : undefined;
        const chainProblem = isToolChainIncomplete(turn.messages, openIds, new Set()) ?? boundaryProblem;

        if (chainProblem) {
            units.push({
                unitId,
                source: 'layer1_turn',
                refs,
                roles: uniqueRoles(turn.messages),
                messageCount: turn.messages.length,
                tokens,
                tokensAfterFold: tokens,
                risk: 'forbidden',
                reason: chainProblem,
                recoverable: false,
                preview: buildPreview(turn.messages),
            });
            continue;
        }

        const classified = classifyTurn(turn.messages, tokens, {
            guardPatterns,
            forbidPatterns,
            summaryFloorTokens,
        });
        units.push({
            unitId,
            source: 'layer1_turn',
            refs,
            roles: uniqueRoles(turn.messages),
            messageCount: turn.messages.length,
            tokens,
            tokensAfterFold: classified.tokensAfterFold,
            risk: classified.risk,
            ...(classified.reason ? { reason: classified.reason } : {}),
            recoverable: classified.risk !== 'forbidden',
            preview: buildPreview(turn.messages),
        });
    }

    const layer2Unit = buildLayer2Unit({ layer2Messages: input.layer2Messages ?? [] });
    if (layer2Unit) {
        units.push(layer2Unit);
        if (input.layer2Messages && input.layer2Messages.length > 0) {
            for (const id of diffSets(layer2ToolCallIds, layer2ToolResultIds)) {
                if (!layer1Messages.some((m) => m.role === 'tool' && m.toolCallId === id)) {
                    notes.push(
                        `Layer 2 尾部存在 tool_calls(${id})，其 tool_result 不在同一层；`
                        + '涉及该链的 Layer 1 单元不会被判定为可折叠。',
                    );
                }
            }
        }
    }

    const foldable = units.filter((unit) => unit.risk !== 'forbidden');
    const foldableIds = new Set(foldable.map((unit) => unit.unitId));
    const fixedTokens = units
        .filter((unit) => !foldableIds.has(unit.unitId))
        .reduce((acc, unit) => acc + unit.tokens, 0);
    const totals: CompressionPlanTotals = {
        totalTokens: units.reduce((acc, unit) => acc + unit.tokens, 0),
        layer0Tokens: layer0Unit?.tokens ?? 0,
        layer1Tokens: units
            .filter((unit) => unit.source === 'layer1_turn')
            .reduce((acc, unit) => acc + unit.tokens, 0),
        layer2Tokens: layer2Unit?.tokens ?? 0,
        foldableTokens: foldable.reduce((acc, unit) => acc + unit.tokens, 0),
        tokensAfterFoldingAll:
            fixedTokens + foldable.reduce((acc, unit) => acc + unit.tokensAfterFold, 0),
        foldableMessageCount: foldable.reduce((acc, unit) => acc + unit.messageCount, 0),
    };

    return {
        generation: input.generation ?? 1,
        units,
        totals,
        protectedRefs: protectedRanges,
        refsByIndex: [...layer1Refs],
        headerCount,
        notes,
    };
}

/** True when a turn group carries a `tool_calls` with no matching `tool` result inside it. */
function turnHasDanglingToolChain(messages: readonly CanonicalMessage[]): boolean {
    return diffSets(collectToolCallIds(messages), collectToolResultIds(messages)).size > 0;
}

function turnStartOffset(
    turns: readonly { index: number; messages: readonly CanonicalMessage[] }[],
    targetIndex: number,
): number {
    let offset = 0;
    for (const turn of turns) {
        if (turn.index === targetIndex) {
            return offset;
        }
        offset += turn.messages.length;
    }
    return offset;
}

function countTrailingTurnMessages(
    turns: readonly { messages: readonly CanonicalMessage[] }[],
    keepRecentTurns: number,
): number {
    if (keepRecentTurns <= 0) {
        return 0;
    }
    let total = 0;
    for (let i = Math.max(0, turns.length - keepRecentTurns); i < turns.length; i += 1) {
        total += turns[i].messages.length;
    }
    return total;
}

/** Merge adjacent unit ref ranges into a compact `m0012–m0039` label for display. */
export function formatUnitRange(refs: CompressionUnitRefRange): string {
    if (refs.start === refs.end) {
        return refs.start;
    }
    return `${refs.start}–${refs.end}`;
}

/** Format a token count the way the nudge does (`18420` -> `18.4k`, `120000` -> `120k`). */
export function formatPlanTokens(tokens: number): string {
    if (tokens < 1000) {
        return String(tokens);
    }
    if (tokens < 100_000) {
        return `${(tokens / 1000).toFixed(1)}k`;
    }
    return `${Math.round(tokens / 1000)}k`;
}

/** Render the model-facing `context_plan` body. Kept here (not in the tool) so tests can pin it. */
export function renderCompressionPlan(plan: CompressionPlan): string {
    const lines: string[] = [];
    lines.push(
        `Context ${formatPlanTokens(plan.totals.totalTokens)} total · plan gen ${plan.generation}`,
    );
    lines.push(
        `  layer0 ${formatPlanTokens(plan.totals.layer0Tokens)} (frozen)`
        + `   layer1 ${formatPlanTokens(plan.totals.layer1Tokens)}`
        + `   layer2 ${formatPlanTokens(plan.totals.layer2Tokens)}`,
    );

    const foldable = plan.units.filter((unit) => unit.risk !== 'forbidden');
    if (foldable.length > 0) {
        lines.push('');
        lines.push('Compressible units (choose by unit id):');
        for (const unit of foldable) {
            const topic = unit.preview ? ` [${unit.preview}]` : '';
            lines.push(
                `  ${unit.unitId}  ${unit.source === 'layer1_turn' ? 'L1' : unit.source === 'layer0' ? 'L0' : 'L2'}`
                + `  ${formatUnitRange(unit.refs)}  ${unit.messageCount} msgs`
                + `  ${formatPlanTokens(unit.tokens)} → ~${formatPlanTokens(unit.tokensAfterFold)}`
                + `  ${unit.risk}${topic}`,
            );
        }
    }

    const blocked = plan.units.filter((unit) => unit.risk === 'forbidden');
    if (blocked.length > 0) {
        lines.push('');
        lines.push('NOT compressible:');
        for (const unit of blocked) {
            lines.push(
                `  ${unit.source === 'layer0' ? 'layer0' : unit.source === 'layer2_tail' ? 'layer2 tail' : unit.unitId}`
                + ` (${formatUnitRange(unit.refs)}, ${formatPlanTokens(unit.tokens)} tok)`
                + ` — ${unit.reason ?? 'blocked'}`,
            );
        }
    }

    if (foldable.length > 0) {
        lines.push('');
        lines.push(
            `If you fold everything above: ${formatPlanTokens(plan.totals.totalTokens)}`
            + ` → ~${formatPlanTokens(plan.totals.tokensAfterFoldingAll)}`,
        );
    }
    for (const note of plan.notes) {
        lines.push(`note: ${note}`);
    }
    return lines.join('\n');
}

/** Normalize `mNNNNN` refs; returns `null` for anything that is not a valid ref. */
export function normalizeRef(raw: string): string | null {
    const match = /^m(\d{1,7})$/.exec(raw.trim());
    if (!match) {
        return null;
    }
    return `m${match[1].padStart(5, '0')}`;
}

/** Estimate the display width of a single message's text, used by `preview` builders in tests. */
export function estimateTextTokens(text: string): number {
    return estimateStringTokens(text);
}
