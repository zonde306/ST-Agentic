import { describe, expect, it } from 'vitest';
import {
    ASSISTANT_SESSIONS_STORAGE_KEY,
    ASSISTANT_TRAJECTORIES_STORAGE_KEY,
    AssistantSessionStore,
    createGlobalAssistantRuntime,
    toAssistantThreadId,
} from '@/core/assistant';
import { createDefaultSettings } from '@/core/config';
import { AGENTIC_TRAJECTORIES_KEY, TrajectoryStore } from '@/core/context';
import type { AssistantSession } from '@/core/types';
import { AppStore } from '@/ui/store/app-store';
import { createOffMainlineTestBridge } from '../../fixtures/off-mainline-fixtures';
import { ScriptedLLMTransport } from '../../mocks/scripted-llm';

describe('Workbench Global Persistence & Cross-Chat Safety (#8)', () => {
    it('persists sessions and assistant:* trajectories globally in extension_data across CHAT_CHANGED and cleans up on delete', async () => {
        const bridge = createOffMainlineTestBridge();
        bridge.metadata = { chat_id: 'chat_alpha' };

        const transport = new ScriptedLLMTransport([
            {
                content: '第一轮全局回答，包含关键分析。',
                usage: { inputTokens: 320, cachedTokens: 0, outputTokens: 28 },
            },
            {
                content: '切换到聊天 B 后的第二轮续聊回答。',
                usage: { inputTokens: 450, cachedTokens: 300, outputTokens: 32 },
            },
        ]);

        const runtime1 = createGlobalAssistantRuntime({
            bridge,
            transport,
            settings: createDefaultSettings(),
            stream: false,
        });
        await runtime1.load();

        const session = await runtime1.runner.createSession({
            title: '全局协作会话',
            mode: 'chat',
        });
        await runtime1.runner.sendPrompt(session.id, '帮我总结当前思路');

        const threadId = toAssistantThreadId(session.id);
        expect(runtime1.trajectoryStore.getMessages(threadId)).toHaveLength(2);
        expect(bridge.extensionData.has(ASSISTANT_SESSIONS_STORAGE_KEY)).toBe(true);
        expect(bridge.extensionData.has(ASSISTANT_TRAJECTORIES_STORAGE_KEY)).toBe(true);
        // Must NOT pollute chat_metadata with global assistant sessions
        expect(bridge.metadata[ASSISTANT_SESSIONS_STORAGE_KEY]).toBeUndefined();

        // Simulate ST switching to Chat B (completely empty chat_metadata)
        bridge.metadata = { chat_id: 'chat_beta' };
        runtime1.runner.onChatChanged();
        await runtime1.load();

        expect(runtime1.runner.listSessions()).toHaveLength(1);
        expect(runtime1.runner.getSession(session.id)?.messages).toHaveLength(2);
        expect(runtime1.trajectoryStore.getMessages(threadId)).toHaveLength(2);

        // Continue chatting in the same global session from Chat B
        await runtime1.runner.sendPrompt(session.id, '继续刚才的话题');
        expect(runtime1.trajectoryStore.getMessages(threadId)).toHaveLength(4);

        // Cold reload into a brand-new runtime on the same bridge (still in Chat B)
        const runtime2 = createGlobalAssistantRuntime({
            bridge,
            transport: new ScriptedLLMTransport([]),
            settings: createDefaultSettings(),
            stream: false,
        });
        await runtime2.load();

        expect(runtime2.runner.listSessions()).toHaveLength(1);
        expect(runtime2.runner.getSession(session.id)?.messages).toHaveLength(4);
        expect(runtime2.trajectoryStore.getMessages(threadId)).toHaveLength(4);

        // Deleting the session also removes its trajectory thread from global extension_data
        await runtime2.runner.deleteSession(session.id);
        expect(runtime2.trajectoryStore.hasThread(threadId)).toBe(false);

        const runtime3 = createGlobalAssistantRuntime({
            bridge,
            transport: new ScriptedLLMTransport([]),
            settings: createDefaultSettings(),
            stream: false,
        });
        await runtime3.load();
        expect(runtime3.runner.listSessions()).toEqual([]);
        expect(runtime3.trajectoryStore.hasThread(threadId)).toBe(false);
    });

    it('migrates non-empty legacy chat_metadata sessions and trajectories seamlessly without resurrecting deleted ones', async () => {
        const bridge = createOffMainlineTestBridge();
        const legacySession: AssistantSession = {
            id: 'ast_legacy_1',
            title: '旧版聊天内会话',
            mode: 'chat',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'inherit',
            updatedAt: 1732300000000,
            messages: [
                { id: 'u1', role: 'user', content: '旧问题', timestamp: 1732300000000 },
                { id: 'a1', role: 'assistant', content: '旧回答', timestamp: 1732300001000 },
            ],
        };
        const legacyEmptySession: AssistantSession = {
            id: 'ast_legacy_empty',
            title: '空旧会话',
            mode: 'chat',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'inherit',
            updatedAt: 1732300002000,
            messages: [],
        };

        const legacyTraj = new TrajectoryStore();
        legacyTraj.appendTurn(
            [
                { role: 'user', content: '旧问题' },
                { role: 'assistant', content: '旧回答' },
            ],
            toAssistantThreadId(legacySession.id),
        );

        bridge.metadata = {
            chat_id: 'chat_legacy',
            [ASSISTANT_SESSIONS_STORAGE_KEY]: [legacySession, legacyEmptySession],
            [AGENTIC_TRAJECTORIES_KEY]: legacyTraj.serialize(),
        };

        const store = new AssistantSessionStore({
            bridge,
            trajectoryStore: new TrajectoryStore(),
            persistenceMode: 'extension_data',
        });

        const loaded = await store.load();
        // Only non-empty legacy session is migrated; empty legacy session is skipped
        expect(loaded.map((s) => s.id)).toEqual(['ast_legacy_1']);
        expect(store.trajectoryStore.getMessages(toAssistantThreadId('ast_legacy_1'))).toHaveLength(
            2,
        );
        // Legacy chat_metadata key is cleared after successful migration
        expect(bridge.metadata[ASSISTANT_SESSIONS_STORAGE_KEY]).toBeUndefined();

        // Deleting migrated session and calling load() again does NOT resurrect it
        store.deleteSession('ast_legacy_1');
        await store.flush();
        const reloaded = await store.load();
        expect(reloaded).toEqual([]);
    });

    it('saves interruptedCheckpoint (user_stop) on global session when CHAT_CHANGED aborts a mid-stream turn and clears old approvals', async () => {
        const bridge = createOffMainlineTestBridge();
        bridge.metadata = { chat_id: 'chat_A' };

        let releaseStream!: () => void;
        let streamAttempt = 0;
        const transport = {
            async complete() {
                return {
                    content: '',
                    toolCalls: [],
                    usage: {
                        inputTokens: 0,
                        cachedTokens: 0,
                        outputTokens: 0,
                        totalTokens: 0,
                        cacheHitRate: 0,
                    },
                };
            },
            async *stream(req: { signal?: AbortSignal }) {
                streamAttempt += 1;
                if (streamAttempt === 1) {
                    yield { type: 'text_delta' as const, textDelta: '聊天A中已输出的前半段' };
                    await new Promise<void>((resolve) => {
                        releaseStream = resolve;
                        req.signal?.addEventListener('abort', () => resolve(), { once: true });
                    });
                    throw new Error('Aborted by chat switch');
                }
                yield { type: 'text_delta' as const, textDelta: '——聊天B中续写完成的后半段' };
                yield {
                    type: 'usage' as const,
                    usage: {
                        inputTokens: 120,
                        cachedTokens: 60,
                        outputTokens: 20,
                        totalTokens: 140,
                        cacheHitRate: 0.5,
                    },
                };
                yield { type: 'done' as const, finishReason: 'stop' };
            },
            async listModels() {
                return [];
            },
        };

        const globalRuntime = createGlobalAssistantRuntime({
            bridge,
            transport: transport as never,
            settings: createDefaultSettings(),
            stream: true,
        });
        await globalRuntime.load();

        const appStore = new AppStore({ assistantRuntime: globalRuntime.runner });
        const session = await globalRuntime.runner.createSession({
            title: '跨聊天续写测试',
            mode: 'chat',
        });
        await appStore.refreshAssistantState();
        appStore.openAssistantSession(session.id);

        // Seed a pending approval on Chat A so we verify it is cleared on CHAT_CHANGED
        globalRuntime.runner.approvalGate.create({
            sessionId: session.id,
            messageId: 'pending_msg_old',
            toolCallId: 'tc_old_1',
            toolName: 'card_patch_active',
            riskLevel: 'medium',
            mandatoryConfirm: false,
            title: '旧聊天审批',
            summary: '应在切换聊天时清理',
            targetLabel: 'card',
            rawContent: '{}',
            diffLines: [],
            args: {},
        });
        await appStore.refreshAssistantState();
        expect(appStore.getSnapshot().assistantPendingApprovals).toHaveLength(1);

        const turnPromise = globalRuntime.runner.sendPrompt(session.id, '帮我写一段长文本');
        await new Promise((r) => setTimeout(r, 20));

        // Simulate SillyTavern CHAT_CHANGED to Chat B mid-stream
        bridge.metadata = { chat_id: 'chat_B' };
        appStore.abortAssistantStream(undefined, { silentToast: true, chatChanged: true });
        globalRuntime.runner.onChatChanged();
        await globalRuntime.load();
        await appStore.refreshAssistantState();

        releaseStream();
        await turnPromise;
        await appStore.refreshAssistantState();

        // AppStore preserved global session and selection, cleared old approvals
        expect(appStore.getSnapshot().selectedAssistantSessionId).toBe(session.id);
        expect(appStore.getSnapshot().assistantSessions).toHaveLength(1);
        expect(appStore.getSnapshot().assistantPendingApprovals).toEqual([]);

        // Global session persisted interruptedCheckpoint ('user_stop') with partialContent
        const saved = globalRuntime.runner.getSession(session.id);
        expect(saved?.interruptedCheckpoint?.reason).toBe('user_stop');
        expect(saved?.interruptedCheckpoint?.partialContent).toBe('聊天A中已输出的前半段');
        const lastMsg = saved?.messages[saved.messages.length - 1];
        expect(lastMsg?.interrupted).toBe(true);
        expect(lastMsg?.errorCode).toBe('user_stop');
        expect(lastMsg?.canContinue).toBe(true);

        // Can seamlessly continue the interrupted global session in Chat B
        const continued = await globalRuntime.runner.continueLastMessage(session.id);
        expect(continued.content).toBe('聊天A中已输出的前半段——聊天B中续写完成的后半段');
        expect(continued.interrupted).toBeFalsy();
    });

    it('blocks cross-chat undo for chat-bound edits while allowing global/WI edits anywhere', async () => {
        const bridge = createOffMainlineTestBridge();
        const chatAMeta: Record<string, unknown> = { chat_id: 'chat_origin_A' };
        const chatBMeta: Record<string, unknown> = { chat_id: 'chat_other_B' };
        bridge.metadata = chatAMeta;

        const transport = new ScriptedLLMTransport([
            // Turn 1 (Chat A): edit chat message, patch chat variable, patch global variable, write workspace file, upsert WI entry
            {
                content: '',
                toolCalls: [
                    {
                        id: 'tc_chat_edit',
                        name: 'chat_edit_message',
                        arguments: JSON.stringify({
                            target: { messageId: 1, swipeId: 0 },
                            newText: '在聊天A改写后的楼层内容',
                        }),
                    },
                    {
                        id: 'tc_chat_var',
                        name: 'patch_variables',
                        arguments: JSON.stringify({
                            scope: 'chat',
                            json_merge: { chapter: 2 },
                        }),
                    },
                    {
                        id: 'tc_global_var',
                        name: 'patch_variables',
                        arguments: JSON.stringify({
                            scope: 'global',
                            json_merge: { globalFlag: 'on' },
                        }),
                    },
                    {
                        id: 'tc_vfs_ws',
                        name: 'write_file',
                        arguments: JSON.stringify({
                            path: '/workspace/notes.md',
                            content: '聊天A的工作区笔记',
                        }),
                    },
                    {
                        id: 'tc_wi_entry',
                        name: 'wi_upsert_primary_entry',
                        arguments: JSON.stringify({
                            uid: 7,
                            comment: '更新世界书规则',
                            keys: ['规则'],
                            content: '新的世界书正文',
                        }),
                    },
                ],
            },
            {
                content: '已在聊天 A 完成所有修改。',
            },
        ]);

        const runtime = createGlobalAssistantRuntime({
            bridge,
            transport,
            settings: createDefaultSettings(),
            stream: false,
        });
        await runtime.load();

        const session = await runtime.runner.createSession({
            title: '跨聊天撤销安全测试',
            mode: 'author',
            autoApproveAuthor: true,
        });

        await runtime.runner.sendPrompt(session.id, '执行各项编辑');

        const records = runtime.runner.listUndoRecords(session.id);
        const chatMsgUndo = records.find((r) => r.toolName === 'chat_edit_message')!;
        const chatVarUndo = records.find(
            (r) => r.toolName === 'patch_variables' && r.snapshot.scope === 'chat',
        )!;
        const globalVarUndo = records.find(
            (r) => r.toolName === 'patch_variables' && r.snapshot.scope === 'global',
        )!;
        const vfsUndo = records.find((r) => r.toolName === 'write_file')!;
        const wiUndo = records.find((r) => r.toolName === 'wi_upsert_primary_entry')!;

        expect(chatMsgUndo.chatKey).toContain('chat_origin_A');
        expect(chatVarUndo.chatKey).toContain('chat_origin_A');
        expect(vfsUndo.chatKey).toContain('chat_origin_A');
        // Global variables & World Info edits are NOT chat-bound
        expect(globalVarUndo.chatKey).toBeUndefined();
        expect(wiUndo.chatKey).toBeUndefined();

        // Switch to Chat B
        bridge.metadata = chatBMeta;
        runtime.runner.onChatChanged();
        await runtime.load();

        // Attempting to undo chat-bound edits from Chat B MUST fail safely with a clear message
        const blockedChatMsg = await runtime.runner.undo(chatMsgUndo.id);
        expect(blockedChatMsg.ok).toBe(false);
        expect(blockedChatMsg.status).toBe('failed');
        expect(blockedChatMsg.error).toContain('无法跨聊天撤销');
        expect(blockedChatMsg.error).toContain('切换回原聊天');
        expect(runtime.undoStore.get(chatMsgUndo.id)?.reverted).toBe(false);

        // applyUndo throws so UI surfaces the exact error toast
        await expect(runtime.runner.applyUndo(chatVarUndo.id)).rejects.toThrow('无法跨聊天撤销');
        await expect(runtime.runner.applyUndo(vfsUndo.id)).rejects.toThrow('无法跨聊天撤销');

        // Global variable & permanent World Info edits remain undoable from Chat B!
        const globalRes = await runtime.runner.undo(globalVarUndo.id);
        expect(globalRes.ok).toBe(true);
        expect(globalRes.status).toBe('reverted');

        const wiRes = await runtime.runner.undo(wiUndo.id);
        expect(wiRes.ok).toBe(true);
        expect(wiRes.status).toBe('reverted');

        // Switching back to Chat A allows undoing the chat-bound edit cleanly
        bridge.metadata = chatAMeta;
        runtime.runner.onChatChanged();
        await runtime.load();

        const restoredChatMsg = await runtime.runner.undo(chatMsgUndo.id);
        expect(restoredChatMsg.ok).toBe(true);
        expect(restoredChatMsg.status).toBe('reverted');
    });
});
