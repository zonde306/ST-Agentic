import { describe, expect, it } from 'vitest';
import { groupLayer1Turns } from '@/core/context';
import {
    DEFAULT_COMPRESSION_KEEP_RECENT_TURNS,
    BLOCK_HEADER_TOKENS,
    DEFAULT_SUMMARY_FLOOR_TOKENS,
    formatPlanTokens,
    formatUnitRange,
    normalizeRef,
    planCompressionUnits,
    renderCompressionPlan,
    type CompressionUnit,
} from '@/core/context';
import type { CanonicalMessage } from '@/core/types';

/** Build `mNNNNN` refs for `count` messages starting at `start`. */
function refsFor(count: number, start = 1): string[] {
    return Array.from({ length: count }, (_, i) => `m${String(start + i).padStart(5, '0')}`);
}

function turn(userText: string, assistantText: string): CanonicalMessage[] {
    return [
        { role: 'user', content: userText },
        { role: 'assistant', content: assistantText },
    ];
}

function toolTurn(params: {
    userText: string;
    toolCallId: string;
    toolName?: string;
    toolOutput: string;
    assistantReply: string;
}): CanonicalMessage[] {
    return [
        { role: 'user', content: params.userText },
        {
            role: 'assistant',
            content: '',
            toolCalls: [
                {
                    id: params.toolCallId,
                    name: params.toolName ?? 'read_file',
                    arguments: JSON.stringify({ path: '/lorebooks/world/lotus-5.md' }),
                },
            ],
        },
        {
            role: 'tool',
            toolCallId: params.toolCallId,
            toolName: params.toolName ?? 'read_file',
            content: params.toolOutput,
        },
        { role: 'assistant', content: params.assistantReply },
    ];
}

describe('groupLayer1Turns · fixture contract assumed by the planner tests', () => {
    it('starts a new turn at every user message once no tool chain is pending', () => {
        const messages: CanonicalMessage[] = [
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'user', content: 'u2' },
            { role: 'assistant', content: 'a2' },
        ];
        expect(groupLayer1Turns(messages, 0).turns.map((t) => t.messages.length)).toEqual([2, 2]);
    });

    it('keeps an open tool chain attached to the turn that opened it (no split while a call is pending)', () => {
        const messages: CanonicalMessage[] = [
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: '', toolCalls: [{ id: 'tc_a', name: 'x', arguments: '{}' }] },
            { role: 'user', content: 'u2' },
            { role: 'assistant', content: 'a2' },
        ];
        const { turns } = groupLayer1Turns(messages, 0);
        // A pending tool call swallows the following user message into the SAME turn group, so
        // no group can ever end with an unanswered `tool_calls`. The planner marks such a group
        // `forbidden` (its `tool_result` lives outside the group).
        expect(turns.map((t) => t.messages.length)).toEqual([4]);
    });
});

function plan(messages: CanonicalMessage[], overrides: Parameters<typeof planCompressionUnits>[0] extends infer T
    ? Partial<Omit<T, 'layer1Messages' | 'layer1Refs'>>
    : never = {}) {
    return planCompressionUnits({
        layer1Refs: refsFor(messages.length),
        layer1Messages: messages,
        ...overrides,
    });
}

function foldableUnits(units: readonly CompressionUnit[]): CompressionUnit[] {
    return units.filter((u) => u.source === 'layer1_turn' && u.risk !== 'forbidden');
}

describe('planCompressionUnits · risk classification', () => {
    it('marks pure narrative turns as safe and the protected tail turns as forbidden', () => {
        const messages = [
            ...turn('第一轮：抵达银莲花谷。', '你走进山谷，雾很重。'),
            ...turn('第二轮：与守卫交涉。', '守卫要求你出示通行证。'),
            ...turn('第三轮：交出信件。', '守卫放行了。'),
            ...turn('第四轮：进入集市。', '集市人声鼎沸。'),
        ];
        const result = plan(messages);

        const turns = result.units.filter((u) => u.source === 'layer1_turn');
        expect(turns).toHaveLength(4);
        // keepRecentTurns default = 2 → last two turns protected
        expect(turns.slice(0, 2).map((u) => u.risk)).toEqual(['safe', 'safe']);
        expect(turns.slice(2).map((u) => u.risk)).toEqual(['forbidden', 'forbidden']);
        expect(turns[2].reason).toContain('保护区');
        expect(result.generation).toBe(1);
        expect(DEFAULT_COMPRESSION_KEEP_RECENT_TURNS).toBe(2);
    });

    it('marks tool turns as lossy (recoverable via /history/blocks) instead of forbidden', () => {
        const messages = [
            ...toolTurn({
                userText: '查一下银莲花档案',
                toolCallId: 'tc_0',
                toolOutput: '银莲花结社早期情报正文。'.repeat(40),
                assistantReply: '已查阅。',
            }),
            ...turn('第二轮。', '收到。'),
            ...turn('第三轮。', '继续。'),
        ];
        const result = plan(messages);
        const first = result.units[0];

        expect(first.source).toBe('layer1_turn');
        expect(first.risk).toBe('lossy');
        expect(first.messageCount).toBe(4);
        expect(first.recoverable).toBe(true);
        expect(first.reason).toBeUndefined();
    });

    it('upgrades protocol-bearing turns to guard but keeps them foldable', () => {
        const messages = [
            ...turn(
                '第二轮要求：正文必须写入 /output.md',
                '收到，我会调用 finish_turn 结束本轮。',
            ),
            ...turn('第三轮。', '继续。'),
            ...turn('第四轮。', '继续。'),
        ];
        const result = plan(messages);
        const guarded = result.units[0];

        expect(guarded.risk).toBe('guard');
        expect(guarded.reason).toContain('finish_turn');
        expect(guarded.recoverable).toBe(true);
    });

    it('honours forbidPatterns as a hard veto', () => {
        const messages = [
            ...turn('关键伏笔：银色钥匙交给谁？', '她握着钥匙沉默。'),
            ...turn('第三轮。', '继续。'),
            ...turn('第四轮。', '继续。'),
        ];
        const result = plan(messages, { forbidPatterns: ['银色钥匙'] });
        expect(result.units[0].risk).toBe('forbidden');
        expect(result.units[0].reason).toContain('银色钥匙');
    });

    it('forbids a unit whose tool_calls result lives outside the unit (dangling chain)', () => {
        // assistant(tool_calls) without its tool_result in the same turn group.
        // NOTE: `groupLayer1Turns` swallows every following message into a turn group while a
        // `tool_calls` is still pending (no tool message ever answers it). The group therefore
        // also contains all later user messages until its trailing `tool` result arrives — this
        // is exactly why an unanswered call makes the whole group unfoldable.
        const messages: CanonicalMessage[] = [
            { role: 'user', content: '先看档案。' },
            {
                role: 'assistant',
                content: '',
                toolCalls: [{ id: 'tc_orphan', name: 'read_file', arguments: '{}' }],
            },
            { role: 'tool', toolCallId: 'tc_other', toolName: 'read_file', content: 'x' },
            ...turn('第二轮。', '继续。'),
            ...turn('第三轮。', '继续。'),
            ...turn('第四轮。', '继续。'),
        ];
        const result = plan(messages);
        const orphan = result.units.find((u) => u.source === 'layer1_turn');
        expect(orphan?.risk).toBe('forbidden');
        expect(orphan?.recoverable).toBe(false);
        // Structural (以 tool_result 开头的组 + 未闭合 tool_calls 组) 优先于保护区判定。
        expect(orphan?.reason).not.toContain('保护区');
        expect(orphan?.reason).toContain('tool_calls(tc_orphan)');
    });

    it('forbids a unit that starts with an orphan tool_result', () => {
        const messages: CanonicalMessage[] = [
            { role: 'tool', toolCallId: 'tc_stray', toolName: 'read_file', content: 'stray' },
            { role: 'assistant', content: '好的。' },
            ...turn('第三轮。', '继续。'),
            ...turn('第四轮。', '继续。'),
            ...turn('第五轮。', '继续。'),
        ];
        const result = plan(messages);
        const first = result.units.find((u) => u.source === 'layer1_turn');
        expect(first?.risk).toBe('forbidden');
        expect(first?.reason).toContain('tool_result');
        expect(first?.recoverable).toBe(false);
    });
});

describe('planCompressionUnits · layer projection', () => {
    it('projects Layer 0 and Layer 2 as forbidden boundary units', () => {
        const messages = [...turn('a', 'b'), ...turn('c', 'd'), ...turn('e', 'f')];
        const result = plan(messages, {
            layer0Messages: [{ role: 'system', content: 'You are an assistant.' }],
            layer2Messages: [{ role: 'user', content: '{{lastUserMessage}}' }],
        });

        const layer0 = result.units.find((u) => u.source === 'layer0');
        const layer2 = result.units.find((u) => u.source === 'layer2_tail');
        expect(layer0?.risk).toBe('forbidden');
        expect(layer0?.reason).toContain('Layer 0');
        expect(layer2?.risk).toBe('forbidden');
        expect(layer2?.reason).toContain('Layer 2');
        expect(result.totals.layer0Tokens).toBeGreaterThan(0);
        expect(result.totals.layer2Tokens).toBeGreaterThan(0);
    });

    it('treats Layer 1 header messages as a protected range instead of a turn', () => {
        const messages: CanonicalMessage[] = [
            { role: 'system', content: '<context-block id="b0001" refs="m0001-m0010">摘要</context-block>' },
            ...turn('第二轮。', '继续。'),
            ...turn('第三轮。', '继续。'),
            ...turn('第四轮。', '继续。'),
        ];
        const result = planCompressionUnits({
            layer1Refs: refsFor(messages.length),
            layer1Messages: messages,
            compactionHeaderCount: 1,
        });

        expect(result.protectedRefs[0]).toEqual({ start: 'm00001', end: 'm00001' });
        const turns = result.units.filter((u) => u.source === 'layer1_turn');
        expect(turns).toHaveLength(3);
        // 3 turns, keepRecentTurns=2 → only the first is foldable
        expect(turns[0].risk).toBe('safe');
        expect(turns[0].refs).toEqual({ start: 'm00002', end: 'm00003' });
    });

    it('respects keepRecentTurns: 0 (nothing protected) and a large window (everything protected)', () => {
        const messages = [...turn('a', 'b'), ...turn('c', 'd'), ...turn('e', 'f')];
        expect(
            foldableUnits(plan(messages, { keepRecentTurns: 0 }).units),
        ).toHaveLength(3);
        expect(
            foldableUnits(plan(messages, { keepRecentTurns: 10 }).units),
        ).toHaveLength(0);
    });
});

describe('planCompressionUnits · token estimates', () => {
    it('estimates tokensAfterFold from the summary floor plus header cost', () => {
        const messages = [
            ...turn('第一轮：'.repeat(30), '回应。'.repeat(30)),
            ...turn('第三轮。', '继续。'),
            ...turn('第四轮。', '继续。'),
        ];
        const result = plan(messages, { summaryFloorTokens: 100 });
        const first = result.units[0];

        expect(first.tokens).toBeGreaterThan(0);
        expect(first.tokensAfterFold).toBe(100 + BLOCK_HEADER_TOKENS);
        expect(first.tokensAfterFold).toBeLessThan(first.tokens);
        expect(DEFAULT_SUMMARY_FLOOR_TOKENS).toBe(150);
    });

    it('never inflates a tiny unit (tokensAfterFold <= tokens)', () => {
        const messages = [
            ...turn('嗯。', '好。'),
            ...turn('第三轮。', '继续。'),
            ...turn('第四轮。', '继续。'),
        ];
        const first = plan(messages).units[0];
        expect(first.tokensAfterFold).toBeLessThanOrEqual(first.tokens);
    });

    it('sums totals so tokensAfterFoldingAll == fixed tokens + foldable after-fold', () => {
        const messages = [
            ...turn('第一轮：'.repeat(20), '回应。'.repeat(20)),
            ...toolTurn({
                userText: '第二轮查档',
                toolCallId: 'tc_1',
                toolOutput: '档案正文。'.repeat(60),
                assistantReply: '已读。',
            }),
            ...turn('第三轮。', '继续。'),
            ...turn('第四轮。', '继续。'),
        ];
        const result = plan(messages, {
            layer0Messages: [{ role: 'system', content: 'static prefix' }],
        });
        const foldable = foldableUnits(result.units);
        const fixed = result.units.filter((u) => !foldable.includes(u));

        const expected =
            fixed.reduce((acc, u) => acc + u.tokens, 0)
            + foldable.reduce((acc, u) => acc + u.tokensAfterFold, 0);

        expect(result.totals.tokensAfterFoldingAll).toBe(expected);
        expect(result.totals.totalTokens).toBe(
            result.totals.layer0Tokens + result.totals.layer1Tokens + result.totals.layer2Tokens,
        );
        expect(result.totals.foldableTokens).toBe(foldable.reduce((acc, u) => acc + u.tokens, 0));
        expect(result.totals.foldableMessageCount).toBe(
            foldable.reduce((acc, u) => acc + u.messageCount, 0),
        );
        expect(result.totals.tokensAfterFoldingAll).toBeLessThan(result.totals.totalTokens);
    });
});

describe('planCompressionUnits · unit ids vs refs stability', () => {
    it('re-mints unit ids on every plan while refs stay stable', () => {
        const messages = [...turn('a', 'b'), ...turn('c', 'd'), ...turn('e', 'f')];
        const first = plan(messages);
        const second = planCompressionUnits({
            layer1Refs: refsFor(messages.length + 2),
            layer1Messages: [...messages, ...turn('g', 'h')],
            generation: 2,
        });

        expect(first.units.map((u) => u.unitId)).toEqual(['u01', 'u02', 'u03']);
        expect(second.units.map((u) => u.unitId)).toEqual(['u01', 'u02', 'u03', 'u04']);
        // The first turn keeps the same refs even though new units appeared.
        expect(second.units[0].refs).toEqual(first.units[0].refs);
        expect(second.generation).toBe(2);
    });

    it('shifts refs (not unit ids) when a header is prepended by a commit', () => {
        const messages = [...turn('a', 'b'), ...turn('c', 'd'), ...turn('e', 'f')];
        const before = planCompressionUnits({
            layer1Refs: refsFor(messages.length),
            layer1Messages: messages,
        });
        const after = planCompressionUnits({
            layer1Refs: refsFor(messages.length + 1, 1).slice(1).concat('m00099'),
            layer1Messages: [
                { role: 'system', content: '<context-block id="b0001">sum</context-block>' },
                ...messages,
            ],
            compactionHeaderCount: 1,
        });

        expect(before.units[0].refs.start).toBe('m00001');
        expect(after.units.find((u) => u.source === 'layer1_turn')?.refs.start).toBe('m00003');
    });

    it('rejects misaligned refs instead of silently mislabeling units', () => {
        expect(() =>
            planCompressionUnits({
                layer1Refs: ['m00001'],
                layer1Messages: turn('a', 'b'),
            }),
        ).toThrow(/must align/);
    });
});

describe('planCompressionUnits · tool chains across boundaries', () => {
    it('forbids a Layer 1 turn whose tool_calls result sits past the Layer 1 boundary', () => {
        const messages: CanonicalMessage[] = [
            { role: 'user', content: '先同步 context。' },
            {
                role: 'assistant',
                content: '',
                toolCalls: [{ id: 'tc_open', name: 'context', arguments: '{}' }],
            },
            ...turn('第二轮。', '继续。'),
            ...turn('第三轮。', '继续。'),
            ...turn('第四轮。', '继续。'),
        ];
        const result = plan(messages);
        expect(result.units[0].risk).toBe('forbidden');
        expect(result.units[0].reason).toContain('tool_calls(tc_open)');
    });
});

describe('planCompressionUnits · rendering', () => {
    it('renders every compressible unit id and labels the boundary blocks by name', () => {
        const messages = [...turn('第一轮：'.repeat(10), '回应。'.repeat(10)), ...turn('c', 'd'), ...turn('e', 'f')];
        const result = plan(messages, {
            layer0Messages: [{ role: 'system', content: 'static prefix' }],
        });
        const rendered = renderCompressionPlan(result);

        expect(rendered).toContain('layer0');
        expect(rendered).toContain('Compressible units');
        expect(rendered).toContain('NOT compressible');
        expect(rendered).toContain('If you fold everything above');
        expect(rendered).toMatch(/plan gen 1/);
        expect(rendered).toContain('layer0 (m0000,');
        expect(rendered).not.toContain('u00');
        // Every Layer 1 unit id quoted by the render must exist in the plan.
        for (const unit of result.units.filter((u) => u.source === 'layer1_turn')) {
            expect(rendered).toContain(unit.unitId);
        }
    });

    it('formats ranges and tokens compactly', () => {
        expect(formatUnitRange({ start: 'm00001', end: 'm00001' })).toBe('m00001');
        expect(formatUnitRange({ start: 'm00001', end: 'm00011' })).toBe('m00001–m00011');
        expect(formatPlanTokens(999)).toBe('999');
        expect(formatPlanTokens(18420)).toBe('18.4k');
        expect(formatPlanTokens(999_999)).toBe('1000k');
        expect(formatPlanTokens(120000)).toBe('120k');
    });

    it('normalizes refs and rejects malformed ones', () => {
        expect(normalizeRef('m41')).toBe('m00041');
        expect(normalizeRef(' m00041 ')).toBe('m00041');
        expect(normalizeRef('41')).toBeNull();
        expect(normalizeRef('b0001')).toBeNull();
    });

    it('reports a note when Layer 2 carries a tool call whose result is absent', () => {
        const messages = [...turn('a', 'b'), ...turn('c', 'd'), ...turn('e', 'f')];
        const result = plan(messages, {
            layer2Messages: [
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [{ id: 'tc_tail', name: 'context', arguments: '{}' }],
                },
            ],
        });
        expect(result.notes.join('\n')).toContain('tc_tail');
    });
});
