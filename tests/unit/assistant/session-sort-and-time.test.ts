import { describe, expect, it } from 'vitest';
import {
    AssistantRunner,
    AssistantSessionStore,
    getLastDialogueTimestamp,
    UndoStore,
} from '@/core/assistant';
import { createDefaultSettings } from '@/core/config';
import type { AssistantSession } from '@/core/types';
import { formatAssistantTime, formatFullTimestamp } from '@/ui/assistant/assistant-helpers';
import { createOffMainlineTestBridge } from '../../fixtures/off-mainline-fixtures';
import { ScriptedLLMTransport } from '../../mocks/scripted-llm';

describe('Workbench session sorting by lastMessageAt & Chinese relative delta (#18)', () => {
    it('updates lastMessageAt only on dialogue actions and never on updateSession (rename/mode/connection/toggle)', () => {
        let nowMs = 1_700_000_000_000;
        const store = new AssistantSessionStore({ now: () => nowMs });

        const sOld = store.createSession({ id: 's_old', title: '旧会话', mode: 'chat' });
        nowMs += 10_000;
        const sNew = store.createSession({ id: 's_new', title: '新会话', mode: 'chat' });

        // s_old gets dialogue at t+20s
        nowMs += 10_000;
        const tOldDialogue = nowMs;
        store.appendMessage(sOld.id, {
            id: 'm_old_1',
            role: 'user',
            content: '旧会话提问',
            timestamp: tOldDialogue,
        });

        // s_new gets dialogue later at t+30s -> s_new must be first
        nowMs += 10_000;
        const tNewDialogue = nowMs;
        store.appendMessage(sNew.id, {
            id: 'm_new_1',
            role: 'user',
            content: '新会话提问',
            timestamp: tNewDialogue,
        });

        expect(store.listSessions().map((s) => s.id)).toEqual(['s_new', 's_old']);
        expect(store.getSession('s_old')?.lastMessageAt).toBe(tOldDialogue);
        expect(store.getSession('s_new')?.lastMessageAt).toBe(tNewDialogue);

        // Mutate s_old config (rename, mode, connection, high-risk toggles) much later -> MUST NOT move s_old ahead!
        nowMs += 300_000;
        store.updateSession(sOld.id, {
            title: '重命名后的旧会话',
            mode: 'full',
            stAdminEnabled: true,
            autoApproveAuthor: true,
            autoApproveChatDelete: true,
            connectionId: 'conn_alt',
        });

        const updatedOld = store.getSession(sOld.id);
        expect(updatedOld?.updatedAt).toBe(nowMs);
        expect(updatedOld?.lastMessageAt).toBe(tOldDialogue);
        expect(store.listSessions().map((s) => s.id)).toEqual(['s_new', 's_old']);

        // Real assistant turn update (`touchDialogue: true`) on s_old DOES move s_old to top
        nowMs += 10_000;
        const tOldReply = nowMs;
        store.updateMessage(
            sOld.id,
            'm_old_1',
            (prev) => ({ ...prev, content: `${prev.content} (reply)` }),
            { touchDialogue: true },
        );
        expect(store.getSession(sOld.id)?.lastMessageAt).toBe(tOldReply);
        expect(store.listSessions().map((s) => s.id)).toEqual(['s_old', 's_new']);
    });

    it('resolves getLastDialogueTimestamp fallback order: lastMessageAt -> max message timestamp -> updatedAt', () => {
        const base: Pick<AssistantSession, 'lastMessageAt' | 'messages' | 'updatedAt'> = {
            updatedAt: 5000,
            messages: [
                { id: 'm1', role: 'user', content: 'a', timestamp: 2000 },
                { id: 'm2', role: 'assistant', content: 'b', timestamp: 3500 },
            ],
        };
        // No lastMessageAt -> max message timestamp (3500), NOT updatedAt (5000)
        expect(getLastDialogueTimestamp(base)).toBe(3500);

        // Explicit lastMessageAt wins
        expect(getLastDialogueTimestamp({ ...base, lastMessageAt: 4200 })).toBe(4200);

        // Empty messages -> fallback to updatedAt
        expect(
            getLastDialogueTimestamp({
                updatedAt: 5000,
                messages: [],
            }),
        ).toBe(5000);
    });

    it('updates lastMessageAt during AssistantRunner turn completion while keeping updateSessionConfig neutral', async () => {
        let nowMs = 1_700_000_000_000;
        const bridge = createOffMainlineTestBridge();
        const transport = new ScriptedLLMTransport([
            {
                content: '第一轮完成。',
                usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 8 },
            },
            {
                content: '第二轮完成。',
                usage: { inputTokens: 12, cachedTokens: 0, outputTokens: 8 },
            },
        ]);
        const sessionStore = new AssistantSessionStore({ now: () => nowMs });
        const runner = new AssistantRunner({
            bridge,
            transport,
            settings: createDefaultSettings(),
            sessionStore,
            undoStore: new UndoStore(),
            stream: false,
            now: () => nowMs,
        });

        const s1 = await runner.createSession({ id: 'r_s1', title: '会话一' });
        nowMs += 5_000;
        await runner.sendPrompt(s1.id, '第一轮');
        const s1DialogueTs = runner.getSession(s1.id)?.lastMessageAt ?? 0;
        expect(s1DialogueTs).toBeGreaterThan(0);

        nowMs += 60_000;
        const s2 = await runner.createSession({ id: 'r_s2', title: '会话二' });
        nowMs += 5_000;
        await runner.sendPrompt(s2.id, '第二轮');
        expect(runner.listSessions().map((s) => s.id)).toEqual(['r_s2', 'r_s1']);

        // Renaming / changing mode on r_s1 must not bump r_s1 above r_s2
        nowMs += 120_000;
        await runner.updateSessionConfig(s1.id, { title: '已改名会话一', mode: 'author' });
        expect(runner.getSession(s1.id)?.lastMessageAt).toBe(s1DialogueTs);
        expect(runner.listSessions().map((s) => s.id)).toEqual(['r_s2', 'r_s1']);
    });

    it('formats concise Chinese relative delta buckets and full local timestamp tooltip', () => {
        const now = 1_750_000_000_000;
        const SEC = 1000;
        const MIN = 60 * SEC;
        const HOUR = 60 * MIN;
        const DAY = 24 * HOUR;

        expect(formatAssistantTime(0, now)).toBe('刚刚');
        expect(formatAssistantTime(now + 5 * SEC, now)).toBe('刚刚');
        expect(formatAssistantTime(now, now)).toBe('刚刚');
        expect(formatAssistantTime(now - 59 * SEC, now)).toBe('刚刚');

        expect(formatAssistantTime(now - 60 * SEC, now)).toBe('1分前');
        expect(formatAssistantTime(now - 59 * MIN - 59 * SEC, now)).toBe('59分前');

        expect(formatAssistantTime(now - 1 * HOUR, now)).toBe('1时前');
        expect(formatAssistantTime(now - 23 * HOUR - 59 * MIN, now)).toBe('23时前');

        expect(formatAssistantTime(now - 1 * DAY, now)).toBe('1天前');
        expect(formatAssistantTime(now - 29 * DAY - 23 * HOUR, now)).toBe('29天前');

        expect(formatAssistantTime(now - 30 * DAY, now)).toBe('1月前');
        expect(formatAssistantTime(now - 90 * DAY, now)).toBe('3月前');
        expect(formatAssistantTime(now - 364 * DAY, now)).toBe('12月前');

        expect(formatAssistantTime(now - 365 * DAY, now)).toBe('1年前');
        expect(formatAssistantTime(now - 800 * DAY, now)).toBe('2年前');

        const fixedLocal = new Date(2026, 4, 9, 8, 5, 3).getTime();
        expect(formatFullTimestamp(fixedLocal)).toBe('2026-05-09 08:05:03');
    });
});
