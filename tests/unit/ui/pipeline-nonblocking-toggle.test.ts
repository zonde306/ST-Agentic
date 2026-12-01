import { describe, expect, it } from 'vitest';
import { createDefaultSettings, resolveActivePreset } from '@/core/config';
import { DecoratorCompiler, buildWorldInfoTriggerRuleId } from '@/core/triggers';
import type { ClassifiedLoreEntry, Preset, RawLoreEntry, TriggerRule } from '@/core/types';
import {
    inferRuleFromLoreEntry,
    isNonBlockingBarrier,
    resolveEffectiveTriggerBarrier,
} from '@/ui/studio/PipelineView';

function makeRawLore(overrides: Partial<RawLoreEntry>): RawLoreEntry {
    return {
        uid: 10,
        world: 'TestWorld',
        comment: '好感变量结算',
        content: '@@variables_json\n更新角色好感度。',
        keys: [],
        keysecondary: [],
        constant: false,
        selective: false,
        disable: false,
        position: 0,
        depth: 4,
        order: 100,
        role: 0,
        ...overrides,
    };
}

function makeClassified(entry: RawLoreEntry): ClassifiedLoreEntry {
    return {
        entry,
        category: 'dynamic_or_trigger',
        vfsPath: `/lore/${entry.world}/${entry.uid}`,
        slug: `entry_${entry.uid}`,
        decorators: [
            {
                name: '@@variables_json',
                rawArgs: '',
                args: [],
                params: {},
            },
        ],
        cleanContent: '更新角色好感度。',
        charCount: 8,
    };
}

describe('PipelineView per-task non-blocking helpers & WI barrier override integration', () => {
    it('resolves effective barrier using preset.triggerBarrierOverrides over base rule barrier', () => {
        const preset = resolveActivePreset(createDefaultSettings());
        const rule: Pick<TriggerRule, 'id' | 'barrier'> = {
            id: 'tr_vars',
            barrier: 'turn',
        };

        expect(resolveEffectiveTriggerBarrier(rule, preset)).toBe('turn');
        expect(isNonBlockingBarrier('turn')).toBe(false);
        expect(isNonBlockingBarrier('self')).toBe(true);
        expect(isNonBlockingBarrier('none')).toBe(true);

        const overriddenPreset: Preset = {
            ...preset,
            triggerBarrierOverrides: {
                tr_vars: 'self',
            },
        };
        expect(resolveEffectiveTriggerBarrier(rule, overriddenPreset)).toBe('self');
        expect(isNonBlockingBarrier(resolveEffectiveTriggerBarrier(rule, overriddenPreset))).toBe(true);
    });

    it('infers base compiled barrier for scanned WI entries and respects triggerBarrierOverrides in DecoratorCompiler', () => {
        const preset = resolveActivePreset(createDefaultSettings());
        const blockingEntry = makeRawLore({
            uid: 101,
            content: '@@variables_json\n请更新变量。',
        });
        const nonBlockingEntry = makeRawLore({
            uid: 102,
            comment: '非阻塞变量',
            content: '@@variables_json\n@@nowait\n请异步更新变量。',
        });

        const baseBlocking = inferRuleFromLoreEntry(makeClassified(blockingEntry), preset);
        const baseNonBlocking = inferRuleFromLoreEntry(makeClassified(nonBlockingEntry), preset);

        expect(baseBlocking.id).toBe(buildWorldInfoTriggerRuleId('TestWorld', 101));
        expect(baseBlocking.barrier).toBe('turn');
        expect(baseNonBlocking.barrier).toBe('self');

        const compiler = new DecoratorCompiler();
        const presetWithOverrides: Preset = {
            ...preset,
            triggerBarrierOverrides: {
                [baseBlocking.id]: 'self',
                [baseNonBlocking.id]: 'turn',
            },
        };
        const compiled = compiler.compile([blockingEntry, nonBlockingEntry], {
            preset: presetWithOverrides,
        });
        const compiledBlocking = compiled.triggers.find((t) => t.id === baseBlocking.id);
        const compiledNonBlocking = compiled.triggers.find((t) => t.id === baseNonBlocking.id);
        expect(compiledBlocking?.barrier).toBe('self');
        expect(compiledNonBlocking?.barrier).toBe('turn');
    });
});
