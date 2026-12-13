/**
 * Compression block ledger for `sessionMode: 'agentic'` (see `docs/AGENTIC_SESSION_MODE_PLAN.md` §4.2).
 *
 * PURE MODULE — no `VirtualFileSystem`, no `HostBridge`, no `window`. Everything here is a
 * data-encoding or pure-function decision so it can be unit-tested in Node with zero I/O.
 *
 * Two invariants carried over from `billion-context`:
 *  1. **Message refs are never reused.** `m0041` is assigned exactly once to a Layer 1 message and
 *     survives folding, archiving, and branch rollback, so a model that quoted `m0041` in a
 *     summary can never silently point at different content later.
 *  2. **Block ids are never reused.** `b0003` is stamped into a `<context-block>` header message
 *     sitting in the append-only Layer 1 prefix; reusing it after a rollback would rewrite
 *     committed prefix bytes.
 */

import type { CanonicalMessage } from '@/core/types';

export const COMPRESSION_LEDGER_VERSION = 1;
export const DEFAULT_AGENTIC_KEEP_RECENT_TURNS = 2;
export const DEFAULT_NUDGE_STEP_TOKENS = 50_000;
export const DEFAULT_MAX_BLOCKS = 200;
/** Hard cap on one staged summary: a swallowed giant tool result must not re-inflate the context. */
export const MAX_SUMMARY_CHARS = 4000;

/** `mNNNNN` <-> numeric helpers ------------------------------------------------------------ */

export function formatRef(value: number): string {
    return `m${String(Math.max(0, Math.floor(value))).padStart(5, '0')}`;
}

export function parseRef(ref: string): number | null {
    const match = /^m(\d{1,7})$/.exec(ref.trim());
    if (!match) {
        return null;
    }
    const value = Number(match[1]);
    return Number.isSafeInteger(value) ? value : null;
}

/** Bumped every time the ledger shape changes in an incompatible way. */
export interface CompressionBlockRefs {
    start: string;
    end: string;
}

/**
 * A folded range. `state: 'active'` blocks own a `<context-block>` header message in Layer 1;
 * `expanded` blocks have been recalled and their header removed.
 */
export interface CompressionBlock {
    blockId: string;
    summary: string;
    refs: CompressionBlockRefs;
    /**
     * Numeric mirror of `refs`. `ensureRefsForMessages` only maps the messages that still exist, so a
     * block's textual refs can fall out of the table after a fold — numbers keep overlap math correct.
     */
    refNumbers?: { start: number; end: number };
    messageCount: number;
    tokensBefore: number;
    tokensAfter: number;
    /** Layer 1 turn count covered by the block, recorded for future generation distillation. */
    turnCount: number;
    archivePath: string;
    state: 'active' | 'expanded';
    createdAt: number;
}

/** A `compress_context` intent registered during a generation chain but not yet committed. */
export interface PendingCompression {
    block: CompressionBlock;
    /** Generation chain that registered it; only that chain may check whether it is still alive. */
    runId: string;
    planGeneration: number;
}

export interface CompressionLedger {
    version: number;
    /** `m0041` -> Layer 1 index *at allocation time*. Only used to translate, never authoritative. */
    refToIndex: Record<string, number>;
    /** Highest message ref ever handed out (monotonic, never decremented). */
    nextRef: number;
    blocks: CompressionBlock[];
    pending: PendingCompression[];
    /** Token snapshot at the last nudge, so the nudge only fires after `nudgeStepTokens` growth. */
    lastNudgeTokens: number;
    nextBlockIndex: number;
    planGeneration: number;
    maxBlocks: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNonNegativeInt(value: unknown, fallback = 0): number {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.max(0, Math.floor(value))
        : fallback;
}

function readRefNumbers(raw: unknown, refs: { start: string; end: string }): { start: number; end: number } {
    const record = isRecord(raw) ? raw : {};
    const start = toNonNegativeInt(record.start, parseRef(refs.start) ?? 0);
    const end = Math.max(start, toNonNegativeInt(record.end, parseRef(refs.end) ?? start));
    return { start, end };
}

function normalizeRejectedCompression(raw: unknown): CompressionBlock | null {
    if (!isRecord(raw)) {
        return null;
    }
    const refs = isRecord(raw.refs) ? raw.refs : {};
    const start = typeof refs.start === 'string' ? refs.start : 'm00000';
    const end = typeof refs.end === 'string' ? refs.end : start;
    const blockId = typeof raw.blockId === 'string' && raw.blockId ? raw.blockId : 'b0000';
    return {
        blockId,
        summary: typeof raw.summary === 'string' ? raw.summary : '',
        refs: { start, end },
        refNumbers: readRefNumbers(raw.refNumbers, { start, end }),
        messageCount: toNonNegativeInt(raw.messageCount),
        tokensBefore: toNonNegativeInt(raw.tokensBefore),
        tokensAfter: toNonNegativeInt(raw.tokensAfter),
        turnCount: toNonNegativeInt(raw.turnCount),
        archivePath: typeof raw.archivePath === 'string' ? raw.archivePath : '',
        state: raw.state === 'expanded' ? 'expanded' : 'active',
        createdAt: toNonNegativeInt(raw.createdAt),
    };
}

/** Canonical path of a block's full-text archive. Never shares the `chunk-NNN` namespace. */
export function blockArchivePath(blockId: string): string {
    return `/history/blocks/${blockId}.md`;
}

export function createEmptyLedger(overrides: Partial<CompressionLedger> = {}): CompressionLedger {
    return {
        version: COMPRESSION_LEDGER_VERSION,
        refToIndex: {},
        nextRef: 1,
        blocks: [],
        pending: [],
        lastNudgeTokens: 0,
        nextBlockIndex: 1,
        planGeneration: 1,
        maxBlocks: DEFAULT_MAX_BLOCKS,
        ...overrides,
    };
}

export function cloneLedger(ledger: CompressionLedger): CompressionLedger {
    return {
        ...ledger,
        refToIndex: { ...ledger.refToIndex },
        blocks: ledger.blocks.map((block) => ({ ...block, refs: { ...block.refs } })),
        pending: ledger.pending.map((entry) => ({
            ...entry,
            block: { ...entry.block, refs: { ...entry.block.refs } },
        })),
    };
}

/**
 * Allocate `count` fresh refs. Refs are monotonic and never reused, even after a rollback
 * (the counter lives in the ledger and rollback restores the whole snapshot, so refs handed
 * out by a discarded branch become unreachable — never reassigned to different content).
 */
export function allocateRefs(count: number, ledger: CompressionLedger): string[] {
    const out: string[] = [];
    for (let i = 0; i < count; i += 1) {
        out.push(formatRef(ledger.nextRef + i));
    }
    ledger.nextRef += count;
    return out;
}

/**
 * Ref each `<context-block>` header represents (it renders message `refs.start`).
 *
 * Headers are records, not turns: they must not consume fresh refs, and the planner must never offer
 * them as foldable. They are resolved separately from `refToIndex` for exactly that reason.
 */
export function contextBlockHeaderRefs(messages: readonly CanonicalMessage[]): Map<number, string> {
    const map = new Map<number, string>();
    for (let i = 0; i < messages.length; i += 1) {
        const ref = contextBlockHeaderRef(messages[i]);
        if (ref !== null) {
            map.set(i, ref);
        }
    }
    return map;
}

/** Placeholder a header slot carries in `ensureRefsForMessages` output (never a real ref). */
export const HEADER_SLOT = '#header';

/** Ref a `<context-block>` header represents (it renders message `refs.start`), else `null`. */
function contextBlockHeaderRef(message: CanonicalMessage): string | null {
    if (message.role !== 'system' || typeof message.content !== 'string') {
        return null;
    }
    if (!message.content.startsWith('<context-block')) {
        return null;
    }
    const match = /refs="(m\d{1,7})/.exec(message.content);
    return match ? match[1] : null;
}

/**
 * Forget the slot mapping of every message covered by `blocks`.
 *
 * Once a range is folded those messages are gone from Layer 1 and their slots belong to other
 * messages. Keeping `m00001 -> slot 0` around would silently re-label a live message as an already
 * used ref, so the commit path calls this for exactly the ranges it removed.
 */

/**
 * Slot -> ref table for Layer 1.
 *
 * `mNNNNN` values are **thread** message numbers, not Layer 1 slot numbers: Layer 1 is a slice of the
 * thread (folded messages, and archive headers, are not in it), so slot 0 is NOT always `m00001`.
 * Ref `k` belongs to the slot whose thread index is `k - 1`; the ledger records that thread index, so
 * the mapping stays correct after any fold. Unmapped slots (never observed) get fresh numbers from
 * `nextRef`, preserving monotonicity (§ "refs are never reused").
 */
export function ensureRefsForMessages(
    messages: readonly CanonicalMessage[],
    ledger: CompressionLedger,
): string[] {
    const refs: string[] = new Array(messages.length).fill('');
    let highest = 0;
    const folded = ledger.blocks.map((block) => blockRefBounds(block));

    // Refs are THREAD message numbers, and a folded range owns exactly those numbers. A row whose ref
    // is inside a folded range describes a message that is no longer in Layer 1, so it is dropped.
    for (const [ref, index] of Object.entries(ledger.refToIndex)) {
        const numeric = parseRef(ref);
        if (numeric === null) {
            continue;
        }
        highest = Math.max(highest, numeric);
        if (index < 0 || index >= messages.length) {
            continue;
        }
        if (folded.some((range) => numeric >= range.start && numeric <= range.end)) {
            continue;
        }
        const existing = refs[index];
        if (existing === '' || (parseRef(existing) ?? 0) > numeric) {
            refs[index] = ref;
        }
    }

    // A slot that a committed range already covered keeps its number instead of minting a new one:
    // Layer 1 is a slice, so the copy of a folded message that survived here still carries that ref.
    const foldBacked = (numeric: number): string | null => {
        const block = ledger.blocks.find((candidate) => {
            const { start, end } = blockRefBounds(candidate);
            return numeric >= start && numeric <= end;
        });
        return block ? block.refs.start : null;
    };
    for (let i = 0; i < messages.length; i += 1) {
        if (refs[i] !== '') {
            continue;
        }
        const numeric = ledger.nextRef;
        ledger.nextRef += 1;
        highest = Math.max(highest, numeric);
        refs[i] = foldBacked(numeric) ?? formatRef(numeric);
        if (!ledger.refToIndex[refs[i]]) {
            ledger.refToIndex[refs[i]] = i;
        }
    }

    for (const ref of Object.keys(ledger.refToIndex)) {
        if (!refs.includes(ref)) {
            delete ledger.refToIndex[ref];
        }
    }
    ledger.nextRef = Math.max(ledger.nextRef, highest + 1);
    return refs;
}

/**
 * Map an ordered Layer 1 array to refs without mutating the ledger (planning-only projection).
 *
 * Slot `i` is `m0000(i+1)`. This is only correct for a freshly-seeded thread; callers that plan over a
 * folded history must use `ensureRefsForMessages` (which reverses `refToIndex`).
 */
export function projectRefs(count: number): string[] {
    return Array.from({ length: Math.max(0, count) }, (_, i) => formatRef(i + 1));
}

export function getBlock(ledger: CompressionLedger, blockId: string): CompressionBlock | undefined {
    // A staged-but-uncommitted block is already addressable by the model (it just has no header yet),
    // so lookup must see pending intents too — otherwise recall() on a fresh block throws.
    return ledger.blocks.find((block) => block.blockId === blockId)
        ?? ledger.pending.find((entry) => entry.block.blockId === blockId)?.block;
}

/** Active blocks sorted by ref start (the order they occupy in the Layer 1 header). */
export function getActiveBlocks(ledger: CompressionLedger): CompressionBlock[] {
    return ledger.blocks.filter((block) => block.state === 'active');
}

export function allocateBlockId(ledger: CompressionLedger): string {
    const id = `b${String(ledger.nextBlockIndex).padStart(4, '0')}`;
    ledger.nextBlockIndex += 1;
    return id;
}

export function assertNoRefOverlap(
    block: Pick<CompressionBlock, 'blockId' | 'refs'>,
    existing: readonly CompressionBlock[],
): void {
    const start = parseRef(block.refs.start);
    const end = parseRef(block.refs.end);
    if (start === null || end === null) {
        return;
    }
    for (const other of existing) {
        const otherStart = parseRef(other.refs.start);
        const otherEnd = parseRef(other.refs.end);
        if (otherStart === null || otherEnd === null) {
            continue;
        }
        if (start <= otherEnd && otherStart <= end) {
            throw new Error(
                `${block.blockId} (${block.refs.start}–${block.refs.end}) overlaps `
                + `${other.blockId} (${other.refs.start}–${other.refs.end})`,
            );
        }
    }
}

/** Append a committed block. Throws on overlapping ranges so silent double-folds cannot happen. */
export function blockRefBounds(block: CompressionBlock): { start: number; end: number } {
    // Textual refs are authoritative: refs are thread message numbers, whereas a stale `refNumbers`
    // mirror may hold slot indices from the layout the block was created in.
    return {
        start: parseRef(block.refs.start) ?? block.refNumbers?.start ?? 0,
        end: parseRef(block.refs.end) ?? block.refNumbers?.end ?? 0,
    };
}

export function appendBlock(
    ledger: CompressionLedger,
    block: Omit<CompressionBlock, 'state' | 'archivePath'> & {
        state?: CompressionBlock['state'];
        archivePath?: string;
    },
): CompressionBlock {
    assertNoRefOverlap(block, ledger.blocks.filter((b) => b.state === 'active'));
    const next: CompressionBlock = {
        ...block,
        refs: { ...block.refs },
        refNumbers: { ...blockRefBounds(block as CompressionBlock) },
        state: block.state ?? 'active',
        archivePath: block.archivePath ?? blockArchivePath(block.blockId),
    };
    ledger.blocks.push(next);
    const numeric = Number(next.blockId.replace(/^b/, ''));
    if (Number.isFinite(numeric)) {
        ledger.nextBlockIndex = Math.max(ledger.nextBlockIndex, numeric + 1);
    }
    return next;
}

/** Mark a block as recalled; the caller is responsible for removing its header message. */
export function markBlockExpanded(
    ledger: CompressionLedger,
    blockId: string,
): CompressionBlock | undefined {
    const block = getBlock(ledger, blockId);
    if (!block) {
        return undefined;
    }
    block.state = 'expanded';
    return block;
}

/** Active blocks whose ref range lies entirely before `ref`. */
export function blocksBefore(
    ledger: CompressionLedger,
    ref: string,
): CompressionBlock[] {
    const numeric = parseRef(ref);
    if (numeric === null) {
        return [];
    }
    return getActiveBlocks(ledger).filter((block) => {
        const end = parseRef(block.refs.end);
        return end !== null && end < numeric;
    });
}

/** Drop pending intents that overlap `[startRef, endRef]` (used after an urgent immediate fold). */
export function dropOverlappingPending(
    ledger: CompressionLedger,
    startRef: string,
    endRef: string,
): PendingCompression[] {
    const start = parseRef(startRef);
    const end = parseRef(endRef);
    if (start === null || end === null) {
        return [];
    }
    const dropped: PendingCompression[] = [];
    ledger.pending = ledger.pending.filter((entry) => {
        const entryStart = parseRef(entry.block.refs.start);
        const entryEnd = parseRef(entry.block.refs.end);
        if (entryStart === null || entryEnd === null) {
            return true;
        }
        if (entryStart <= end && start <= entryEnd) {
            dropped.push(entry);
            return false;
        }
        return true;
    });
    return dropped;
}

/**
 * Enforce `maxBlocks` by degrading the oldest active block to archive-only. A degraded block
 * keeps its row (so `search_context` can still hit the `/history/blocks/*` file) but loses its
 * Layer 1 header message, which the caller must remove.
 */
export function degradeOldestBlocks(
    ledger: CompressionLedger,
    overrides?: { keep?: number; maxBlocks?: number },
): CompressionBlock[] {
    const limit = Math.max(1, overrides?.maxBlocks ?? ledger.maxBlocks ?? DEFAULT_MAX_BLOCKS);
    const keep = Math.max(0, overrides?.keep ?? 0);
    const active = getActiveBlocks(ledger);
    const excess = active.length - limit + keep;
    if (excess <= 0) {
        return [];
    }
    const degraded = active.slice(0, excess);
    for (const block of degraded) {
        block.state = 'expanded';
    }
    return degraded;
}

/** Total tokens currently occupied by active block summaries (for `context_plan`). */
export function totalActiveSummaryTokens(ledger: CompressionLedger): number {
    return getActiveBlocks(ledger).reduce((acc, block) => acc + block.tokensAfter, 0);
}

/** Normalize a persisted ledger, tolerating any older/corrupt shape. */
export function normalizeLedger(raw: unknown): CompressionLedger {
    if (!isRecord(raw)) {
        return createEmptyLedger();
    }
    const refToIndex: Record<string, number> = {};
    if (isRecord(raw.refToIndex)) {
        for (const [ref, index] of Object.entries(raw.refToIndex)) {
            if (/^m\d{1,7}$/.test(ref) && typeof index === 'number' && Number.isInteger(index) && index >= 0) {
                refToIndex[ref] = index;
            }
        }
    }
    const blocks: CompressionBlock[] = [];
    if (Array.isArray(raw.blocks)) {
        for (const item of raw.blocks) {
            const block = normalizeRejectedCompression(item);
            if (block) {
                blocks.push(block);
            }
        }
    }
    const pending: PendingCompression[] = [];
    if (Array.isArray(raw.pending)) {
        for (const item of raw.pending) {
            if (!isRecord(item)) {
                continue;
            }
            const block = normalizeRejectedCompression(item.block);
            if (!block) {
                continue;
            }
            pending.push({
                block,
                runId: typeof item.runId === 'string' ? item.runId : '',
                planGeneration: toNonNegativeInt(item.planGeneration, 1),
            });
        }
    }
    const maxBlockRef = blocks.reduce((acc, block) => {
        const numeric = Number(block.blockId.replace(/^b/, ''));
        return Number.isFinite(numeric) ? Math.max(acc, numeric + 1) : acc;
    }, 1);
    return {
        version: COMPRESSION_LEDGER_VERSION,
        refToIndex,
        nextRef: Math.max(
            toNonNegativeInt(raw.nextRef, 1),
            ...Object.keys(refToIndex).map((ref) => (parseRef(ref) ?? 0) + 1),
            1,
        ),
        blocks,
        pending,
        lastNudgeTokens: toNonNegativeInt(raw.lastNudgeTokens),
        nextBlockIndex: Math.max(toNonNegativeInt(raw.nextBlockIndex, 1), maxBlockRef),
        planGeneration: Math.max(1, toNonNegativeInt(raw.planGeneration, 1)),
        maxBlocks: Math.max(1, toNonNegativeInt(raw.maxBlocks, DEFAULT_MAX_BLOCKS)),
    };
}

export interface LedgerSettings {
    keepRecentTurns?: number;
    nudgeStepTokens?: number;
    maxBlocks?: number;
}

export interface ResolvedLedgerSettings {
    keepRecentTurns: number;
    nudgeStepTokens: number;
    maxBlocks: number;
}

export function resolveLedgerSettings(settings?: LedgerSettings): ResolvedLedgerSettings {
    return {
        keepRecentTurns: Math.max(
            0,
            Math.floor(settings?.keepRecentTurns ?? DEFAULT_AGENTIC_KEEP_RECENT_TURNS),
        ),
        nudgeStepTokens: Math.max(1, Math.floor(settings?.nudgeStepTokens ?? DEFAULT_NUDGE_STEP_TOKENS)),
        maxBlocks: Math.max(1, Math.floor(settings?.maxBlocks ?? DEFAULT_MAX_BLOCKS)),
    };
}

/** Whether the nudge should fire for the current token count. */
export function shouldNudge(
    ledger: CompressionLedger,
    currentTokens: number,
    stepTokens: number,
): boolean {
    return currentTokens - ledger.lastNudgeTokens >= Math.max(1, stepTokens);
}

export function releaseRefsForBlocks(
    ledger: CompressionLedger,
    blocks: readonly CompressionBlock[],
): void {
    // Forget every row whose thread index the fold removed from Layer 1: the folded messages
    // themselves, plus the mirrored server-side history that shared their slot.
    //
    // The numeric span is thread indices, so it is the only reliable identity here — `refToIndex`
    // values were overwritten by the rewrite, and `messageCount` counts mirrored history too.
    const foldedRanges = blocks.map((block) => blockRefBounds(block));
    for (const [ref, index] of Object.entries(ledger.refToIndex)) {
        const numeric = parseRef(ref);
        if (numeric === null) {
            continue;
        }
        if (foldedRanges.some((range) => numeric >= range.start && numeric <= range.end)) {
            delete ledger.refToIndex[ref];
            continue;
        }
        if (foldedRanges.some((range) => index >= range.start - 1 && index <= range.end - 1)) {
            delete ledger.refToIndex[ref];
        }
    }
}
