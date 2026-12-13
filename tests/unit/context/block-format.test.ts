import { describe, expect, it } from 'vitest';
import {
    MAX_SUMMARY_CHARS,
    clampSummary,
    isAnyCompactionHeader,
    isContextBlockMessage,
    mergeRanges,
    parseCompressInput,
    parseContextBlockMessage,
    renderBlockArchiveMarkdown,
    renderContextBlockMessage,
    renderRecallMessage,
    sortRanges,
    type CompressionBlock,
    type ParsedRange,
} from '@/core/context';

const BLOCK: CompressionBlock = {
    blockId: 'b0004',
    summary: '银莲花谷交涉已结束，守卫放行，队伍进入集市。\n\n重要约定：三日内交货。',
    refs: { start: 'm00041', end: 'm00058' },
    messageCount: 18,
    tokensBefore: 9120,
    tokensAfter: 610,
    turnCount: 6,
    archivePath: '/history/blocks/b0004.md',
    state: 'active',
    createdAt: 1_700_000_000_000,
};

describe('block-format · header messages', () => {
    it('renders a system header naming the block id, refs, sizes, and the recall tools', () => {
        const message = renderContextBlockMessage(BLOCK);
        expect(message.role).toBe('system');
        expect(message.content).toContain('<context-block id="b0004" refs="m00041-m00058" msgs="18"');
        expect(message.content).toContain('tokens="9120→610"');
        expect(message.content).toContain('turns="6"');
        expect(message.content).toContain('decompress_context');
        expect(message.content).toContain('search_context');
        expect(message.content).toContain('</context-block>');
    });

    it('omits the turns attribute when the block spans no counted turns', () => {
        const message = renderContextBlockMessage({ ...BLOCK, turnCount: 0 });
        expect(message.content).not.toContain('turns=');
    });

    it('round-trips every attribute through the parser', () => {
        const parsed = parseContextBlockMessage(renderContextBlockMessage(BLOCK));
        expect(parsed).toEqual({
            blockId: 'b0004',
            refs: { start: 'm00041', end: 'm00058' },
            messageCount: 18,
            tokensBefore: 9120,
            tokensAfter: 610,
            turnCount: 6,
        });
    });

    it('escapes XML-significant characters in ids so a hostile preset cannot break parsing', () => {
        const message = renderContextBlockMessage({
            ...BLOCK,
            blockId: 'b0005"><script>',
        });
        expect(message.content).toContain('&quot;');
        expect(message.content).toContain('&lt;');
        expect(parseContextBlockMessage(message)?.blockId).toBe('b0005"><script>');
    });

    it('recognizes headers and tolerates truncated/malformed ones', () => {
        const header = renderContextBlockMessage(BLOCK);
        expect(isContextBlockMessage(header)).toBe(true);
        expect(isAnyCompactionHeader(header)).toBe(true);
        expect(isAnyCompactionHeader({ role: 'system', content: '<history-summary n="1">x</history-summary>' })).toBe(true);
        expect(isAnyCompactionHeader({ role: 'system', content: '<history-archive-index>1</history-archive-index>' })).toBe(true);
        expect(isAnyCompactionHeader({ role: 'user', content: '<context-block id="b1">' })).toBe(false);
        expect(isAnyCompactionHeader({ role: 'system', content: '普通系统消息' })).toBe(false);
        expect(parseContextBlockMessage({ role: 'system', content: '<context-block' })).toBeNull();
        expect(parseContextBlockMessage({ role: 'system', content: '<context-block id="b9">' })).toEqual({
            blockId: 'b9',
            refs: null,
            messageCount: 0,
        });
    });

    it('renders a recall envelope the model can tell apart from real chat messages', () => {
        const recall = renderRecallMessage({ blockId: 'b0004', body: '原文片段', truncated: true });
        expect(recall.role).toBe('user');
        expect(recall.content).toContain('<context-block-recall id="b0004" truncated="true">');
        expect(recall.content).toContain('原文片段');
        expect(isContextBlockMessage(recall)).toBe(false);
        expect(isAnyCompactionHeader(recall)).toBe(false);
    });

    it('renders the archive markdown with summary + original turns', () => {
        const markdown = renderBlockArchiveMarkdown({
            block: BLOCK,
            turns: [
                {
                    messages: [
                        { role: 'user', text: '交出信件。' },
                        { role: 'assistant', text: '守卫放行了。' },
                        { role: 'tool', text: '{"ok":true}' },
                    ],
                },
            ],
        });
        expect(markdown).toContain('# Context Block b0004');
        expect(markdown).toContain('- Refs: m00041–m00058');
        expect(markdown).toContain('## Summary');
        expect(markdown).toContain('### Turn 1');
        expect(markdown).toContain('#### User');
        expect(markdown).toContain('#### Tool');
        expect(markdown).toContain('{"ok":true}');
        expect(markdown.endsWith('\n')).toBe(true);
    });
});

describe('block-format · clampSummary', () => {
    it('keeps short summaries verbatim and clamps the rest', () => {
        expect(clampSummary('  短摘要  ')).toEqual({ text: '短摘要', truncated: false });
        const long = clampSummary('あ'.repeat(MAX_SUMMARY_CHARS + 10));
        expect(long.truncated).toBe(true);
        expect(long.text.length).toBe(MAX_SUMMARY_CHARS + 1);
        expect(long.text.endsWith('…')).toBe(true);
        expect(clampSummary('x'.repeat(10), 4)).toEqual({ text: 'xxxx…', truncated: true });
    });
});

describe('block-format · parseCompressInput', () => {
    it('parses the canonical header-delimited form into ordered ranges', () => {
        const result = parseCompressInput([
            'm00041–m00058 银莲花谷交涉',
            '队伍抵达集市，守卫放行。',
            '',
            'm00012-m00039 开局',
            '抵达山谷，雾很重。',
        ].join('\n'));
        expect(result.kind).toBe('ok');
        // The header line's trailing text is part of the body: it is the most natural way to write a
        // single fold (`m00001–m00002 摘要` on one line), so it must not be silently dropped.
        expect(result.ranges).toEqual([
            {
                startRef: 'm00012',
                endRef: 'm00039',
                summary: '开局\n抵达山谷，雾很重。',
            },
            {
                startRef: 'm00041',
                endRef: 'm00058',
                summary: '银莲花谷交涉\n队伍抵达集市，守卫放行。',
            },
        ]);
        expect(result.diagnostics).toEqual([]);
    });

    it('accepts a header whose summary is on the same line', () => {
        const result = parseCompressInput('m00001–m00002 抵达山谷，雾很重。');
        expect(result.kind).toBe('ok');
        expect(result.ranges).toHaveLength(1);
        expect(result.ranges[0].summary).toBe('抵达山谷，雾很重。');
    });

    it('accepts a JSON array of range objects', () => {
        const result = parseCompressInput(JSON.stringify([
            { start: 'm00001', end: 'm00010', topic: 'a', summary: 's1' },
            { start_ref: 'm00012', end_ref: 'm00020', content: 's2' },
        ]));
        expect(result.kind).toBe('ok');
        expect(result.ranges.map((r) => r.startRef)).toEqual(['m00001', 'm00012']);
        expect(result.ranges[1].summary).toBe('s2');
    });

    it('accepts {"ranges": [...]} and single-object payloads', () => {
        const wrapped = parseCompressInput(JSON.stringify({
            ranges: [{ start: 'm00005', end: 'm00009', summary: 'x' }],
        }));
        expect(wrapped.ranges).toHaveLength(1);

        const single = parseCompressInput(JSON.stringify({ from: 'm00005', to: 'm00009', text: 'y' }));
        expect(single.kind).toBe('ok');
        expect(single.ranges[0].summary).toBe('y');
    });

    it('falls back to header parsing when the JSON is malformed', () => {
        const result = parseCompressInput('{"ranges": [\nm00001–m00005 主题\n摘要正文');
        expect(result.diagnostics.join()).toContain('malformed JSON');
        expect(result.ranges).toHaveLength(1);
        expect(result.ranges[0]).toMatchObject({ startRef: 'm00001', endRef: 'm00005' });
        expect(result.ranges[0].summary).toContain('主题');
        expect(result.ranges[0].summary).toContain('摘要正文');
    });

    it('reports empty / unparseable input without throwing', () => {
        expect(parseCompressInput('   ').kind).toBe('empty-input');
        expect(parseCompressInput('随便说点什么，没有区间头').kind).toBe('no-valid-ranges');
        expect(parseCompressInput('[]').kind).toBe('no-valid-ranges');
    });

    it('swaps reversed ranges and reports it', () => {
        const result = parseCompressInput('m00058–m00041 反了\n摘要');
        expect(result.ranges[0]).toMatchObject({ startRef: 'm00041', endRef: 'm00058' });
        expect(result.diagnostics.join()).toContain('方向反转');
    });

    it('drops ranges with a missing summary or invalid refs', () => {
        const result = parseCompressInput([
            'm00001–m00005',
            '',
            'm99999–m100000 ok',
            '有摘要',
        ].join('\n'));
        // The first header has an empty body; the second is bogus on purpose but still parseable.
        expect(result.rejected.length).toBeGreaterThan(0);
        expect(result.diagnostics.join()).toContain('缺少 summary');
        expect(result.ranges.every((range) => range.summary.length > 0)).toBe(true);
    });

    it('clamps oversized summaries with a diagnostic', () => {
        const result = parseCompressInput(`m00001–m00009 x\n${'長'.repeat(MAX_SUMMARY_CHARS + 50)}`);
        expect(result.ranges[0].summary.length).toBe(MAX_SUMMARY_CHARS + 1);
        expect(result.diagnostics.join()).toContain('已截断');
    });

    it('rejects JSON entries missing start/end/summary', () => {
        const result = parseCompressInput(JSON.stringify([{ start: 'm00001' }]));
        expect(result.kind).toBe('no-valid-ranges');
        expect(result.rejected).toHaveLength(1);
    });
});

describe('block-format · range merging', () => {
    const range = (startRef: string, endRef: string, summary: string, topic?: string): ParsedRange => ({
        startRef,
        endRef,
        summary,
        ...(topic ? { topic } : {}),
    });

    it('sorts and de-duplicates identical ranges', () => {
        const sorted = sortRanges([
            range('m00010', 'm00020', 'b'),
            range('m00001', 'm00005', 'a'),
            range('m00001', 'm00005', 'a'),
        ]);
        expect(sorted.map((r) => r.startRef)).toEqual(['m00001', 'm00010']);
    });

    it('merges touching and overlapping ranges, concatenating summaries', () => {
        const merged = mergeRanges([
            range('m00001', 'm00010', '第一段', '主题A'),
            range('m00011', 'm00020', '第二段'),
            range('m00031', 'm00040', '第三段'),
        ]);
        expect(merged).toHaveLength(2);
        expect(merged[0]).toMatchObject({ startRef: 'm00001', endRef: 'm00020', topic: '主题A' });
        expect(merged[0].summary).toContain('第一段');
        expect(merged[0].summary).toContain('第二段');
        expect(merged[1]).toMatchObject({ startRef: 'm00031', endRef: 'm00040' });
    });

    it('keeps a gap unmerged', () => {
        const merged = mergeRanges([
            range('m00001', 'm00010', 'a'),
            range('m00012', 'm00020', 'b'),
        ]);
        expect(merged).toHaveLength(2);
    });

    it('returns an empty array for empty input', () => {
        expect(mergeRanges([])).toEqual([]);
    });
});
