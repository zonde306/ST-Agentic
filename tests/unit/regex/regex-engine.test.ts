import { describe, expect, it, vi } from 'vitest';
import {
    createDefaultSettings,
    normalizePreset,
    normalizeRegexRule,
    normalizeSettings,
} from '@/core/config';
import type { RegexRule } from '@/core/types';
import {
    applyRegexRules,
    applyRegexRulesWithReport,
    compileRegexPattern,
    RegexPipeline,
    ruleMatchesScope,
    ruleMatchesStage,
    shouldApplyRegexRule,
    testRegexRule,
} from '@/core/regex';

function makeRule(overrides: Partial<RegexRule> = {}): RegexRule {
    return {
        id: 'r1',
        name: 'Rule 1',
        pattern: '/foo/g',
        replace: 'bar',
        stage: 'display',
        applyToUser: false,
        applyToAssistant: true,
        enabled: true,
        ...overrides,
    };
}

describe('src/core/regex engine', () => {
    it('compiles /pattern/flags and plain literal text safely', () => {
        const regexCompiled = compileRegexPattern('/<status>([\\s\\S]*?)<\\/status>/gi');
        expect(regexCompiled.ok).toBe(true);
        expect(regexCompiled.isLiteral).toBe(false);
        expect(regexCompiled.regex).toBeInstanceOf(RegExp);
        expect(regexCompiled.regex?.flags).toContain('g');
        expect(regexCompiled.regex?.flags).toContain('i');

        const unescapedInternalSlash = compileRegexPattern('/<think>[\\s\\S]*?</think>/g');
        expect(unescapedInternalSlash.ok).toBe(true);
        expect(unescapedInternalSlash.isLiteral).toBe(false);

        const literalWithMetachars = compileRegexPattern('[DEBUG] (v1.0) $price');
        expect(literalWithMetachars.ok).toBe(true);
        expect(literalWithMetachars.isLiteral).toBe(true);

        const pathLiteral = compileRegexPattern('/state/variables.json');
        expect(pathLiteral.ok).toBe(true);
        expect(pathLiteral.isLiteral).toBe(true);

        const unixPathLiteral = compileRegexPattern('/usr/bin/env');
        expect(unixPathLiteral.ok).toBe(true);
        expect(unixPathLiteral.isLiteral).toBe(true);

        const emptyPattern = compileRegexPattern('');
        expect(emptyPattern.ok).toBe(true);
        expect(emptyPattern.regex).toBeNull();
    });

    it('supports numbered ($1, $2), named ($<name>), and escaped ($$) capture replacements', () => {
        const numbered = testRegexRule(
            { pattern: '/(\\w+)-(\\d+)/g', replace: '$2:$1' },
            'item-12 and box-99',
        );
        expect(numbered).toEqual({
            output: '12:item and 99:box',
            matched: true,
            valid: true,
        });

        const named = testRegexRule(
            { pattern: '/(?<key>[a-z]+)=(?<val>\\d+)/g', replace: '[$<key> -> $<val>]' },
            'hp=85 mp=40',
        );
        expect(named).toEqual({
            output: '[hp -> 85] [mp -> 40]',
            matched: true,
            valid: true,
        });

        const literal = testRegexRule(
            { pattern: '[HP: 100]', replace: '$$100 (full)' },
            'Status [HP: 100] now [HP: 100]',
        );
        expect(literal).toEqual({
            output: 'Status $100 (full) now $100 (full)',
            matched: true,
            valid: true,
        });
    });

    it('filters rules accurately by stage (display, ingest, lore_read) and sender', () => {
        const rules: RegexRule[] = [
            makeRule({
                id: 'display_ai',
                stage: 'display',
                pattern: '/<think>([\\s\\S]*?)<\\/think>/g',
                replace: '[thought: $1]',
                applyToUser: false,
                applyToAssistant: true,
            }),
            makeRule({
                id: 'display_user',
                stage: 'display',
                pattern: '/\\[OOC\\]/g',
                replace: '(OOC)',
                applyToUser: true,
                applyToAssistant: false,
            }),
            makeRule({
                id: 'ingest_ai',
                stage: 'ingest',
                pattern: '/<debug>[\\s\\S]*?<\\/debug>/g',
                replace: '',
                applyToUser: false,
                applyToAssistant: true,
            }),
            makeRule({
                id: 'lore_clean',
                stage: 'lore_read',
                pattern: '/<!--([\\s\\S]*?)-->/g',
                replace: '',
                applyToUser: false,
                applyToAssistant: false,
            }),
            makeRule({
                id: 'disabled_rule',
                stage: 'display',
                pattern: '/secret/g',
                replace: '***',
                applyToUser: true,
                applyToAssistant: true,
                enabled: false,
            }),
        ];

        expect(shouldApplyRegexRule(rules[3], 'lore_read', 'lore')).toBe(true);
        expect(shouldApplyRegexRule(rules[3], 'lore_read', 'assistant')).toBe(false);
        expect(shouldApplyRegexRule(rules[0], 'display', 'lore')).toBe(false);

        const aiDisplayOut = applyRegexRules(
            '<think>plan</think>Hello [OOC] <debug>x</debug> <!--c--> secret',
            rules,
            { stage: 'display', sender: 'assistant' },
        );
        expect(aiDisplayOut).toBe('[thought: plan]Hello [OOC] <debug>x</debug> <!--c--> secret');

        const userDisplayOut = applyRegexRules(
            '<think>plan</think>Hello [OOC] <debug>x</debug>',
            rules,
            { stage: 'display', sender: 'user' },
        );
        expect(userDisplayOut).toBe('<think>plan</think>Hello (OOC) <debug>x</debug>');

        const aiIngestOut = applyRegexRules(
            '<think>plan</think>Hello <debug>internal</debug>',
            rules,
            { stage: 'ingest', sender: 'assistant' },
        );
        expect(aiIngestOut).toBe('<think>plan</think>Hello ');

        const loreOut = applyRegexRules(
            'Lore body <!-- hidden author note --> <debug>keep</debug>',
            rules,
            { stage: 'lore_read', sender: 'lore' },
        );
        expect(loreOut).toBe('Lore body  <debug>keep</debug>');

        // `sender` defaults to `'lore'` for `lore_read` stage when omitted
        expect(
            applyRegexRules('A <!-- note --> B', rules, { stage: 'lore_read' }),
        ).toBe('A  B');
    });

    it('falls back safely without throwing on invalid regex syntax', () => {
        const onError = vi.fn();
        const rules: RegexRule[] = [
            makeRule({
                id: 'broken_bracket',
                name: 'Broken Bracket',
                pattern: '/[unclosed/g',
                replace: 'X',
                stage: 'ingest',
            }),
            makeRule({
                id: 'bad_flag',
                name: 'Bad Flag',
                pattern: '/hello/z',
                replace: 'hi',
                stage: 'ingest',
            }),
            makeRule({
                id: 'dup_flag',
                name: 'Duplicate Flag',
                pattern: '/hello/gg',
                replace: 'hi',
                stage: 'ingest',
            }),
            makeRule({
                id: 'valid_rule',
                name: 'Valid Cleanup',
                pattern: '/world/g',
                replace: 'ST-Agentic',
                stage: 'ingest',
            }),
        ];

        const report = applyRegexRulesWithReport('hello [unclosed world', rules, {
            stage: 'ingest',
            sender: 'assistant',
            onError,
        });

        expect(report.output).toBe('hello [unclosed ST-Agentic');
        expect(report.appliedRuleIds).toEqual(['valid_rule']);
        expect(report.errors).toHaveLength(3);
        expect(report.errors.map((e) => e.ruleId)).toEqual([
            'broken_bracket',
            'bad_flag',
            'dup_flag',
        ]);
        expect(onError).toHaveBeenCalledTimes(3);

        const previewBroken = testRegexRule({ pattern: '/(unclosed/i', replace: 'x' }, 'abc');
        expect(previewBroken.valid).toBe(false);
        expect(previewBroken.matched).toBe(false);
        expect(previewBroken.output).toBe('abc');
        expect(previewBroken.error).toBeTruthy();
    });

    it('RegexPipeline caches compilations and resets global/sticky regex state', () => {
        const pipeline = new RegexPipeline([
            makeRule({
                id: 'sticky_or_global',
                pattern: '/\\d+/gy',
                replace: 'N',
                stage: 'display',
                applyToAssistant: true,
            }),
            makeRule({
                id: 'global_tag',
                pattern: '/\\[(\\w+)\\]/g',
                replace: '<$1>',
                stage: 'display',
                applyToAssistant: true,
            }),
        ]);

        const first = pipeline.run('12 [tag] 34', { stage: 'display', sender: 'assistant' });
        const second = pipeline.run('99 [other]', { stage: 'display', sender: 'assistant' });

        expect(first).toBe('N <tag> 34');
        expect(second).toBe('N <other>');
    });

    it('supports the compact stage, multi-stage rules, and config normalization', () => {
        const compactAssistantRule = normalizeRegexRule({
            id: 'rx_compact_panel',
            name: 'Strip status panel on compact',
            pattern: '/<details>[\\s\\S]*?<\\/details>/g',
            replace: '',
            stage: 'compact',
            applyToUser: false,
            applyToAssistant: true,
            enabled: true,
        });
        expect(compactAssistantRule.stage).toBe('compact');

        const multiStageRule = normalizeRegexRule({
            id: 'rx_multi',
            name: 'Multi stage strip',
            pattern: '/\\[debug\\]/g',
            replace: '',
            stage: 'invalid_stage',
            stages: ['ingest', 'compact', 'compact', 'bogus'],
            applyToUser: true,
            applyToAssistant: true,
        });
        expect(multiStageRule.stages).toEqual(['ingest', 'compact']);
        expect(multiStageRule.stage).toBe('ingest');

        expect(ruleMatchesStage(compactAssistantRule, 'compact')).toBe(true);
        expect(ruleMatchesStage(compactAssistantRule, 'ingest')).toBe(false);
        expect(ruleMatchesStage(multiStageRule, 'ingest')).toBe(true);
        expect(ruleMatchesStage(multiStageRule, 'compact')).toBe(true);
        expect(ruleMatchesStage(multiStageRule, 'display')).toBe(false);

        const pipeline = new RegexPipeline([compactAssistantRule, multiStageRule]);

        // Assistant message during compact runs both rules
        expect(
            pipeline.run('Story <details>HP:100</details> [debug] end', {
                stage: 'compact',
                sender: 'assistant',
            }),
        ).toBe('Story   end');

        // User message during compact skips assistant-only rule, runs user-enabled multi-stage rule
        expect(
            pipeline.run('User <details>keep</details> [debug]', {
                stage: 'compact',
                sender: 'user',
            }),
        ).toBe('User <details>keep</details> ');

        // Omitted sender during compact (bulk chunk) applies enabled compact rules
        expect(
            pipeline.run('Chunk <details>meta</details> [debug]', {
                stage: 'compact',
            }),
        ).toBe('Chunk  ');

        // Multi-stage rule also executes in ingest stage
        expect(
            pipeline.run('Ingest <details>keep</details> [debug]', {
                stage: 'ingest',
                sender: 'assistant',
            }),
        ).toBe('Ingest <details>keep</details> ');

        // Preset normalization preserves compact stage & stages array
        const preset = normalizePreset({
            id: 'p_compact',
            regexRules: [
                {
                    id: 'c1',
                    name: 'Compact only',
                    pattern: '/foo/g',
                    replace: 'bar',
                    stage: 'compact',
                    stages: ['compact', 'display'],
                    applyToAssistant: true,
                },
            ],
        });
        expect(preset.regexRules[0]?.stage).toBe('compact');
        expect(preset.regexRules[0]?.stages).toEqual(['compact', 'display']);
    });

    it('isolates display/ingest/compact rules by RegexScope while keeping lore_read scope-agnostic (#14)', () => {
        const mainImplicitRule = makeRule({
            id: 'rx_main_default',
            stage: 'display',
            pattern: '/\\[MAIN\\]/g',
            replace: '(M)',
            applyToAssistant: true,
        });
        const workbenchRule = makeRule({
            id: 'rx_workbench',
            stage: 'display',
            scope: 'workbench',
            pattern: '/\\[WB\\]/g',
            replace: '(W)',
            applyToAssistant: true,
        });
        const sidegenIngestRule = makeRule({
            id: 'rx_sidegen_ingest',
            stage: 'ingest',
            scope: 'sidegen',
            pattern: '/\\[SG_IN\\]/g',
            replace: '(SI)',
            applyToUser: true,
            applyToAssistant: true,
        });
        const sidegenCompactRule = makeRule({
            id: 'rx_sidegen_compact',
            stage: 'compact',
            scope: 'sidegen',
            pattern: '/\\[SG_CMP\\]/g',
            replace: '',
            applyToAssistant: true,
        });
        const loreReadRule = makeRule({
            id: 'rx_lore_scoped',
            stage: 'lore_read',
            scope: 'workbench',
            pattern: '/<!--lore-->/g',
            replace: '',
            applyToUser: false,
            applyToAssistant: false,
        });

        expect(ruleMatchesScope(mainImplicitRule, 'display')).toBe(true);
        expect(ruleMatchesScope(mainImplicitRule, 'display', 'main')).toBe(true);
        expect(ruleMatchesScope(mainImplicitRule, 'display', 'workbench')).toBe(false);
        expect(ruleMatchesScope(mainImplicitRule, 'display', 'sidegen')).toBe(false);
        expect(ruleMatchesScope(workbenchRule, 'display', 'workbench')).toBe(true);
        expect(ruleMatchesScope(workbenchRule, 'display', 'main')).toBe(false);
        expect(ruleMatchesScope(sidegenCompactRule, 'compact', 'sidegen')).toBe(true);
        expect(ruleMatchesScope(sidegenCompactRule, 'compact', 'main')).toBe(false);
        // lore_read is always unaffected by dialogue scope
        expect(ruleMatchesScope(loreReadRule, 'lore_read', 'main')).toBe(true);
        expect(ruleMatchesScope(loreReadRule, 'lore_read', 'sidegen')).toBe(true);
        expect(ruleMatchesScope(loreReadRule, 'lore_read', 'workbench')).toBe(true);

        const rules = [
            mainImplicitRule,
            workbenchRule,
            sidegenIngestRule,
            sidegenCompactRule,
            loreReadRule,
        ];
        const pipeline = new RegexPipeline(rules);

        const sample = '[MAIN] [WB] [SG_IN] [SG_CMP] <!--lore-->';

        // Default execution scope is 'main'
        expect(pipeline.run(sample, { stage: 'display', sender: 'assistant' })).toBe(
            '(M) [WB] [SG_IN] [SG_CMP] <!--lore-->',
        );
        // Explicit 'workbench' scope runs ONLY workbench rule
        expect(
            pipeline.run(sample, { stage: 'display', sender: 'assistant', scope: 'workbench' }),
        ).toBe('[MAIN] (W) [SG_IN] [SG_CMP] <!--lore-->');
        // Explicit 'sidegen' scope skips main/workbench display rules, runs sidegen ingest/compact
        expect(
            pipeline.run(sample, { stage: 'display', sender: 'assistant', scope: 'sidegen' }),
        ).toBe(sample);
        expect(
            pipeline.run(sample, { stage: 'ingest', sender: 'user', scope: 'sidegen' }),
        ).toBe('[MAIN] [WB] (SI) [SG_CMP] <!--lore-->');
        expect(
            pipeline.run(sample, { stage: 'compact', sender: 'assistant', scope: 'sidegen' }),
        ).toBe('[MAIN] [WB] [SG_IN]  <!--lore-->');
        // lore_read ignores dialogue scope regardless of passed scope
        expect(
            pipeline.run(sample, { stage: 'lore_read', sender: 'lore', scope: 'main' }),
        ).toBe('[MAIN] [WB] [SG_IN] [SG_CMP] ');
        expect(
            pipeline.run(sample, { stage: 'lore_read', sender: 'lore', scope: 'sidegen' }),
        ).toBe('[MAIN] [WB] [SG_IN] [SG_CMP] ');
    });

    it('preserves valid RegexScope values through normalizeRegexRule() and normalizeSettings() while stripping invalid values (#14)', () => {
        const base = createDefaultSettings();
        const presetId = base.currentPresetId;
        const rawInput = {
            ...base,
            presets: {
                ...base.presets,
                [presetId]: {
                    ...base.presets[presetId],
                    regexRules: [
                        {
                            id: 'rx_main',
                            name: 'Main rule',
                            pattern: '/a/g',
                            replace: 'A',
                            stage: 'display',
                            scope: 'main',
                            applyToAssistant: true,
                        },
                        {
                            id: 'rx_wb',
                            name: 'Workbench rule',
                            pattern: '/b/g',
                            replace: 'B',
                            stage: 'display',
                            scope: 'workbench',
                            applyToAssistant: true,
                        },
                        {
                            id: 'rx_sg',
                            name: 'SideGen rule',
                            pattern: '/c/g',
                            replace: 'C',
                            stage: 'ingest',
                            scope: 'sidegen',
                            applyToAssistant: true,
                        },
                        {
                            id: 'rx_omitted',
                            name: 'Legacy omitted scope',
                            pattern: '/d/g',
                            replace: 'D',
                            stage: 'display',
                            applyToAssistant: true,
                        },
                        {
                            id: 'rx_invalid_str',
                            name: 'Invalid string scope',
                            pattern: '/e/g',
                            replace: 'E',
                            stage: 'display',
                            scope: 'invalid_scope',
                            applyToAssistant: true,
                        },
                        {
                            id: 'rx_invalid_type',
                            name: 'Invalid non-string scope',
                            pattern: '/f/g',
                            replace: 'F',
                            stage: 'display',
                            scope: 123,
                            applyToAssistant: true,
                        },
                    ],
                },
            },
        };

        const normalized = normalizeSettings(rawInput);
        const rules = normalized.presets[presetId].regexRules;
        expect(rules.find((r) => r.id === 'rx_main')?.scope).toBe('main');
        expect(rules.find((r) => r.id === 'rx_wb')?.scope).toBe('workbench');
        expect(rules.find((r) => r.id === 'rx_sg')?.scope).toBe('sidegen');
        expect(rules.find((r) => r.id === 'rx_omitted')?.scope).toBeUndefined();
        expect('scope' in (rules.find((r) => r.id === 'rx_omitted') ?? {})).toBe(false);
        expect(rules.find((r) => r.id === 'rx_invalid_str')?.scope).toBeUndefined();
        expect('scope' in (rules.find((r) => r.id === 'rx_invalid_str') ?? {})).toBe(false);
        expect(rules.find((r) => r.id === 'rx_invalid_type')?.scope).toBeUndefined();

        const trimmedRule = normalizeRegexRule({
            id: 'rx_trim',
            name: 'Trimmed scope',
            pattern: '/x/g',
            replace: 'X',
            stage: 'display',
            scope: '  workbench  ',
        });
        expect(trimmedRule.scope).toBe('workbench');
    });
});
