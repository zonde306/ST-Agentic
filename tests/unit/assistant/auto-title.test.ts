import { describe, expect, it } from 'vitest';
import {
    AssistantRunner,
    AssistantSessionStore,
    DEFAULT_ASSISTANT_SESSION_TITLE,
    deriveAutoSessionTitle,
} from '@/core/assistant';
import { createDefaultSettings } from '@/core/config';
import { TrajectoryStore } from '@/core/context';
import { createOffMainlineTestBridge } from '../../fixtures/off-mainline-fixtures';
import { ScriptedLLMTransport } from '../../mocks/scripted-llm';

describe('Workbench Auto-Title from First User Message (#6)', () => {
    it('collapses whitespace/newlines and truncates by Unicode code points at max 28 characters', () => {
        expect(deriveAutoSessionTitle('  你好\n\t世界   雾港  ')).toBe('你好 世界 雾港');

        // Exactly 28 code points -> not truncated
        const exact28 = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八';
        expect(Array.from(exact28)).toHaveLength(28);
        expect(deriveAutoSessionTitle(exact28)).toBe(exact28);

        // 29 code points including astral-plane emoji -> sliced safely to 28 code points + '…'
        const emoji29 = '🚀'.repeat(29);
        const derived = deriveAutoSessionTitle(emoji29)!;
        expect(Array.from(derived)).toHaveLength(29); // 28 emoji + 1 ellipsis
        expect(derived).toBe(`${'🚀'.repeat(28)}…`);
        // No broken UTF-16 lone surrogates
        expect(() => encodeURIComponent(derived)).not.toThrow();

        // Attachment-only fallback uses attachments[0].name
        expect(
            deriveAutoSessionTitle('   \n  ', [
                {
                    id: 'att_1',
                    kind: 'image',
                    name: '雾港旧码头地图高清扫描版_最终修正版本_2026_final.png',
                    mimeType: 'image/png',
                    size: 1234,
                    dataUrl: 'data:image/png;base64,AA==',
                },
            ]),
        ).toBe('雾港旧码头地图高清扫描版_最终修正版本_2026_fin…');
    });

    it('auto-titles uncustomized sessions on first user message only and respects titleCustomized / legacy fallback', async () => {
        const store = new AssistantSessionStore({ persistenceMode: 'memory' });

        // 1. Default created session auto-titles on first user message and ignores second
        const s1 = store.createSession({ mode: 'chat' });
        expect(s1.title).toBe(DEFAULT_ASSISTANT_SESSION_TITLE);
        expect(s1.titleCustomized).toBeUndefined();

        store.appendMessage(s1.id, {
            id: 'u1',
            role: 'user',
            content: '请帮我分析一下\n角色卡里的世界书触发规则为什么没有在第二轮生效？',
            timestamp: 1000,
        });
        const afterFirst = store.getSession(s1.id)!;
        expect(afterFirst.title).toBe('请帮我分析一下 角色卡里的世界书触发规则为什么没有在第二…');
        expect(afterFirst.titleCustomized).toBeUndefined();

        store.appendMessage(s1.id, {
            id: 'u2',
            role: 'user',
            content: '第二条用户消息不应覆盖标题',
            timestamp: 2000,
        });
        expect(store.getSession(s1.id)?.title).toBe(
            '请帮我分析一下 角色卡里的世界书触发规则为什么没有在第二…',
        );

        // 2. Attachment-only first user message falls back to attachments[0].name
        const sAtt = store.createSession({ mode: 'chat' });
        store.appendMessage(sAtt.id, {
            id: 'u_att',
            role: 'user',
            content: '',
            attachments: [
                {
                    id: 'att_img',
                    kind: 'image',
                    name: 'character-card-layout.png',
                    mimeType: 'image/png',
                    size: 512,
                    dataUrl: 'data:image/png;base64,AA==',
                },
            ],
            timestamp: 3000,
        });
        expect(store.getSession(sAtt.id)?.title).toBe('character-card-layout.png');

        // 3. Explicit custom title passed to createSession sets titleCustomized=true and is preserved
        const sCustom = store.createSession({ title: '我的专属写卡室', mode: 'author' });
        expect(sCustom.titleCustomized).toBe(true);
        store.appendMessage(sCustom.id, {
            id: 'u_custom',
            role: 'user',
            content: '这条消息不能覆盖自定义标题',
            timestamp: 4000,
        });
        expect(store.getSession(sCustom.id)?.title).toBe('我的专属写卡室');

        // 4. Manual rename sets titleCustomized=true even if renamed to '新助手会话'
        const sRenamed = store.createSession({ mode: 'chat' });
        const renamed = store.updateSession(sRenamed.id, {
            title: DEFAULT_ASSISTANT_SESSION_TITLE,
        })!;
        expect(renamed.titleCustomized).toBe(true);
        store.appendMessage(sRenamed.id, {
            id: 'u_ren',
            role: 'user',
            content: '手动命名后不应再自动覆盖',
            timestamp: 5000,
        });
        expect(store.getSession(sRenamed.id)?.title).toBe(DEFAULT_ASSISTANT_SESSION_TITLE);

        // 5. End-to-end AssistantRunner.sendPrompt auto-titles default session
        const bridge = createOffMainlineTestBridge();
        const runner = new AssistantRunner({
            bridge,
            transport: new ScriptedLLMTransport([{ content: '好的，已完成检查。' }]),
            trajectoryStore: new TrajectoryStore(),
            settings: createDefaultSettings(),
            stream: false,
        });
        const runnerSession = await runner.createSession({ mode: 'chat' });
        await runner.sendPrompt(runnerSession.id, '帮我排查雾港灯塔线索');
        expect(runner.getSession(runnerSession.id)?.title).toBe('帮我排查雾港灯塔线索');
    });
});
