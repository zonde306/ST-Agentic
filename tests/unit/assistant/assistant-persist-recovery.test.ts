import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
    ASSISTANT_SESSIONS_STORAGE_KEY,
    ASSISTANT_TRAJECTORIES_STORAGE_KEY,
    AssistantRunner,
    AssistantSessionStore,
    createGlobalAssistantRuntime,
    toAssistantThreadId,
    type AssistantToolDefinition,
} from '@/core/assistant';
import type { HostBridge } from '@/core/bridge';
import { createDefaultSettings } from '@/core/config';
import { AGENTIC_TRAJECTORIES_KEY, TrajectoryStore } from '@/core/context';
import type { AssistantSession } from '@/core/types';
import { buildActivityTimeline } from '@/ui/assistant/activity-timeline-model';
import { createOffMainlineTestBridge } from '../../fixtures/off-mainline-fixtures';
import { ScriptedLLMTransport } from '../../mocks/scripted-llm';

function createProbeTool(name: string, output: string): AssistantToolDefinition {
    return {
        name,
        description: `Probe tool ${name}`,
        tier: 'chat',
        readOnly: true,
        parameters: z.object({ query: z.string().optional() }),
        execute: async () => ({
            ok: true,
            output,
            hasSecretRedaction: false,
            redactionCount: 0,
        }),
    };
}

function attachFlushExtensionData(
    bridge: HostBridge,
    impl: () => Promise<void>,
): void {
    bridge.flushExtensionData = impl;
}

describe('Assistant Final Reply Persistence, Flush & Self-Healing Recovery', () => {
    it('persists and flushes the final reply BEFORE slow compactSession even when onChatChanged() fires mid-compaction', async () => {
        const bridge = createOffMainlineTestBridge();
        bridge.metadata = { chat_id: 'chat_A' };

        let flushExtensionCalls = 0;
        attachFlushExtensionData(
            bridge,
            vi.fn(async () => {
                flushExtensionCalls += 1;
            }),
        );

        const transport = new ScriptedLLMTransport([
            // Round 1: tool call 1
            {
                content: '',
                reasoningContent: '先读取设定文件。',
                toolCalls: [
                    {
                        id: 'tc_r1',
                        name: 'probe_read_a',
                        arguments: JSON.stringify({ query: 'step1' }),
                    },
                ],
                usage: { inputTokens: 120, cachedTokens: 0, outputTokens: 20 },
            },
            // Round 2: tool call 2
            {
                content: '',
                reasoningContent: '再核对规则明细。',
                toolCalls: [
                    {
                        id: 'tc_r2',
                        name: 'probe_read_b',
                        arguments: JSON.stringify({ query: 'step2' }),
                    },
                ],
                usage: { inputTokens: 180, cachedTokens: 100, outputTokens: 24 },
            },
            // Round 3: final streamed reply
            {
                chunkSize: 4,
                content: '经过两轮排查，最终完整回复已全部生成。',
                usage: { inputTokens: 240, cachedTokens: 160, outputTokens: 32 },
            },
        ]);

        const runtime = createGlobalAssistantRuntime({
            bridge,
            transport,
            settings: createDefaultSettings(),
            stream: true,
            extraTools: [
                createProbeTool('probe_read_a', 'step1-result'),
                createProbeTool('probe_read_b', 'step2-result'),
            ],
        });
        await runtime.load();

        const session = await runtime.runner.createSession({
            title: '多轮流式落盘测试',
            mode: 'chat',
        });

        let compactionEntered!: () => void;
        const compactionEnteredPromise = new Promise<void>((resolve) => {
            compactionEntered = resolve;
        });
        let releaseCompaction!: (err?: Error) => void;
        let persistedContentBeforeCompaction = '';
        let persistedInterruptedBeforeCompaction: boolean | undefined;
        let flushCallsBeforeCompaction = 0;

        vi.spyOn(runtime.sessionStore, 'compactSession').mockImplementation(
            async (_sid, opts) => {
                // Capture persisted extension_data snapshot at the exact moment compactSession starts!
                const storedSessions = bridge.extensionData.get(
                    ASSISTANT_SESSIONS_STORAGE_KEY,
                ) as AssistantSession[] | undefined;
                const savedSession = storedSessions?.find((s) => s.id === session.id);
                const lastSavedMsg = savedSession?.messages[savedSession.messages.length - 1];
                persistedContentBeforeCompaction = lastSavedMsg?.content ?? '';
                persistedInterruptedBeforeCompaction = lastSavedMsg?.interrupted;
                flushCallsBeforeCompaction = flushExtensionCalls;

                compactionEntered();
                await new Promise<void>((resolve, reject) => {
                    releaseCompaction = (err?: Error) => {
                        if (err) reject(err);
                        else resolve();
                    };
                    opts?.signal?.addEventListener(
                        'abort',
                        () => {
                            const abortErr = new Error('Assistant compaction aborted');
                            abortErr.name = 'AbortError';
                            reject(abortErr);
                        },
                        { once: true },
                    );
                });
                return {
                    compacted: false,
                    reason: 'below_threshold',
                    tokensBefore: 240,
                    tokensAfter: 240,
                    foldedToolResults: 0,
                    archivedTurns: 0,
                    summaryMode: 'none',
                    timestamp: Date.now(),
                };
            },
        );

        const flushBeforeTurn = flushExtensionCalls;
        const turnPromise = runtime.runner.sendPrompt(session.id, '帮我做两轮工具分析并给出结论');

        // Wait until commitFinalAssistantTurn enters slow compactSession
        await compactionEnteredPromise;

        // Final reply MUST already be persisted & flushed BEFORE compactSession completes!
        expect(persistedContentBeforeCompaction).toBe('经过两轮排查，最终完整回复已全部生成。');
        expect(persistedInterruptedBeforeCompaction).toBeUndefined();
        expect(flushCallsBeforeCompaction).toBeGreaterThan(flushBeforeTurn);

        // Simulate user switching SillyTavern chats WHILE compactSession is still running!
        bridge.metadata = { chat_id: 'chat_B' };
        runtime.runner.onChatChanged();
        await runtime.syncAfterChatChanged();

        // Wait for the turn promise to settle (aborted compaction must NOT corrupt the committed reply)
        const resultMsg = await turnPromise;
        expect(resultMsg.content).toBe('经过两轮排查，最终完整回复已全部生成。');
        expect(resultMsg.interrupted).toBeUndefined();
        expect(resultMsg.errorCode).toBeUndefined();
        expect(resultMsg.toolCalls).toHaveLength(2);

        // chatChangeInterruptHandler must NOT have overwritten the committed reply or saved a checkpoint
        const liveSession = runtime.runner.getSession(session.id)!;
        expect(liveSession.interruptedCheckpoint).toBeUndefined();
        const liveLast = liveSession.messages[liveSession.messages.length - 1];
        expect(liveLast.content).toBe('经过两轮排查，最终完整回复已全部生成。');
        expect(liveLast.interrupted).toBeUndefined();

        // Cold reload into a brand-new runtime must show the complete final reply
        const reloaded = createGlobalAssistantRuntime({
            bridge,
            transport: new ScriptedLLMTransport([]),
            settings: createDefaultSettings(),
            stream: false,
        });
        await reloaded.load();
        const reloadedLast = reloaded.runner.getSession(session.id)?.messages.at(-1);
        expect(reloadedLast?.content).toBe('经过两轮排查，最终完整回复已全部生成。');
        expect(reloadedLast?.interrupted).toBeUndefined();
        expect(reloadedLast?.toolCalls).toHaveLength(2);

        // Keep reference used cleanly
        void releaseCompaction;
    });

    it('preserves and flushes final reply when compactSession throws or times out, and persists compactionNotice when compaction succeeds', async () => {
        const bridge = createOffMainlineTestBridge();
        const flushSpy = vi.fn(async () => {});
        attachFlushExtensionData(bridge, flushSpy);

        const transport = new ScriptedLLMTransport([
            // Turn 1: tool round + final reply where compactSession throws timeout
            {
                content: '',
                toolCalls: [{ id: 'tc_t1', name: 'probe_tool', arguments: '{}' }],
            },
            {
                chunkSize: 5,
                content: '第一轮回复即使压缩超时也必须落盘。',
            },
            // Turn 2: compaction succeeds and attaches turnCompactionNotice
            {
                chunkSize: 5,
                content: '第二轮回复且附带压缩提示。',
            },
        ]);

        const runtime = createGlobalAssistantRuntime({
            bridge,
            transport,
            settings: createDefaultSettings(),
            stream: true,
            extraTools: [createProbeTool('probe_tool', 'ok')],
        });
        await runtime.load();
        const session = await runtime.runner.createSession({ title: '压缩容错测试', mode: 'chat' });

        const compactSpy = vi
            .spyOn(runtime.sessionStore, 'compactSession')
            .mockImplementationOnce(async () => {
                // Verify already persisted before throw
                const raw = bridge.extensionData.get(
                    ASSISTANT_SESSIONS_STORAGE_KEY,
                ) as AssistantSession[];
                expect(raw[0].messages.at(-1)?.content).toBe('第一轮回复即使压缩超时也必须落盘。');
                throw new Error('Compaction LLM summary timed out after 25s');
            })
            .mockImplementationOnce(async () => ({
                compacted: true,
                reason: 'auto_watermark',
                tokensBefore: 26000,
                tokensAfter: 9000,
                foldedToolResults: 2,
                archivedTurns: 1,
                summaryMode: 'llm',
                summaryText: '压缩摘要正文',
                timestamp: 1732400000000,
            }));

        const reply1 = await runtime.runner.sendPrompt(session.id, '第一问');
        expect(reply1.content).toBe('第一轮回复即使压缩超时也必须落盘。');
        expect(reply1.interrupted).toBeUndefined();
        expect(reply1.errorCode).toBeUndefined();

        const flushBeforeTurn2 = flushSpy.mock.calls.length;
        const reply2 = await runtime.runner.sendPrompt(session.id, '第二问');
        expect(reply2.content).toBe('第二轮回复且附带压缩提示。');
        expect(reply2.compactionNotice?.archivedTurns).toBe(1);
        expect(reply2.compactionNotice?.summaryText).toBe('压缩摘要正文');
        // Flushed once before compaction and once again after attaching compactionNotice
        expect(flushSpy.mock.calls.length - flushBeforeTurn2).toBe(2);
        expect(compactSpy).toHaveBeenCalledTimes(2);

        // Cold reload preserves both replies and the compactionNotice
        const reloaded = createGlobalAssistantRuntime({
            bridge,
            transport: new ScriptedLLMTransport([]),
            settings: createDefaultSettings(),
            stream: false,
        });
        await reloaded.load();
        const reloadedMsgs = reloaded.runner.getSession(session.id)!.messages;
        expect(reloadedMsgs[1].content).toBe('第一轮回复即使压缩超时也必须落盘。');
        expect(reloadedMsgs[3].content).toBe('第二轮回复且附带压缩提示。');
        expect(reloadedMsgs[3].compactionNotice?.summaryText).toBe('压缩摘要正文');
    });

    it('still commits already-generated final reply on chat switch during runOutputProcess for global store, while blocking stale writes for metadata store', async () => {
        // 1. Global extension_data store: chat switch during runOutputProcess must NOT drop final reply
        const globalBridge = createOffMainlineTestBridge();
        globalBridge.metadata = { chat_id: 'chat_1' };
        let releaseOutputProcess!: () => void;
        let outputProcessEntered!: () => void;
        const outputProcessEnteredPromise = new Promise<void>((resolve) => {
            outputProcessEntered = resolve;
        });
        globalBridge.onOutputProcess(async (payload) => {
            outputProcessEntered();
            await new Promise<void>((resolve) => {
                releaseOutputProcess = resolve;
            });
            payload.text = `${payload.text}（后处理完成）`;
        });

        const globalRuntime = createGlobalAssistantRuntime({
            bridge: globalBridge,
            transport: new ScriptedLLMTransport([{ content: '全局最终回答' }]),
            settings: createDefaultSettings(),
            stream: true,
        });
        await globalRuntime.load();
        const globalSession = await globalRuntime.runner.createSession({
            title: '全局后处理切聊天测试',
            mode: 'chat',
        });

        const globalTurn = globalRuntime.runner.sendPrompt(globalSession.id, '提问');
        await outputProcessEnteredPromise;

        // Switch chats while runOutputProcess is awaiting
        globalBridge.metadata = { chat_id: 'chat_2' };
        globalRuntime.runner.onChatChanged();
        await globalRuntime.syncAfterChatChanged();

        releaseOutputProcess();
        const globalReply = await globalTurn;
        expect(globalReply.content).toBe('全局最终回答（后处理完成）');
        expect(globalReply.interrupted).toBeUndefined();
        expect(globalRuntime.runner.getSession(globalSession.id)?.interruptedCheckpoint).toBeUndefined();
        const storedGlobal = globalBridge.extensionData.get(
            ASSISTANT_SESSIONS_STORAGE_KEY,
        ) as AssistantSession[];
        expect(storedGlobal[0].messages.at(-1)?.content).toBe('全局最终回答（后处理完成）');
        expect(storedGlobal[0].messages.at(-1)?.interrupted).toBeUndefined();

        // 2. Chat-scoped metadata store: chat switch during runOutputProcess MUST NOT write into Chat B metadata
        const metaBridge = createOffMainlineTestBridge();
        metaBridge.metadata = { chat_id: 'meta_chat_A' };
        let releaseMetaOutput!: () => void;
        let metaOutputEntered!: () => void;
        const metaOutputEnteredPromise = new Promise<void>((resolve) => {
            metaOutputEntered = resolve;
        });
        metaBridge.onOutputProcess(async () => {
            metaOutputEntered();
            await new Promise<void>((resolve) => {
                releaseMetaOutput = resolve;
            });
        });

        const metaTraj = new TrajectoryStore();
        const metaStore = new AssistantSessionStore({
            bridge: metaBridge,
            trajectoryStore: metaTraj,
            persistenceMode: 'metadata',
        });
        const metaRunner = new AssistantRunner({
            bridge: metaBridge,
            transport: new ScriptedLLMTransport([{ content: '旧聊天的回复' }]),
            trajectoryStore: metaTraj,
            sessionStore: metaStore,
            settings: createDefaultSettings(),
            stream: false,
        });
        const metaSession = await metaRunner.createSession({ title: '旧聊天会话', mode: 'chat' });
        const metaTurn = metaRunner.sendPrompt(metaSession.id, '旧聊天提问');
        await metaOutputEnteredPromise;

        const chatBMeta: Record<string, unknown> = { chat_id: 'meta_chat_B' };
        metaBridge.metadata = chatBMeta;
        metaRunner.onChatChanged();
        await metaStore.syncAfterChatChanged();

        releaseMetaOutput();
        await metaTurn;
        expect(chatBMeta[ASSISTANT_SESSIONS_STORAGE_KEY]).toBeUndefined();
        expect(metaRunner.listSessions()).toEqual([]);
    });

    it('sessionStore.flush() avoids redundant extension_data writes when clean and invokes bridge.flushExtensionData()', async () => {
        const bridge = createOffMainlineTestBridge();
        const saveSpy = vi.spyOn(bridge, 'saveExtensionData');
        const flushSpy = vi.fn(async () => {});
        attachFlushExtensionData(bridge, flushSpy);

        const store = new AssistantSessionStore({
            bridge,
            trajectoryStore: new TrajectoryStore(),
            persistenceMode: 'extension_data',
        });

        const session = store.createSession({ title: 'Flush 去重测试', mode: 'chat' });
        store.appendMessage(session.id, {
            id: 'u1',
            role: 'user',
            content: 'hello',
            timestamp: 100,
        });
        store.appendMessage(session.id, {
            id: 'a1',
            role: 'assistant',
            content: '',
            timestamp: 101,
        });
        await store.flush();

        // Clean repeated persistTrajectories() and flush() must NOT trigger redundant saveExtensionData writes
        const savesAfterFirstFlush = saveSpy.mock.calls.length;
        const flushesAfterFirstFlush = flushSpy.mock.calls.length;
        expect(flushesAfterFirstFlush).toBe(1);

        store.persistTrajectories();
        store.persistTrajectories();
        await store.flush();
        expect(saveSpy.mock.calls.length).toBe(savesAfterFirstFlush);
        expect(flushSpy.mock.calls.length).toBe(flushesAfterFirstFlush + 1);

        // Memory-only update + direct trajectory mutation -> flush() writes BOTH in one persistChain step
        store.updateMessage(
            session.id,
            'a1',
            (prev) => ({ ...prev, content: '流式最终内容' }),
            { persist: 'memory', touchDialogue: true },
        );
        store.trajectoryStore.appendTurn(
            [
                { role: 'user', content: 'hello' },
                { role: 'assistant', content: '流式最终内容' },
            ],
            toAssistantThreadId(session.id),
        );
        expect(saveSpy.mock.calls.length).toBe(savesAfterFirstFlush);

        await store.flush();
        expect(saveSpy.mock.calls.length).toBe(savesAfterFirstFlush + 2);
        expect(flushSpy.mock.calls.length).toBe(flushesAfterFirstFlush + 2);
        const persisted = bridge.extensionData.get(
            ASSISTANT_SESSIONS_STORAGE_KEY,
        ) as AssistantSession[];
        expect(persisted[0].messages[1].content).toBe('流式最终内容');
    });

    it('syncAfterChatChanged() preserves fresher in-memory global sessions while migrating legacy chat_metadata sessions', async () => {
        const bridge = createOffMainlineTestBridge();
        bridge.metadata = { chat_id: 'chat_A' };

        const runtime = createGlobalAssistantRuntime({
            bridge,
            transport: new ScriptedLLMTransport([]),
            settings: createDefaultSettings(),
            stream: false,
        });
        await runtime.load();

        const session = await runtime.runner.createSession({
            title: '内存较新全局会话',
            mode: 'chat',
        });
        runtime.sessionStore.appendMessage(session.id, {
            id: 'u1',
            role: 'user',
            content: '问题',
            timestamp: 1000,
        });
        runtime.sessionStore.appendMessage(session.id, {
            id: 'a1',
            role: 'assistant',
            content: '旧落盘内容',
            timestamp: 1001,
        });
        await runtime.sessionStore.flush();

        // Update in memory only (simulating fresher in-memory state than raw extension_data)
        runtime.sessionStore.updateMessage(
            session.id,
            'a1',
            (prev) => ({ ...prev, content: '内存中的最新内容' }),
            { persist: 'memory' },
        );

        // Switch to Chat B that contains a legacy chat_metadata session
        const legacySession: AssistantSession = {
            id: 'ast_legacy_from_chat_b',
            title: '聊天B旧版会话',
            mode: 'chat',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'inherit',
            updatedAt: 900,
            messages: [
                { id: 'lu1', role: 'user', content: '旧聊天问题', timestamp: 900 },
                { id: 'la1', role: 'assistant', content: '旧聊天回答', timestamp: 901 },
            ],
        };
        const legacyTraj = new TrajectoryStore();
        legacyTraj.appendTurn(
            [
                { role: 'user', content: '旧聊天问题' },
                { role: 'assistant', content: '旧聊天回答' },
            ],
            toAssistantThreadId(legacySession.id),
        );
        bridge.metadata = {
            chat_id: 'chat_B',
            [ASSISTANT_SESSIONS_STORAGE_KEY]: [legacySession],
            [AGENTIC_TRAJECTORIES_KEY]: legacyTraj.serialize(),
        };

        const loadExtSpy = vi.spyOn(bridge, 'loadExtensionData');
        await runtime.syncAfterChatChanged();

        // Must NOT reload/overwrite in-memory global sessions from extension_data
        expect(loadExtSpy).not.toHaveBeenCalled();
        expect(runtime.sessionStore.getSession(session.id)?.messages[1].content).toBe(
            '内存中的最新内容',
        );
        // Legacy Chat B session and its trajectory ARE migrated
        expect(runtime.sessionStore.getSession('ast_legacy_from_chat_b')?.messages[1].content).toBe(
            '旧聊天回答',
        );
        expect(
            runtime.trajectoryStore.getMessages(toAssistantThreadId('ast_legacy_from_chat_b')),
        ).toHaveLength(2);
        expect(bridge.metadata[ASSISTANT_SESSIONS_STORAGE_KEY]).toBeUndefined();
    });

    it('load() self-heals broken trailing assistant messages from committed TrajectoryStore replies (with & without prefaces) while respecting guards', async () => {
        const bridge = createOffMainlineTestBridge();
        const flushSpy = vi.fn(async () => {});
        attachFlushExtensionData(bridge, flushSpy);

        const brokenNoPreface: AssistantSession = {
            id: 'sess_heal_plain',
            title: '无前置文本自愈',
            mode: 'chat',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'inherit',
            updatedAt: 1000,
            messages: [
                { id: 'u1', role: 'user', content: '查两份文档并总结', timestamp: 1000 },
                {
                    id: 'a1',
                    role: 'assistant',
                    content: '',
                    timestamp: 1001,
                    toolCalls: [
                        {
                            id: 'tc_1',
                            name: 'read_file',
                            scopeLabel: '读文件',
                            status: 'ok',
                            durationMs: 12,
                            argsSummary: '{"path":"/a.md"}',
                            resultSummary: 'A',
                        },
                        {
                            id: 'tc_2',
                            name: 'read_file',
                            scopeLabel: '读文件',
                            status: 'ok',
                            durationMs: 14,
                            argsSummary: '{"path":"/b.md"}',
                            resultSummary: 'B',
                        },
                    ],
                    activity: [
                        { id: 's1', startedAt: 1001, think: '读 A', toolCallIds: ['tc_1'] },
                        { id: 's2', startedAt: 1002, think: '读 B', toolCallIds: ['tc_2'] },
                    ],
                },
            ],
        };

        const brokenWithPreface: AssistantSession = {
            id: 'sess_heal_preface',
            title: '带前置文本自愈',
            mode: 'chat',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'inherit',
            updatedAt: 1100,
            messages: [
                { id: 'u1', role: 'user', content: '分析世界书条目', timestamp: 1100 },
                {
                    id: 'a1',
                    role: 'assistant',
                    content: '让我先查一下世界书。',
                    timestamp: 1101,
                    toolCalls: [
                        {
                            id: 'tc_p1',
                            name: 'wi_read_enabled',
                            scopeLabel: '世界书',
                            status: 'ok',
                            durationMs: 10,
                            argsSummary: '{}',
                            resultSummary: 'ok',
                        },
                    ],
                    activity: [
                        {
                            id: 'sp1',
                            startedAt: 1101,
                            preface: '让我先查一下世界书。',
                            toolCallIds: ['tc_p1'],
                        },
                    ],
                },
            ],
        };

        const brokenEmptyWithPreface: AssistantSession = {
            id: 'sess_heal_preface_empty',
            title: '空正文但有活动前置文本自愈',
            mode: 'chat',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'inherit',
            updatedAt: 1150,
            messages: [
                { id: 'u1', role: 'user', content: '查角色卡', timestamp: 1150 },
                {
                    id: 'a1',
                    role: 'assistant',
                    content: '',
                    timestamp: 1151,
                    toolCalls: [
                        {
                            id: 'tc_pe1',
                            name: 'card_read_active',
                            scopeLabel: '角色卡',
                            status: 'ok',
                            durationMs: 9,
                            argsSummary: '{}',
                            resultSummary: 'ok',
                        },
                    ],
                    activity: [
                        {
                            id: 'spe1',
                            startedAt: 1151,
                            preface: '先读取角色卡。',
                            toolCallIds: ['tc_pe1'],
                        },
                    ],
                },
            ],
        };

        // Guard 1: genuinely interrupted message must NOT be healed
        const interruptedSession: AssistantSession = {
            id: 'sess_guard_interrupted',
            title: '已中断不自愈',
            mode: 'chat',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'inherit',
            updatedAt: 1200,
            messages: [
                { id: 'u1', role: 'user', content: '继续', timestamp: 1200 },
                {
                    id: 'a1',
                    role: 'assistant',
                    content: '',
                    interrupted: true,
                    errorCode: 'user_stop',
                    canContinue: true,
                    timestamp: 1201,
                    toolCalls: [
                        {
                            id: 'tc_int',
                            name: 'read_file',
                            scopeLabel: '读文件',
                            status: 'ok',
                            durationMs: 5,
                            argsSummary: '{}',
                            resultSummary: 'ok',
                        },
                    ],
                },
            ],
        };

        // Guard 2: approval-pending message must NOT be healed
        const approvalSession: AssistantSession = {
            id: 'sess_guard_approval',
            title: '审批中不自愈',
            mode: 'author',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'inherit',
            updatedAt: 1250,
            messages: [
                { id: 'u1', role: 'user', content: '修改设定', timestamp: 1250 },
                {
                    id: 'a1',
                    role: 'assistant',
                    content: '',
                    timestamp: 1251,
                    toolCalls: [
                        {
                            id: 'tc_appr',
                            name: 'read_file',
                            scopeLabel: '读文件',
                            status: 'ok',
                            durationMs: 5,
                            argsSummary: '{}',
                            resultSummary: 'ok',
                        },
                    ],
                    approvalIds: ['appr_pending_1'],
                },
            ],
        };

        // Guard 3: Turn 2 uncommitted (same user prompt "继续" as Turn 1, different toolCallId)
        const uncommittedSecondTurn: AssistantSession = {
            id: 'sess_guard_turn_mismatch',
            title: '回合不匹配不自愈',
            mode: 'chat',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'inherit',
            updatedAt: 1300,
            messages: [
                { id: 'u1', role: 'user', content: '继续', timestamp: 1300 },
                { id: 'a1', role: 'assistant', content: '第一轮回答', timestamp: 1301 },
                { id: 'u2', role: 'user', content: '继续', timestamp: 1302 },
                {
                    id: 'a2',
                    role: 'assistant',
                    content: '',
                    timestamp: 1303,
                    toolCalls: [
                        {
                            id: 'tc_turn2',
                            name: 'read_file',
                            scopeLabel: '读文件',
                            status: 'ok',
                            durationMs: 5,
                            argsSummary: '{}',
                            resultSummary: 'ok',
                        },
                    ],
                },
            ],
        };

        const traj = new TrajectoryStore();
        traj.appendTurn(
            [
                { role: 'user', content: '查两份文档并总结' },
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [{ id: 'tc_1', name: 'read_file', arguments: '{"path":"/a.md"}' }],
                },
                { role: 'tool', toolCallId: 'tc_1', toolName: 'read_file', content: 'A' },
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [{ id: 'tc_2', name: 'read_file', arguments: '{"path":"/b.md"}' }],
                },
                { role: 'tool', toolCallId: 'tc_2', toolName: 'read_file', content: 'B' },
                { role: 'assistant', content: '从轨迹恢复的完整总结回复。' },
            ],
            toAssistantThreadId('sess_heal_plain'),
        );
        traj.appendTurn(
            [
                { role: 'user', content: '分析世界书条目' },
                {
                    role: 'assistant',
                    content: '让我先查一下世界书。',
                    toolCalls: [{ id: 'tc_p1', name: 'wi_read_enabled', arguments: '{}' }],
                },
                { role: 'tool', toolCallId: 'tc_p1', toolName: 'wi_read_enabled', content: 'ok' },
                { role: 'assistant', content: '世界书共包含 3 条有效规则。' },
            ],
            toAssistantThreadId('sess_heal_preface'),
        );
        traj.appendTurn(
            [
                { role: 'user', content: '查角色卡' },
                {
                    role: 'assistant',
                    content: '先读取角色卡。',
                    toolCalls: [{ id: 'tc_pe1', name: 'card_read_active', arguments: '{}' }],
                },
                { role: 'tool', toolCallId: 'tc_pe1', toolName: 'card_read_active', content: 'ok' },
                { role: 'assistant', content: '角色卡配置完整无误。' },
            ],
            toAssistantThreadId('sess_heal_preface_empty'),
        );
        traj.appendTurn(
            [
                { role: 'user', content: '继续' },
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [{ id: 'tc_int', name: 'read_file', arguments: '{}' }],
                },
                { role: 'tool', toolCallId: 'tc_int', toolName: 'read_file', content: 'ok' },
                { role: 'assistant', content: '不应恢复到已中断消息' },
            ],
            toAssistantThreadId('sess_guard_interrupted'),
        );
        traj.appendTurn(
            [
                { role: 'user', content: '修改设定' },
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [{ id: 'tc_appr', name: 'read_file', arguments: '{}' }],
                },
                { role: 'tool', toolCallId: 'tc_appr', toolName: 'read_file', content: 'ok' },
                { role: 'assistant', content: '不应恢复到审批中消息' },
            ],
            toAssistantThreadId('sess_guard_approval'),
        );
        // Only Turn 1 is committed in trajectory for sess_guard_turn_mismatch
        traj.appendTurn(
            [
                { role: 'user', content: '继续' },
                { role: 'assistant', content: '第一轮回答' },
            ],
            toAssistantThreadId('sess_guard_turn_mismatch'),
        );

        await bridge.saveExtensionData(ASSISTANT_SESSIONS_STORAGE_KEY, [
            brokenNoPreface,
            brokenWithPreface,
            brokenEmptyWithPreface,
            interruptedSession,
            approvalSession,
            uncommittedSecondTurn,
        ]);
        await bridge.saveExtensionData(ASSISTANT_TRAJECTORIES_STORAGE_KEY, traj.serialize());

        const store = new AssistantSessionStore({
            bridge,
            trajectoryStore: new TrajectoryStore(),
            persistenceMode: 'extension_data',
        });
        await store.load();

        // 1. Plain broken message healed
        expect(store.getSession('sess_heal_plain')?.messages[1].content).toBe(
            '从轨迹恢复的完整总结回复。',
        );

        // 2. Preface-preserving healed messages render exact finalContent in activity timeline
        const healedWithPreface = store.getSession('sess_heal_preface')!.messages[1];
        expect(healedWithPreface.content).toBe(
            '让我先查一下世界书。世界书共包含 3 条有效规则。',
        );
        expect(buildActivityTimeline(healedWithPreface).finalContent).toBe(
            '世界书共包含 3 条有效规则。',
        );

        const healedEmptyWithPreface = store.getSession('sess_heal_preface_empty')!.messages[1];
        expect(healedEmptyWithPreface.content).toBe('先读取角色卡。角色卡配置完整无误。');
        expect(buildActivityTimeline(healedEmptyWithPreface).finalContent).toBe(
            '角色卡配置完整无误。',
        );

        // 3. Guards preserved untouched
        expect(store.getSession('sess_guard_interrupted')?.messages[1].content).toBe('');
        expect(store.getSession('sess_guard_approval')?.messages[1].content).toBe('');
        expect(store.getSession('sess_guard_turn_mismatch')?.messages[3].content).toBe('');

        // 4. Healed sessions were persisted back to extension_data and flushed
        expect(flushSpy).toHaveBeenCalledTimes(1);
        const persistedSessions = bridge.extensionData.get(
            ASSISTANT_SESSIONS_STORAGE_KEY,
        ) as AssistantSession[];
        expect(
            persistedSessions.find((s) => s.id === 'sess_heal_plain')?.messages[1].content,
        ).toBe('从轨迹恢复的完整总结回复。');
    });
});
