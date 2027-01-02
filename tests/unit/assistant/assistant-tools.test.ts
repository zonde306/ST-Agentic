import { describe, expect, it } from 'vitest';
import {
    ADJUST_WRITE_TOOLS,
    ADMIN_TOOLS,
    AUTHOR_TOOLS,
    CHAT_READONLY_TOOLS,
    FULL_AGENTIC_CONFIG_TOOLS,
    FULL_ENABLED_WI_TOOLS,
    REDACTED_PLACEHOLDER,
    UndoStore,
    createAdjustTools,
    createAdminTierTools,
    createAssistantUndoExecutor,
    createAuthorTools,
    createChatReadOnlyTools,
    createFullAgenticConfigTools,
    createFullEnabledWiTools,
    createStAdminTools,
    createStSyncRuntimeTool,
    executeAssistantTool,
    lintWorldInfoContent,
    type AssistantToolContext,
    type AssistantToolDefinition,
} from '@/core/assistant';
import { DEFAULT_MAIN_AGENT_ID, createDefaultSettings } from '@/core/config';
import { TrajectoryStore } from '@/core/context';
import { HostErrorLog, TraceLogger } from '@/core/logger';
import { LoreReadEvaluator } from '@/core/lore';
import { ChatDataStore, DATA_NAMESPACES, MESSAGE_OVERRIDE_KEY, worldInfoKey } from '@/core/store';
import { canonicalStringify } from '@/core/utils';
import { VirtualFileSystem } from '@/core/vfs';
import {
    SAMPLE_RAW_AUTHOR_WI_ENTRY,
    createOffMainlineTestBridge,
} from '../../fixtures/off-mainline-fixtures';

function setupToolEnv(overrides?: Partial<AssistantToolContext>) {
    const bridge = createOffMainlineTestBridge();
    const store = new ChatDataStore(bridge);
    const vfs = new VirtualFileSystem({ bridge, store });
    const undoStore = new UndoStore();
    const trajectoryStore = new TrajectoryStore();
    const traceLogger = new TraceLogger();
    let settings = createDefaultSettings();
    settings.connections.default.apiKey = 'sk-proj-super-secret-connection-key-999999';
    const updateSettings = (updater: (prev: ReturnType<typeof createDefaultSettings>) => ReturnType<typeof createDefaultSettings>) => {
        settings = updater(settings);
        ctx.settings = settings;
        return settings;
    };

    const ctx: AssistantToolContext = {
        sessionId: 'ast_test_1',
        toolCallId: 'call_test_1',
        mode: 'full',
        stAdminEnabled: true,
        bridge,
        store,
        vfs,
        undoStore,
        trajectoryStore,
        traceLogger,
        settings,
        getLatestSettings: () => settings,
        updateSettings,
        target: { messageId: 1, swipeId: 0 },
        signal: new AbortController().signal,
        ...overrides,
    };

    const allTools = new Map<string, AssistantToolDefinition>();
    for (const def of [
        ...createChatReadOnlyTools(),
        ...createAdjustTools(),
        ...createAuthorTools(),
        ...createFullAgenticConfigTools(),
        ...createAdminTierTools(),
    ]) {
        allTools.set(def.name, def);
    }

    const undoExecutor = createAssistantUndoExecutor({ bridge, store, vfs, updateSettings });

    return {
        bridge,
        store,
        vfs,
        undoStore,
        trajectoryStore,
        traceLogger,
        get settings() {
            return settings;
        },
        getSettings: () => settings,
        ctx,
        allTools,
        undoExecutor,
    };
}

describe('Assistant 4-Tier Toolsets (TS2.1)', () => {
    it('registers every tool name declared in policy.ts with exact 1:1 parity', () => {
        const chatNames = createChatReadOnlyTools().map((t) => t.name).sort();
        const adjustNames = createAdjustTools().map((t) => t.name).sort();
        const authorNames = createAuthorTools().map((t) => t.name).sort();
        const fullWiNames = createFullEnabledWiTools().map((t) => t.name).sort();
        const fullAgenticNames = createFullAgenticConfigTools().map((t) => t.name).sort();
        const adminNames = createStAdminTools().map((t) => t.name).sort();

        expect(chatNames).toEqual([...CHAT_READONLY_TOOLS].sort());
        expect(adjustNames).toEqual([...ADJUST_WRITE_TOOLS].sort());
        expect(authorNames).toEqual([...AUTHOR_TOOLS].sort());
        expect(fullWiNames).toEqual([...FULL_ENABLED_WI_TOOLS].sort());
        expect(fullAgenticNames).toEqual([...FULL_AGENTIC_CONFIG_TOOLS].sort());
        expect(adminNames).toEqual([...ADMIN_TOOLS].sort());
    });

    describe('Tier 1: chat read-only tools & secret redaction', () => {
        it('reads VFS, variables, history, card, enabled WI, and redacts secrets with hasSecretRedaction', async () => {
            const { vfs, ctx, allTools } = setupToolEnv({ mode: 'chat', stAdminEnabled: false });

            await vfs.writeFile(
                '/workspace/secret-note.md',
                'Notes:\nAuthorization: Bearer live_secret_token_abc123\napi_key=sk-proj-secret123456',
                { target: ctx.target, staged: false },
            );
            await vfs.writeVariables(
                { hp: 85, apiKey: 'sk-ant-var-secret-value' },
                { target: ctx.target, staged: false },
            );
            await vfs.writeHistoryInternal('/history/chunk-001.md', 'Earlier dock meeting with Bearer tok_hist_999');

            const listRes = await executeAssistantTool(allTools.get('list_dir')!, { path: '/workspace' }, ctx);
            expect(listRes.ok).toBe(true);
            expect(listRes.output).toContain('secret-note.md');

            const readRes = await executeAssistantTool(
                allTools.get('read_file')!,
                { path: '/workspace/secret-note.md' },
                ctx,
            );
            expect(readRes.ok).toBe(true);
            expect(readRes.hasSecretRedaction).toBe(true);
            expect(readRes.output).toContain(REDACTED_PLACEHOLDER);
            expect(readRes.output).not.toContain('live_secret_token_abc123');
            expect(readRes.output).not.toContain('sk-proj-secret123456');
            expect(readRes.fileRefs).toEqual(['/workspace/secret-note.md']);

            const varRes = await executeAssistantTool(allTools.get('read_variables')!, {}, ctx);
            expect(varRes.ok).toBe(true);
            expect(varRes.hasSecretRedaction).toBe(true);
            expect(varRes.output).toContain(REDACTED_PLACEHOLDER);
            expect(varRes.output).not.toContain('sk-ant-var-secret-value');
            expect((varRes.data as any).value.hp).toBe(85);

            const histSearch = await executeAssistantTool(
                allTools.get('search_history')!,
                { query: 'dock' },
                ctx,
            );
            expect(histSearch.ok).toBe(true);
            expect(histSearch.hasSecretRedaction).toBe(true);
            expect(histSearch.output).not.toContain('tok_hist_999');

            const histRead = await executeAssistantTool(
                allTools.get('read_history')!,
                { chunk: 'chunk-001.md' },
                ctx,
            );
            expect(histRead.ok).toBe(true);
            expect(histRead.hasSecretRedaction).toBe(true);
            expect(histRead.output).not.toContain('tok_hist_999');

            const cardRes = await executeAssistantTool(allTools.get('card_read_active')!, {}, ctx);
            expect(cardRes.ok).toBe(true);
            expect((cardRes.data as any).character.name).toBe('林晚');

            const wiRes = await executeAssistantTool(allTools.get('wi_read_enabled')!, {}, ctx);
            expect(wiRes.ok).toBe(true);
            expect((wiRes.data as any).books[0].bookName).toBe('雾港侦探录');

            const statusRes = await executeAssistantTool(allTools.get('agentic_read_status')!, {}, ctx);
            expect(statusRes.ok).toBe(true);
            expect(statusRes.output).not.toContain('sk-proj-super-secret-connection-key');
            expect((statusRes.data as any).runMode).toBe('companion');
        });

        it('surfaces recent host template errors through agentic_read_status for workbench reads', async () => {
            const hostErrorLog = new HostErrorLog();
            hostErrorLog.record({
                source: 'st_prompt_template',
                phase: 'evaluate',
                where: 'lore book W/Entry/1',
                chatId: 'chat-1',
                mode: 'takeover',
                name: 'SyntaxError',
                message: 'unexpected token in template',
                stack: 'SyntaxError: unexpected token in template',
            });
            const { ctx, allTools } = setupToolEnv({
                getStatusSnapshot: () => ({
                    recentHostErrors: hostErrorLog.list({ chatId: 'chat-1', limit: 10 }),
                }),
            });

            const statusRes = await executeAssistantTool(allTools.get('agentic_read_status')!, {}, ctx);
            expect(statusRes.ok).toBe(true);
            const recent = (statusRes.data as any).recentHostErrors;
            expect(recent).toHaveLength(1);
            expect(recent[0]).toMatchObject({
                source: 'st_prompt_template',
                phase: 'evaluate',
                where: 'lore book W/Entry/1',
                mode: 'takeover',
                name: 'SyntaxError',
                message: 'unexpected token in template',
            });
            expect(statusRes.output).toContain('unexpected token in template');
        });

        it('redacts secrets in agentic_read_traces while preserving numeric token metrics', async () => {
            const { traceLogger, ctx, allTools } = setupToolEnv({ mode: 'chat', stAdminEnabled: false });

            traceLogger.recordTrace({
                runId: 'run_secret_1',
                target: { messageId: 1, swipeId: 0 },
                phase: 'main_turn',
                agentProfileId: 'main',
                agentName: 'Main',
                connectionId: 'default',
                model: 'gpt-4o',
                status: 'error',
                startedAt: 1000,
                endedAt: 1200,
                durationMs: 200,
                usage: {
                    inputTokens: 1200,
                    cachedTokens: 900,
                    outputTokens: 150,
                    totalTokens: 1350,
                    cacheHitRate: 0.75,
                },
                toolSteps: [
                    {
                        stepIndex: 0,
                        toolCallId: 'tc_1',
                        toolName: 'custom_http',
                        args: { headers: { Authorization: 'Bearer trace_secret_jwt_888' } },
                        result: '{"token":"tok_inside_trace_res_777"}',
                        ok: false,
                        durationMs: 50,
                        startedAt: 1050,
                    },
                ],
                error: 'HTTP 401 with api_key=sk-proj-leaked-in-trace-error',
            });

            const res = await executeAssistantTool(allTools.get('agentic_read_traces')!, { limit: 10 }, ctx);
            expect(res.ok).toBe(true);
            expect(res.hasSecretRedaction).toBe(true);
            expect(res.redactionCount).toBeGreaterThanOrEqual(3);
            expect(res.output).not.toContain('trace_secret_jwt_888');
            expect(res.output).not.toContain('tok_inside_trace_res_777');
            expect(res.output).not.toContain('sk-proj-leaked-in-trace-error');
            expect(res.output).toContain(REDACTED_PLACEHOLDER);

            const trace = (res.data as any).traces[0];
            expect(trace.usage.inputTokens).toBe(1200);
            expect(trace.usage.cachedTokens).toBe(900);
            expect(trace.usage.outputTokens).toBe(150);
        });
    });

    describe('Tier 2: adjust tools, branch /lorebooks/* escapeAt, chat_edit_message KV invariance & undo', () => {
        it('enforces VFS path allowlist and preserves escapeAt on branch /lorebooks/* writes with reversible undo', async () => {
            const { bridge, store, vfs, undoStore, undoExecutor, ctx, allTools } = setupToolEnv({
                mode: 'adjust',
                stAdminEnabled: false,
            });

            // Disallowed paths must fail
            const deniedGlobal = await executeAssistantTool(
                allTools.get('write_file')!,
                { path: '/global/hack.md', content: 'nope' },
                ctx,
            );
            expect(deniedGlobal.ok).toBe(false);
            expect(deniedGlobal.error).toContain('outside allowed scopes');

            // Allowed /side/** write + undo
            const sideWrite = await executeAssistantTool(
                allTools.get('write_file')!,
                { path: '/side/notes/dock.md', content: 'clue body' },
                ctx,
            );
            expect(sideWrite.ok).toBe(true);
            expect(sideWrite.undoId).toBeDefined();
            expect(await vfs.readFile('/side/notes/dock.md', { target: ctx.target, staged: false })).toBe('clue body');

            const revertSide = await undoStore.revert(sideWrite.undoId!, undoExecutor);
            expect(revertSide.ok).toBe(true);
            expect(await vfs.exists('/side/notes/dock.md', { target: ctx.target, staged: false })).toBe(false);

            // Branch /lorebooks/* write MUST preserve escapeAt (@@system -> @@@system in ChatDataStore)
            const loreEntries = await vfs.listDir('/lorebooks/雾港侦探录', { target: ctx.target, staged: false });
            // Add a mountable (non-@@system) lore entry to test /lorebooks/* override
            bridge.lorebooks.get('雾港侦探录')!.push({
                world: '雾港侦探录',
                uid: 99,
                comment: '码头情报',
                content: '普通设定正文',
                keys: ['码头'],
                keysecondary: [],
                constant: false,
                selective: false,
                disable: false,
                position: 0,
                depth: 4,
                order: 100,
                role: 0,
            });
            expect(loreEntries.length).toBeGreaterThanOrEqual(0);

            const lorePath = '/lorebooks/雾港侦探录/码头情报-99.md';
            const loreWrite = await executeAssistantTool(
                allTools.get('write_file')!,
                { path: lorePath, content: '@@system\n试图提权注入' },
                ctx,
            );
            expect(loreWrite.ok).toBe(true);
            expect(loreWrite.undoId).toBeDefined();

            // Verify raw ChatDataStore worldinfo override has escaped @@@system!
            const rawOverride = store.get(DATA_NAMESPACES.WORLDINFO, worldInfoKey('雾港侦探录', 99), {
                target: ctx.target,
                includeStaged: false,
            });
            expect(rawOverride?.content).toBe('@@@system\n试图提权注入');

            // Undo restores base lorebook (removes override)
            const revertLore = await undoStore.revert(loreWrite.undoId!, undoExecutor);
            expect(revertLore.ok).toBe(true);
            const afterUndoOverride = store.get(DATA_NAMESPACES.WORLDINFO, worldInfoKey('雾港侦探录', 99), {
                target: ctx.target,
                includeStaged: false,
            });
            expect(afterUndoOverride).toBeNull();
        });

        it('chat_edit_message defaults to syncTrajectory: "none" with ZERO mainline TrajectoryStore mutation and full undo', async () => {
            const { bridge, trajectoryStore, undoStore, undoExecutor, ctx, allTools } = setupToolEnv({
                mode: 'adjust',
                stAdminEnabled: false,
            });

            // Populate mainline TrajectoryStore with frozen prefix, messages, and checkpoint
            trajectoryStore.setFrozenPrefix(
                {
                    tools: [],
                    messages: [{ role: 'system', content: 'MAIN_STATIC_PREFIX' }],
                    layer0EndIndex: 0,
                },
                DEFAULT_MAIN_AGENT_ID,
            );
            trajectoryStore.appendTurn(
                [
                    { role: 'user', content: '我们今晚在老码头碰头。' },
                    { role: 'assistant', content: '雾港的雨下得很大，我已提前抵达灯塔。' },
                ],
                DEFAULT_MAIN_AGENT_ID,
            );
            trajectoryStore.recordCheckpoint({ messageId: 1, swipeId: 0 }, DEFAULT_MAIN_AGENT_ID);
            const beforeMainTrajectory = canonicalStringify(trajectoryStore.serialize());

            const editRes = await executeAssistantTool(
                allTools.get('chat_edit_message')!,
                {
                    target: { messageId: 1, swipeId: 0 },
                    oldText: '灯塔',
                    newText: '旧仓库灯塔',
                },
                ctx,
            );

            expect(editRes.ok).toBe(true);
            expect(editRes.undoId).toBeDefined();
            expect((editRes.data as any).syncTrajectory).toBe('none');
            expect(bridge.readChatMessage({ messageId: 1, swipeId: 0 })).toBe(
                '雾港的雨下得很大，我已提前抵达旧仓库灯塔。',
            );
            expect(bridge.writtenMessages[bridge.writtenMessages.length - 1]?.options).toEqual({
                emitEvent: true,
            });

            // CRITICAL: 0 mutation to mainline TrajectoryStore prefix cache!
            expect(canonicalStringify(trajectoryStore.serialize())).toBe(beforeMainTrajectory);

            // Undo restores exact original message text
            const revert = await undoStore.revert(editRes.undoId!, undoExecutor);
            expect(revert.ok).toBe(true);
            expect(bridge.readChatMessage({ messageId: 1, swipeId: 0 })).toBe(
                '雾港的雨下得很大，我已提前抵达灯塔。',
            );
        });

        it('chat_toggle_hide_message, message_override_display, and patch_variables capture undo and revert cleanly', async () => {
            const { bridge, store, vfs, undoStore, undoExecutor, ctx, allTools } = setupToolEnv({
                mode: 'adjust',
                stAdminEnabled: false,
            });

            const hideRes = await executeAssistantTool(
                allTools.get('chat_toggle_hide_message')!,
                { messageId: 1, hidden: true },
                ctx,
            );
            expect(hideRes.ok).toBe(true);
            expect(bridge.chat[1].isSystem).toBe(true);
            await undoStore.revert(hideRes.undoId!, undoExecutor);
            expect(bridge.chat[1].isSystem).toBe(false);

            const overrideRes = await executeAssistantTool(
                allTools.get('message_override_display')!,
                { target: { messageId: 1, swipeId: 0 }, content: '【展示覆写文本】' },
                ctx,
            );
            expect(overrideRes.ok).toBe(true);
            expect(
                store.get(DATA_NAMESPACES.MESSAGE, MESSAGE_OVERRIDE_KEY, {
                    target: { messageId: 1, swipeId: 0 },
                })?.content,
            ).toBe('【展示覆写文本】');
            await undoStore.revert(overrideRes.undoId!, undoExecutor);
            expect(
                store.get(DATA_NAMESPACES.MESSAGE, MESSAGE_OVERRIDE_KEY, {
                    target: { messageId: 1, swipeId: 0 },
                }),
            ).toBeNull();

            await vfs.writeVariables({ heat: 2, gold: 10 }, { target: ctx.target, staged: false });
            const patchRes = await executeAssistantTool(
                allTools.get('patch_variables')!,
                { json_merge: { heat: 6 } },
                ctx,
            );
            expect(patchRes.ok).toBe(true);
            expect((await vfs.readVariables({ target: ctx.target, staged: false })).heat).toBe(6);
            await undoStore.revert(patchRes.undoId!, undoExecutor);
            expect((await vfs.readVariables({ target: ctx.target, staged: false })).heat).toBe(2);
        });

        it('chat_create_message creates user/assistant/system messages (append & insertAt) with KV invariance and undo', async () => {
            const { bridge, trajectoryStore, undoStore, undoExecutor, ctx, allTools } = setupToolEnv({
                mode: 'adjust',
                stAdminEnabled: false,
            });

            trajectoryStore.setFrozenPrefix(
                {
                    tools: [],
                    messages: [{ role: 'system', content: 'MAIN_STATIC_PREFIX' }],
                    layer0EndIndex: 0,
                },
                DEFAULT_MAIN_AGENT_ID,
            );
            trajectoryStore.appendTurn(
                [
                    { role: 'user', content: 'u0' },
                    { role: 'assistant', content: 'a1' },
                ],
                DEFAULT_MAIN_AGENT_ID,
            );
            const beforeMainTrajectory = canonicalStringify(trajectoryStore.serialize());
            const initialLen = bridge.getChat().length;

            // 1. Append assistant message (defaults to syncTrajectory: 'none')
            const appendRes = await executeAssistantTool(
                allTools.get('chat_create_message')!,
                { role: 'assistant', content: '雾港钟楼响起三声钟鸣。' },
                ctx,
            );
            expect(appendRes.ok).toBe(true);
            expect(appendRes.undoId).toBeDefined();
            expect((appendRes.data as any).messageId).toBe(initialLen);
            expect((appendRes.data as any).syncTrajectory).toBe('none');
            expect(bridge.chat).toHaveLength(initialLen + 1);
            expect(bridge.chat[initialLen].mes).toBe('雾港钟楼响起三声钟鸣。');
            expect(canonicalStringify(trajectoryStore.serialize())).toBe(beforeMainTrajectory);

            // Undo removes appended message
            const undoAppend = await undoStore.revert(appendRes.undoId!, undoExecutor);
            expect(undoAppend.ok).toBe(true);
            expect(bridge.chat).toHaveLength(initialLen);

            // 2. Insert system message at index 1 with custom name and syncTrajectory: 'rewrite'
            const insertRes = await executeAssistantTool(
                allTools.get('chat_create_message')!,
                {
                    role: 'system',
                    name: 'Narrator',
                    content: '【旁白】午夜潮水上涨。',
                    insertAt: 1,
                    syncTrajectory: 'rewrite',
                },
                ctx,
            );
            expect(insertRes.ok).toBe(true);
            expect(bridge.chat[1].name).toBe('Narrator');
            expect(bridge.chat[1].isSystem).toBe(true);
            expect(bridge.chat[1].mes).toBe('【旁白】午夜潮水上涨。');
            expect(trajectoryStore.getMessages(DEFAULT_MAIN_AGENT_ID)).toHaveLength(0);

            // Undo removes inserted message and restores original indices
            const undoInsert = await undoStore.revert(insertRes.undoId!, undoExecutor);
            expect(undoInsert.ok).toBe(true);
            expect(bridge.chat).toHaveLength(initialLen);

            // Out-of-bounds insertAt fails cleanly
            const badInsert = await executeAssistantTool(
                allTools.get('chat_create_message')!,
                { role: 'user', content: 'invalid', insertAt: 999 },
                ctx,
            );
            expect(badInsert.ok).toBe(false);
            expect(badInsert.error).toContain('Invalid insertAt');
        });

        it('chat_delete_message validates atomically, supports single & batch deletion with diff preview, KV invariance, and full undo', async () => {
            const { bridge, trajectoryStore, undoStore, undoExecutor, ctx, allTools } = setupToolEnv({
                mode: 'adjust',
                stAdminEnabled: false,
            });
            await bridge.createChatMessage({ role: 'user', content: '补充问题' }, { emitEvent: false });
            await bridge.createChatMessage(
                {
                    role: 'assistant',
                    name: '林晚',
                    content: '补充回答第二页',
                    swipeId: 1,
                    swipes: ['补充回答第一页', '补充回答第二页'],
                    extra: { customTag: 'keep-me' },
                },
                { emitEvent: false },
            );

            trajectoryStore.setFrozenPrefix(
                {
                    tools: [],
                    messages: [{ role: 'system', content: 'MAIN_STATIC_PREFIX' }],
                    layer0EndIndex: 0,
                },
                DEFAULT_MAIN_AGENT_ID,
            );
            trajectoryStore.appendTurn(
                [
                    { role: 'user', content: 'u0' },
                    { role: 'assistant', content: 'a1' },
                ],
                DEFAULT_MAIN_AGENT_ID,
            );
            const beforeMainTrajectory = canonicalStringify(trajectoryStore.serialize());

            const deleteTool = allTools.get('chat_delete_message')!;

            // Preview produces red deletion diff lines
            const preview = await deleteTool.preview!(
                { messageIds: [1, 3], syncTrajectory: 'none' },
                ctx,
            );
            expect(preview.diffLines.some((l) => l.type === 'del')).toBe(true);
            expect(preview.beforeText).toContain('补充回答第二页');

            // Atomic validation: if any messageId is missing, delete NOTHING
            const beforeLen = bridge.chat.length;
            const partialMissing = await executeAssistantTool(
                deleteTool,
                { messageIds: [1, 99] },
                ctx,
            );
            expect(partialMissing.ok).toBe(false);
            expect(bridge.chat).toHaveLength(beforeLen);

            // Batch delete messages #1 and #3 (descending deletion preserves lower index)
            const snap1 = structuredClone(bridge.chat[1]);
            const snap3 = structuredClone(bridge.chat[3]);
            const batchDel = await executeAssistantTool(
                deleteTool,
                { messageIds: [1, 3] },
                ctx,
            );
            expect(batchDel.ok).toBe(true);
            expect(batchDel.undoId).toBeDefined();
            expect((batchDel.data as any).deletedIds).toEqual([1, 3]);
            expect(bridge.chat.map((m) => m.mes)).toEqual([
                '我们今晚在老码头碰头。',
                '补充问题',
            ]);
            // Default syncTrajectory: 'none' -> 0 mainline TrajectoryStore mutation
            expect(canonicalStringify(trajectoryStore.serialize())).toBe(beforeMainTrajectory);

            // Undo restores both deleted messages to exact original indices with swipes & extra intact
            const revertDel = await undoStore.revert(batchDel.undoId!, undoExecutor);
            expect(revertDel.ok).toBe(true);
            expect(bridge.chat).toHaveLength(4);
            expect(bridge.chat[1].mes).toBe(snap1.mes);
            expect(bridge.chat[3].mes).toBe(snap3.mes);
            expect(bridge.chat[3].swipes).toEqual(['补充回答第一页', '补充回答第二页']);
            expect(bridge.chat[3].swipeId).toBe(1);
            expect(bridge.chat[3].extra).toEqual({ customTag: 'keep-me' });
        });
    });

    describe('Tier 3: author tools (raw @@ & EJS preserved without escapeAt + non-blocking syntax lint)', () => {
        it('preserves raw @@ decorators and <% ... %> EJS in primary WI and emits non-blocking syntax warnings', async () => {
            const { bridge, undoStore, undoExecutor, ctx, allTools } = setupToolEnv({
                mode: 'author',
                stAdminEnabled: false,
            });

            // 1. Clean raw @@ + EJS content passes without escapeAt and with 0 warnings
            const rawContent = [
                '@@system',
                '@@trigger phase=after order=1',
                '<% if (getvar("heat") > 5) { %>',
                '东区巡逻戒严。',
                '<% } %>',
            ].join('\n');

            const upsertRes = await executeAssistantTool(
                allTools.get('wi_upsert_primary_entry')!,
                {
                    uid: 7,
                    comment: '全局叙事规则与动态状态检查',
                    keys: ['规则', '警戒'],
                    content: rawContent,
                },
                ctx,
            );
            expect(upsertRes.ok).toBe(true);
            expect(upsertRes.warnings).toBeUndefined();
            expect(upsertRes.undoId).toBeDefined();

            const savedBook = await bridge.author!.readWorldInfoBook('雾港侦探录');
            const savedEntry = savedBook!.entries.find((e) => e.uid === 7)!;
            // Must NOT be escaped to @@@system!
            expect(savedEntry.content).toBe(rawContent);
            expect(savedEntry.content.startsWith('@@system\n')).toBe(true);
            expect(savedEntry.content).not.toContain('@@@system');
            expect(savedEntry.content).toContain('<% if (getvar("heat") > 5) { %>');

            // Undo restores original SAMPLE_RAW_AUTHOR_WI_ENTRY content
            const revert = await undoStore.revert(upsertRes.undoId!, undoExecutor);
            expect(revert.ok).toBe(true);
            const restored = (await bridge.author!.readWorldInfoBook('雾港侦探录'))!.entries.find(
                (e) => e.uid === 7,
            )!;
            expect(restored.content).toBe(SAMPLE_RAW_AUTHOR_WI_ENTRY.content);

            // 2. Non-blocking syntax warnings for unknown @@ and unclosed <%
            const warnContent = '@@mystery_unknown_dec\n<% if (getvar("heat") > 3) {\n警报未闭合';
            const warnings = lintWorldInfoContent(warnContent);
            expect(warnings.some((w) => w.includes('@@mystery_unknown_dec'))).toBe(true);
            expect(warnings.some((w) => w.includes('Unclosed EJS'))).toBe(true);

            const warnUpsert = await executeAssistantTool(
                allTools.get('wi_upsert_primary_entry')!,
                {
                    uid: 7,
                    content: warnContent,
                    keys: ['规则'],
                },
                ctx,
            );
            expect(warnUpsert.ok).toBe(true);
            expect(warnUpsert.warnings?.length).toBeGreaterThanOrEqual(2);
            const savedWarnEntry = (await bridge.author!.readWorldInfoBook('雾港侦探录'))!.entries.find(
                (e) => e.uid === 7,
            )!;
            expect(savedWarnEntry.content).toBe(warnContent);
        });

        it('patches active character card, manages scoped regex, and reverts via UndoStore', async () => {
            const { bridge, undoStore, undoExecutor, ctx, allTools } = setupToolEnv({
                mode: 'author',
                stAdminEnabled: false,
            });

            const originalDesc = (await bridge.author!.getActiveCharacterFull())!.description;
            const patchRes = await executeAssistantTool(
                allTools.get('card_patch_active')!,
                { fields: { description: '修订后的林晚设定' } },
                ctx,
            );
            expect(patchRes.ok).toBe(true);
            expect((await bridge.author!.getActiveCharacterFull())!.description).toBe('修订后的林晚设定');

            await undoStore.revert(patchRes.undoId!, undoExecutor);
            expect((await bridge.author!.getActiveCharacterFull())!.description).toBe(originalDesc);

            const regexUpsert = await executeAssistantTool(
                allTools.get('regex_upsert_scoped')!,
                {
                    id: 'regex_new_1',
                    scriptName: '清理调试注记',
                    findRegex: '/\\[debug\\].*?/g',
                    replaceString: '',
                },
                ctx,
            );
            expect(regexUpsert.ok).toBe(true);
            expect((await bridge.author!.listScopedRegex()).length).toBe(2);

            await undoStore.revert(regexUpsert.undoId!, undoExecutor);
            expect((await bridge.author!.listScopedRegex()).length).toBe(1);
        });
    });

    describe('Tier 4: full enabled-WI & stAdminEnabled global admin tools', () => {
        it('redacts secrets in st_settings_read and propagates hasSecretRedaction', async () => {
            const { ctx, allTools } = setupToolEnv({ mode: 'full', stAdminEnabled: true });

            const res = await executeAssistantTool(
                allTools.get('st_settings_read')!,
                { scope: 'all' },
                ctx,
            );
            expect(res.ok).toBe(true);
            expect(res.hasSecretRedaction).toBe(true);
            expect(res.redactionCount).toBeGreaterThanOrEqual(6);
            expect(res.output).toContain(REDACTED_PLACEHOLDER);
            expect(res.output).not.toContain('sk-test-power-user-secret');
            expect(res.output).not.toContain('sk-ant-mock-agentic-key');
            expect(res.output).not.toContain('whsec_mock_secret');
            expect((res.data as any).settings.power_user.theme).toBe('Dark');
        });

        it('enforces enabled-only book boundary on wi_upsert_enabled_entry while wi_admin_upsert_entry reaches disabled books with raw @@/EJS', async () => {
            const { bridge, undoStore, undoExecutor, ctx, allTools } = setupToolEnv({
                mode: 'full',
                stAdminEnabled: true,
            });

            // Disabled book rejected by wi_upsert_enabled_entry
            const blocked = await executeAssistantTool(
                allTools.get('wi_upsert_enabled_entry')!,
                {
                    bookName: '全局备用设定集',
                    content: '@@system\n不应通过 enabled 工具写入未启用世界书',
                    keys: ['备用'],
                },
                ctx,
            );
            expect(blocked.ok).toBe(false);
            expect(blocked.error).toContain('not currently enabled');

            // Enabled book succeeds via wi_upsert_enabled_entry with raw @@ + EJS
            const enabledRaw = '@@trigger phase=before\n<% const x = 1; %>\n已启用书直写';
            const okEnabled = await executeAssistantTool(
                allTools.get('wi_upsert_enabled_entry')!,
                {
                    bookName: '雾港侦探录',
                    uid: 7,
                    content: enabledRaw,
                    keys: ['规则'],
                },
                ctx,
            );
            expect(okEnabled.ok).toBe(true);
            const savedEnabled = (await bridge.author!.readWorldInfoBook('雾港侦探录'))!.entries.find(
                (e) => e.uid === 7,
            )!;
            expect(savedEnabled.content).toBe(enabledRaw);

            // Admin tool writes to disabled book directly with raw @@ + EJS and undoes cleanly
            const adminRaw = '@@system\n<% if (true) { %>全局管理员直写<% } %>';
            const okAdmin = await executeAssistantTool(
                allTools.get('wi_admin_upsert_entry')!,
                {
                    bookName: '全局备用设定集',
                    uid: 1,
                    content: adminRaw,
                    keys: ['备用'],
                },
                ctx,
            );
            expect(okAdmin.ok).toBe(true);
            const savedDisabled = (await bridge.author!.readWorldInfoBook('全局备用设定集'))!.entries.find(
                (e) => e.uid === 1,
            )!;
            expect(savedDisabled.content).toBe(adminRaw);

            await undoStore.revert(okAdmin.undoId!, undoExecutor);
            const revertedDisabled = (await bridge.author!.readWorldInfoBook('全局备用设定集'))!.entries.find(
                (e) => e.uid === 1,
            )!;
            expect(revertedDisabled.content).toBe('仅在 ST 全权管家开启后可见并可绑定。');
        });

        it('executes st_settings_patch, global regex, slash, and import URL with undo support', async () => {
            const { bridge, undoStore, undoExecutor, ctx, allTools } = setupToolEnv({
                mode: 'full',
                stAdminEnabled: true,
            });

            const patchRes = await executeAssistantTool(
                allTools.get('st_settings_patch')!,
                { scope: 'power_user', patch: { fast_ui_mode: false } },
                ctx,
            );
            expect(patchRes.ok).toBe(true);
            expect(bridge.hostSettings.power_user.fast_ui_mode).toBe(false);
            await undoStore.revert(patchRes.undoId!, undoExecutor);
            expect(bridge.hostSettings.power_user.fast_ui_mode).toBe(true);

            const globalRegex = await executeAssistantTool(
                allTools.get('regex_admin_global_upsert')!,
                {
                    id: 'g_rx_1',
                    scriptName: '全局清理',
                    findRegex: '/foo/g',
                    replaceString: 'bar',
                },
                ctx,
            );
            expect(globalRegex.ok).toBe(true);
            expect(bridge.globalRegex.some((r) => r.id === 'g_rx_1')).toBe(true);
            await undoStore.revert(globalRegex.undoId!, undoExecutor);
            expect(bridge.globalRegex.some((r) => r.id === 'g_rx_1')).toBe(false);

            const importRes = await executeAssistantTool(
                allTools.get('st_import_url')!,
                { url: 'https://example.test/cards/linwan.png' },
                ctx,
            );
            expect(importRes.ok).toBe(true);
            expect(bridge.importedUrls).toContain('https://example.test/cards/linwan.png');
        });

        it('edits ST-Agentic config, preset components, and connections in full mode with secret preservation and undo', async () => {
            const env = setupToolEnv({ mode: 'full', stAdminEnabled: false });
            const { bridge, undoStore, undoExecutor, ctx, allTools } = env;

            // 1. Read ST-Agentic connections (apiKey must be redacted)
            const readConn = await executeAssistantTool(
                allTools.get('agentic_config_read')!,
                { section: 'connections' },
                ctx,
            );
            expect(readConn.ok).toBe(true);
            const connSerialized = JSON.stringify(readConn.data);
            expect(connSerialized).not.toContain('sk-proj-super-secret-connection-key-999999');
            expect(connSerialized).toContain(REDACTED_PLACEHOLDER);

            // 2. Patch settings & revert with undo
            const patchSettings = await executeAssistantTool(
                allTools.get('agentic_settings_patch')!,
                {
                    themeMode: 'light',
                    presetPatch: {
                        builtinToolSettings: {
                            read_file: { enabled: true, description: 'Read workspace file' },
                        },
                    },
                },
                ctx,
            );
            expect(patchSettings.ok).toBe(true);
            expect(env.getSettings().themeMode).toBe('light');
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.builtinToolSettings?.read_file?.description,
            ).toBe('Read workspace file');

            await undoStore.revert(patchSettings.undoId!, undoExecutor);
            expect(env.getSettings().themeMode).toBe('dark');

            // 3. Upsert custom_tool & display regex_rule (auto-reloads displayed messages)
            const customToolUpsert = await executeAssistantTool(
                allTools.get('agentic_preset_component_upsert')!,
                {
                    kind: 'custom_tool',
                    item: {
                        type: 'js_define_tool',
                        name: 'custom_helper',
                        description: 'Custom JS helper',
                        enabled: true,
                        allowNetwork: true,
                        code: 'export default defineTool({ name: "custom_helper", async execute() { return "ok"; } });',
                    },
                },
                ctx,
            );
            expect(customToolUpsert.ok).toBe(true);
            const activePresetAfterTool =
                env.getSettings().presets[env.getSettings().currentPresetId]!;
            expect(activePresetAfterTool.customTools.some((t) => t.name === 'custom_helper')).toBe(true);

            const regexUpsert = await executeAssistantTool(
                allTools.get('agentic_preset_component_upsert')!,
                {
                    kind: 'regex_rule',
                    item: {
                        id: 'rx_display_1',
                        name: 'Format Card Tag',
                        stage: 'display',
                        pattern: '<card>(.*?)</card>',
                        flags: 'g',
                        replacement: '<div class="card">$1</div>',
                        enabled: true,
                    },
                },
                ctx,
            );
            expect(regexUpsert.ok).toBe(true);
            expect(bridge.reloadedMessageBatches.length).toBeGreaterThanOrEqual(1);

            const regexDelete = await executeAssistantTool(
                allTools.get('agentic_preset_component_delete')!,
                { kind: 'regex_rule', id: 'rx_display_1' },
                ctx,
            );
            expect(regexDelete.ok).toBe(true);
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]!.regexRules.some(
                    (r) => r.id === 'rx_display_1',
                ),
            ).toBe(false);

            await undoStore.revert(regexDelete.undoId!, undoExecutor);
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]!.regexRules.some(
                    (r) => r.id === 'rx_display_1',
                ),
            ).toBe(true);

            // 4. Connection upsert preserves existing real apiKey and keeps secrets out of UndoRecord
            const connUpsert = await executeAssistantTool(
                allTools.get('agentic_connection_upsert')!,
                {
                    id: 'default',
                    model: 'gpt-4.1-mini',
                    apiKey: REDACTED_PLACEHOLDER,
                },
                ctx,
            );
            expect(connUpsert.ok).toBe(true);
            expect(env.getSettings().connections.default.model).toBe('gpt-4.1-mini');
            expect(env.getSettings().connections.default.apiKey).toBe(
                'sk-proj-super-secret-connection-key-999999',
            );

            const undoRec = undoStore.get(connUpsert.undoId!);
            expect(JSON.stringify(undoRec)).not.toContain(
                'sk-proj-super-secret-connection-key-999999',
            );

            await undoStore.revert(connUpsert.undoId!, undoExecutor);
            expect(env.getSettings().connections.default.apiKey).toBe(
                'sk-proj-super-secret-connection-key-999999',
            );
        });

        it('reads, previews line diffs, upserts, patches, deletes, and undoes preset prompt_scripts and trigger.events in full mode', async () => {
            const env = setupToolEnv({ mode: 'full', stAdminEnabled: false });
            const { undoStore, undoExecutor, ctx, allTools } = env;

            const configRead = allTools.get('agentic_config_read')!;
            const settingsPatch = allTools.get('agentic_settings_patch')!;
            const componentUpsert = allTools.get('agentic_preset_component_upsert')!;
            const componentDelete = allTools.get('agentic_preset_component_delete')!;

            // 1. Initial prompt_scripts read and catalog summary show unconfigured scripts
            const initialScripts = await executeAssistantTool(
                configRead,
                { section: 'prompt_scripts' },
                ctx,
            );
            expect(initialScripts.ok).toBe(true);
            expect((initialScripts.data as any).presetId).toBe(env.getSettings().currentPresetId);
            expect((initialScripts.data as any).preprocessScript).toBeNull();
            expect((initialScripts.data as any).postprocessScript).toBeNull();

            const initialSummary = await executeAssistantTool(
                configRead,
                { section: 'summary' },
                ctx,
            );
            expect(initialSummary.ok).toBe(true);
            const activeSummary0 = (initialSummary.data as any).presets.find((p: any) => p.active);
            expect(activeSummary0.preprocessScript).toMatchObject({
                configured: false,
                enabled: false,
                hasCode: false,
                codeLength: 0,
                triggers: [],
            });
            expect(activeSummary0.postprocessScript).toMatchObject({
                configured: false,
                enabled: false,
            });

            // 2. Upsert preprocess prompt_script via id: 'preprocess' (with preview diff & undo)
            const preCodeV1 = 'ctx.body.temperature = 0.6;\nctx.messages.appendHint("Keep concise.");';
            const prePreviewV1 = await componentUpsert.preview!(
                {
                    kind: 'prompt_script',
                    item: {
                        id: 'preprocess',
                        enabled: true,
                        code: preCodeV1,
                        triggers: ['main', 'main', 'invalid_trigger_ignored'],
                    },
                },
                ctx,
            );
            expect(prePreviewV1.beforeText).toBe('');
            expect(prePreviewV1.afterText).toBe(preCodeV1);
            expect(prePreviewV1.diffLines).toEqual([
                { type: 'add', text: 'ctx.body.temperature = 0.6;' },
                { type: 'add', text: 'ctx.messages.appendHint("Keep concise.");' },
            ]);

            const preUpsertV1 = await executeAssistantTool(
                componentUpsert,
                {
                    kind: 'prompt_script',
                    item: {
                        id: 'preprocess',
                        enabled: true,
                        code: preCodeV1,
                        triggers: ['main', 'main', 'invalid_trigger_ignored'],
                    },
                },
                ctx,
            );
            expect(preUpsertV1.ok).toBe(true);
            expect(preUpsertV1.undoId).toBeDefined();
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.preprocessScript,
            ).toEqual({
                enabled: true,
                code: preCodeV1,
                triggers: ['main'],
            });

            // 3. Partial update to preprocess code produces line-level diff and preserves enabled/triggers
            const preCodeV2 = 'ctx.body.temperature = 0.4;\nctx.messages.appendHint("Keep concise.");';
            const prePreviewV2 = await componentUpsert.preview!(
                {
                    kind: 'prompt_script',
                    item: {
                        stage: 'preprocess',
                        code: preCodeV2,
                    },
                },
                ctx,
            );
            expect(prePreviewV2.beforeText).toBe(preCodeV1);
            expect(prePreviewV2.afterText).toBe(preCodeV2);
            expect(prePreviewV2.diffLines).toEqual([
                { type: 'del', text: 'ctx.body.temperature = 0.6;' },
                { type: 'add', text: 'ctx.body.temperature = 0.4;' },
                { type: 'ctx', text: 'ctx.messages.appendHint("Keep concise.");' },
            ]);

            const preUpsertV2 = await executeAssistantTool(
                componentUpsert,
                {
                    kind: 'prompt_script',
                    item: {
                        stage: 'preprocess',
                        code: preCodeV2,
                    },
                },
                ctx,
            );
            expect(preUpsertV2.ok).toBe(true);
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.preprocessScript,
            ).toEqual({
                enabled: true,
                code: preCodeV2,
                triggers: ['main'],
            });

            // Undo v2 restores v1 code verbatim
            const undoPreV2 = await undoStore.revert(preUpsertV2.undoId!, undoExecutor);
            expect(undoPreV2.ok).toBe(true);
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.preprocessScript?.code,
            ).toBe(preCodeV1);

            // 4. Upsert postprocess via stage: 'postprocess' and verify all config_read views
            const postCode = 'if (ctx.output && ctx.output.text) { ctx.output.text = ctx.output.text.trim(); }';
            const postUpsert = await executeAssistantTool(
                componentUpsert,
                {
                    kind: 'prompt_script',
                    item: {
                        stage: 'postprocess',
                        enabled: true,
                        code: postCode,
                        triggers: ['main_normal', 'trigger_after'],
                    },
                },
                ctx,
            );
            expect(postUpsert.ok).toBe(true);

            // Check prompt_scripts section (full + itemId filter + invalid itemId)
            const readAllScripts = await executeAssistantTool(
                configRead,
                { section: 'prompt_scripts' },
                ctx,
            );
            expect(readAllScripts.ok).toBe(true);
            expect((readAllScripts.data as any).preprocessScript).toEqual({
                enabled: true,
                code: preCodeV1,
                triggers: ['main'],
            });
            expect((readAllScripts.data as any).postprocessScript).toEqual({
                enabled: true,
                code: postCode,
                triggers: ['main_normal', 'trigger_after'],
            });

            const readPostOnly = await executeAssistantTool(
                configRead,
                { section: 'prompt_scripts', itemId: 'postprocess' },
                ctx,
            );
            expect(readPostOnly.ok).toBe(true);
            expect((readPostOnly.data as any).stage).toBe('postprocess');
            expect((readPostOnly.data as any).script).toEqual({
                enabled: true,
                code: postCode,
                triggers: ['main_normal', 'trigger_after'],
            });

            const readBadStage = await executeAssistantTool(
                configRead,
                { section: 'prompt_scripts', itemId: 'invalid_stage' },
                ctx,
            );
            expect(readBadStage.ok).toBe(false);

            // Check summary, presets, preset, and prompts sections expose preprocess/postprocess scripts
            const readPresets = await executeAssistantTool(configRead, { section: 'presets' }, ctx);
            const activePresetSummary = (readPresets.data as any).presets.find((p: any) => p.active);
            expect(activePresetSummary.preprocessScript).toEqual({
                configured: true,
                enabled: true,
                hasCode: true,
                codeLength: preCodeV1.length,
                triggers: ['main'],
            });
            expect(activePresetSummary.postprocessScript).toEqual({
                configured: true,
                enabled: true,
                hasCode: true,
                codeLength: postCode.length,
                triggers: ['main_normal', 'trigger_after'],
            });

            const readFullPreset = await executeAssistantTool(configRead, { section: 'preset' }, ctx);
            expect((readFullPreset.data as any).preprocessScript.code).toBe(preCodeV1);
            expect((readFullPreset.data as any).postprocessScript.code).toBe(postCode);

            const readPrompts = await executeAssistantTool(configRead, { section: 'prompts' }, ctx);
            expect((readPrompts.data as any).preprocessScript.code).toBe(preCodeV1);
            expect((readPrompts.data as any).postprocessScript.code).toBe(postCode);

            // Invalid/conflicting prompt_script stage fails cleanly
            const badPromptScript = await executeAssistantTool(
                componentUpsert,
                {
                    kind: 'prompt_script',
                    item: { id: 'preprocess', stage: 'postprocess', code: 'x' },
                },
                ctx,
            );
            expect(badPromptScript.ok).toBe(false);

            // 5. Delete prompt_script generates deletion diff and supports undo
            const delPreview = await componentDelete.preview!(
                { kind: 'prompt_script', id: 'preprocess' },
                ctx,
            );
            expect(delPreview.beforeText).toBe(preCodeV1);
            expect(delPreview.afterText).toBe('');
            expect(delPreview.diffLines).toEqual([
                { type: 'del', text: 'ctx.body.temperature = 0.6;' },
                { type: 'del', text: 'ctx.messages.appendHint("Keep concise.");' },
            ]);

            const delPre = await executeAssistantTool(
                componentDelete,
                { kind: 'prompt_script', id: 'preprocess' },
                ctx,
            );
            expect(delPre.ok).toBe(true);
            expect(delPre.undoId).toBeDefined();
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.preprocessScript,
            ).toBeUndefined();

            // Deleting already-absent script returns error
            const delAgain = await executeAssistantTool(
                componentDelete,
                { kind: 'prompt_script', id: 'preprocess' },
                ctx,
            );
            expect(delAgain.ok).toBe(false);

            // Undo restores deleted preprocessScript cleanly
            const undoDelPre = await undoStore.revert(delPre.undoId!, undoExecutor);
            expect(undoDelPre.ok).toBe(true);
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.preprocessScript,
            ).toEqual({
                enabled: true,
                code: preCodeV1,
                triggers: ['main'],
            });

            // Clearing triggers via [] removes triggers filter while keeping code & enabled
            const clearTriggers = await executeAssistantTool(
                componentUpsert,
                {
                    kind: 'prompt_script',
                    item: { id: 'preprocess', triggers: [] },
                },
                ctx,
            );
            expect(clearTriggers.ok).toBe(true);
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.preprocessScript,
            ).toEqual({
                enabled: true,
                code: preCodeV1,
            });
            await undoStore.revert(clearTriggers.undoId!, undoExecutor);
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.preprocessScript?.triggers,
            ).toEqual(['main']);

            // 6. agentic_settings_patch presetPatch toggles, rewrites, clears (null), and undoes
            const togglePreview = await settingsPatch.preview!(
                {
                    presetPatch: {
                        preprocessScript: { enabled: false },
                        postprocessScript: null,
                    },
                },
                ctx,
            );
            expect(togglePreview.diffLines.some((l) => l.type === 'del' || l.type === 'add')).toBe(
                true,
            );

            const togglePatch = await executeAssistantTool(
                settingsPatch,
                {
                    presetPatch: {
                        preprocessScript: { enabled: false },
                        postprocessScript: null,
                    },
                },
                ctx,
            );
            expect(togglePatch.ok).toBe(true);
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.preprocessScript,
            ).toEqual({
                enabled: false,
                code: preCodeV1,
                triggers: ['main'],
            });
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.postprocessScript,
            ).toBeUndefined();

            const undoTogglePatch = await undoStore.revert(togglePatch.undoId!, undoExecutor);
            expect(undoTogglePatch.ok).toBe(true);
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.preprocessScript?.enabled,
            ).toBe(true);
            expect(
                env.getSettings().presets[env.getSettings().currentPresetId]?.postprocessScript?.code,
            ).toBe(postCode);

            // 7. Trigger upsert preserves and normalizes TriggerRule.events (including partial update & catalog exposure)
            const eventTriggerUpsert = await executeAssistantTool(
                componentUpsert,
                {
                    kind: 'trigger',
                    item: {
                        id: 'err_recovery_script',
                        label: '400 Recovery',
                        kind: 'script',
                        phase: 'after_turn',
                        events: ['generation_error', 'turn_interrupted', 'generation_error', 'not_a_real_event'],
                        scriptCode: 'ctx.messages?.rollbackToolRounds(1); ctx.control?.retry("retry");',
                        enabled: true,
                    },
                },
                ctx,
            );
            expect(eventTriggerUpsert.ok).toBe(true);
            const savedTrigger = env
                .getSettings()
                .presets[env.getSettings().currentPresetId]?.triggers.find(
                    (t) => t.id === 'err_recovery_script',
                );
            expect(savedTrigger?.events).toEqual(['generation_error', 'turn_interrupted']);

            // Partial trigger update preserves existing events
            const triggerLabelPatch = await executeAssistantTool(
                componentUpsert,
                {
                    kind: 'trigger',
                    item: {
                        id: 'err_recovery_script',
                        label: '400 Recovery Renamed',
                    },
                },
                ctx,
            );
            expect(triggerLabelPatch.ok).toBe(true);
            const patchedTrigger = env
                .getSettings()
                .presets[env.getSettings().currentPresetId]?.triggers.find(
                    (t) => t.id === 'err_recovery_script',
                );
            expect(patchedTrigger?.label).toBe('400 Recovery Renamed');
            expect(patchedTrigger?.events).toEqual(['generation_error', 'turn_interrupted']);

            // Catalog summary exposes trigger.events
            const summaryWithEvents = await executeAssistantTool(
                configRead,
                { section: 'summary' },
                ctx,
            );
            const activeWithEvents = (summaryWithEvents.data as any).presets.find((p: any) => p.active);
            const listedTrigger = activeWithEvents.triggerIds.find(
                (t: any) => t.id === 'err_recovery_script',
            );
            expect(listedTrigger.events).toEqual(['generation_error', 'turn_interrupted']);

            // Clearing trigger.events via [] removes events and supports undo
            const clearTriggerEvents = await executeAssistantTool(
                componentUpsert,
                {
                    kind: 'trigger',
                    item: { id: 'err_recovery_script', events: [] },
                },
                ctx,
            );
            expect(clearTriggerEvents.ok).toBe(true);
            expect(
                env
                    .getSettings()
                    .presets[env.getSettings().currentPresetId]?.triggers.find(
                        (t) => t.id === 'err_recovery_script',
                    )?.events,
            ).toBeUndefined();
            await undoStore.revert(clearTriggerEvents.undoId!, undoExecutor);
            expect(
                env
                    .getSettings()
                    .presets[env.getSettings().currentPresetId]?.triggers.find(
                        (t) => t.id === 'err_recovery_script',
                    )?.events,
            ).toEqual(['generation_error', 'turn_interrupted']);
        });

        it('captures ui_screenshot as a read-only attachment with thumbnail and metadata-only text output', async () => {
            const { bridge, ctx, allTools } = setupToolEnv({
                mode: 'author',
                stAdminEnabled: false,
            });
            const pngDataUrl = `data:image/png;base64,${'A'.repeat(400)}`;
            const thumbDataUrl = `data:image/jpeg;base64,${'B'.repeat(80)}`;
            bridge.screenshotHandler = (request) => ({
                ok: true,
                dataUrl: pngDataUrl,
                thumbnailDataUrl: thumbDataUrl,
                mimeType: 'image/png',
                width: 400,
                height: 300,
                ...(request.target === 'preview'
                    ? { warnings: ['A background image could not be inlined into the screenshot.'] }
                    : {}),
            });

            const res = await executeAssistantTool(
                allTools.get('ui_screenshot')!,
                { target: 'preview', html: '<div class="bar">HP 100</div>', width: 400, height: 300, theme: 'dark' },
                ctx,
            );

            expect(res.ok).toBe(true);
            expect(bridge.screenshotRequests[0]).toMatchObject({
                target: 'preview',
                html: '<div class="bar">HP 100</div>',
                width: 400,
                height: 300,
                theme: 'dark',
            });
            expect(res.output).not.toContain('base64');
            expect(res.attachments).toHaveLength(1);
            expect(res.attachments![0]).toMatchObject({
                id: 'ui-shot-call_test_1',
                kind: 'image',
                name: 'ui-screenshot-preview.png',
                mimeType: 'image/png',
                dataUrl: pngDataUrl,
            });
            expect(res.attachments![0].size).toBeGreaterThan(0);
            expect(res.screenshots).toHaveLength(1);
            expect(res.screenshots![0]).toMatchObject({
                name: 'ui-screenshot-preview.png',
                dataUrl: thumbDataUrl,
                width: 400,
                height: 300,
            });
            expect(res.warnings).toEqual([
                'A background image could not be inlined into the screenshot.',
            ]);

            const messageRes = await executeAssistantTool(
                allTools.get('ui_screenshot')!,
                { target: 'message', messageId: 2 },
                ctx,
            );
            expect(messageRes.ok).toBe(true);
            expect(bridge.screenshotRequests[1]).toMatchObject({ target: 'message', messageId: 2 });
            expect(messageRes.attachments![0].name).toBe('ui-screenshot-message-2.png');
        });

        it('validates ui_screenshot arguments and surfaces bridge failures', async () => {
            const { bridge, ctx, allTools } = setupToolEnv({
                mode: 'author',
                stAdminEnabled: false,
            });
            const tool = allTools.get('ui_screenshot')!;

            const emptyHtml = await executeAssistantTool(tool, { target: 'preview', html: '   ' }, ctx);
            expect(emptyHtml.ok).toBe(false);
            expect(emptyHtml.error).toContain('requires a non-empty html');

            const missingMessageId = await executeAssistantTool(tool, { target: 'message' }, ctx);
            expect(missingMessageId.ok).toBe(false);
            expect(missingMessageId.error).toContain('requires messageId');

            const emptySelector = await executeAssistantTool(tool, { target: 'selector', selector: ' ' }, ctx);
            expect(emptySelector.ok).toBe(false);
            expect(emptySelector.error).toContain('requires a CSS selector');

            bridge.screenshotHandler = () => ({
                ok: false,
                error: 'Message #9 is not rendered in the chat DOM.',
                warnings: ['A cross-origin iframe was replaced.'],
            });
            const failed = await executeAssistantTool(tool, { target: 'message', messageId: 9 }, ctx);
            expect(failed.ok).toBe(false);
            expect(failed.error).toBe('Message #9 is not rendered in the chat DOM.');
            expect(failed.output).toContain('A cross-origin iframe was replaced.');
            expect(failed.attachments).toBeUndefined();

            const unavailableBridge = { ...ctx.bridge, captureUiScreenshot: undefined };
            const unavailable = await executeAssistantTool(tool, { target: 'preview', html: '<p>x</p>' }, {
                ...ctx,
                bridge: unavailableBridge as typeof ctx.bridge,
            });
            expect(unavailable.ok).toBe(false);
            expect(unavailable.error).toContain('not available');
        });

        it('reloads displayed messages, manages JS-Slash-Runner scripts, and triggers st_sync_runtime with undo', async () => {
            const { bridge, undoStore, undoExecutor, ctx, allTools } = setupToolEnv({
                mode: 'full',
                stAdminEnabled: true,
            });
            bridge.extensionCapabilities = {
                tavernHelperScripts: true,
                tavernHelperAudio: true,
                ejsTemplate: true,
            };

            // 1. chat_reload_messages re-renders displayed messages & emits message_updated without rewriting text
            const originalMes = bridge.getChat()[0]?.mes;
            const reloadRes = await executeAssistantTool(
                allTools.get('chat_reload_messages')!,
                { limit: 10, emitUpdateEvent: true },
                ctx,
            );
            expect(reloadRes.ok).toBe(true);
            expect(bridge.getChat()[0]?.mes).toBe(originalMes);
            expect(bridge.emittedEvents.some((ev) => ev.event === 'message_updated')).toBe(true);

            // 2. tavern_helper_scripts_upsert + read + undo
            const batchesBefore = bridge.reloadedMessageBatches.length;
            const upsertScript = await executeAssistantTool(
                allTools.get('tavern_helper_scripts_upsert')!,
                {
                    scope: 'global',
                    mode: 'upsert',
                    reloadMessages: true,
                    script: {
                        type: 'script',
                        id: 'th_ui_1',
                        name: 'Custom Status UI',
                        content: 'console.log("status ui mounted");',
                        enabled: true,
                    },
                },
                ctx,
            );
            expect(upsertScript.ok).toBe(true);
            expect(bridge.reloadedMessageBatches.length).toBe(batchesBefore + 1);

            const readScripts = await executeAssistantTool(
                allTools.get('tavern_helper_scripts_read')!,
                { scope: 'global' },
                ctx,
            );
            expect(readScripts.ok).toBe(true);
            expect(
                ((readScripts.data as { scripts: Array<{ id: string }> }).scripts).some(
                    (s) => s.id === 'th_ui_1',
                ),
            ).toBe(true);

            await undoStore.revert(upsertScript.undoId!, undoExecutor);
            expect(bridge.tavernHelperScripts.global).toHaveLength(0);

            // 3. st_sync_runtime live syncs targets including messages
            const syncRes = await executeAssistantTool(
                allTools.get('st_sync_runtime')!,
                { targets: ['all'], messageLimit: 5 },
                ctx,
            );
            expect(syncRes.ok).toBe(true);
            expect(bridge.runtimeSyncCalls).toHaveLength(1);
            expect((syncRes.data as { reloadedMessageIds?: number[] }).reloadedMessageIds).toBeDefined();

            // 4. Without installed third-party extensions, TavernHelper script tools fail and dynamic st_sync_runtime omits optional targets
            bridge.extensionCapabilities = {
                tavernHelperScripts: false,
                tavernHelperAudio: false,
                ejsTemplate: false,
            };
            const absentRead = await executeAssistantTool(
                allTools.get('tavern_helper_scripts_read')!,
                { scope: 'global' },
                ctx,
            );
            expect(absentRead.ok).toBe(false);

            const minimalSyncTool = createStSyncRuntimeTool(bridge.extensionCapabilities);
            expect(minimalSyncTool.description).not.toContain('JS-Slash-Runner');
            expect(minimalSyncTool.description).not.toContain('EjsTemplate');
            const parsedShape = minimalSyncTool.parameters.safeParse({
                targets: ['ejs'],
            });
            expect(parsedShape.success).toBe(false);
        });
    });

    describe('Assistant read_file template evaluation vs edit-capable raw reads', () => {
        it('evaluates macros/EJS in chat mode and returns verbatim raw templates in adjust/author/full modes and edit snapshots', async () => {
            const { bridge, store, ctx, allTools, undoStore } = setupToolEnv({
                mode: 'chat',
                stAdminEnabled: false,
            });
            bridge.characterFields = {
                description: '角色 {{char}}，与 {{user}} 相遇，信任=<%= vars.trust %>。',
            };
            bridge.personaDescription = '{{user}} 的人设描述。';
            bridge.lorebooks.set('MainBook', [
                {
                    world: 'MainBook',
                    uid: 10,
                    comment: 'Template Lore',
                    content: '世界书：{{char}} / {{user}} / <%= vars.trust %>',
                    keys: ['模板'],
                    keysecondary: [],
                    constant: true,
                    selective: false,
                    disable: false,
                    position: 0,
                    depth: 4,
                    order: 10,
                    role: 0,
                },
            ]);
            bridge.setEjsEvaluator(async (text, vars) =>
                text.replace(/<%=\s*vars\.trust\s*%>/g, String(vars.trust ?? '')),
            );

            const loreEval = new LoreReadEvaluator(bridge);
            const vfsWithHook = new VirtualFileSystem({
                bridge,
                store,
                loreReadHook: loreEval.toLoreReadHook(),
                getPresetFiles: () => ({ 'style.md': '预设文风：{{char}} (<%= vars.trust %>)' }),
            });
            bridge.setVariable('trust', 88);
            await vfsWithHook.writeFile('/workspace/plan.md', '计划：{{user}} / <%= vars.trust %>', {
                target: ctx.target,
                staged: false,
            });
            ctx.vfs = vfsWithHook;

            const readFile = allTools.get('read_file')!;
            const editFile = allTools.get('edit_file')!;

            // 1. chat mode (read-only): returns evaluated macros + EJS
            ctx.mode = 'chat';
            const chatChar = await executeAssistantTool(readFile, { path: '/character/description.md' }, ctx);
            expect(chatChar.ok).toBe(true);
            expect(chatChar.output).toContain('角色 林晚，与 调查员 相遇，信任=88。');
            expect(chatChar.output).not.toContain('{{char}}');

            const chatPersona = await executeAssistantTool(readFile, { path: '/persona/description.md' }, ctx);
            expect(chatPersona.output).toContain('调查员 的人设描述。');

            const chatLore = await executeAssistantTool(
                readFile,
                { path: '/lorebooks/MainBook/Template-Lore-10.md' },
                ctx,
            );
            expect(chatLore.output).toContain('世界书：林晚 / 调查员 / 88');

            const chatPreset = await executeAssistantTool(readFile, { path: '/preset/style.md' }, ctx);
            expect(chatPreset.output).toContain('预设文风：林晚 (88)');

            const chatWs = await executeAssistantTool(readFile, { path: '/workspace/plan.md' }, ctx);
            expect(chatWs.output).toContain('计划：调查员 / 88');

            // /docs/* always remains raw
            const chatDoc = await executeAssistantTool(readFile, { path: '/docs/ejs-macros.md' }, ctx);
            expect(chatDoc.output).toContain('<%=');

            // 2. edit-capable modes (adjust / author / full): return verbatim raw templates
            for (const editMode of ['adjust', 'author', 'full'] as const) {
                ctx.mode = editMode;
                const rawChar = await executeAssistantTool(readFile, { path: '/character/description.md' }, ctx);
                expect(rawChar.output).toContain('角色 {{char}}，与 {{user}} 相遇，信任=<%= vars.trust %>。');

                const rawLore = await executeAssistantTool(
                    readFile,
                    { path: '/lorebooks/MainBook/Template-Lore-10.md' },
                    ctx,
                );
                expect(rawLore.output).toContain('世界书：{{char}} / {{user}} / <%= vars.trust %>');

                const rawWs = await executeAssistantTool(readFile, { path: '/workspace/plan.md' }, ctx);
                expect(rawWs.output).toContain('计划：{{user}} / <%= vars.trust %>');
            }

            // 3. edit_file preview and UndoRecord snapshots capture raw source verbatim
            ctx.mode = 'adjust';
            const preview = await editFile.preview!(
                {
                    path: '/workspace/plan.md',
                    search: '{{user}} / <%= vars.trust %>',
                    replace: '{{char}} / <%= vars.trust %>',
                },
                ctx,
            );
            expect(preview.beforeText).toBe('计划：{{user}} / <%= vars.trust %>');
            expect(preview.afterText).toBe('计划：{{char}} / <%= vars.trust %>');

            const editRes = await executeAssistantTool(
                editFile,
                {
                    path: '/workspace/plan.md',
                    search: '{{user}} / <%= vars.trust %>',
                    replace: '{{char}} / <%= vars.trust %>',
                },
                ctx,
            );
            expect(editRes.ok).toBe(true);
            const undoRecord = undoStore.get(editRes.undoId!);
            expect((undoRecord?.snapshot as { previousContent?: string }).previousContent).toBe(
                '计划：{{user}} / <%= vars.trust %>',
            );
            expect(await vfsWithHook.readFile('/workspace/plan.md', { target: ctx.target, staged: false })).toBe(
                '计划：林晚 / 88',
            );
            expect(
                await vfsWithHook.readFile('/workspace/plan.md', {
                    target: ctx.target,
                    staged: false,
                    raw: true,
                }),
            ).toBe('计划：{{char}} / <%= vars.trust %>');
        });

        it('rejects assistant write_file on /lorebooks/* when content is only macro/EJS rendered output and skips undo on base-identical no-ops', async () => {
            const { bridge, store, undoStore, ctx, allTools } = setupToolEnv({
                mode: 'adjust',
                stAdminEnabled: false,
            });
            bridge.lorebooks.set('MainBook', [
                {
                    world: 'MainBook',
                    uid: 22,
                    comment: 'Illus Rule',
                    content: '<%_ if (true) { _%>\n---\n角色：{{char}} / {{user}} / <%= vars.trust %>\n<%_ } _%>',
                    keys: ['插图'],
                    keysecondary: [],
                    constant: true,
                    selective: false,
                    disable: false,
                    position: 0,
                    depth: 4,
                    order: 20,
                    role: 0,
                },
            ]);
            bridge.setVariable('trust', 88);
            bridge.setEjsEvaluator(async (text, vars) =>
                text
                    .replace(/<%_\s*if \(true\) \{\s*_%>\n?/g, '')
                    .replace(/\n?<%_\s*\}\s*_%>/g, '')
                    .replace(/<%=\s*vars\.trust\s*%>/g, String(vars.trust ?? '')),
            );
            const loreEval = new LoreReadEvaluator(bridge);
            const vfsWithHook = new VirtualFileSystem({
                bridge,
                store,
                loreReadHook: loreEval.toLoreReadHook(),
            });
            ctx.vfs = vfsWithHook;

            const writeFile = allTools.get('write_file')!;
            const lorePath = '/lorebooks/MainBook/Illus-Rule-22.md';

            // 1. Rendered-only write is rejected cleanly with EINVAL and leaves store untouched
            const renderedWrite = await executeAssistantTool(
                writeFile,
                { path: lorePath, content: '---\n角色：林晚 / 调查员 / 88' },
                ctx,
            );
            expect(renderedWrite.ok).toBe(false);
            expect((renderedWrite.data as { code?: string }).code).toBe('EINVAL');
            expect(store.get(DATA_NAMESPACES.WORLDINFO, worldInfoKey('MainBook', 22), { target: ctx.target })).toBeNull();

            // 2. Base-identical write produces no override and no spurious UndoRecord
            const baseWrite = await executeAssistantTool(
                writeFile,
                {
                    path: lorePath,
                    content: '<%_ if (true) { _%>\n---\n角色：{{char}} / {{user}} / <%= vars.trust %>\n<%_ } _%>',
                },
                ctx,
            );
            expect(baseWrite.ok).toBe(true);
            expect((baseWrite.data as { unchanged?: boolean }).unchanged).toBe(true);
            expect((baseWrite.data as { overridden?: boolean }).overridden).toBe(false);
            expect(baseWrite.undoId).toBeUndefined();
            expect(undoStore.list().length).toBe(0);
            expect(store.get(DATA_NAMESPACES.WORLDINFO, worldInfoKey('MainBook', 22), { target: ctx.target })).toBeNull();
        });
    });
});
