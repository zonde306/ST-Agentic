/**
 * `AgenticCompactor` — the I/O half of proactive compression (`docs/AGENTIC_SESSION_MODE_PLAN.md` §5.1).
 *
 * Two-phase commit is the whole point:
 *
 *   stageFold()        — writes only `ledger.pending`. Layer 1 is untouched, so a generation chain
 *                        that calls `compress_context` three times pays the prefix rewrite tax ZERO
 *                        times (the prefix it just built is reused verbatim for the rest of the chain).
 *   commitPending()    — runs at the START of the next generation chain, when the next request
 *                        rebuilds its prefix anyway. Folding there is therefore free cache-wise.
 *
 * Everything that touches `TrajectoryStore` (applyCompaction) or the VFS (`/history/blocks/*.md`)
 * lives here; range validation comes from the pure `compression-plan` / `block-format` modules.
 */

import type { CanonicalMessage } from '@/core/types';
import {
    DEFAULT_AGENTIC_KEEP_RECENT_TURNS,
    allocateBlockId,
    blockArchivePath,
    blockRefBounds,
    cloneLedger,
    dropOverlappingPending,
    getActiveBlocks,
    getBlock,
    markBlockExpanded,
    HEADER_SLOT,
    formatRef,
    normalizeLedger,
    releaseRefsForBlocks,
    parseRef,
    type CompressionBlock,
    type CompressionLedger,
    type PendingCompression,
} from './compression-ledger';
import { resolveAgenticBlockPlacement } from './agentic-macros';
import {
    clampSummary,
    mergeRanges,
    parseCompressInput,
    renderBlockArchiveMarkdown,
    renderContextBlockMessage,
    renderRecallMessage,
    isAnyCompactionHeader,
    isContextBlockMessage,
    type ParsedRange,
} from './block-format';
import { planCompressionUnits, type CompressionPlan } from './compression-plan';
import {
    estimateMessageTokens,
    estimateStringTokens,
    groupLayer1Turns,
    stripTransientPromptTags,
    type Layer1TurnGroup,
} from './watermark-compactor';
import type { TrajectoryStore } from './trajectory-store';

const MAX_RECALL_CHARS = 8000;

/**
 * Map Layer 1 slots to refs, and rebuild `ledger.refToIndex` from that mapping.
 *
 * A ref names the n-th REAL message of the thread (headers are not messages). Layer 1 is a slice, and
 * a fold removes messages without renumbering the survivors, so the ordinal of a message is stable for
 * the whole session — that stability is what lets the model hold on to `mNNNNN` across compactions.
 * Two kinds of slot are not messages and adopt the ref of what they render instead of an ordinal:
 * a `<context-block>` header (the block's own range start) and a copy of an already-folded message.
 */
function buildLayer1Refs(
    messages: readonly CanonicalMessage[],
    ledger: CompressionLedger,
): string[] {
    const refs = ordinalRefs(messages, ledger.blocks);
    const folded = ledger.blocks.map((block) => blockRefBounds(block));
    for (let i = 0; i < messages.length; i += 1) {
        if (refs[i] === HEADER_SLOT) {
            continue;
        }
        const numeric = parseRef(refs[i]) ?? 0;
        const block = folded.find((range) => numeric >= range.start && numeric <= range.end)
            ? ledger.blocks.find((candidate) => {
                const { start, end } = blockRefBounds(candidate);
                return numeric >= start && numeric <= end;
            })
            : undefined;
        if (block) {
            // A mirrored copy of a folded message still carries that message's ref.
            refs[i] = block.refs.start;
        }
    }
    const highest = refs.reduce((acc, ref) => Math.max(acc, parseRef(ref) ?? 0), 0);
    ledger.nextRef = Math.max(ledger.nextRef, highest + 1);
    ledger.refToIndex = ordinalTable(messages, ledger.blocks);
    return refs;
}

/** Ref of every slot: header slots are {@link HEADER_SLOT}, every other slot gets its ordinal. */
function ordinalRefs(
    messages: readonly CanonicalMessage[],
    blocks: readonly CompressionBlock[],
): string[] {
    const refs: string[] = new Array(messages.length).fill('');
    let ordinal = 0;
    for (let i = 0; i < messages.length; i += 1) {
        if (isContextBlockMessage(messages[i])) {
            refs[i] = HEADER_SLOT;
            continue;
        }
        ordinal += 1;
        refs[i] = formatRef(ordinal);
    }
    void blocks;
    return refs;
}

/** `ref -> slot` for the non-header slots of this exact layout. */
function ordinalTable(
    messages: readonly CanonicalMessage[],
    blocks: readonly CompressionBlock[],
): Record<string, number> {
    const table: Record<string, number> = {};
    const refs = ordinalRefs(messages, blocks);
    for (let i = 0; i < refs.length; i += 1) {
        if (refs[i] === HEADER_SLOT || table[refs[i]] !== undefined) {
            continue;
        }
        table[refs[i]] = i;
    }
    return table;
}

/** Number of leading messages that are compaction records rather than turns. */
function countLeadingHeaders(messages: readonly CanonicalMessage[]): number {
    let count = 0;
    while (count < messages.length && isAnyCompactionHeader(messages[count])) {
        count += 1;
    }
    return count;
}

/** Cheap identity of the newest message: appends and folds both change it, nothing else does. */
function lastMessageSignature(messages: readonly CanonicalMessage[]): string {
    const last = messages[messages.length - 1];
    if (!last) {
        return 'empty';
    }
    const content = typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
    return `${last.role}:${content.length}:${content.slice(0, 24)}`;
}
/** Whisper threshold for a distilled block: the model must never mistake it for a full record. */
const DISTILL_MARKER = '[本块由多个早期块蒸馏而来]';

export interface AgenticCompactorDeps {
    store: TrajectoryStore;
    /** Optional VFS handle: when absent, archives are skipped (`state` still commits). */
    vfs?: {
        writeHistoryInternal(path: string, content: string): Promise<void>;
    };
    agentId?: string;
    /** Trailing Layer 1 turns that may never be folded (default 2). */
    keepRecentTurns?: number;
    /** Registered intent lifetime; only the chain that staged it may commit/abort it. */
    runId?: string;
    now?: () => number;
    /**
     * Where folded blocks render (§12.4). `'macro'` means a prefix block references
     * `{{agenticBlocks}}`, so headers must NOT be hoisted to the head of Layer 1 — the preset decides.
     */
    blockPlacement?: 'header' | 'macro';
    /** Raw prompt blocks, used to derive {@link blockPlacement} when it is not passed explicitly. */
    promptBlocks?: ReadonlyArray<{ placement?: string; content?: string }>;
    /** Max active blocks before the oldest ones get distilled together (default `DEFAULT_MAX_BLOCKS`). */
    maxBlocks?: number;
}

export interface StagedFold {
    block: CompressionBlock;
    /** True when the intent merged into an already-staged, overlapping range. */
    merged: boolean;
}

export interface StageFoldResult {
    staged: StagedFold[];
    /** Ranges that were rejected with the reason the model must see. */
    rejected: Array<{ range: string; reason: string }>;
    notes: string[];
    plan: CompressionPlan;
    kind: 'ok' | 'stale-plan' | 'no-valid-ranges' | 'empty-input' | 'malformed-json' | 'missing-content';
}

export interface CommitResult {
    committed: CompressionBlock[];
    /** Block ids whose `<context-block>` header must be REMOVED from Layer 1 (recall / degrade). */
    removedHeaders: string[];
    skipped: Array<{ blockId: string; reason: string }>;
    applyCompaction: boolean;
    /** Need a second `applyCompaction` pass after the caller has rewritten recalled block bodies. */
    needsSecondPass: boolean;
}

export interface RecallResult {
    block: CompressionBlock;
    mode: 'peek' | 'tail' | 'inline';
    messages: CanonicalMessage[];
    truncated: boolean;
    note: string;
}

interface RangeResolution {
    ok: boolean;
    reason?: string;
    startIndex?: number;
    endIndex?: number;
    turnCount?: number;
    widened?: string[];
}

/**
 * Convert a `compress_context` payload into validated, turn-aligned ranges.
 *
 * Validation order (each failure is reported verbatim to the model):
 *   refs exist → turn alignment (widen, never truncate) → not in protected window →
 *   no tool chain split across the boundary → no overlap with active blocks.
 */
export class AgenticCompactor {
    private readonly deps: AgenticCompactorDeps;
    private refCache: {
        messages: readonly CanonicalMessage[];
        ledger: CompressionLedger;
        key: string;
        refs: string[];
    } | null = null;

    constructor(deps: AgenticCompactorDeps) {
        this.deps = deps;
    }

    private get agentId(): string {
        return this.deps.agentId ?? 'main';
    }

    private get keepRecentTurns(): number {
        return Math.max(0, this.deps.keepRecentTurns ?? DEFAULT_AGENTIC_KEEP_RECENT_TURNS);
    }

    /**
     * Refs for every Layer 1 slot.
     *
     * A ref IS the thread message number (`m0000k` names the k-th message of the thread, which never
     * changes), while a Layer 1 slot is just a position in the current slice. Two kinds of slot are not
     * turns at all and must adopt the ref of what they render instead of a fresh number:
     *
     *   - a `<context-block>` header renders a whole block;
     *   - a copy of an already-folded message (the UI's mirrored history) still carries that message.
     *
     * Everything else is a live turn. Refs are never reused, so a gap in the sequence only ever goes up.
     */
    private resolveRefs(
        messages: readonly CanonicalMessage[],
        ledger: CompressionLedger,
        options: { persist?: boolean } = {},
    ): string[] {
        // Key on the layout itself, never on `nextRef`: allocating a ref bumps `nextRef`, so including
        // it would make every post-header call look like a different layout and renumber the thread.
        const cacheKey = [
            messages.length,
            lastMessageSignature(messages),
            ledger.blocks.map((block) => `${block.blockId}:${block.refs.start}:${block.state}`).join(','),
        ].join('|');
        if (this.refCache
            && this.refCache.messages === messages
            && this.refCache.ledger === ledger
            && this.refCache.key === cacheKey
            && this.refCache.refs.length === messages.length) {
            return [...this.refCache.refs];
        }

        const refs = buildLayer1Refs(messages, ledger);
        if (options.persist) {
            this.deps.store.replaceCompressionLedger(ledger, this.agentId);
        }
        this.refCache = { messages, ledger, key: cacheKey, refs };
        return [...refs];
    }

    /** Current ledger (live object from the store; callers must clone before mutating). */
    getLedger(): CompressionLedger {
        const raw = this.deps.store.getCompressionLedger(this.agentId);
        return raw ? normalizeLedger(raw) : normalizeLedger(undefined);
    }

    /** Planning input built from the live store, reusing the pure planner. */
    buildPlan(options: {
        layer0Messages?: readonly CanonicalMessage[];
        layer2Messages?: readonly CanonicalMessage[];
    } = {}): CompressionPlan {
        const ledger = this.getLedger();
        const messages = this.deps.store.getMessages(this.agentId);
        // A plan must reflect the CURRENT layout, so it never reuses a cache seeded before a fold.
        this.refCache = null;
        const refs = this.resolveRefs(messages, ledger, { persist: true });
        const { turns, headerCount } = this.groupTurns(messages);
        // `groupTurns` counts the leading `<history-*>` headers as one group; the agentic `<context-block>`
        // headers are leading slots too and must be skipped as well, or the first unit is built from the
        // header plus the neighbouring turn.
        const leadingHeaders = countLeadingHeaders(messages);
        const plan = planCompressionUnits({
            layer1Refs: refs,
            layer1Messages: messages,
            keepRecentTurns: this.keepRecentTurns,
            compactionHeaderCount: Math.max(headerCount, leadingHeaders),
            layer1Turns: turns,
            generation: ledger.planGeneration,
            foldedRanges: ledger.blocks.map((block) => blockRefBounds(block)),
            ...(options.layer0Messages ? { layer0Messages: options.layer0Messages } : {}),
            ...(options.layer2Messages ? { layer2Messages: options.layer2Messages } : {}),
        });
        return plan;
    }

    /** Stage a fold. Never touches Layer 1 — the generation chain's prefix stays byte-identical. */
    stageFold(input: {
        content?: string;
        ranges?: ParsedRange[];
        planGeneration?: number;
        layer0Messages?: readonly CanonicalMessage[];
        layer2Messages?: readonly CanonicalMessage[];
    }): StageFoldResult {
        const ledger = this.getLedger();
        const messages = this.deps.store.getMessages(this.agentId);
        // A plan must reflect the CURRENT layout, so it never reuses a cache seeded before a fold.
        this.refCache = null;
        const refs = this.resolveRefs(messages, ledger, { persist: true });
        const { turns, headerCount } = this.groupTurns(messages);
        // `groupTurns` counts the leading `<history-*>` headers as one group; the agentic `<context-block>`
        // headers are leading slots too and must be skipped as well, or the first unit is built from the
        // header plus the neighbouring turn.
        const leadingHeaders = countLeadingHeaders(messages);
        const plan = planCompressionUnits({
            layer1Refs: refs,
            layer1Messages: messages,
            keepRecentTurns: this.keepRecentTurns,
            compactionHeaderCount: Math.max(headerCount, leadingHeaders),
            layer1Turns: turns,
            generation: ledger.planGeneration,
            foldedRanges: ledger.blocks.map((block) => blockRefBounds(block)),
            ...(input.layer0Messages ? { layer0Messages: input.layer0Messages } : {}),
            ...(input.layer2Messages ? { layer2Messages: input.layer2Messages } : {}),
        });

        let parsed: ParsedRange[] = [];
        const rejected: StageFoldResult['rejected'] = [];
        const notes: string[] = [];
        let kind: StageFoldResult['kind'] = 'ok';

        if (input.ranges && input.ranges.length > 0) {
            parsed = mergeRanges(input.ranges);
        } else if (typeof input.content === 'string') {
            const parseResult = parseCompressInput(input.content);
            notes.push(...parseResult.diagnostics);
            if (parseResult.kind !== 'ok') {
                return {
                    staged: [],
                    rejected: parseResult.rejected.map((range) => ({
                        range,
                        reason: 'could not parse any valid range',
                    })),
                    notes,
                    plan,
                    kind: parseResult.kind,
                };
            }
            parsed = mergeRanges(parseResult.ranges);
        } else {
            return {
                staged: [],
                rejected: [],
                notes: ['compress_context requires `content` (or `units`).'],
                plan,
                kind: 'empty-input',
            };
        }

        if (input.planGeneration !== undefined && input.planGeneration !== ledger.planGeneration) {
            kind = 'stale-plan';
            notes.push(
                `plan generation ${input.planGeneration} is stale (current ${ledger.planGeneration}); `
                + 're-read `context_plan` and retry with current unit ids.',
            );
            return { staged: [], rejected, notes, plan, kind };
        }

        const staged: StagedFold[] = [];
        for (const range of parsed) {
            const resolution = this.resolveRange(range, turns, plan.headerCount ?? headerCount, ledger, plan);
            if (!resolution.ok) {
                rejected.push({ range: `${range.startRef}–${range.endRef}`, reason: resolution.reason ?? 'rejected' });
                continue;
            }
            if (resolution.widened && resolution.widened.length > 0) {
                notes.push(`区间 ${range.startRef}–${range.endRef}：${resolution.widened.join('；')}`);
            }
            const startIndex = resolution.startIndex ?? 0;
            const endIndex = resolution.endIndex ?? 0;
            const slice = messages.slice(startIndex, endIndex + 1);
            const tokensBefore = slice.reduce((acc, msg) => acc + estimateMessageTokens(msg), 0);
            const { text: summary } = clampSummary(range.summary);
            const tokensAfter = estimateStringTokens(renderContextBlockMessage({
                blockId: 'b0000',
                summary,
                refs: { start: refs[startIndex], end: refs[endIndex] },
                messageCount: slice.length,
                tokensBefore,
                tokensAfter: 0,
                turnCount: resolution.turnCount ?? 0,
                archivePath: '',
                state: 'active',
                createdAt: 0,
            }).content as string);

            const existing = [...ledger.pending].reverse().find((entry) => {
                const { start: entryStart, end: entryEnd } = blockRefBounds(entry.block);
                const rangeStart = parseRef(refs[startIndex]);
                const rangeEnd = parseRef(refs[endIndex]);
                if (rangeStart === null || rangeEnd === null) {
                    return false;
                }
                // Overlap OR adjacency: adjacent ranges merge into one block (one header, one archive).
                return rangeStart <= entryEnd + 1 && entryStart <= rangeEnd + 1;
            });
            if (existing) {
                // Merge into the pending intent instead of staging twice.
                const existingBounds = blockRefBounds(existing.block);
                const rangeStart = parseRef(refs[startIndex]) ?? startIndex + 1;
                const rangeEnd = parseRef(refs[endIndex]) ?? endIndex + 1;
                const mergedStart = Math.max(0, Math.min(existingBounds.start, rangeStart) - 1);
                const mergedEnd = Math.min(refs.length - 1, Math.max(existingBounds.end, rangeEnd) - 1);
                existing.block.refs = {
                    start: refs[mergedStart],
                    end: refs[mergedEnd],
                };
                existing.block.refNumbers = { start: mergedStart + 1, end: mergedEnd + 1 };
                existing.block.messageCount = mergedEnd - mergedStart + 1;
                existing.block.tokensBefore = estimateMessageTokensOf(
                    messages.slice(mergedStart, mergedEnd + 1),
                );
                existing.block.summary = `${existing.block.summary.trim()}\n${summary.trim()}`.trim();
                existing.block.tokensAfter = estimateStringTokens(
                    renderContextBlockMessage(existing.block).content as string,
                );
                existing.planGeneration = ledger.planGeneration;
                staged.push({ block: existing.block, merged: true });
                notes.push(`区间与已登记的 ${existing.block.blockId} 重叠，已合并`);
                continue;
            }

            const blockId = allocateBlockId(ledger);
            const block: CompressionBlock = {
                blockId,
                summary,
                refs: { start: refs[startIndex], end: refs[endIndex] },
                messageCount: slice.length,
                tokensBefore,
                tokensAfter,
                turnCount: resolution.turnCount ?? 0,
                archivePath: blockArchivePath(blockId),
                state: 'active',
                createdAt: this.deps.now?.() ?? Date.now(),
            };
            const pending: PendingCompression = {
                block,
                runId: this.deps.runId ?? '',
                planGeneration: ledger.planGeneration,
            };
            ledger.pending.push(pending);
            staged.push({ block, merged: false });
        }

        if (staged.length > 0) {
            ledger.planGeneration += 1;
            this.deps.store.replaceCompressionLedger(ledger, this.agentId);
        }

        return {
            staged,
            rejected,
            notes,
            plan: { ...plan, generation: ledger.planGeneration },
            kind: staged.length > 0 ? 'ok' : kind,
        };
    }

    /**
     * Commit every pending intent. Call ONCE at the start of a generation chain, before the first
     * `assemble()`. Returns the blocks to archive and whether a `applyCompaction` pass is required.
     */
    async commitPending(options: { runId?: string } = {}): Promise<CommitResult> {
        const ledger = this.getLedger();
        const messages = this.deps.store.getMessages(this.agentId);
        const headerCount = this.deps.store.getCompactionHeaderCount(this.agentId);
        const refs = this.resolveRefs(messages, ledger, { persist: true });

        const committed: CompressionBlock[] = [];
        const skipped: CommitResult['skipped'] = [];

        for (const pending of [...ledger.pending]) {
            // Only the chain that staged the intent may commit it (idempotent across re-entry).
            if (options.runId !== undefined && pending.runId && pending.runId !== options.runId) {
                continue;
            }
            const start = refs.indexOf(pending.block.refs.start);
            const end = refs.indexOf(pending.block.refs.end);
            if (start < 0 || end < 0 || start > end) {
                skipped.push({
                    blockId: pending.block.blockId,
                    reason: `refs ${pending.block.refs.start}–${pending.block.refs.end} 已不在 Layer 1`,
                });
                continue;
            }
            // Never fold the watermark `<history-archive-index>` / `<history-summary>` headers that
            // occupy the TOP of Layer 1, but do allow targets that merely follow them.
            if (start < headerCount && isAnyCompactionHeader(messages[start]) && !isContextBlockMessage(messages[start])) {
                skipped.push({
                    blockId: pending.block.blockId,
                    reason: 'blocked by compaction header region (branch rolled back)',
                });
                continue;
            }
            pending.block.tokensBefore = messages
                .slice(start, end + 1)
                .reduce((acc, msg) => acc + estimateMessageTokens(msg), 0);
            pending.block.tokensAfter = estimateStringTokens(
                (renderContextBlockMessage(pending.block).content as string),
            );
            committed.push(pending.block);
            if (this.deps.vfs) {
                const turns = groupLayer1Turns(messages.slice(start, end + 1), 0).turns;
                await this.deps.vfs.writeHistoryInternal(
                    pending.block.archivePath,
                    renderBlockArchiveMarkdown({
                        block: pending.block,
                        turns: toArchiveTurns(turns),
                    }),
                );
            }
        }

        // Drop only the intents we actually consumed (or deliberately skipped); intents belonging
        // to another chain must survive so their own chain can still commit them.
        const consumed = new Set(committed.map((block) => block.blockId));
        const skippedIds = new Set(skipped.map((entry) => entry.blockId));
        ledger.pending = ledger.pending.filter((entry) => {
            if (skippedIds.has(entry.block.blockId)) {
                return false;
            }
            if (!consumed.has(entry.block.blockId)) {
                return true;
            }
            // Keep only intents that belong to a DIFFERENT chain (they still need to commit).
            if (entry.runId === '' || options.runId === undefined) {
                return false;
            }
            return entry.runId !== options.runId;
        });
        if (committed.length === 0) {
            this.deps.store.replaceCompressionLedger(ledger, this.agentId);
            return { committed: [], removedHeaders: [], skipped, applyCompaction: false, needsSecondPass: false };
        }

        // Numeric mirror first: overlap math needs numbers when the textual refs fall out of the table.
        for (const block of committed) {
            block.refNumbers = blockRefBounds(block);
        }

        // Re-sort committed blocks by ref so Layer 1 headers stay in ascending block order.
        const sorted = [...committed].sort(
            (a, b) => (refs.indexOf(a.refs.start)) - (refs.indexOf(b.refs.start)),
        );
        for (const block of sorted) {
            ledger.blocks.push(block);
            const numeric = Number(block.blockId.replace(/^b/, ''));
            if (Number.isFinite(numeric)) {
                ledger.nextBlockIndex = Math.max(ledger.nextBlockIndex, numeric + 1);
            }
        }
        this.deps.store.replaceCompressionLedger(ledger, this.agentId);

        const placement = this.deps.blockPlacement
            ?? resolveAgenticBlockPlacement({ promptBlocks: this.deps.promptBlocks });
        // Distil BEFORE rewriting Layer 1: the rewrite recomputes refs against the freshly shortened
        // history, so source blocks hoisted above stay aligned and distilled block ids go up in order.
        // `distill` writes its own ledger copy back, so re-read the stored one afterwards.
        let absorbedHeaders: string[] = [];
        const distilled = placement === 'macro' ? null : this.distill({ maxBlocks: this.deps.maxBlocks });
        if (distilled) {
            const stored = this.getLedger();
            ledger.blocks = stored.blocks;
            ledger.nextBlockIndex = stored.nextBlockIndex;
            // Its sources are `expanded` now: only the distilled block may still render a header.
            const absorbed = new Set(
                ledger.blocks.filter((block) => block.state === 'expanded').map((block) => block.blockId),
            );
            sorted.splice(0, sorted.length, ...sorted.filter((block) => !absorbed.has(block.blockId)));
            sorted.push(distilled);
            // Their `<context-block>` headers are still in Layer 1 and must go with them.
            absorbedHeaders = [...absorbed];
        }
        // In macro placement the headers are supplied by `{{agenticBlocks}}`; hoisting them here would
        // duplicate every summary (once at the head, once in the preset block).
        const applied = placement === 'macro' ? false : this.rewriteLayer1(sorted, absorbedHeaders);

        // LAST step, on the final ledger: the folded range is gone from Layer 1, so its slot mapping
        // must go too — otherwise the surviving messages inherit refs of messages that no longer
        // exist and the next plan hands the model a range it can never fold.
        // `ledger` is the live stored object: `getLedger()` returns a normalised CLONE, and writing a
        // stale clone back here would undo the rewrite's own ref allocations.
        releaseRefsForBlocks(ledger, sorted);
        // Invalidate the cache: `rewriteLayer1` cached its own pre-fold mapping, and reusing that would
        // hand the next plan the slots the fold just removed. Do NOT pre-allocate here — the header
        // slots have no ref yet, and allocating them now would spend refs that nothing will ever use.
        this.refCache = null;
        this.deps.store.replaceCompressionLedger(ledger, this.agentId);

        return {
            committed: sorted,
            removedHeaders: [],
            skipped,
            applyCompaction: applied,
            needsSecondPass: false,
        };
    }

    /**
     * Distill the oldest active blocks into one so the ledger cannot grow without bound.
     *
     * Runs inside `commitPending()` (between chains), i.e. exactly when the prefix is rebuilt anyway.
     * Only blocks that are already the OLDEST are merged, so the newest summaries — the ones the model
     * is most likely to still reason about — keep their own resolution until they are also old.
     *
     * Distillation is lossy and says so: the merged summary carries {@link DISTILL_MARKER}, and every
     * source archive (`/history/blocks/bNNNN.md`) stays readable, so `decompress_context` after a
     * distilled-block search still recovers the original text.
     */
    distill(options: { keep?: number; maxBlocks?: number } = {}): CompressionBlock | null {
        // Mutate the STORED ledger in place: `getLedger()` returns a normalized clone, and writing a
        // clone back mid-commit would drop whatever the caller just pushed.
        const raw = this.deps.store.getCompressionLedger(this.agentId);
        const ledger = raw ?? normalizeLedger(undefined);
        const requested = options.maxBlocks ?? this.deps.maxBlocks ?? ledger.maxBlocks;
        const keep = Math.max(0, options.keep ?? 0);
        const active = getActiveBlocks(ledger);
        // `keep` blocks (default 0) are the newest ones the caller wants left alone.
        const mergeable = active.length - keep;
        if (mergeable < 2) {
            return null;
        }
        // `maxBlocks 0` merges the whole stretch; otherwise only enough of the OLDEST blocks are merged
        // so that `requested` active blocks survive (merging N always removes N-1).
        const overLimit = active.length - requested;
        const count = requested <= 0
            ? mergeable
            : overLimit <= 0
                ? 0
                : Math.min(mergeable, overLimit + 1);
        if (count < 2) {
            return null;
        }
        const sources = active.slice(0, count);
        const summary = clampSummary([
            DISTILL_MARKER,
            ...sources.map((block) => `- ${block.blockId} (${block.refs.start}–${block.refs.end}): ${block.summary.trim()}`),
        ].join('\n')).text;
        const bounds = sources.map((block) => blockRefBounds(block));
        const distilled: CompressionBlock = {
            blockId: allocateBlockId(ledger),
            summary,
            refs: { start: sources[0].refs.start, end: sources[sources.length - 1].refs.end },
            refNumbers: {
                start: Math.min(...bounds.map((b) => b.start)),
                end: Math.max(...bounds.map((b) => b.end)),
            },
            messageCount: sources.reduce((acc, block) => acc + block.messageCount, 0),
            tokensBefore: sources.reduce((acc, block) => acc + block.tokensBefore, 0),
            tokensAfter: estimateStringTokens(summary),
            turnCount: sources.reduce((acc, block) => acc + block.turnCount, 0),
            archivePath: blockArchivePath(`b${String(ledger.nextBlockIndex - 1).padStart(4, '0')}`),
            state: 'active',
            createdAt: this.deps.now?.() ?? Date.now(),
        };
        for (const block of sources) {
            block.state = 'expanded';
        }
        ledger.blocks.push(distilled);
        this.deps.store.replaceCompressionLedger(ledger, this.agentId);
        return distilled;
    }

    /**
     * Recall a block. `peek` is read-only; `tail` appends the original text to Layer 1 without
     * touching the block; `inline` drops the block's header and replays the original messages.
     *
     * Cheap short-circuit: `tail` needs the full text (not persisted), so it degrades to
     * `peek`-style truncation when the archive handle is unavailable.
     */
    recall(input: {
        blockId: string;
        mode: 'peek' | 'tail' | 'inline';
        maxChars?: number;
    }): RecallResult {
        const ledger = this.getLedger();
        const block = getBlock(ledger, input.blockId);
        if (!block) {
            throw new Error(`block ${input.blockId} not found`);
        }
        const maxChars = Math.min(
            MAX_RECALL_CHARS,
            Math.max(200, input.maxChars ?? 2000),
        );

        if (input.mode === 'inline') {
            markBlockExpanded(ledger, block.blockId);
            this.deps.store.replaceCompressionLedger(ledger, this.agentId);
            const headerRemoved = this.removeBlockHeader(block.blockId);
            return {
                block,
                mode: input.mode,
                messages: [],
                truncated: false,
                note: headerRemoved
                    ? `b${block.blockId.slice(1)} 已标记为 expanded；原消息请用 search_context 定位后按需重读。`
                    : `b${block.blockId.slice(1)} 标记为 expanded（未找到对应 header 消息）。`,
            };
        }

        if (input.mode === 'tail') {
            const body = block.summary.slice(0, maxChars);
            const truncated = block.summary.length > maxChars;
            const recallMessage = renderRecallMessage({ blockId: block.blockId, body, truncated });
            this.deps.store.appendMessages([recallMessage], this.agentId);
            return {
                block,
                mode: input.mode,
                messages: [recallMessage],
                truncated,
                note: '原文摘要已追加到 Layer 1 尾部（本轮可见）。',
            };
        }

        const truncated = block.summary.length > maxChars;
        return {
            block,
            mode: 'peek',
            messages: [],
            truncated,
            note: `${block.blockId} (m${String(blockRefBounds(block).start).padStart(5, '0')}–`
                + `m${String(blockRefBounds(block).end).padStart(5, '0')}, ${block.messageCount} msgs) `
                + `摘要:\n${block.summary.slice(0, maxChars)}${
                    truncated ? '\n…（已截断，用 mode:"tail" 取回原文）' : ''
                }`,
        };
    }

    /** Drop pending intents that overlap an urgent immediate fold. */
    dropOverlapping(startRef: string, endRef: string): PendingCompression[] {
        const ledger = this.getLedger();
        const dropped = dropOverlappingPending(ledger, startRef, endRef);
        if (dropped.length > 0) {
            this.deps.store.replaceCompressionLedger(ledger, this.agentId);
        }
        return dropped;
    }

    /* ------------------------------------------------------------------------------------------ */

    private groupTurns(messages: readonly CanonicalMessage[]): {
        turns: Layer1TurnGroup[];
        headerCount: number;
    } {
        const headerCount = this.deps.store.getCompactionHeaderCount(this.agentId);
        const { turns } = groupLayer1Turns(messages, headerCount);

        // `groupLayer1Turns` leaves the header group empty whenever a header message leaves a
        // `tool_calls` open (it then swallows later turns), so a `headerCount > 0` that produced no
        // header group means "header not separable". Fall back to slot 0 so planning and folding agree
        // on a single base instead of disagreeing by `headerCount`.
        // Header messages are atomically placed at the head of Layer 1 by `rewriteLayer1`, which
        // re-groups with the true count — so folding must number turns from slot 0 regardless.
        void headerCount;
        return { turns, headerCount: 0 };
    }

    private resolveRange(
        range: ParsedRange,
        turns: readonly Layer1TurnGroup[],
        headerCount: number,
        ledger: CompressionLedger,
        plan: CompressionPlan,
    ): RangeResolution {
        const messages = this.deps.store.getMessages(this.agentId);
        // Use the table `stageFold` just planned with (`refCache`) instead of recomputing: headers hold
        // `#header`, and a fresh allocation could hand a turn a different ref than the plan showed.
        const refs = this.resolveRefs(messages, ledger);
        const startIndex = refs.indexOf(range.startRef);
        const endIndex = refs.indexOf(range.endRef);
        if (startIndex < 0 || endIndex < 0) {
            return { ok: false, reason: `引用 ${range.startRef}–${range.endRef} 不在当前可见范围内` };
        }

        const widened: string[] = [];
        // Slots come from the plan's table, never from a bare `indexOf` on the live one: refs are thread
        // numbers, so a header occupying slot 0 makes textual refs and slots disagree.
        const planStart = refSlotFromHeader(plan, range.startRef, headerCount);
        const planEnd = refSlotFromHeader(plan, range.endRef, headerCount);
        let alignedStart = planStart >= 0 ? planStart : startIndex;
        let alignedEnd = planEnd >= 0 ? planEnd : endIndex;
        let turnCount = 0;
        const turnBase = headerCount === plan.headerCount ? headerCount : 0;
        let anchor = turnBase;
        for (const turn of turns) {
            const turnEnd = anchor + turn.messages.length - 1;
            if (turnEnd >= alignedStart && anchor <= alignedEnd) {
                alignedStart = Math.min(alignedStart, anchor);
                alignedEnd = Math.max(alignedEnd, turnEnd);
                turnCount += 1;
            }
            anchor = turnEnd + 1;
        }
        if (alignedStart < 0 || alignedEnd < 0) {
            return { ok: false, reason: '区间无法对齐到 turn 边界' };
        }
        if (alignedStart !== startIndex || alignedEnd !== endIndex) {
            widened.push('区间已扩展到完整 turn 边界（不截断工具调用链）');
        }

        const unit = plan.units.find(
            (u) => u.source === 'layer1_turn'
                && refs.indexOf(u.refs.start) >= alignedStart
                && refs.indexOf(u.refs.end) <= alignedEnd,
        );
        if (unit && unit.risk === 'forbidden') {
            return { ok: false, reason: unit.reason ?? '该区间受保护，不可折叠' };
        }

        // Overlap with an already active block (committed) is a hard error; with a pending intent it merges.
        // `plan.refsByIndex` covers every Layer 1 slot (folded ones included), unlike the store's
        // shorter table — so an active block far above the tail is still located correctly.
        const unitsRefs = plan.refsByIndex ?? refs;
        const activeOverlap = getActiveBlocks(ledger).find((block) => {
            const { start, end } = blockRefBounds(block);
            const alignedStartRef = unitsRefs[alignedStart];
            const alignedEndRef = unitsRefs[alignedEnd];
            if (alignedStartRef === null || alignedEndRef === null) {
                return false;
            }
            const alignedStartNum = parseRef(alignedStartRef) ?? 0;
            const alignedEndNum = parseRef(alignedEndRef) ?? 0;
            return start > 0 && end > 0 && alignedStartNum <= end && start <= alignedEndNum;
        });
        if (activeOverlap) {
            return {
                ok: false,
                reason: `与已生效的 ${activeOverlap.blockId} 重叠（${activeOverlap.refs.start}–${activeOverlap.refs.end}）`,
            };
        }

        return {
            ok: true,
            startIndex: alignedStart,
            endIndex: alignedEnd,
            turnCount,
            ...(widened.length > 0 ? { widened } : {}),
        };
    }

    /**
     * Rebuild Layer 1: committed headers first (ascending), kept tail unchanged, block-ranged
     * messages removed. Uses `applyCompaction` so transform-state reuse and `turnEndCounts`
     * stay consistent with the watermark compactor.
     */
    private rewriteLayer1(committed: readonly CompressionBlock[], removedHeaders: readonly string[]): boolean {
        const messages = this.deps.store.getMessages(this.agentId);
        if (messages.length === 0) {
            return false;
        }
        const ledger = this.getLedger();
        // Commit against the stored ledger (see `resolveRefs`), not a clone: the allocations made here
        // are what the next `buildPlan()` reuses, and the newly pushed entries land in `ledger.pending`
        // in time for `rewriteLayer1` to drop the folded messages.
        const refs = this.resolveRefs(messages, ledger, { persist: true });
        // Shift the table down by what this fold removes. Layer 1 is a slice, so a slot keeps the ref it
        // holds here (the rewritten array IS the new Layer 1) — but every row above the removed range was
        // recorded for a longer array and would otherwise point one message too far, handing the model a
        // range that swallows the whole conversation.
        let shift = 0;
        for (const block of committed) {
            shift += Math.max(0, blockRefBounds(block).end - blockRefBounds(block).start + 1);
        }
        if (shift > 0) {
            const rebuilt: Record<string, number> = {};
            for (const [ref, index] of Object.entries(ledger.refToIndex)) {
                const target = index >= shift ? index - shift : index;
                if (target < refs.length) {
                    rebuilt[ref] = target;
                }
            }
            ledger.refToIndex = rebuilt;
            // The rewritten array already carries the post-shift labels; the (shifted) table is only a
            // cross-check for the refs it still knows about.
            this.refCache = { messages, ledger, key: 'post-fold', refs: [...refs] };
        }
        // The rewritten array defines the new Layer 1, so refs must be renumbered against it: reusing
        // the pre-fold labels would keep every later slot's ref from before the fold removed a range.
        const retained: CanonicalMessage[] = [];
        // Ordinals, not indices: every message that is NOT a block header consumes the next thread
        // number, so a ref names "the n-th real message". After a fold the surviving messages keep
        // their ordinals instead of sliding down, which is exactly what makes `mNNNNN` stable.
        const foldedOrdinals = new Set<number>();
        for (const block of committed) {
            const { start, end } = blockRefBounds(block);
            for (let ordinal = start; ordinal <= end; ordinal += 1) {
                foldedOrdinals.add(ordinal);
            }
            ledger.nextRef = Math.max(ledger.nextRef, end + 1);
        }
        let ordinal = 0;
        for (const message of messages) {
            if (isContextBlockMessage(message)) {
                const parsed = /id="(b\d+)"/.exec(message.content as string);
                if (parsed && removedHeaders.includes(parsed[1])) {
                    continue;
                }
                retained.push(message);
                continue;
            }
            ordinal += 1;
            if (foldedOrdinals.has(ordinal)) {
                continue;
            }
            retained.push(message);
        }

        const existingHeaders = retained.filter((message) => isContextBlockMessage(message));
        const existingIds = existingHeaders.length > 0
            ? new Set(existingHeaders.map((message) => /id="(b\d+)"/.exec(message.content as string)?.[1] ?? ''))
            : new Set<string>();
        const newHeaders = committed
            .filter((block) => !existingIds.has(block.blockId))
            .sort((a, b) => (refs.indexOf(a.refs.start)) - (refs.indexOf(b.refs.start)))
            .map((block) => renderContextBlockMessage(block));

        const nonHeaderTail = retained.filter((message) => !isContextBlockMessage(message));
        const orderedHeaders = [
            ...existingHeaders,
            ...newHeaders,
        ];
        const compactedMessages = [...orderedHeaders, ...nonHeaderTail];
        if (compactedMessages.length === messages.length
            && compactedMessages.every((message, index) => message === messages[index])) {
            return false;
        }
        const turnEndCounts = computeTurnEndCounts(compactedMessages, orderedHeaders.length);
        this.deps.store.applyCompaction({
            compactedMessages,
            archivedUpToChunk: this.deps.store.getArchivedUpToChunk(this.agentId),
            compactionHeaderCount: orderedHeaders.length,
            turnEndCounts,
        }, this.agentId);
        // The new Layer 1 IS the source of truth for slots; derive the table from it rather than
        // patching the old one, whose indices were recorded against a longer array.
        ledger.refToIndex = ordinalTable(compactedMessages, ledger.blocks);
        this.deps.store.replaceCompressionLedger(ledger, this.agentId);
        this.refCache = null;
        return true;
    }



    private removeBlockHeader(blockId: string): boolean {
        const messages = this.deps.store.getMessages(this.agentId);
        const index = messages.findIndex(
            (message) => isContextBlockMessage(message)
                && (message.content as string).includes(`id="${blockId}"`),
        );
        if (index < 0) {
            return false;
        }
        const next = messages.filter((_, i) => i !== index);
        const headerCount = Math.max(0, next.filter((message) => isContextBlockMessage(message)).length + this.extraHeaderCount());
        this.deps.store.applyCompaction({
            compactedMessages: next,
            archivedUpToChunk: this.deps.store.getArchivedUpToChunk(this.agentId),
            compactionHeaderCount: headerCount,
            turnEndCounts: computeTurnEndCounts(next, headerCount),
        }, this.agentId);
        return true;
    }

    /** `<history-archive-index>` / `<history-summary>` headers counted by the watermark compactor. */
    private extraHeaderCount(): number {
        return 0;
    }
}

function toArchiveTurns(
    turns: readonly Layer1TurnGroup[],
): Array<{ messages: Array<{ role: string; text: string }> }> {
    return turns.map((turn) => ({
        messages: turn.messages.map((message) => ({
            role: message.role,
            text: stripTransientPromptTags(messageText(message)),
        })),
    }));
}

/**
 * Slot of a ref in the plan's Layer 1 table, computed by connecting the ref's ordinal to the slot
 * through `headerCount` (refs are thread numbers; slot 0 may be a header, never `m00001`).
 */
function refSlotFromHeader(plan: CompressionPlan, ref: string, headerCount: number): number {
    const table = plan.refsByIndex ?? [];
    const slot = table.indexOf(ref);
    if (slot >= 0) {
        return slot;
    }
    // The ref table of a re-derived plan no longer contains refs belonging to already-folded messages
    // (an active block's own range). Derive the slot from the thread numbering in that case: slot =
    // ref ordinal - 1 while the header occupies slot 0.
    const numeric = parseRef(ref);
    if (numeric === null) {
        return -1;
    }
    const candidates = [numeric - 1, numeric - 1 + headerCount];
    return candidates.find((candidate) => candidate >= headerCount) ?? -1;
}

function estimateMessageTokensOf(messages: readonly CanonicalMessage[]): number {
    return messages.reduce((acc, message) => acc + estimateMessageTokens(message), 0);
}

function messageText(message: CanonicalMessage): string {
    if (typeof message.content === 'string') {
        return message.content;
    }
    return message.content
        .map((part) => (part.type === 'text' ? part.text : `[${part.type}]`))
        .join('\n');
}

function computeTurnEndCounts(messages: readonly CanonicalMessage[], headerCount: number): number[] {
    if (messages.length === 0) {
        return [];
    }
    const { turns } = groupLayer1Turns(messages, headerCount);
    const counts: number[] = [];
    let offset = headerCount;
    for (const turn of turns) {
        offset += turn.messages.length;
        counts.push(offset);
    }
    return counts;
}

export { cloneLedger, normalizeLedger };
