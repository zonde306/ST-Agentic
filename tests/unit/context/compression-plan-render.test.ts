import { describe, expect, it } from 'vitest';
import { importPreset } from '@/core/config';
import {
    planCompressionUnits,
    renderCompressionPlan,
    renderPromptBlockSync,
} from '@/core/context';
import type { CanonicalMessage, PromptBlock } from '@/core/types';
import presetFixture from '../../fixtures/custom-json-tool-pair-preset.json';

/**
 * Regression fixture for the "custom JSON tool-pair" preset shape (a desensitized excerpt of a
 * real preset): `role: 'custom'` blocks expand into a fake
 * `assistant(tool_calls: context) -> tool` chain plus a trailing user/assistant narrative, and
 * the `tail_assistant` block does the same at the Layer 2 boundary.
 *
 * These tests pin the planner behaviour the model relies on when deciding what to compress.
 */
function loadBlocks(): PromptBlock[] {
    const { presets } = importPreset(presetFixture);
    const agent = presets[0].agents.main;
    if (!agent) {
        throw new Error('fixture preset is missing the main agent');
    }
    return agent.promptBlocks;
}

function blocksByPlacement(placement: PromptBlock['placement']): PromptBlock[] {
    return loadBlocks().filter((block) => block.placement === placement && block.enabled);
}

function renderAll(blocks: readonly PromptBlock[]): CanonicalMessage[] {
    const messages: CanonicalMessage[] = [];
    for (const block of blocks) {
        messages.push(...renderPromptBlockSync(block, {}));
    }
    return messages;
}

function refsFor(count: number): string[] {
    return Array.from({ length: count }, (_, i) => `m${String(i + 1).padStart(5, '0')}`);
}

function narrativeTurn(index: number): CanonicalMessage[] {
    return [
        { role: 'user', content: `第 ${index} 轮玩家发言。` },
        { role: 'assistant', content: `第 ${index} 轮叙事回应。` },
    ];
}

describe('Meowssiah-shaped preset fixture', () => {
    it('exposes the expected custom JSON blocks in prefix/tail placements', () => {
        const prefixIds = blocksByPlacement('prefix').map((b) => b.id);
        const tailIds = blocksByPlacement('tail').map((b) => b.id);

        expect(prefixIds).toEqual(
            expect.arrayContaining([
                'prefix_main',
                'prefix_trigger',
                'prefix_assistant',
                'init_user_prompt',
            ]),
        );
        expect(tailIds).toEqual(expect.arrayContaining(['tail_runtime_meta', 'tail_assistant']));
    });

    it('expands a `custom` prefix block into an assistant(tool_calls)->tool pair, not a single message', () => {
        const prefixMain = loadBlocks().find((b) => b.id === 'prefix_main');
        const tailAssistant = loadBlocks().find((b) => b.id === 'tail_assistant');
        if (!prefixMain || !tailAssistant) {
            throw new Error('fixture missing prefix_main / tail_assistant');
        }

        const prefixMessages = renderPromptBlockSync(prefixMain, {});
        expect(prefixMessages.length).toBeGreaterThanOrEqual(2);
        expect(prefixMessages[0].role).toBe('assistant');
        expect(prefixMessages[0].toolCalls?.[0]?.name).toBe('context');
        expect(prefixMessages[1].role).toBe('tool');
        expect(prefixMessages[1].toolCallId).toBe(prefixMessages[0].toolCalls?.[0]?.id);

        const tailMessages = renderPromptBlockSync(tailAssistant, {});
        expect(tailMessages[0].toolCalls?.[0]?.name).toBe('context');
    });

    it('marks the Layer 0 prefix as forbidden and the Layer 2 tail block as forbidden', () => {
        const layer0 = renderAll(blocksByPlacement('prefix'));
        const layer2 = renderAll(blocksByPlacement('tail'));
        const layer1 = [...narrativeTurn(1), ...narrativeTurn(2), ...narrativeTurn(3)];

        expect(layer0.some((m) => m.toolCalls?.length)).toBe(true);
        expect(layer2.some((m) => m.toolCalls?.length)).toBe(true);

        const plan = planCompressionUnits({
            layer1Refs: refsFor(layer1.length),
            layer1Messages: layer1,
            layer0Messages: layer0,
            layer2Messages: layer2,
        });

        const boundary = plan.units.filter((u) => u.source !== 'layer1_turn');
        expect(boundary).toHaveLength(2);
        expect(boundary.every((u) => u.risk === 'forbidden')).toBe(true);
        expect(boundary.every((u) => u.recoverable === false)).toBe(true);
        // Only the first narrative turn is outside the protected window.
        expect(plan.units.filter((u) => u.source === 'layer1_turn' && u.risk !== 'forbidden')).toHaveLength(1);
    });

    it('folds a Layer 1 group that contains a self-contained injected tool pair as guard', () => {
        // `prefix_main` injects a COMPLETE `assistant(tool_calls) -> tool` pair, so the turn group
        // that starts with it is structurally sound: foldable, but flagged `guard` because the
        // injected context text carries the preset's output protocol (`finish_turn`).
        const injected = renderPromptBlockSync(
            loadBlocks().find((b) => b.id === 'prefix_main')!,
            {},
        );
        const layer1: CanonicalMessage[] = [
            { role: 'user', content: '开场。' },
            ...injected,
            ...narrativeTurn(2),
            ...narrativeTurn(3),
        ];

        const plan = planCompressionUnits({
            layer1Refs: refsFor(layer1.length),
            layer1Messages: layer1,
        });
        const first = plan.units.find((u) => u.source === 'layer1_turn');

        expect(first?.refs).toEqual({ start: 'm00001', end: 'm00003' });
        expect(first?.risk).toBe('guard');
        expect(first?.recoverable).toBe(true);
        expect(first?.reason).toContain('finish_turn');
    });

    it('forbids a Layer 1 group whose injected tool_calls result is missing', () => {
        // Same shape as above but with the `tool` result stripped — a preset author can produce
        // this by hand-writing a `custom` block with only the assistant half.
        const injected = renderPromptBlockSync(
            loadBlocks().find((b) => b.id === 'prefix_main')!,
            {},
        ).filter((m) => m.role !== 'tool');
        const layer1: CanonicalMessage[] = [
            { role: 'user', content: '开场。' },
            ...injected,
            ...narrativeTurn(2),
            ...narrativeTurn(3),
            ...narrativeTurn(4),
        ];

        const plan = planCompressionUnits({
            layer1Refs: refsFor(layer1.length),
            layer1Messages: layer1,
        });
        const first = plan.units.find((u) => u.source === 'layer1_turn');

        expect(first?.risk).toBe('forbidden');
        expect(first?.recoverable).toBe(false);
        expect(first?.reason).toContain('call_init_context_00');
    });

    it('renders a plan the model can act on without counting messages itself', () => {
        const plan = planCompressionUnits({
            layer1Refs: refsFor(6),
            layer1Messages: [...narrativeTurn(1), ...narrativeTurn(2), ...narrativeTurn(3)],
            layer0Messages: renderAll(blocksByPlacement('prefix')),
            layer2Messages: renderAll(blocksByPlacement('tail')),
            generation: 3,
        });
        const rendered = renderCompressionPlan(plan);

        expect(rendered).toContain('plan gen 3');
        expect(rendered).toContain('Compressible units');
        expect(rendered).toContain('u01');
        expect(rendered).toContain('layer0 (m0000');
        expect(rendered).toContain('layer2 tail');
        // The model gets a "if you fold everything" projection, not just per-unit sizes.
        expect(rendered).toMatch(/If you fold everything above: .+ → ~.+/);
    });
});
