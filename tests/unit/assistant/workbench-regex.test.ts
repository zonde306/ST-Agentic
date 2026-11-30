import { describe, expect, it } from 'vitest';
import {
    applyWorkbenchRegex,
    AssistantRunner,
    AssistantSessionStore,
    filterWorkbenchRegexRules,
    toAssistantThreadId,
    UndoStore,
} from '@/core/assistant';
import { createDefaultSettings, resolveActivePreset } from '@/core/config';
import type { RegexRule } from '@/core/types';
import { createOffMainlineTestBridge } from '../../fixtures/off-mainline-fixtures';
import { ScriptedLLMTransport } from '../../mocks/scripted-llm';

function makeScopedRule(rule: RegexRule & { scope?: string }): RegexRule {
    return rule as RegexRule;
}

describe('Workbench-scoped regex pipeline (#14)', () => {
    it('filters strictly to scope === "workbench" and ignores main, sidegen, and omitted scopes', () => {
        const rules: RegexRule[] = [
            makeScopedRule({
                id: 'wb_display',
                name: 'Workbench Display',
                enabled: true,
                scope: 'workbench',
                stage: 'display',
                pattern: '/<hidden>[\\s\\S]*?<\\/hidden>/g',
                replace: '',
                applyToUser: true,
                applyToAssistant: true,
            }),
            makeScopedRule({
                id: 'main_display',
                name: 'Main Display',
                enabled: true,
                scope: 'main',
                stage: 'display',
                pattern: 'KEEP_ME',
                replace: 'BROKEN_MAIN',
                applyToUser: true,
                applyToAssistant: true,
            }),
            makeScopedRule({
                id: 'sidegen_display',
                name: 'SideGen Display',
                enabled: true,
                scope: 'sidegen',
                stage: 'display',
                pattern: 'KEEP_ME',
                replace: 'BROKEN_SIDEGEN',
                applyToUser: true,
                applyToAssistant: true,
            }),
            {
                id: 'legacy_unscoped',
                name: 'Legacy Unscoped (defaults to main)',
                enabled: true,
                stage: 'display',
                pattern: 'KEEP_ME',
                replace: 'BROKEN_DEFAULT',
                applyToUser: true,
                applyToAssistant: true,
            },
        ];

        expect(filterWorkbenchRegexRules(rules).map((r) => r.id)).toEqual(['wb_display']);
        expect(
            applyWorkbenchRegex('KEEP_ME <hidden>secret</hidden>', rules, 'display', 'assistant'),
        ).toBe('KEEP_ME ');
    });

    it('applies workbench ingest regex when appending to trajectory while preserving raw UI messages and append-only KV cache invariance', async () => {
        const settings = createDefaultSettings();
        const preset = resolveActivePreset(settings)!;
        preset.regexRules = [
            makeScopedRule({
                id: 'wb_ingest_user',
                name: 'Strip user debug tag on ingest',
                enabled: true,
                scope: 'workbench',
                stage: 'ingest',
                pattern: '/\\[U_NOISE\\]\\s*/g',
                replace: '',
                applyToUser: true,
                applyToAssistant: false,
            }),
            makeScopedRule({
                id: 'wb_ingest_ast',
                name: 'Strip assistant meta tag on ingest',
                enabled: true,
                scope: 'workbench',
                stage: 'ingest',
                pattern: '/<meta>[\\s\\S]*?<\\/meta>/g',
                replace: '',
                applyToUser: false,
                applyToAssistant: true,
            }),
            makeScopedRule({
                id: 'main_ingest_ignored',
                name: 'Main ingest rule must not run in workbench',
                enabled: true,
                scope: 'main',
                stage: 'ingest',
                pattern: '重要设定',
                replace: '被主线错误替换',
                applyToUser: true,
                applyToAssistant: true,
            }),
            {
                id: 'unscoped_ingest_ignored',
                name: 'Omitted-scope ingest rule must not run in workbench',
                enabled: true,
                stage: 'ingest',
                pattern: '重要设定',
                replace: '被默认作用域错误替换',
                applyToUser: true,
                applyToAssistant: true,
            },
        ];

        const bridge = createOffMainlineTestBridge();
        const transport = new ScriptedLLMTransport([
            {
                content: '已理解重要设定。<meta>不应进入轨迹的元信息</meta>',
                usage: { inputTokens: 100, cachedTokens: 0, outputTokens: 20 },
            },
            {
                content: '第二轮基于第一轮轨迹继续回答。',
                usage: { inputTokens: 140, cachedTokens: 90, outputTokens: 18 },
            },
        ]);

        const sessionStore = new AssistantSessionStore({ persistenceMode: 'memory' });
        const runner = new AssistantRunner({
            bridge,
            transport,
            settings: () => settings,
            sessionStore,
            undoStore: new UndoStore(),
            stream: false,
        });

        const session = await runner.createSession({ title: 'Ingest 正则测试', mode: 'chat' });
        await runner.sendPrompt(session.id, '[U_NOISE] 请帮我核对重要设定');

        // 1. Turn 1 LLM request received user message transformed by workbench ingest regex ONLY
        const req1User = transport.requests[0].messages.find((m) => m.role === 'user');
        expect(req1User?.content).toBe('请帮我核对重要设定');

        // 2. TrajectoryStore Layer 1 stores ingested user & assistant messages (meta stripped, main rule ignored)
        const threadId = toAssistantThreadId(session.id);
        const layer1AfterTurn1 = sessionStore.trajectoryStore.getMessages(threadId);
        expect(layer1AfterTurn1).toHaveLength(2);
        expect(layer1AfterTurn1[0].content).toBe('请帮我核对重要设定');
        expect(layer1AfterTurn1[1].content).toBe('已理解重要设定。');

        // 3. Raw UI session.messages MUST stay completely unmutated (for edit / copy / display)
        const storedSession1 = runner.getSession(session.id)!;
        expect(storedSession1.messages[0].content).toBe('[U_NOISE] 请帮我核对重要设定');
        expect(storedSession1.messages[1].content).toBe(
            '已理解重要设定。<meta>不应进入轨迹的元信息</meta>',
        );

        // 4. Append-only KV Cache invariance: mutating regex rules before Turn 2 must NEVER mutate Turn 1 in Layer 1
        preset.regexRules = [
            makeScopedRule({
                id: 'wb_ingest_changed',
                name: 'New rule added on Turn 2',
                enabled: true,
                scope: 'workbench',
                stage: 'ingest',
                pattern: '重要设定',
                replace: '新替换词',
                applyToUser: true,
                applyToAssistant: true,
            }),
        ];

        await runner.sendPrompt(session.id, '补充一条重要设定');

        const layer1AfterTurn2 = sessionStore.trajectoryStore.getMessages(threadId);
        expect(layer1AfterTurn2).toHaveLength(4);
        // Historical Turn 1 prefix is strictly immutable (KV cache preserved!)
        expect(layer1AfterTurn2[0].content).toBe('请帮我核对重要设定');
        expect(layer1AfterTurn2[1].content).toBe('已理解重要设定。');
        // Newly ingested Turn 2 user message gets the new workbench ingest rule
        expect(layer1AfterTurn2[2].content).toBe('补充一条新替换词');
        // Raw Turn 2 UI message stays unmutated
        expect(runner.getSession(session.id)!.messages[2].content).toBe('补充一条重要设定');
    });
});
