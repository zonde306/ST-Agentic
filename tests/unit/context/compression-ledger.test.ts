import { describe, expect, it } from 'vitest';
import {
    DEFAULT_AGENTIC_KEEP_RECENT_TURNS,
    DEFAULT_MAX_BLOCKS,
    allocateBlockId,
    allocateRefs,
    appendBlock,
    assertNoRefOverlap,
    blockArchivePath,
    blocksBefore,
    cloneLedger,
    createEmptyLedger,
    degradeOldestBlocks,
    dropOverlappingPending,
    ensureRefsForMessages,
    formatRef,
    getActiveBlocks,
    getBlock,
    markBlockExpanded,
    normalizeLedger,
    parseRef,
    projectRefs,
    resolveLedgerSettings,
    shouldNudge,
    totalActiveSummaryTokens,
    type CompressionBlock,
} from '@/core/context';
import type { CanonicalMessage } from '@/core/types';

function message(role: CanonicalMessage['role'], content: string): CanonicalMessage {
    return { role, content };
}

function block(overrides: Partial<CompressionBlock> & { refs: CompressionBlock['refs'] }): CompressionBlock {
    return {
        blockId: 'b0001',
        summary: '摘要',
        messageCount: 2,
        tokensBefore: 400,
        tokensAfter: 120,
        turnCount: 1,
        archivePath: '/history/blocks/b0001.md',
        state: 'active',
        createdAt: 0,
        ...overrides,
    };
}

describe('compression-ledger · refs', () => {
    it('formats and parses refs symmetrically', () => {
        expect(formatRef(1)).toBe('m00001');
        expect(formatRef(41)).toBe('m00041');
        expect(parseRef('m00041')).toBe(41);
        expect(parseRef('m41')).toBe(41);
        expect(parseRef('m41 ')).toBe(41);
        expect(parseRef('b0001')).toBeNull();
        expect(parseRef('m')).toBeNull();
    });

    it('never reuses a ref: the counter only moves forward', () => {
        const ledger = createEmptyLedger();
        const first = allocateRefs(3, ledger);
        const second = allocateRefs(2, ledger);
        expect(first).toEqual(['m00001', 'm00002', 'm00003']);
        expect(second).toEqual(['m00004', 'm00005']);
        expect(ledger.nextRef).toBe(6);
        expect(new Set([...first, ...second]).size).toBe(5);
    });

    it('ensureRefsForMessages keeps existing refs stable and tops up new ones', () => {
        const ledger = createEmptyLedger();
        const before = ensureRefsForMessages([message('user', 'a')], ledger);
        const after = ensureRefsForMessages(
            [message('user', 'a'), message('assistant', 'b')],
            ledger,
        );
        expect(after[0]).toBe(before[0]);
        expect(after[1]).toBe('m00002');
        expect(ledger.refToIndex).toMatchObject({ m00001: 0, m00002: 1 });
    });

    it('projectRefs is a pure projection (no ledger mutation)', () => {
        expect(projectRefs(2)).toEqual(['m00001', 'm00002']);
        expect(projectRefs(0)).toEqual([]);
        expect(projectRefs(-5)).toEqual([]);
    });
});

describe('compression-ledger · block lifecycle', () => {
    it('allocates monotonic block ids and canonical archive paths', () => {
        const ledger = createEmptyLedger();
        expect(allocateBlockId(ledger)).toBe('b0001');
        expect(allocateBlockId(ledger)).toBe('b0002');
        expect(ledger.nextBlockIndex).toBe(3);
        expect(blockArchivePath('b0007')).toBe('/history/blocks/b0007.md');
    });

    it('appends blocks, keeps nextBlockIndex ahead of restored ids, and marks expanded', () => {
        const ledger = createEmptyLedger();
        const appended = appendBlock(ledger, {
            blockId: 'b0005',
            summary: 's',
            refs: { start: 'm00001', end: 'm00004' },
            messageCount: 4,
            tokensBefore: 900,
            tokensAfter: 130,
            turnCount: 2,
            createdAt: 1,
        });
        expect(appended.state).toBe('active');
        expect(ledger.nextBlockIndex).toBe(6);
        expect(getActiveBlocks(ledger)).toHaveLength(1);
        expect(totalActiveSummaryTokens(ledger)).toBe(130);

        markBlockExpanded(ledger, 'b0005');
        expect(getBlock(ledger, 'b0005')?.state).toBe('expanded');
        expect(getActiveBlocks(ledger)).toHaveLength(0);
        expect(markBlockExpanded(ledger, 'b9999')).toBeUndefined();
    });

    it('refuses overlapping active blocks (silent double-fold guard)', () => {
        const ledger = createEmptyLedger();
        appendBlock(ledger, {
            blockId: 'b0001',
            summary: 's',
            refs: { start: 'm00001', end: 'm00004' },
            messageCount: 4,
            tokensBefore: 1,
            tokensAfter: 1,
            turnCount: 1,
            createdAt: 0,
        });
        expect(() =>
            appendBlock(ledger, {
                blockId: 'b0002',
                summary: 's',
                refs: { start: 'm00004', end: 'm00008' },
                messageCount: 5,
                tokensBefore: 1,
                tokensAfter: 1,
                turnCount: 1,
                createdAt: 0,
            }),
        ).toThrow(/overlaps b0001/);
    });

    it('assertNoRefOverlap tolerates malformed refs instead of throwing garbage', () => {
        expect(() =>
            assertNoRefOverlap(
                { blockId: 'b0009', refs: { start: 'zzz', end: 'zzz' } },
                [block({ refs: { start: 'm00001', end: 'm00010' } })],
            ),
        ).not.toThrow();
    });

    it('blocksBefore only matches ranges ending before the ref', () => {
        const ledger = createEmptyLedger();
        appendBlock(ledger, {
            blockId: 'b0001',
            summary: 's',
            refs: { start: 'm00001', end: 'm00004' },
            messageCount: 4,
            tokensBefore: 1,
            tokensAfter: 1,
            turnCount: 1,
            createdAt: 0,
        });
        appendBlock(ledger, {
            blockId: 'b0002',
            summary: 's',
            refs: { start: 'm00006', end: 'm00009' },
            messageCount: 4,
            tokensBefore: 1,
            tokensAfter: 1,
            turnCount: 1,
            createdAt: 0,
        });
        expect(blocksBefore(ledger, 'm00005').map((b) => b.blockId)).toEqual(['b0001']);
        expect(blocksBefore(ledger, 'm00010').map((b) => b.blockId)).toEqual(['b0001', 'b0002']);
        expect(blocksBefore(ledger, 'bad')).toEqual([]);
    });
});

describe('compression-ledger · pending intents', () => {
    it('drops only the pending intents that overlap the urgent fold', () => {
        const ledger = createEmptyLedger();
        ledger.pending = [
            { block: block({ blockId: 'b0001', refs: { start: 'm00001', end: 'm00006' } }), runId: 'r1', planGeneration: 1 },
            { block: block({ blockId: 'b0002', refs: { start: 'm00010', end: 'm00016' } }), runId: 'r1', planGeneration: 1 },
        ];
        const dropped = dropOverlappingPending(ledger, 'm00005', 'm00011');
        expect(dropped.map((entry) => entry.block.blockId)).toEqual(['b0001', 'b0002']);
        expect(ledger.pending).toHaveLength(0);
    });

    it('keeps pending intents when the urgent fold does not overlap them', () => {
        const ledger = createEmptyLedger();
        ledger.pending = [
            { block: block({ blockId: 'b0001', refs: { start: 'm00001', end: 'm00006' } }), runId: 'r1', planGeneration: 1 },
        ];
        expect(dropOverlappingPending(ledger, 'm00020', 'm00030')).toHaveLength(0);
        expect(ledger.pending).toHaveLength(1);
        expect(dropOverlappingPending(ledger, 'bad', 'm00030')).toHaveLength(0);
        expect(ledger.pending).toHaveLength(1);
    });
});

describe('compression-ledger · maxBlocks degradation', () => {
    it('degrades the oldest active blocks once the cap is exceeded', () => {
        const ledger = createEmptyLedger({ maxBlocks: 3 });
        for (let i = 1; i <= 5; i += 1) {
            appendBlock(ledger, {
                blockId: `b000${i}`,
                summary: 's',
                refs: { start: `m0000${i}x`.replace('x', ''), end: `m0000${i}y`.replace('y', '') },
                messageCount: 1,
                tokensBefore: 1,
                tokensAfter: 1,
                turnCount: 1,
                createdAt: 0,
            });
        }
        expect(ledger.blocks).toHaveLength(5);
        const degraded = degradeOldestBlocks(ledger);
        expect(degraded.map((b) => b.blockId)).toEqual(['b0001', 'b0002']);
        expect(getActiveBlocks(ledger).map((b) => b.blockId)).toEqual(['b0003', 'b0004', 'b0005']);
    });

    it('does nothing while under the cap, and honours DEFAULT_MAX_BLOCKS', () => {
        const ledger = createEmptyLedger();
        expect(DEFAULT_MAX_BLOCKS).toBe(200);
        expect(degradeOldestBlocks(ledger)).toEqual([]);
    });
});

describe('compression-ledger · persistence', () => {
    it('clones deeply so a checkpoint snapshot cannot alias live storage', () => {
        const ledger = createEmptyLedger();
        appendBlock(ledger, {
            blockId: 'b0001',
            summary: 's',
            refs: { start: 'm00001', end: 'm00002' },
            messageCount: 2,
            tokensBefore: 10,
            tokensAfter: 5,
            turnCount: 1,
            createdAt: 0,
        });
        const copy = cloneLedger(ledger);
        copy.blocks[0].summary = 'mutated';
        copy.blocks[0].refs.start = 'm99999';
        copy.refToIndex.m00001 = 42;
        expect(ledger.blocks[0].summary).toBe('s');
        expect(ledger.blocks[0].refs.start).toBe('m00001');
        expect(ledger.refToIndex.m00001).toBeUndefined();
    });

    it('normalizes garbage into an empty ledger instead of throwing', () => {
        expect(normalizeLedger(null)).toMatchObject({ blocks: [], pending: [], nextRef: 1 });
        expect(normalizeLedger('nope')).toMatchObject({ blocks: [] });
        expect(normalizeLedger({ refToIndex: { bad: 3, m00001: -1, m00002: 1 } }).refToIndex).toEqual({ m00002: 1 });
    });

    it('rebuilds counters from persisted rows (legacy/hand-edited saves)', () => {
        const ledger = normalizeLedger({
            refToIndex: { m00007: 6 },
            nextRef: 1,
            nextBlockIndex: 1,
            blocks: [
                { blockId: 'b0012', summary: 'x', refs: { start: 'm00001', end: 'm00006' }, state: 'active' },
                'garbage',
            ],
            pending: [{ block: { blockId: 'b0013', refs: { start: 'm00007', end: 'm00009' } }, runId: 'r', planGeneration: 4 }],
        });
        expect(ledger.nextRef).toBe(8);
        // Only COMMITTED rows advance the allocator (a dangling pending id must not burn it).
        expect(ledger.nextBlockIndex).toBe(13);
        expect(ledger.blocks[0].messageCount).toBe(0);
        expect(ledger.blocks[0].archivePath).toBe('');
        expect(ledger.pending).toHaveLength(1);
        expect(ledger.pending[0].planGeneration).toBe(4);
    });
});

describe('compression-ledger · settings & nudge', () => {
    it('resolves defaults and clamps hostile values', () => {
        expect(resolveLedgerSettings()).toEqual({
            keepRecentTurns: DEFAULT_AGENTIC_KEEP_RECENT_TURNS,
            nudgeStepTokens: 50_000,
            maxBlocks: 200,
        });
        expect(resolveLedgerSettings({ keepRecentTurns: -3, nudgeStepTokens: 0, maxBlocks: 0 })).toEqual({
            keepRecentTurns: 0,
            nudgeStepTokens: 1,
            maxBlocks: 1,
        });
    });

    it('nudges only after the configured token growth step', () => {
        const ledger = createEmptyLedger({ lastNudgeTokens: 10_000 });
        expect(shouldNudge(ledger, 59_999, 50_000)).toBe(false);
        expect(shouldNudge(ledger, 60_000, 50_000)).toBe(true);
        expect(shouldNudge(ledger, 60_000, 0)).toBe(true);
    });
});
