import { describe, expect, it } from 'vitest';
import {
    AgenticCompactor,
    TrajectoryStore,
    getActiveBlocks,
    isContextBlockMessage,
    parseContextBlockMessage,
} from '@/core/context';
import type { CanonicalMessage } from '@/core/types';
import { MemoryHostBridge } from '../../mocks';

const AGENT = 'main';

function turn(userText: string, assistantText: string): CanonicalMessage[] {
    return [
        { role: 'user', content: userText },
        { role: 'assistant', content: assistantText },
    ];
}

function buildStore(turnTexts: ReadonlyArray<readonly [string, string]>): TrajectoryStore {
    const store = new TrajectoryStore();
    for (const [user, assistant] of turnTexts) {
        store.appendTurn(turn(user, assistant), AGENT);
    }
    return store;
}

function makeVfs() {
    const bridge = new MemoryHostBridge();
    const written: Record<string, string> = {};
    return {
        bridge,
        written,
        vfs: {
            async writeHistoryInternal(path: string, content: string): Promise<void> {
                written[path] = content;
                await bridge.hashText(content);
            },
        },
    };
}

function snapshot(messages: readonly CanonicalMessage[]): string {
    return JSON.stringify(messages);
}

describe('AgenticCompactor · stageFold never touches Layer 1', () => {
    it('registers the intent, leaves messages byte-identical, and returns a pending block', () => {
        const store = buildStore([
            ['第一轮：抵达山谷。', '雾很重。'],
            ['第二轮：与守卫交涉。', '守卫要求通行证。'],
            ['第三轮：交出信件。', '守卫放行。'],
            ['第四轮：进入集市。', '集市喧闹。'],
        ]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        const before = snapshot(store.getMessages(AGENT));
        const beforeCount = store.getMessageCount(AGENT);

        const result = compactor.stageFold({ content: 'm00001–m00002 开局\n抵达山谷，雾很重。' });

        expect(result.kind).toBe('ok');
        expect(result.staged).toHaveLength(1);
        expect(result.staged[0].block).toMatchObject({
            blockId: 'b0001',
            refs: { start: 'm00001', end: 'm00002' },
            messageCount: 2,
            turnCount: 1,
            state: 'active',
            archivePath: '/history/blocks/b0001.md',
        });
        // THE key invariant: this generation chain's prefix did not change.
        expect(snapshot(store.getMessages(AGENT))).toBe(before);
        expect(store.getMessageCount(AGENT)).toBe(beforeCount);
        expect(store.getCompressionLedger(AGENT).pending).toHaveLength(1);
        expect(getActiveBlocks(store.getCompressionLedger(AGENT))).toHaveLength(0);
    });

    it('bumps the plan generation so stale unit ids are detectable', () => {
        const store = buildStore([
            ['a', 'b'],
            ['c', 'd'],
            ['e', 'f'],
            ['g', 'h'],
        ]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        expect(compactor.getLedger().planGeneration).toBe(1);
        compactor.stageFold({ content: 'm00001–m00002 x\n摘要' });
        expect(compactor.getLedger().planGeneration).toBe(2);
    });

    it('rejects a stale planGeneration instead of folding the wrong range', () => {
        const store = buildStore([
            ['a', 'b'],
            ['c', 'd'],
            ['e', 'f'],
            ['g', 'h'],
        ]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        const result = compactor.stageFold({ content: 'm00001–m00002 x\n摘要', planGeneration: 99 });
        expect(result.kind).toBe('stale-plan');
        expect(result.staged).toHaveLength(0);
        expect(result.notes.join()).toContain('stale');
    });

    it('merges a second overlapping stage into the first pending intent', () => {
        const store = buildStore([
            ['a', 'b'],
            ['c', 'd'],
            ['e', 'f'],
            ['g', 'h'],
        ]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        compactor.stageFold({ content: 'm00001–m00002 x\n第一段' });
        const second = compactor.stageFold({ content: 'm00003–m00004 y\n第二段' });

        expect(second.staged).toHaveLength(1);
        expect(second.staged[0].merged).toBe(true);
        expect(second.staged[0].block.refs).toEqual({ start: 'm00001', end: 'm00004' });
        expect(second.staged[0].block.messageCount).toBe(4);
        expect(compactor.getLedger().pending).toHaveLength(1);
    });

    it('refuses to fold the protected recent turns', () => {
        const store = buildStore([
            ['a', 'b'],
            ['c', 'd'],
            ['最近一轮。', '保护中。'],
        ]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        const result = compactor.stageFold({ content: 'm00005–m00006 最近\n摘要' });
        expect(result.staged).toHaveLength(0);
        expect(result.rejected[0].reason).toContain('最近 2 轮保护区');
    });

    it('widens a range to the full turn instead of splitting it', () => {
        const store = buildStore([
            ['第一轮。', '回应一。'],
            ['第二轮。', '回应二。'],
            ['第三轮。', '回应三。'],
            ['第四轮。', '回应四。'],
        ]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        // m00001 is a user message; the range m00001–m00001 must NOT split the turn.
        const result = compactor.stageFold({ content: 'm00001–m00001 半个回合\n摘要' });
        expect(result.kind).toBe('ok');
        expect(result.staged[0].block.refs).toEqual({ start: 'm00001', end: 'm00002' });
        expect(result.staged[0].block.messageCount).toBe(2);
        expect(result.notes.join()).toContain('完整 turn');
    });

    it('reports unknown refs and malformed payloads with actionable diagnostics', () => {
        const store = buildStore([['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h']]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });

        const unknown = compactor.stageFold({ content: 'm00100–m00199 x\n摘要' });
        expect(unknown.staged).toHaveLength(0);
        expect(unknown.rejected[0].reason).toContain('不在当前可见范围内');

        expect(compactor.stageFold({}).kind).toBe('empty-input');
        expect(compactor.stageFold({ content: '没有区间头' }).kind).toBe('no-valid-ranges');
        expect(compactor.stageFold({ content: '{oops' }).kind).toBe('malformed-json');
    });

    it('never reports more foldable tokens than the plan allows', () => {
        const store = buildStore([['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h']]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        const plan = compactor.buildPlan();
        const foldable = plan.units.filter((unit) => unit.risk !== 'forbidden');
        expect(foldable.every((unit) => unit.tokensAfterFold <= unit.tokens)).toBe(true);
        expect(plan.protectedRefs.length).toBeGreaterThan(0);
    });
});

describe('AgenticCompactor · commitPending', () => {
    it('folds on commit, writes the archive, and leaves a single header + intact tail', async () => {
        const store = buildStore([
            ['第一轮：抵达山谷。', '雾很重。'],
            ['第二轮：与守卫交涉。', '守卫要求通行证。'],
            ['第三轮：交出信件。', '守卫放行。'],
            ['第四轮：进入集市。', '集市喧闹。'],
        ]);
        const { vfs, written } = makeVfs();
        const compactor = new AgenticCompactor({ store, agentId: AGENT, vfs });

        compactor.stageFold({ content: 'm00001–m00002 开局\n抵达山谷，雾很重。' });
        const result = await compactor.commitPending();

        expect(result.committed).toHaveLength(1);
        expect(result.applyCompaction).toBe(true);
        expect(result.skipped).toHaveLength(0);

        const messages = store.getMessages(AGENT);
        expect(isContextBlockMessage(messages[0])).toBe(true);
        expect(parseContextBlockMessage(messages[0])).toMatchObject({
            blockId: 'b0001',
            refs: { start: 'm00001', end: 'm00002' },
        });
        // Tail untouched, byte-identical, in order. The block header REPLACES the mirrored
        // server-side history the UI appended for the first turn, so that mirror stays out of Layer 1
        // while the honest user/assistant pair the fold removed is gone.
        expect(messages.slice(1)).toEqual([
            { role: 'user', content: '第二轮：与守卫交涉。' },
            { role: 'assistant', content: '守卫要求通行证。' },
            { role: 'user', content: '第三轮：交出信件。' },
            { role: 'assistant', content: '守卫放行。' },
            { role: 'user', content: '第四轮：进入集市。' },
            { role: 'assistant', content: '集市喧闹。' },
        ]);
        expect(store.getCompactionHeaderCount(AGENT)).toBe(1);

        expect(written['/history/blocks/b0001.md']).toContain('# Context Block b0001');
        expect(written['/history/blocks/b0001.md']).toContain('抵达山谷，雾很重。');
        expect(getActiveBlocks(store.getCompressionLedger(AGENT))).toHaveLength(1);
        expect(store.getCompressionLedger(AGENT).pending).toHaveLength(0);
    });

    it('is a no-op when nothing was staged', async () => {
        const store = buildStore([['a', 'b'], ['c', 'd']]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        const result = await compactor.commitPending();
        expect(result.committed).toEqual([]);
        expect(result.applyCompaction).toBe(false);
        expect(store.getMessageCount(AGENT)).toBe(4);
    });

    it('commits only intents staged by the committing chain', async () => {
        const store = buildStore([['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h']]);
        const other = new AgenticCompactor({ store, agentId: AGENT, runId: 'run-a' });
        other.stageFold({ content: 'm00001–m00002 x\n摘要A' });

        const mine = new AgenticCompactor({ store, agentId: AGENT, runId: 'run-b' });
        const skipped = await mine.commitPending({ runId: 'run-b' });
        expect(skipped.committed).toEqual([]);
        expect(store.getCompressionLedger(AGENT).pending).toHaveLength(1);
    });

    it('skips intents whose refs no longer exist (branch pruned) instead of corrupting Layer 1', async () => {
        const store = buildStore([['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h']]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        compactor.stageFold({ content: 'm00001–m00002 x\n摘要' });

        // Simulate a rollback that leaves only two messages behind.
        const ledger = store.getCompressionLedger(AGENT);
        ledger.pending[0].block.refs = { start: 'm00007', end: 'm00008' };
        store.replaceCompressionLedger(ledger, AGENT);
        store.applyCompaction({
            compactedMessages: [{ role: 'user', content: '只剩一条' }],
            archivedUpToChunk: 0,
            compactionHeaderCount: 0,
        }, AGENT);

        const result = await compactor.commitPending();
        expect(result.committed).toEqual([]);
        expect(result.skipped[0].reason).toContain('已不在 Layer 1');
        expect(store.getMessageCount(AGENT)).toBe(1);
    });

    it('keeps two committed blocks in ascending header order and does not nest headers', async () => {
        const store = buildStore([
            ['第一轮。', '一。'],
            ['第二轮。', '二。'],
            ['第三轮。', '三。'],
            ['第四轮。', '四。'],
            ['第五轮。', '五。'],
            ['第六轮。', '六。'],
        ]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        compactor.stageFold({ content: 'm00001–m00002 一\n第一段' });
        const first = await compactor.commitPending();
        expect(first.committed.map((block) => block.blockId)).toEqual(['b0001']);

        const staged = compactor.stageFold({ content: 'm00003–m00004 二\n第二段' });
        expect(staged.kind).toBe('ok');
        expect(staged.rejected).toEqual([]);
        const second = await compactor.commitPending();

        expect(second.committed.map((block) => block.blockId)).toEqual(['b0002']);
        const headers = store.getMessages(AGENT).filter((message) => isContextBlockMessage(message));
        expect(headers).toHaveLength(2);
        expect(parseContextBlockMessage(headers[0])?.blockId).toBe('b0001');
        expect(parseContextBlockMessage(headers[1])?.blockId).toBe('b0002');
        expect(store.getCompactionHeaderCount(AGENT)).toBe(2);
    });

    it('does not re-commit a block already present in Layer 1 (idempotent re-entry)', async () => {
        const store = buildStore([['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h']]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        compactor.stageFold({ content: 'm00001–m00002 x\n摘要' });
        await compactor.commitPending();
        const messagesAfterFirst = snapshot(store.getMessages(AGENT));

        const again = await compactor.commitPending();
        expect(again.committed).toEqual([]);
        expect(snapshot(store.getMessages(AGENT))).toBe(messagesAfterFirst);
    });
});

describe('AgenticCompactor · recall', () => {
    async function seedCommittedBlock() {
        const store = buildStore([
            ['第一轮：抵达山谷。', '雾很重。'],
            ['第二轮：与守卫交涉。', '守卫要求通行证。'],
            ['第三轮：交出信件。', '守卫放行。'],
            ['第四轮：进入集市。', '集市喧闹。'],
        ]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        compactor.stageFold({ content: 'm00001–m00002 开局\n抵达山谷，雾很重。' });
        await compactor.commitPending();
        return { store, compactor };
    }

    it('peek returns the whole summary and truncates only past maxChars', async () => {
        const { store, compactor } = await seedCommittedBlock();
        const before = snapshot(store.getMessages(AGENT));
        const result = compactor.recall({ blockId: 'b0001', mode: 'peek', maxChars: 10_000 });
        expect(result.note).toContain('抵达山谷');
        expect(result.truncated).toBe(false);
        expect(snapshot(store.getMessages(AGENT))).toBe(before);
    });

    it('peek returns the summary without touching the trajectory', async () => {
        const { store, compactor } = await seedCommittedBlock();
        const before = snapshot(store.getMessages(AGENT));
        const result = compactor.recall({ blockId: 'b0001', mode: 'peek', maxChars: 200 });
        expect(result.note).toContain('摘要');
        expect(result.truncated).toBe(false);
        expect(snapshot(store.getMessages(AGENT))).toBe(before);
    });

    it('peek marks truncation once the summary exceeds the (200-char floored) window', async () => {
        const store = buildStore([
            ['第一轮。', '一。'],
            ['第二轮。', '二。'],
            ['第三轮。', '三。'],
            ['第四轮。', '四。'],
        ]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        compactor.stageFold({ content: `m00001–m00002 长摘要\n${'很长的摘要内容。'.repeat(60)}` });
        await compactor.commitPending();
        const result = compactor.recall({ blockId: 'b0001', mode: 'peek', maxChars: 10 });
        expect(result.truncated).toBe(true);
        expect(result.note).toContain('取回原文');
    });

    it('tail appends a recall envelope and keeps the block active', async () => {
        const { store, compactor } = await seedCommittedBlock();
        const result = compactor.recall({ blockId: 'b0001', mode: 'tail' });
        const messages = store.getMessages(AGENT);
        expect(messages[messages.length - 1].role).toBe('user');
        expect(messages[messages.length - 1].content).toContain('<context-block-recall id="b0001">');
        expect(result.messages).toHaveLength(1);
        expect(getActiveBlocks(compactor.getLedger()).map((b) => b.blockId)).toEqual(['b0001']);
    });

    it('inline drops the header and marks the block expanded', async () => {
        const { store, compactor } = await seedCommittedBlock();
        const result = compactor.recall({ blockId: 'b0001', mode: 'inline' });
        expect(result.note).toContain('expanded');
        expect(store.getMessages(AGENT).some((message) => isContextBlockMessage(message))).toBe(false);
        expect(store.getCompactionHeaderCount(AGENT)).toBe(0);
        expect(getActiveBlocks(compactor.getLedger())).toHaveLength(0);
        expect(compactor.getLedger().blocks[0].state).toBe('expanded');
    });

    it('inline on a block with no header is a reported no-op, not a crash', async () => {
        const store = buildStore([['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h']]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        compactor.stageFold({ content: 'm00001–m00002 x\n摘要' });
        // pending, never committed -> no header exists yet
        const ledger = compactor.getLedger();
        const result = compactor.recall({ blockId: 'b0001', mode: 'inline' });
        expect(result.messages).toEqual([]);
        expect(ledger.pending).toHaveLength(1);
    });

    it('throws a clear error for an unknown block id', async () => {
        const { compactor } = await seedCommittedBlock();
        expect(() => compactor.recall({ blockId: 'b9999', mode: 'peek' })).toThrow(/b9999/);
    });
});

describe('AgenticCompactor · ledger + checkpoint integration', () => {
    it('rolls the ledger back with the branch checkpoint', async () => {
        const store = buildStore([['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h']]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        store.recordCheckpoint({ messageId: 1, swipeId: 0 }, AGENT);
        compactor.stageFold({ content: 'm00001–m00002 x\n摘要' });
        expect(store.getCompressionLedger(AGENT).pending).toHaveLength(1);

        store.restoreBranch({ messageId: 1, swipeId: 0 }, AGENT);
        expect(store.getCompressionLedger(AGENT).pending).toHaveLength(0);
        expect(store.getCompressionLedger(AGENT).planGeneration).toBe(1);
    });

    it('round-trips the ledger through serialize/deserialize', async () => {
        const store = buildStore([['a', 'b'], ['c', 'd'], ['e', 'f'], ['g', 'h']]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        compactor.stageFold({ content: 'm00001–m00002 x\n摘要' });
        await compactor.commitPending();

        const serialized = store.serialize();
        const restored = new TrajectoryStore(serialized);
        const ledger = restored.getCompressionLedger(AGENT);
        expect(ledger.blocks).toHaveLength(1);
        expect(ledger.blocks[0].blockId).toBe('b0001');
        expect(ledger.nextBlockIndex).toBe(2);
        expect(ledger.nextRef).toBe(9);
        expect(restored.getMessages(AGENT).length).toBe(store.getMessages(AGENT).length);
    });

    it('keeps non-agentic saves byte-identical (no ledger row is persisted)', () => {
        const store = buildStore([['a', 'b'], ['c', 'd']]);
        const serialized = store.serialize();
        expect(serialized.threads[AGENT].ledger).toBeUndefined();
    });
});

describe('AgenticCompactor · ref stability across folds', () => {
    it('keeps advancing refs instead of reusing a folded range', async () => {
        const store = buildStore([
            ['第一轮：抵达山谷。', '雾很重。'],
            ['第二轮：与守卫交涉。', '守卫要求通行证。'],
            ['第三轮：交出信件。', '守卫放行。'],
            ['第四轮：进入集市。', '集市喧闹。'],
            ['第五轮：离开集市。', '天色已晚。'],
            ['第六轮：扎营休息。', '火光很暖。'],
        ]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });

        compactor.stageFold({ content: 'm00001–m00002 开局\n抵达山谷，雾很重。' });
        await compactor.commitPending();

        // The next plan must not offer the folded range again: thread numbers keep counting up.
        const plan = compactor.buildPlan();
        const foldable = plan.units.filter((unit) => unit.source === 'layer1_turn' && unit.risk === 'safe');
        expect(foldable.length).toBeGreaterThan(0);
        expect(foldable.every((unit) => unit.refs.start !== 'm00001')).toBe(true);

        const next = foldable[0];
        compactor.stageFold({ content: `${next.refs.start}–${next.refs.end} 第二段` });
        const result = await compactor.commitPending();
        expect(result.committed).toHaveLength(1);
        expect(result.committed[0].refs.start).not.toBe('m00001');
        expect(getActiveBlocks(store.getCompressionLedger(AGENT))).toHaveLength(2);
    });

    it('does not mint a ref for a block header slot', async () => {
        const store = buildStore([
            ['第一轮：抵达山谷。', '雾很重。'],
            ['第二轮：与守卫交涉。', '守卫要求通行证。'],
            ['第三轮：交出信件。', '守卫放行。'],
            ['第四轮：进入集市。', '集市喧闹。'],
        ]);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        compactor.stageFold({ content: 'm00001–m00002 开局' });
        await compactor.commitPending();

        const ledger = store.getCompressionLedger(AGENT);
        // Header slots are records, so the table must not claim a slot for the block's own ref.
        expect(ledger.refToIndex.m00001).toBeUndefined();
    });
});
