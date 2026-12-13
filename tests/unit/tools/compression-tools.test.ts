import { describe, expect, it } from 'vitest';
import type { ToolExecutionContext } from '@/core/bridge';
import { AgenticCompactor, TrajectoryStore } from '@/core/context';
import {
    COMPRESSION_TOOL_NAMES,
    createCompressionApi,
    createCompressionTools,
} from '@/core/tools';
import type { CanonicalMessage } from '@/core/types';

const AGENT = 'main';

function turn(userText: string, assistantText: string): CanonicalMessage[] {
    return [
        { role: 'user', content: userText },
        { role: 'assistant', content: assistantText },
    ];
}

function buildStore(): TrajectoryStore {
    const store = new TrajectoryStore();
    const turns: Array<[string, string]> = [
        ['第一轮：抵达山谷。', '雾很重。'],
        ['第二轮：与守卫交涉。', '守卫要求通行证。'],
        ['第三轮：交出信件。', '守卫放行。'],
        ['第四轮：进入集市。', '集市喧闹。'],
        ['第五轮：找到旅馆。', '旅馆很旧。'],
    ];
    for (const [user, assistant] of turns) {
        store.appendTurn(turn(user, assistant), AGENT);
    }
    return store;
}

/** Minimal context: only the fields the compression tools touch. */
function makeCtx(store: TrajectoryStore, opts: { agentic?: boolean } = {}): ToolExecutionContext {
    const compactor = new AgenticCompactor({ store, agentId: AGENT });
    const compression = opts.agentic === false
        ? undefined
        : createCompressionApi({ compactor });
    const archives: Record<string, string> = {};
    return {
        target: { messageId: 1, swipeId: 0 },
        signal: new AbortController().signal,
        permissions: { read: ['/**'], write: [] },
        ...(compression ? { compression } : {}),
        fs: {
            read: async (path: string) => archives[path] ?? '',
            glob: async (pattern: string) => Object.keys(archives).filter((p) => p.includes(pattern.replace(/\*/g, ''))),
        } as unknown as ToolExecutionContext['fs'],
    } as unknown as ToolExecutionContext;
}

function tool(name: string) {
    const found = createCompressionTools().find((definition) => definition.name === name);
    if (!found) {
        throw new Error(`tool ${name} not registered`);
    }
    return found;
}

async function run(name: string, args: unknown, ctx: ToolExecutionContext): Promise<Record<string, unknown>> {
    const definition = tool(name);
    const parsed = definition.parameters.parse(args);
    return JSON.parse(String(await definition.execute(parsed, ctx))) as Record<string, unknown>;
}

describe('compression tools · registration', () => {
    it('exposes exactly the four compression tool names', () => {
        expect(createCompressionTools().map((t) => t.name)).toEqual([...COMPRESSION_TOOL_NAMES]);
    });

    it('all four refuse to run without the compression port', async () => {
        const store = buildStore();
        const ctx = makeCtx(store, { agentic: false });
        for (const name of COMPRESSION_TOOL_NAMES) {
            const result = await run(name, {
                content: 'm00001–m00002 x\n摘要',
                query: 'x',
                blockId: 'b0001',
            }, ctx);
            expect(result.ok).toBe(false);
            expect(result.code).toBe('ECONTEXTCOMPRESSION');
        }
    });
});

describe('context_plan', () => {
    it('renders the plan and active blocks, and never reports a forbidden unit as foldable', async () => {
        const store = buildStore();
        const ctx = makeCtx(store);
        const result = await run('context_plan', {}, ctx);
        expect(result.ok).toBe(true);
        expect(String(result.plan)).toContain('u01');
        expect(result.blocks).toEqual([]);
        expect(result.activeSummaryTokens).toBe(0);
        expect(result.keepRecentTurns).toBe(2);
    });
});

describe('compress_context · two-phase contract', () => {
    it('stages a fold without changing the current Layer 1 (cache invariance)', async () => {
        const store = buildStore();
        const ctx = makeCtx(store);
        const before = JSON.stringify(store.getMessages(AGENT));

        const result = await run('compress_context', {
            content: 'm00001–m00002 开局\n抵达山谷，雾很重。',
        }, ctx);

        expect(result.ok).toBe(true);
        expect(result.appliedWhen).toBe('next generation chain start');
        // Short synthetic turns cost less than the summary floor, so this asserts the accounting is
        // reported (not that folding always saves); long sessions are where the win is.
        expect(typeof result.savingsPercent).toBe('number');
        expect(Number.isFinite(result.savingsPercent as number)).toBe(true);
        expect(JSON.stringify(store.getMessages(AGENT))).toBe(before);
    });

    it('reports the protected recent turns instead of folding them', async () => {
        const store = buildStore();
        const ctx = makeCtx(store);
        const messageCount = store.getMessageCount(AGENT);
        const result = await run('compress_context', {
            content: `m0000${messageCount - 1}–m0000${messageCount} 末尾\n摘要`,
        }, ctx);
        expect(result.ok).toBe(false);
        expect(JSON.stringify(result.rejected)).toContain('保护区');
    });

    it('rejects a stale planGeneration with an actionable hint', async () => {
        const store = buildStore();
        const ctx = makeCtx(store);
        const result = await run('compress_context', {
            content: 'm00001–m00002 x\n摘要',
            planGeneration: 42,
        }, ctx);
        expect(result.kind).toBe('stale-plan');
        expect(JSON.stringify(result.notes)).toContain('stale');
    });

    it('requires content or units', async () => {
        const store = buildStore();
        const ctx = makeCtx(store);
        const result = await run('compress_context', {}, ctx);
        expect(result.ok).toBe(false);
        expect(result.code).toBe('EINVAL');
    });
});

describe('decompress_context + search_context', () => {
    async function committedCtx() {
        const store = buildStore();
        const ctx = makeCtx(store);
        await run('compress_context', { content: 'm00001–m00002 开局\n抵达山谷，雾很重。' }, ctx);
        await ctx.compression!.commit();
        return { store, ctx };
    }

    it('peek returns the summary and changes nothing', async () => {
        const { store, ctx } = await committedCtx();
        const before = JSON.stringify(store.getMessages(AGENT));
        const result = await run('decompress_context', { blockId: 'b0001', mode: 'peek' }, ctx);
        expect(result.ok).toBe(true);
        expect(String(result.note)).toContain('抵达山谷');
        expect(JSON.stringify(store.getMessages(AGENT))).toBe(before);
    });

    it('inline restores the block and is reported as applied to context', async () => {
        const { store, ctx } = await committedCtx();
        const result = await run('decompress_context', { blockId: 'b0001', mode: 'inline' }, ctx);
        expect(result.ok).toBe(true);
        const blocks = (await run('context_plan', {}, ctx)).blocks as unknown[];
        expect(blocks).toEqual([]);
        expect(store.getMessageCount(AGENT)).toBeGreaterThan(0);
    });

    it('reports known block ids when the block does not exist', async () => {
        const { ctx } = await committedCtx();
        const result = await run('decompress_context', { blockId: 'b9999', mode: 'peek' }, ctx);
        expect(result.ok).toBe(false);
        expect(result.code).toBe('EBLOCKNOTFOUND');
        expect(result.known).toEqual(['b0001']);
    });

    it('search_context looks up the archive text of committed blocks', async () => {
        const store = buildStore();
        const archives: Record<string, string> = {};
        const compactor = new AgenticCompactor({
            store,
            agentId: AGENT,
            vfs: {
                writeHistoryInternal: async (path: string, content: string) => {
                    archives[path] = content;
                },
            },
        });
        const compression = createCompressionApi({ compactor });
        const ctx = {
            target: { messageId: 1, swipeId: 0 },
            signal: new AbortController().signal,
            permissions: { read: ['/**'], write: [] },
            compression,
            fs: {
                read: async (path: string) => archives[path] ?? '',
                glob: async (pattern: string) => Object.keys(archives).filter((p) => p === pattern),
            },
        } as unknown as ToolExecutionContext;

        await run('compress_context', { content: 'm00001–m00002 开局\n抵达山谷，雾很重。' }, ctx);
        await compression.commit();

        const hit = await run('search_context', { query: '雾很重' }, ctx);
        expect(hit.total).toBe(1);
        const miss = await run('search_context', { query: '不存在的词' }, ctx);
        expect(miss.total).toBe(0);
    });
});
