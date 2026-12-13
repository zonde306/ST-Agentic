import { describe, expect, it } from 'vitest';
import {
    AgenticCompactor,
    AGENTIC_MACRO_NAMES,
    buildAgenticHeaderMessages,
    buildAgenticMacroOverrides,
    computeLayer0StaticFingerprint,
    createEmptyLedger,
    estimateBlocksSavedTokens,
    referencesAgenticMacros,
    resolveAgenticBlockPlacement,
    splitRenderedBlocks,
    usesAgenticMacroPlacement,
    TrajectoryStore,
} from '@/core/context';
import type { AgentProfile, CanonicalMessage } from '@/core/types';

const AGENT = 'main';

function turn(userText: string, assistantText: string): CanonicalMessage[] {
    return [
        { role: 'user', content: userText },
        { role: 'assistant', content: assistantText },
    ];
}

function buildStore(): TrajectoryStore {
    const store = new TrajectoryStore();
    for (const [user, assistant] of [
        ['第一轮：抵达山谷。', '雾很重。'],
        ['第二轮：与守卫交涉。', '守卫要求通行证。'],
        ['第三轮：交出信件。', '守卫放行。'],
        ['第四轮：进入集市。', '集市喧闹。'],
    ] as const) {
        store.appendTurn(turn(user, assistant), AGENT);
    }
    return store;
}

async function committedLedger() {
    const store = buildStore();
    const compactor = new AgenticCompactor({ store, agentId: AGENT });
    compactor.stageFold({ content: 'm00001–m00002 开局\n抵达山谷，雾很重。' });
    await compactor.commitPending();
    return compactor.getLedger();
}

describe('agentic macros · detection', () => {
    it('recognises every macro name, with or without inner spaces', () => {
        for (const name of AGENTIC_MACRO_NAMES) {
            expect(referencesAgenticMacros(`{{${name}}}`)).toBe(true);
            expect(referencesAgenticMacros(`{{ ${name} }}`)).toBe(true);
        }
        expect(referencesAgenticMacros('{{lastUserMessage}}')).toBe(false);
        expect(referencesAgenticMacros('plain text')).toBe(false);
    });

    it('only counts PREFIX blocks for placement (a tail hint must not hijack it)', () => {
        expect(usesAgenticMacroPlacement([
            { placement: 'prefix', content: '{{agenticBlocks}}' },
        ])).toBe(true);
        expect(usesAgenticMacroPlacement([
            { placement: 'tail', content: '{{agenticBlocks}}' },
        ])).toBe(false);
        // Absent placement is treated as prefix (matches the renderer default).
        expect(usesAgenticMacroPlacement([{ content: '{{agenticBlocks}}' }])).toBe(true);
        expect(usesAgenticMacroPlacement(undefined)).toBe(false);
    });

    it('defaults to header placement so old presets behave unchanged', () => {
        expect(resolveAgenticBlockPlacement({ promptBlocks: [] })).toBe('header');
        expect(resolveAgenticBlockPlacement({ promptBlocks: undefined })).toBe('header');
        expect(resolveAgenticBlockPlacement({
            promptBlocks: [{ placement: 'prefix', content: '{{agenticBlocks}}' }],
        })).toBe('macro');
    });
});

describe('agentic macros · overrides', () => {
    it('always supplies every key (so no literal {{...}} leaks into the prompt)', async () => {
        const ledger = await committedLedger();
        const overrides = buildAgenticMacroOverrides({ ledger });
        for (const name of AGENTIC_MACRO_NAMES) {
            expect(overrides[name]).toBeTypeOf('string');
        }
        expect(overrides.agenticBlockCount).toBe('1');
        expect(overrides.agenticBlocks).toContain('<context-block id="b0001"');
        expect(overrides.agenticBlocks).toContain('抵达山谷');
    });

    it('emits empty strings rather than undefined when nothing is folded', () => {
        const overrides = buildAgenticMacroOverrides({ ledger: createEmptyLedger() });
        expect(overrides.agenticBlocks).toBe('');
        expect(overrides.agenticBlocksTail).toBe('');
        expect(overrides.agenticBlockCount).toBe('0');
        expect(overrides.agenticLastBlock).toBe('');
        expect(overrides.agenticTokensSaved).toBe('0');
        expect(overrides.agenticPlan).toBe('');
    });

    it('tail variant omits the per-block recall footer (cheap re-injection)', async () => {
        const ledger = await committedLedger();
        const overrides = buildAgenticMacroOverrides({ ledger });
        expect(overrides.agenticBlocksTail).toContain('<context-block');
        expect(overrides.agenticBlocksTail).not.toContain('decompress_context');
        expect(overrides.agenticBlocks).toContain('decompress_context');
    });

    it('agenticLastBlock names the newest block', async () => {
        const ledger = await committedLedger();
        const overrides = buildAgenticMacroOverrides({ ledger });
        expect(overrides.agenticLastBlock).toContain('b0001');
        expect(overrides.agenticLastBlock).toContain('m00001');
    });

    it('only includes the plan when asked', async () => {
        const ledger = await committedLedger();
        expect(buildAgenticMacroOverrides({ ledger, planText: 'PLAN-TEXT' }).agenticPlan).toBe('');
        expect(buildAgenticMacroOverrides({
            ledger,
            includePlan: true,
            planText: 'PLAN-TEXT',
        }).agenticPlan).toBe('PLAN-TEXT');
    });

    it('reports saved tokens as before-minus-after, never negative', async () => {
        const ledger = await committedLedger();
        const saved = estimateBlocksSavedTokens(ledger.blocks);
        expect(saved).toBeGreaterThanOrEqual(0);
        expect(estimateBlocksSavedTokens([])).toBe(0);
    });
});

describe('agentic macros · round trip', () => {
    it('splitRenderedBlocks recovers each block from a rendered macro', async () => {
        const ledger = await committedLedger();
        const rendered = buildAgenticMacroOverrides({ ledger }).agenticBlocks;
        const chunks = splitRenderedBlocks(rendered);
        expect(chunks).toHaveLength(1);
        expect(chunks[0]).toContain('id="b0001"');
        expect(splitRenderedBlocks('')).toEqual([]);
        expect(splitRenderedBlocks('no blocks here')).toEqual([]);
    });

    it('buildAgenticHeaderMessages matches what commitPending would have hoisted', async () => {
        const ledger = await committedLedger();
        const headers = buildAgenticHeaderMessages(ledger);
        expect(headers).toHaveLength(1);
        expect(headers[0].role).toBe('system');
        expect(String(headers[0].content)).toContain('id="b0001"');
    });
});

describe('agentic macros · static prefix fingerprint', () => {
    function fingerprint(promptBlocks: AgentProfile['promptBlocks']): string {
        return computeLayer0StaticFingerprint({
            agent: { promptBlocks } as unknown as Pick<AgentProfile, 'promptBlocks'>,
        });
    }

    it('changes when a block starts referencing {{agenticBlocks}}', () => {
        const without = fingerprint([
            { id: 'p1', name: 'p1', role: 'system', placement: 'prefix', content: 'Base rules.', enabled: true },
        ]);
        const withMacro = fingerprint([
            { id: 'p1', name: 'p1', role: 'system', placement: 'prefix', content: 'Base rules.\n{{agenticBlocks}}', enabled: true },
        ]);
        expect(withMacro).not.toBe(without);
    });

    it('is stable when nothing relevant changes', () => {
        const blocks = [
            { id: 'p1', name: 'p1', role: 'system', placement: 'prefix', content: '{{agenticBlocks}}', enabled: true },
        ] as AgentProfile['promptBlocks'];
        expect(fingerprint(blocks)).toBe(fingerprint(blocks));
    });
});

describe('agentic macros · macro placement defers to the preset', () => {
    it('does not hoist headers when a prefix block owns them', async () => {
        const store = buildStore();
        const before = JSON.stringify(store.getMessages(AGENT));
        const compactor = new AgenticCompactor({
            store,
            agentId: AGENT,
            blockPlacement: 'macro',
        });
        compactor.stageFold({ content: 'm00001–m00002 开局\n抵达山谷，雾很重。' });
        const result = await compactor.commitPending();

        expect(result.committed).toHaveLength(1);
        expect(result.applyCompaction).toBe(false);
        expect(JSON.stringify(store.getMessages(AGENT))).toBe(before);
        // The block is still addressable and still renders through the macro.
        const overrides = buildAgenticMacroOverrides({ ledger: compactor.getLedger() });
        expect(overrides.agenticBlocks).toContain('抵达山谷');
    });

    it('infers macro placement from prompt blocks when not passed explicitly', async () => {
        const store = buildStore();
        const compactor = new AgenticCompactor({
            store,
            agentId: AGENT,
            promptBlocks: [{ placement: 'prefix', content: '{{agenticBlocks}}' }],
        });
        compactor.stageFold({ content: 'm00001–m00002 开局\n抵达山谷，雾很重。' });
        const result = await compactor.commitPending();
        expect(result.applyCompaction).toBe(false);
        expect(store.getCompactionHeaderCount(AGENT)).toBe(0);
    });
});
