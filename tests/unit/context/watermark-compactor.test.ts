import { describe, expect, it, vi } from 'vitest';
import {
    FOLDED_OUTPUT_PREFIX,
    TrajectoryStore,
    WatermarkCompactor,
    cleanMessageForChunkArchive,
    estimateRequestTokens,
    formatTurnsAsChunkMarkdown,
    groupLayer1Turns,
    stripTransientPromptTags,
} from '@/core/context';
import { TailRadar } from '@/core/lore';
import { RegexPipeline } from '@/core/regex';
import { createBuiltinToolRegistry, createToolExecutionContext } from '@/core/tools';
import type { CanonicalMessage, RawLoreEntry, RegexRule, TriggerRule } from '@/core/types';
import { VirtualFileSystem } from '@/core/vfs';
import { MemoryHostBridge } from '../../mocks';

function makeToolTurn(params: {
    userText: string;
    toolCallId: string;
    toolName: string;
    toolArgs: Record<string, unknown>;
    toolOutput: string;
    assistantReply: string;
    omitToolNameOnResult?: boolean;
}): CanonicalMessage[] {
    return [
        { role: 'user', content: params.userText },
        {
            role: 'assistant',
            content: '',
            toolCalls: [
                {
                    id: params.toolCallId,
                    name: params.toolName,
                    arguments: JSON.stringify(params.toolArgs),
                },
            ],
        },
        {
            role: 'tool',
            toolCallId: params.toolCallId,
            ...(params.omitToolNameOnResult ? {} : { toolName: params.toolName }),
            content: params.toolOutput,
        },
        { role: 'assistant', content: params.assistantReply },
    ];
}

describe('WatermarkCompactor', () => {
    it('does nothing when estimatedTokens <= watermark.high (hysteresis guard)', async () => {
        const bridge = new MemoryHostBridge();
        const vfs = new VirtualFileSystem({ bridge });
        const store = new TrajectoryStore();
        const compactor = new WatermarkCompactor({ vfs, bridge });

        store.appendTurn(
            [
                { role: 'user', content: '你好' },
                { role: 'assistant', content: '你好，调查员。' },
            ],
            'main',
        );
        const beforeTokens = compactor.estimateCurrentTokens(store);

        const result = await compactor.compact(store, {
            agentId: 'main',
            watermark: { high: beforeTokens + 100, low: Math.floor(beforeTokens / 2) },
        });

        expect(result.compacted).toBe(false);
        expect(result.archivedTurnCount).toBe(0);
        expect(result.foldedToolResultCount).toBe(0);
        expect(store.getMessageCount('main')).toBe(2);
        await expect(vfs.listDir('/history')).resolves.toEqual([]);
    });

    it('archives earliest complete turns without splitting tool_calls -> tool chains, folds stale >400-char read-only outputs, and evicts Read-Set paths', async () => {
        const bridge = new MemoryHostBridge();
        const vfs = new VirtualFileSystem({ bridge });
        const store = new TrajectoryStore();
        const compactor = new WatermarkCompactor({ vfs, bridge });

        const bigReadA = '银莲花结社早期情报正文。'.repeat(50); // > 400 chars
        const bigReadB = '灰港码头地热管网图纸细节。'.repeat(50); // > 400 chars
        const bigSearchC = '检索命中列表：\n'.repeat(60); // > 400 chars
        const bigWriteD = '成功写入状态档案：\n'.repeat(60); // > 400 chars, NOT read-only!
        const smallReadE = '短档案内容。'; // <= 400 chars
        const bigReadRecentF = '最近回合才读取的超大设定文档。'.repeat(50); // > 400 chars, inside keepRecentTurns=2

        // Turn 0 (will be archived)
        store.appendTurn(
            makeToolTurn({
                userText: '查一下银莲花结社',
                toolCallId: 'tc_0',
                toolName: 'read_file',
                toolArgs: { path: '/lorebooks/world/lotus-5.md' },
                toolOutput: bigReadA,
                assistantReply: '已查阅银莲花档案。',
            }),
            'main',
        );
        store.markRead('/lorebooks/world/lotus-5.md', await bridge.hashText(bigReadA), 'main');
        store.recordCheckpoint({ messageId: 1, swipeId: 0 }, 'main');

        // Turn 1 (retained, older than K=2 -> read_file >400 chars MUST be folded; omit toolName on tool msg to test fallback via toolCallId)
        store.appendTurn(
            makeToolTurn({
                userText: '检查灰港地热图',
                toolCallId: 'tc_1',
                toolName: 'read_file',
                toolArgs: { path: '/lorebooks/world/harbor-6.md' },
                toolOutput: bigReadB,
                assistantReply: '地热管道情况已知。',
                omitToolNameOnResult: true,
            }),
            'main',
        );
        store.markRead('/lorebooks/world/harbor-6.md', await bridge.hashText(bigReadB), 'main');
        store.recordCheckpoint({ messageId: 3, swipeId: 0 }, 'main');

        // Turn 2 (retained, older than K=2 -> search_files >400 chars folded, write_file >400 chars NOT folded, small read_file <=400 chars NOT folded)
        store.appendTurn(
            [
                { role: 'user', content: '检索记录并写入笔记' },
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [
                        { id: 'tc_2a', name: 'search_files', arguments: '{"query":"守夜人","pathPrefix":"/lorebooks"}' },
                        { id: 'tc_2b', name: 'write_file', arguments: '{"path":"/memory/note.md","content":"..."}' },
                        { id: 'tc_2c', name: 'read_file', arguments: '{"path":"/lorebooks/world/short-8.md"}' },
                    ],
                },
                { role: 'tool', toolCallId: 'tc_2a', toolName: 'search_files', content: bigSearchC },
                { role: 'tool', toolCallId: 'tc_2b', toolName: 'write_file', content: bigWriteD },
                { role: 'tool', toolCallId: 'tc_2c', toolName: 'read_file', content: smallReadE },
                { role: 'assistant', content: '笔记已整理。' },
            ],
            'main',
        );
        store.markRead('/lorebooks/world/short-8.md', await bridge.hashText(smallReadE), 'main');
        store.recordCheckpoint({ messageId: 5, swipeId: 0 }, 'main');

        // Turn 3 (recent #1 of K=2 -> stays unfolded)
        store.appendTurn(
            makeToolTurn({
                userText: '读取最新加密书信',
                toolCallId: 'tc_3',
                toolName: 'read_file',
                toolArgs: { path: '/lorebooks/world/recent-9.md' },
                toolOutput: bigReadRecentF,
                assistantReply: '书信内容已掌握。',
            }),
            'main',
        );
        store.markRead('/lorebooks/world/recent-9.md', await bridge.hashText(bigReadRecentF), 'main');
        store.recordCheckpoint({ messageId: 7, swipeId: 0 }, 'main');

        // Turn 4 (recent #2 of K=2 -> stays unfolded)
        store.appendTurn(
            [
                { role: 'user', content: '准备前往灯塔。' },
                { role: 'assistant', content: '我陪你同去。' },
            ],
            'main',
        );
        store.recordCheckpoint({ messageId: 9, swipeId: 0 }, 'main');

        const tokensBefore = compactor.estimateCurrentTokens(store);
        const summarizeSpy = vi.fn(async (chunkText: string) => `摘要：已调查银莲花档案 (${chunkText.length} chars)`);

        // Set watermark so archiving Turn 0 + folding Turns 1..2 reduces tokens <= low
        const result = await compactor.compact(store, {
            agentId: 'main',
            watermark: { high: tokensBefore - 1, low: tokensBefore - 500 },
            keepRecentTurns: 2,
            foldThresholdChars: 400,
            summarizeChunk: summarizeSpy,
        });

        expect(result.compacted).toBe(true);
        expect(result.mode).toBe('fallback');
        expect(result.archivedTurnCount).toBe(1);
        expect(result.archivedChunkPath).toBe('/history/chunk-001.md');
        expect(result.summaryPath).toBe('/history/summary.md');
        expect(result.foldedToolResultCount).toBe(2); // tc_1 (read_file >400) + tc_2a (search_files >400)
        expect(result.estimatedTokensAfter).toBeLessThanOrEqual(tokensBefore - 500);

        // Verify chunk written via HistoryMount contains ONLY clean Turn 0 chat messages (NO tool call/result payloads!)
        const chunkText = await vfs.readFile('/history/chunk-001.md');
        expect(chunkText).toContain('查一下银莲花结社');
        expect(chunkText).toContain('已查阅银莲花档案。');
        expect(chunkText).not.toContain('银莲花结社早期情报正文');
        expect(chunkText).not.toContain('ToolCall');
        expect(chunkText).not.toContain('Tool Result');
        expect(summarizeSpy).toHaveBeenCalledTimes(1);
        expect(await vfs.readFile('/history/summary.md')).toContain('摘要：已调查银莲花档案');

        // Verify retained messages & Action B placeholders
        const retained = store.getMessages('main');
        expect(retained[0].role).toBe('system');
        expect(retained[0].content).toContain('<history-summary');

        const { turns: retainedTurns } = groupLayer1Turns(retained, store.getCompactionHeaderCount('main'));
        expect(retainedTurns).toHaveLength(4); // Turns 1, 2, 3, 4

        // Turn 1 read_file folded with exact placeholder format & xxHash
        const foldedHarbor = retainedTurns[0].messages.find((m) => m.toolCallId === 'tc_1')!;
        expect(typeof foldedHarbor.content).toBe('string');
        expect(foldedHarbor.content).toMatch(
            /^\[已折叠只读输出: \/lorebooks\/world\/harbor-6\.md \(约 \d+ 字，内容哈希 [0-9a-f]{8}\)；如需重温请重新 read_file\]$/,
        );

        // Turn 2: search_files folded, write_file NOT folded, small read_file NOT folded
        const foldedSearch = retainedTurns[1].messages.find((m) => m.toolCallId === 'tc_2a')!;
        const keptWrite = retainedTurns[1].messages.find((m) => m.toolCallId === 'tc_2b')!;
        const keptSmallRead = retainedTurns[1].messages.find((m) => m.toolCallId === 'tc_2c')!;
        expect(String(foldedSearch.content).startsWith(FOLDED_OUTPUT_PREFIX)).toBe(true);
        expect(keptWrite.content).toBe(bigWriteD);
        expect(keptSmallRead.content).toBe(smallReadE);

        // Turn 3 (recent) stays unfolded
        const keptRecent = retainedTurns[2].messages.find((m) => m.toolCallId === 'tc_3')!;
        expect(keptRecent.content).toBe(bigReadRecentF);

        // Action C: Read-Set evicted lotus-5.md (archived) and harbor-6.md (folded),
        // while keeping short-8.md (unfolded) and recent-9.md (unfolded)!
        const postReadSet = store.getReadSet('main');
        expect(postReadSet.has('/lorebooks/world/lotus-5.md')).toBe(false);
        expect(postReadSet.has('/lorebooks/world/harbor-6.md')).toBe(false);
        expect(postReadSet.has('/lorebooks/world/short-8.md')).toBe(true);
        expect(postReadSet.has('/lorebooks/world/recent-9.md')).toBe(true);

        // TailRadar gently re-hints evicted path if referenced later!
        const radar = TailRadar.fromBridge(bridge);
        const lotusEntry: RawLoreEntry = {
            world: 'world',
            uid: 5,
            comment: 'lotus',
            content: bigReadA,
            keys: ['银莲花'],
            keysecondary: [],
            constant: false,
            selective: false,
            disable: false,
            position: 1,
            depth: 4,
            order: 100,
            role: 0,
        };
        const radarScan = await radar.scan([lotusEntry], {
            input: '再看看银莲花结社',
            readSet: postReadSet,
        });
        expect(radarScan.candidates).toHaveLength(1);
        expect(radarScan.candidates[0].status).toBe('unread');
    });

    it('never splits mid tool_calls -> tool chain even when watermark.low lies inside a multi-step tool turn', async () => {
        const bridge = new MemoryHostBridge();
        const vfs = new VirtualFileSystem({ bridge });
        const store = new TrajectoryStore();
        const compactor = new WatermarkCompactor({ vfs, bridge });

        // Turn 0 has two chained tool calls
        store.appendTurn(
            [
                { role: 'user', content: '多步查询' },
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [{ id: 'a1', name: 'list_dir', arguments: '{"path":"/lorebooks"}' }],
                },
                { role: 'tool', toolCallId: 'a1', toolName: 'list_dir', content: 'A'.repeat(600) },
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [{ id: 'a2', name: 'read_file', arguments: '{"path":"/lorebooks/a.md"}' }],
                },
                { role: 'tool', toolCallId: 'a2', toolName: 'read_file', content: 'B'.repeat(600) },
                { role: 'assistant', content: '多步查询完成。' },
            ],
            'main',
        );

        // Turn 1 also has chained tool calls
        store.appendTurn(
            makeToolTurn({
                userText: '第二轮继续',
                toolCallId: 'b1',
                toolName: 'grep_search',
                toolArgs: { query: '银莲花' },
                toolOutput: 'C'.repeat(600),
                assistantReply: '第二轮回复。',
            }),
            'main',
        );

        // Turn 2 final turn
        store.appendTurn(
            [
                { role: 'user', content: '第三轮' },
                { role: 'assistant', content: '第三轮完成。' },
            ],
            'main',
        );

        const total = compactor.estimateCurrentTokens(store);
        // Tight low target forcing archival of Turn 0 (and testing Turn 1 integrity)
        const targetLow = estimateRequestTokens(store.getMessages('main').slice(-4));

        const res = await compactor.compact(store, {
            agentId: 'main',
            watermark: { high: total - 1, low: targetLow },
            keepRecentTurns: 1,
        });

        expect(res.compacted).toBe(true);
        const remaining = store.getMessages('main').slice(store.getCompactionHeaderCount('main'));
        // Verify every assistant toolCall in remaining Layer 1 still has its matching tool result immediately following
        const seenCallIds = new Set<string>();
        const seenResultIds = new Set<string>();
        for (const msg of remaining) {
            if (msg.role === 'assistant' && msg.toolCalls) {
                for (const tc of msg.toolCalls) {
                    seenCallIds.add(tc.id);
                }
            } else if (msg.role === 'tool' && msg.toolCallId) {
                expect(seenCallIds.has(msg.toolCallId)).toBe(true);
                seenResultIds.add(msg.toolCallId);
            }
        }
        expect(seenResultIds).toEqual(seenCallIds);
    });

    it('uses Bridge Summary Mode (zero LLM calls) when card/preset has summary/outline triggers, and Fallback Mode otherwise', async () => {
        const bridge = new MemoryHostBridge();
        const vfs = new VirtualFileSystem({ bridge });
        await vfs.writeFile('/memory/summary.md', '用户自建前情摘要：抵达灰港。');
        await vfs.writeFile('/memory/outline.md', '第一幕：旧灯塔会面。');

        const store = new TrajectoryStore();
        const compactor = new WatermarkCompactor({ vfs, bridge });

        for (let i = 0; i < 4; i += 1) {
            store.appendTurn(
                [
                    { role: 'user', content: `轮次 ${i} 输入：${'剧情细节'.repeat(40)}` },
                    { role: 'assistant', content: `轮次 ${i} 回复：${'回应内容'.repeat(40)}` },
                ],
                'main',
            );
        }

        const summaryTrigger: TriggerRule = {
            id: 'auto_summary',
            label: '剧情摘要更新',
            source: 'preset',
            phase: 'after_turn',
            order: 1,
            barrier: 'self',
            agentProfileId: 'chronicler',
            kind: 'agent',
            condition: { type: 'always' },
            instructionTemplate: '更新 /memory/summary.md',
            targetPath: '/memory/summary.md',
            enabled: true,
        };

        const summarizeCallback = vi.fn(async () => 'SHOULD_NOT_BE_CALLED');
        const tokens = compactor.estimateCurrentTokens(store);

        const bridgeRes = await compactor.compact(store, {
            agentId: 'main',
            watermark: { high: tokens - 1, low: Math.floor(tokens * 0.5) },
            triggers: [summaryTrigger],
            summarizeChunk: summarizeCallback,
        });

        expect(bridgeRes.compacted).toBe(true);
        expect(bridgeRes.mode).toBe('bridge');
        expect(summarizeCallback).not.toHaveBeenCalled();
        expect(bridgeRes.archivedChunkPath).toBe('/history/chunk-001.md');
        expect(bridgeRes.referencedSummaryPaths).toContain('/memory/summary.md');
        expect(bridgeRes.referencedSummaryPaths).toContain('/memory/outline.md');

        const headerContent = store.getMessages('main')[0].content as string;
        expect(headerContent).toContain('<history-archive-index>');
        expect(headerContent).toContain('/history/chunk-001.md');
        expect(headerContent).toContain('/memory/summary.md');
        expect(headerContent).toContain('/memory/outline.md');

        // Fallback Mode on a fresh store without summary triggers
        const fallbackStore = new TrajectoryStore();
        for (let i = 0; i < 4; i += 1) {
            fallbackStore.appendTurn(
                [
                    { role: 'user', content: `Fallback 轮次 ${i}：${'内容'.repeat(50)}` },
                    { role: 'assistant', content: `Fallback 回复 ${i}：${'内容'.repeat(50)}` },
                ],
                'main',
            );
        }
        const fbTokens = compactor.estimateCurrentTokens(fallbackStore);
        const fbCallback = vi.fn(async (chunkText: string) => {
            expect(chunkText).toContain('Fallback 轮次 0');
            return '内置兜底前情提要：第0轮事件已完成。';
        });

        const fbRes = await compactor.compact(fallbackStore, {
            agentId: 'main',
            watermark: { high: fbTokens - 1, low: Math.floor(fbTokens * 0.5) },
            summarizeChunk: fbCallback,
        });

        expect(fbRes.compacted).toBe(true);
        expect(fbRes.mode).toBe('fallback');
        expect(fbCallback).toHaveBeenCalledTimes(1);
        expect(fbRes.summaryPath).toBe('/history/summary.md');
        expect(await vfs.readFile('/history/summary.md')).toBe('内置兜底前情提要：第0轮事件已完成。');
        expect(fallbackStore.getMessages('main')[0].content).toContain('<history-summary');
    });

    it('aborts cleanly without mutating VFS or TrajectoryStore when AbortSignal triggers', async () => {
        const bridge = new MemoryHostBridge();
        const vfs = new VirtualFileSystem({ bridge });
        const store = new TrajectoryStore();
        const compactor = new WatermarkCompactor({ vfs, bridge });

        store.appendTurn(
            [
                { role: 'user', content: 'A'.repeat(500) },
                { role: 'assistant', content: 'B'.repeat(500) },
            ],
            'main',
        );
        store.appendTurn(
            [
                { role: 'user', content: 'C'.repeat(500) },
                { role: 'assistant', content: 'D'.repeat(500) },
            ],
            'main',
        );

        const controller = new AbortController();
        const tokens = compactor.estimateCurrentTokens(store);

        await expect(
            compactor.compact(store, {
                agentId: 'main',
                watermark: { high: tokens - 1, low: 100 },
                signal: controller.signal,
                summarizeChunk: async (_chunk, sig) => {
                    expect(sig).toBe(controller.signal);
                    controller.abort();
                    return 'late summary';
                },
            }),
        ).rejects.toThrow(/aborted/i);

        expect(store.getMessageCount('main')).toBe(4);
        expect(store.getArchivedUpToChunk('main')).toBe(0);
        await expect(vfs.listDir('/history')).resolves.toEqual([]);
    });

    it('folds all 6 read-only tool types (>400 chars), supports sequential chunk-002 rolling summary, and detects lore-entry summary triggers for Bridge Mode', async () => {
        const bridge = new MemoryHostBridge();
        const vfs = new VirtualFileSystem({ bridge });
        const store = new TrajectoryStore();
        const compactor = new WatermarkCompactor({ vfs, bridge });

        const bigOut = '只读工具检索详细输出文本。'.repeat(45); // > 400 chars

        // Turn 0 (archived in compaction #1)
        store.appendTurn(
            [
                { role: 'user', content: 'Turn 0：'.repeat(30) },
                { role: 'assistant', content: 'Turn 0 reply：'.repeat(30) },
            ],
            'main',
        );

        // Turn 1 (retained, older than K=1 -> holds grep_search, list_dir, glob_files, read_history)
        store.appendTurn(
            [
                { role: 'user', content: '执行四类只读检查' },
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [
                        { id: 'r1', name: 'grep_search', arguments: '{"query":"银莲花"}' },
                        { id: 'r2', name: 'list_dir', arguments: '{"path":"/lorebooks"}' },
                        { id: 'r3', name: 'glob_files', arguments: '{"pattern":"/lorebooks/**/*.md"}' },
                        { id: 'r4', name: 'read_history', arguments: '{"path":"/history/chunk-000.md"}' },
                    ],
                },
                { role: 'tool', toolCallId: 'r1', toolName: 'grep_search', content: bigOut },
                { role: 'tool', toolCallId: 'r2', toolName: 'list_dir', content: bigOut },
                { role: 'tool', toolCallId: 'r3', toolName: 'glob_files', content: bigOut },
                { role: 'tool', toolCallId: 'r4', toolName: 'read_history', content: bigOut },
                { role: 'assistant', content: '四类检查已整理完成。' },
            ],
            'main',
        );

        // Turn 2 (recent K=1)
        store.appendTurn(
            [
                { role: 'user', content: 'Turn 2 user' },
                { role: 'assistant', content: 'Turn 2 assistant' },
            ],
            'main',
        );

        const tBefore1 = compactor.estimateCurrentTokens(store);
        const res1 = await compactor.compact(store, {
            agentId: 'main',
            watermark: { high: tBefore1 - 1, low: Math.floor(tBefore1 * 0.4) },
            keepRecentTurns: 1,
            summarizeChunk: async () => '第一段提要：完成初始排查。',
        });

        expect(res1.compacted).toBe(true);
        expect(res1.chunkNumber).toBe(1);
        expect(res1.foldedToolResultCount).toBe(4);
        const { turns: afterFirstTurns } = groupLayer1Turns(
            store.getMessages('main'),
            store.getCompactionHeaderCount('main'),
        );
        const toolResults = afterFirstTurns[0].messages.filter((m) => m.role === 'tool');
        expect(toolResults).toHaveLength(4);
        for (const tr of toolResults) {
            expect(String(tr.content).startsWith(FOLDED_OUTPUT_PREFIX)).toBe(true);
        }

        // Add Turn 3 & run second compaction -> chunk-002.md + rolling summary receives prior summary
        store.appendTurn(
            [
                { role: 'user', content: 'Turn 3 新剧情：'.repeat(50) },
                { role: 'assistant', content: 'Turn 3 推进：'.repeat(50) },
            ],
            'main',
        );
        const tBefore2 = compactor.estimateCurrentTokens(store);
        let sawPriorSummary = false;
        const res2 = await compactor.compact(store, {
            agentId: 'main',
            watermark: { high: tBefore2 - 1, low: Math.floor(tBefore2 * 0.45) },
            keepRecentTurns: 1,
            summarizeChunk: async (chunkInput) => {
                sawPriorSummary = chunkInput.includes('第一段提要：完成初始排查。');
                return '滚动合并提要：包含第一、二段全部进展。';
            },
        });

        expect(res2.compacted).toBe(true);
        expect(res2.archivedChunkPath).toBe('/history/chunk-002.md');
        expect(sawPriorSummary).toBe(true);
        expect(await vfs.readFile('/history/chunk-002.md')).toContain('四类检查已整理完成');
        expect(await vfs.readFile('/history/summary.md')).toBe('滚动合并提要：包含第一、二段全部进展。');

        // Verify auto-detection of lore-entry summary/important-table trigger uses Bridge Mode with 0 LLM calls
        const bridgeStore = new TrajectoryStore();
        bridgeStore.appendTurn(
            [
                { role: 'user', content: 'A'.repeat(400) },
                { role: 'assistant', content: 'B'.repeat(400) },
            ],
            'main',
        );
        bridgeStore.appendTurn(
            [
                { role: 'user', content: 'C'.repeat(400) },
                { role: 'assistant', content: 'D'.repeat(400) },
            ],
            'main',
        );
        const outlineLore: RawLoreEntry = {
            world: 'W',
            uid: 88,
            comment: '重要信息表格与剧情大纲',
            content: '@@replace\n根据每轮剧情维护大纲与重要信息表格。',
            keys: [],
            keysecondary: [],
            constant: true,
            selective: false,
            disable: false,
            position: 1,
            depth: 4,
            order: 10,
            role: 0,
        };
        const loreBridgeSpy = vi.fn(async () => 'MUST_NOT_RUN');
        const bt = compactor.estimateCurrentTokens(bridgeStore);
        const loreBridgeRes = await compactor.compact(bridgeStore, {
            agentId: 'main',
            watermark: { high: bt - 1, low: 100 },
            loreEntries: [outlineLore],
            summarizeChunk: loreBridgeSpy,
        });

        expect(loreBridgeRes.compacted).toBe(true);
        expect(loreBridgeRes.mode).toBe('bridge');
        expect(loreBridgeSpy).not.toHaveBeenCalled();
        expect(loreBridgeRes.referencedSummaryPaths).toEqual(['/memory/outline.md', '/memory/summary.md']);
    });

    it('archives ONLY clean chat messages: strips Layer 2 transient XML tags, excludes tool calls/results & planning chatter, reconstructs /output.md narrative, and skips empty turns', async () => {
        const bridge = new MemoryHostBridge();
        bridge.pushMessage({ id: 0, name: 'Player', isUser: true, mes: '打开石盒' });
        bridge.pushMessage({ id: 1, name: 'Narrator', isUser: false, mes: '宿主回退正文：石盒缓缓开启。', swipeId: 0 });
        const vfs = new VirtualFileSystem({ bridge });
        const store = new TrajectoryStore();
        const compactor = new WatermarkCompactor({ vfs, bridge });

        // Turn 0: main_turn with injected Layer 2 XML blocks, numbered read_file tool output,
        // intermediate planning chatter, /output.md write + append + failed edit + succeeded edit, and short step_brief
        store.appendTurn(
            [
                {
                    role: 'user',
                    name: '沈默',
                    content: [
                        '我推开听竹小筑的木门。',
                        '<turn-brief>\n上一轮状态摘要：雾气渐浓\n</turn-brief>',
                        '<lore-hint>\n- [未读] /lorebooks/world/bamboo-1.md\n</lore-hint>',
                        '<side-hint>\n- /side/rumors/dock.md\n</side-hint>',
                        '<side-brief>\n支线提示：林晚在暗处观察\n</side-brief>',
                        '<dynamic-reminders>\n保持第二人称描写\n</dynamic-reminders>',
                        '<workspace-notice>\n工作区提示\n</workspace-notice>',
                        '<workspace-instructions-notice>\n阅读 AGENTS.md\n</workspace-instructions-notice>',
                    ].join('\n\n'),
                },
                {
                    role: 'assistant',
                    content: '让我先读取世界书并构思本轮叙事计划……',
                    toolCalls: [
                        { id: 'c_read', name: 'read_file', arguments: '{"path":"/lorebooks/world/bamboo-1.md"}' },
                    ],
                },
                {
                    role: 'tool',
                    toolCallId: 'c_read',
                    toolName: 'read_file',
                    content: [
                        '[File: /lorebooks/world/bamboo-1.md | lines 1-3 of 3 | 120 B]',
                        '1| 听竹小筑位于灰港东侧。',
                        '2| 门扉刻有银莲花纹样。',
                        '3| 内部藏有机关密室。',
                    ].join('\n'),
                },
                {
                    role: 'assistant',
                    content: '正在写入 /output.md 正文。',
                    toolCalls: [
                        {
                            id: 'c_write',
                            name: 'write_file',
                            arguments: JSON.stringify({
                                path: '/output.md',
                                content: '竹影摇曳，推门刹那寒风拂过石阶。',
                            }),
                        },
                        {
                            id: 'c_append',
                            name: 'append_file',
                            arguments: JSON.stringify({
                                path: '/output.md',
                                content: '\n石桌中央放着一封未拆的火漆旧信。',
                            }),
                        },
                        {
                            id: 'c_bad_edit',
                            name: 'edit_file',
                            arguments: JSON.stringify({
                                path: '/output.md',
                                search: '不存在的句子',
                                replace: '不应被替换',
                            }),
                        },
                        {
                            id: 'c_good_edit',
                            name: 'edit_file',
                            arguments: JSON.stringify({
                                path: '/output.md',
                                search: '火漆旧信',
                                replace: '银莲花火漆密信',
                            }),
                        },
                    ],
                },
                { role: 'tool', toolCallId: 'c_write', toolName: 'write_file', content: '{"ok":true}' },
                { role: 'tool', toolCallId: 'c_append', toolName: 'append_file', content: '{"ok":true}' },
                { role: 'tool', toolCallId: 'c_bad_edit', toolName: 'edit_file', content: '{"ok":false,"code":"NOT_FOUND"}' },
                { role: 'tool', toolCallId: 'c_good_edit', toolName: 'edit_file', content: '{"ok":true}' },
                { role: 'assistant', name: '银莲花剧场', content: '已完成本章正文写入并推进场景。' },
            ],
            'main',
        );

        // Turn 1: reply_view tools + empty user after tag stripping -> assistant reply still preserved cleanly
        store.appendTurn(
            [
                { role: 'user', content: '<lore-hint>only transient hint</lore-hint>' },
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [
                        { id: 'c_rv1', name: 'replace_reply_view', arguments: JSON.stringify({ text: '第一段视口正文。' }) },
                        { id: 'c_rv2', name: 'append_reply_view', arguments: JSON.stringify({ text: '第二段追加正文。' }) },
                    ],
                },
                { role: 'tool', toolCallId: 'c_rv1', toolName: 'replace_reply_view', content: '{"ok":true}' },
                { role: 'tool', toolCallId: 'c_rv2', toolName: 'append_reply_view', content: '{"ok":true}' },
                { role: 'assistant', content: 'step_brief: 已更新回复视口' },
            ],
            'main',
        );

        // Turn 2: completely empty after stripping transient hints & tool-only chatter -> skipped completely
        store.appendTurn(
            [
                { role: 'user', content: '<dynamic-reminders>只含提醒</dynamic-reminders>' },
                {
                    role: 'assistant',
                    content: '仅内部调用工具无正文',
                    toolCalls: [{ id: 'c_only', name: 'list_dir', arguments: '{"path":"/"}' }],
                },
                { role: 'tool', toolCallId: 'c_only', toolName: 'list_dir', content: '[]' },
            ],
            'main',
        );

        // Turn 3 (retained recent turn)
        store.appendTurn(
            [
                { role: 'user', content: '继续探索密室。' },
                { role: 'assistant', content: '你沿着石阶向下走去。' },
            ],
            'main',
        );

        const summarizedInputs: string[] = [];
        const res = await compactor.compact(store, {
            agentId: 'main',
            force: true,
            watermark: { high: 100, low: 50 },
            minArchiveTurns: 3,
            minRetainedTurns: 1,
            summarizeChunk: async (chunkInput) => {
                summarizedInputs.push(chunkInput);
                return '前情摘要：推开听竹小筑发现银莲花火漆密信。';
            },
        });

        expect(res.compacted).toBe(true);
        expect(res.archivedTurnCount).toBe(3);

        const chunk = await vfs.readFile('/history/chunk-001.md');
        // Contains clean user input and reconstructed /output.md + reply_view narrative
        expect(chunk).toContain('我推开听竹小筑的木门。');
        expect(chunk).toContain('竹影摇曳，推门刹那寒风拂过石阶。');
        expect(chunk).toContain('石桌中央放着一封未拆的银莲花火漆密信。');
        expect(chunk).toContain('第一段视口正文。\n第二段追加正文。');
        expect(chunk).toContain('- Turns: 2'); // Turn 2 was empty after stripping -> skipped!
        expect(chunk).toContain('- Messages: 3');

        // Excludes ALL tool outputs, tool calls, transient XML blocks, planning chatter, step_brief, and line prefixes
        expect(chunk).not.toContain('<turn-brief>');
        expect(chunk).not.toContain('<lore-hint>');
        expect(chunk).not.toContain('<side-hint>');
        expect(chunk).not.toContain('<side-brief>');
        expect(chunk).not.toContain('<dynamic-reminders>');
        expect(chunk).not.toContain('<workspace-notice>');
        expect(chunk).not.toContain('<workspace-instructions-notice>');
        expect(chunk).not.toContain('让我先读取世界书');
        expect(chunk).not.toContain('正在写入 /output.md');
        expect(chunk).not.toContain('已完成本章正文写入');
        expect(chunk).not.toContain('step_brief:');
        expect(chunk).not.toContain('听竹小筑位于灰港东侧');
        expect(chunk).not.toContain('ToolCall');
        expect(chunk).not.toContain('Tool Result');
        expect(chunk).not.toContain('不应被替换');
        expect(chunk).not.toMatch(/^\d+\|\s/m);

        // Summarizer also received only the clean chunk markdown
        expect(summarizedInputs).toHaveLength(1);
        expect(summarizedInputs[0]).toBe(chunk);

        // End-to-end single line-number verification via read_history, read_file, and search_history!
        const registry = createBuiltinToolRegistry();
        const ctx = createToolExecutionContext({
            bridge,
            vfs,
            target: { messageId: 1, swipeId: 0 },
            permissions: { read: ['/**'], write: [] },
        });

        const readHistRes = await registry.executeToolCall('read_history', { chunk: 'chunk-001.md' }, ctx);
        expect(readHistRes.ok).toBe(true);
        const histBodyLines = readHistRes.output.split('\n').slice(1);
        expect(histBodyLines.length).toBeGreaterThan(3);
        for (const line of histBodyLines) {
            expect(line).toMatch(/^\d+\| /);
            expect(line).not.toMatch(/^\d+\|[ \t]+\d+\|/);
        }

        const readFileRes = await registry.executeToolCall('read_file', { path: '/history/chunk-001.md' }, ctx);
        expect(readFileRes.ok).toBe(true);
        const fileBodyLines = readFileRes.output.split('\n').slice(1);
        for (const line of fileBodyLines) {
            expect(line).toMatch(/^\d+\| /);
            expect(line).not.toMatch(/^\d+\|[ \t]+\d+\|/);
        }

        const grepRes = JSON.parse(
            (await registry.executeToolCall('search_history', { query: '银莲花火漆密信', mode: 'grep' }, ctx)).output,
        );
        expect(grepRes.ok).toBe(true);
        const chunkHit = (grepRes.results as Array<{ path: string; context?: string[] }>).find(
            (hit) => hit.path === '/history/chunk-001.md',
        );
        expect(chunkHit).toBeDefined();
        for (const ctxLine of chunkHit?.context ?? []) {
            expect(ctxLine).not.toMatch(/^[ >]\d+\|[ \t]+\d+\|/);
        }
    });

    it('falls back to host chat message via checkpoint when incremental /output.md edit cannot replay from empty base', async () => {
        const bridge = new MemoryHostBridge();
        bridge.pushMessage({ id: 0, name: 'User', isUser: true, mes: '修改段落' });
        bridge.pushMessage({
            id: 1,
            name: 'Assistant',
            isUser: false,
            mes: '这是宿主中完整的最终叙事文本。',
            swipeId: 0,
        });
        const vfs = new VirtualFileSystem({ bridge });
        const store = new TrajectoryStore();
        const compactor = new WatermarkCompactor({ vfs, bridge });

        store.appendTurn(
            [
                { role: 'user', content: '润色一下回复' },
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [
                        {
                            id: 'c_inc_edit',
                            name: 'edit_file',
                            arguments: JSON.stringify({
                                path: '/output.md',
                                search: '旧句子',
                                replace: '新句子',
                            }),
                        },
                    ],
                },
                { role: 'tool', toolCallId: 'c_inc_edit', toolName: 'edit_file', content: '{"ok":true}' },
                { role: 'assistant', content: '已润色完毕' },
            ],
            'main',
        );
        store.recordCheckpoint({ messageId: 1, swipeId: 0 }, 'main');

        store.appendTurn(
            [
                { role: 'user', content: '下一轮' },
                { role: 'assistant', content: '下一轮回复' },
            ],
            'main',
        );

        const res = await compactor.compact(store, {
            agentId: 'main',
            force: true,
            minArchiveTurns: 1,
            minRetainedTurns: 1,
        });
        expect(res.compacted).toBe(true);
        const chunk = await vfs.readFile('/history/chunk-001.md');
        expect(chunk).toContain('这是宿主中完整的最终叙事文本。');
        expect(chunk).not.toContain('已润色完毕');
    });

    it('applies compact-stage regex rules (single-stage, multi-stage, RegexPipeline, sender-aware) before archiving and summarizing', async () => {
        const bridge = new MemoryHostBridge();
        const vfs = new VirtualFileSystem({ bridge });
        const store = new TrajectoryStore();

        const rules: RegexRule[] = [
            {
                id: 'r_compact_status',
                name: '归档过滤状态面板',
                pattern: '/<status-panel>[\\s\\S]*?<\\/status-panel>/g',
                replace: '',
                stage: 'display',
                stages: ['display', 'compact'],
                applyToUser: false,
                applyToAssistant: true,
                enabled: true,
            },
            {
                id: 'r_compact_ooc',
                name: '归档过滤用户OOC',
                pattern: '/\\[OOC:[^\\]]*\\]/g',
                replace: '',
                stage: 'compact',
                applyToUser: true,
                applyToAssistant: false,
                enabled: true,
            },
            {
                id: 'r_display_only',
                name: '仅展示阶段规则',
                pattern: '/KEEP_IN_ARCHIVE/g',
                replace: 'MUST_NOT_REPLACE',
                stage: 'display',
                applyToUser: true,
                applyToAssistant: true,
                enabled: true,
            },
        ];

        const compactor = new WatermarkCompactor({ vfs, bridge, regex: rules });

        store.appendTurn(
            [
                { role: 'user', content: '我走进酒馆。[OOC: 慢节奏] KEEP_IN_ARCHIVE' },
                {
                    role: 'assistant',
                    content: '酒保抬起头。[OOC: 助手里不删] KEEP_IN_ARCHIVE<status-panel>HP: 100</status-panel>',
                },
            ],
            'main',
        );
        store.appendTurn(
            [
                { role: 'user', content: '第二轮用户' },
                { role: 'assistant', content: '第二轮助手' },
            ],
            'main',
        );

        let summarizerSaw = '';
        const res = await compactor.compact(store, {
            agentId: 'main',
            force: true,
            minArchiveTurns: 1,
            minRetainedTurns: 1,
            summarizeChunk: async (chunkText) => {
                summarizerSaw = chunkText;
                return '干净摘要';
            },
        });

        expect(res.compacted).toBe(true);
        const chunk = await vfs.readFile('/history/chunk-001.md');
        expect(chunk).toContain('我走进酒馆。 KEEP_IN_ARCHIVE');
        expect(chunk).not.toContain('[OOC: 慢节奏]');
        // Assistant message keeps [OOC: ...] (applyToAssistant: false on r_compact_ooc), strips <status-panel>
        expect(chunk).toContain('[OOC: 助手里不删]');
        expect(chunk).not.toContain('<status-panel>');
        expect(chunk).not.toContain('HP: 100');
        // display-only rule did NOT run during compact stage
        expect(chunk).not.toContain('MUST_NOT_REPLACE');
        expect(summarizerSaw).toBe(chunk);

        // Also verify options.regex override with RegexPipeline & deterministic fallback summary
        const pipeline = new RegexPipeline([
            {
                id: 'r_pipe',
                name: '管道过滤',
                pattern: '/SECRET_TOKEN/g',
                replace: '[REDACTED]',
                stage: 'compact',
                applyToUser: true,
                applyToAssistant: true,
                enabled: true,
            },
        ]);
        const formatted = formatTurnsAsChunkMarkdown(
            2,
            [
                {
                    index: 0,
                    messages: [
                        { role: 'user', content: '携带 SECRET_TOKEN<lore-hint>hint</lore-hint>' },
                        { role: 'assistant', content: '收到 SECRET_TOKEN。' },
                    ],
                },
            ],
            { regex: pipeline },
        );
        expect(formatted).toContain('携带 [REDACTED]');
        expect(formatted).toContain('收到 [REDACTED]。');
        expect(formatted).not.toContain('SECRET_TOKEN');
        expect(formatted).not.toContain('<lore-hint>');

        // Verify exported clean helpers directly
        expect(stripTransientPromptTags('你好\n\n<workspace-notice>x</workspace-notice>\n\n世界')).toBe('你好\n\n世界');
        expect(cleanMessageForChunkArchive('携带 SECRET_TOKEN\n<side-brief>b</side-brief>', {
            sender: 'user',
            regex: pipeline,
        })).toBe('携带 [REDACTED]');
    });
});
