import { describe, expect, it } from 'vitest';
import {
    AgenticCompactor,
    TrajectoryStore,
    getActiveBlocks,
} from '@/core/context';
import type { CanonicalMessage } from '@/core/types';

const AGENT = 'main';

function turn(n: number): CanonicalMessage[] {
    return [
        { role: 'user', content: `第${n}轮提问：关于编号 ${n} 的细节。` },
        { role: 'assistant', content: `第${n}轮回答：编号 ${n} 的记录已写入。` },
    ];
}

function buildStore(turns: number): TrajectoryStore {
    const store = new TrajectoryStore();
    for (let i = 1; i <= turns; i += 1) {
        store.appendTurn(turn(i), AGENT);
    }
    return store;
}

/**
 * Fold the current oldest two turns. `m00001–m00002` only addresses the head of the thread, so the
 * range is re-derived from the plan after every fold instead of being hard-coded.
 */
async function foldHead(compactor: AgenticCompactor, summary: string, content?: string) {
    const plan = compactor.buildPlan();
    // `units` also lists already-folded turns (they are `forbidden`), so pick the first SAFE one.
    const first = plan.units.find((unit) => unit.source === 'layer1_turn' && unit.risk === 'safe');
    if (!first) {
        throw new Error(`no foldable turn: ${plan.units.map((u) => `${u.refs.start}:${u.risk}`).join(',')}`);
    }
    const foldContent = content
        ?? `${first.refs.start}–${first.refs.end} ${summary}`;
    compactor.stageFold({ content: foldContent });
    return compactor.commitPending();
}

describe('AgenticCompactor · distill', () => {
    it('merges the oldest blocks into one and marks the merge', async () => {
        const store = buildStore(16);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });

        await foldHead(compactor, '第一块摘要，讲了山谷。');
        await foldHead(compactor, '第二块摘要，讲了守卫。');
        await foldHead(compactor, '第三块摘要，讲了集市。');
        const before = getActiveBlocks(compactor.getLedger());
        expect(before).toHaveLength(3);

        const distilled = compactor.distill({ maxBlocks: 0 });
        expect(distilled).not.toBeNull();

        const after = getActiveBlocks(compactor.getLedger());
        // Two merge into one distilled block; the newest block is preserved.
        expect(after).toHaveLength(1);
        expect(after[0].blockId).toBe(distilled!.blockId);
        expect(after[0].summary).toContain('蒸馏');
        // Both source summaries survive inside the merged one — distillation loses resolution, not facts.
        expect(after[0].summary).toContain('山谷');
        expect(after[0].summary).toContain('守卫');
        expect(after[0].messageCount).toBe(
            before[0].messageCount + before[1].messageCount + before[2].messageCount,
        );
    });

    it('refuses to dissolve the newest block', async () => {
        const store = buildStore(16);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        await foldHead(compactor, '唯一一块摘要。');
        expect(compactor.distill({ maxBlocks: 0 })).toBeNull();
        expect(getActiveBlocks(compactor.getLedger())).toHaveLength(1);
    });

    it('is a no-op when the ledger is under the limit', async () => {
        const store = buildStore(16);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        await foldHead(compactor, '摘要甲。');
        await foldHead(compactor, '摘要乙。');
        expect(compactor.distill({ maxBlocks: 200 })).toBeNull();
    });

    it('keeps distilled block ids monotonically increasing', async () => {
        const store = buildStore(16);
        const compactor = new AgenticCompactor({ store, agentId: AGENT });
        await foldHead(compactor, '摘要甲。');
        await foldHead(compactor, '摘要乙。');
        await foldHead(compactor, '摘要丙。');
        const distilled = compactor.distill({ maxBlocks: 0 });
        // b0001/b0002 are the sources; b0003 survives; the merge is numbered next.
        expect(distilled!.blockId).toBe('b0004');
    });

    it('runs automatically inside commitPending when maxBlocks is exceeded', async () => {
        const store = buildStore(16);
        const compactor = new AgenticCompactor({ store, agentId: AGENT, maxBlocks: 2 });
        await foldHead(compactor, '摘要甲。');
        await foldHead(compactor, '摘要乙。');
        await foldHead(compactor, '摘要丙。');

        // 3 blocks with maxBlocks 2 -> the oldest one folds into the second, leaving 2 active.
        expect(getActiveBlocks(compactor.getLedger()).length).toBe(2);
        const headers = store.getMessages(AGENT).filter(
            (message) => message.role === 'system' && String(message.content).startsWith('<context-block'),
        );
        expect(headers).toHaveLength(2);
        expect(store.getCompactionHeaderCount(AGENT)).toBe(2);
    });

    it('does not distill in macro placement (the preset renders the set)', async () => {
        const store = buildStore(16);
        const compactor = new AgenticCompactor({
            store,
            agentId: AGENT,
            maxBlocks: 2,
            blockPlacement: 'macro',
        });
        await foldHead(compactor, '摘要甲。');
        await foldHead(compactor, '摘要乙。');
        await foldHead(compactor, '摘要丙。');
        // The preset owns the block list, so distillation must not start folding them behind its back.
        expect(getActiveBlocks(compactor.getLedger()).length).toBe(3);
        expect(store.getCompactionHeaderCount(AGENT)).toBe(0);
    });
});
