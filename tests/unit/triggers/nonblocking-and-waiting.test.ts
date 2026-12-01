import { describe, expect, it } from 'vitest';
import { AgentRunner } from '@/core/agents';
import type { LLMRequest, LLMResponse, LLMStreamChunk, LLMTransport } from '@/core/bridge';
import {
    createDefaultConnection,
    createDefaultMainAgent,
    createDefaultPreset,
    createDefaultSettings,
    exportPreset,
    importPreset,
    normalizePreset,
    normalizeSettings,
} from '@/core/config';
import { ConcurrencyLimiter, FetchLLMTransport } from '@/core/llm';
import { TraceLogger } from '@/core/logger';
import {
    AGENTIC_CONTROL_DECORATORS,
    AGENTIC_DECORATORS,
    DecoratorParser,
    hasNoWaitDecorator,
    isAgenticControlEntry,
} from '@/core/lore';
import { migrateFromCustomGeneration } from '@/core/migration';
import {
    BarrierCoordinator,
    buildWorldInfoTriggerRuleId,
    DecoratorCompiler,
    groupTriggersForExecution,
    PipelineOrchestrator,
} from '@/core/triggers';
import type {
    BackgroundTaskStatus,
    GenerationEventPayload,
    GenerationStage,
    RawLoreEntry,
    Settings,
    TriggerRule,
} from '@/core/types';
import legacyCustomGeneration from '../../fixtures/legacy-custom-generation.json';
import { MemoryHostBridge } from '../../mocks';

function createAbortableGate() {
    let released = false;
    let resolveGate!: () => void;
    const gatePromise = new Promise<void>((res) => {
        resolveGate = res;
    });
    return {
        release() {
            if (!released) {
                released = true;
                resolveGate();
            }
        },
        wait(signal?: AbortSignal): Promise<void> {
            if (signal?.aborted) {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                return Promise.reject(err);
            }
            if (released) {
                return Promise.resolve();
            }
            return new Promise<void>((res, rej) => {
                const onAbort = () => {
                    const err = new Error('Aborted');
                    err.name = 'AbortError';
                    rej(err);
                };
                signal?.addEventListener('abort', onAbort, { once: true });
                void gatePromise.then(() => {
                    signal?.removeEventListener('abort', onAbort);
                    res();
                });
            });
        },
    };
}

function makeLoreEntry(partial: Partial<RawLoreEntry> & { uid: number; content: string }): RawLoreEntry {
    return {
        world: partial.world ?? 'TestBook',
        uid: partial.uid,
        comment: partial.comment ?? `Entry ${partial.uid}`,
        content: partial.content,
        keys: partial.keys ?? [],
        keysecondary: partial.keysecondary ?? [],
        constant: partial.constant ?? true,
        selective: partial.selective ?? false,
        disable: partial.disable ?? false,
        position: partial.position ?? 0,
        depth: partial.depth ?? 4,
        order: partial.order ?? 10,
        role: partial.role ?? 0,
    };
}

function createDeferred<T = void>() {
    let resolve!: (val: T | PromiseLike<T>) => void;
    let reject!: (err?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeTextResponse(content: string): LLMResponse {
    return {
        content,
        toolCalls: [],
        usage: { inputTokens: 12, cachedTokens: 0, outputTokens: 6, totalTokens: 18 },
        finishReason: 'stop',
    };
}

function makeWriteOutputResponse(text: string, id = 'call_write_out'): LLMResponse {
    return {
        content: '',
        toolCalls: [
            {
                id,
                name: 'write_file',
                arguments: JSON.stringify({ path: '/output.md', content: text }),
            },
        ],
        usage: { inputTokens: 12, cachedTokens: 0, outputTokens: 6, totalTokens: 18 },
        finishReason: 'tool_calls',
    };
}

function getLastUserText(req: LLMRequest): string {
    for (let i = req.messages.length - 1; i >= 0; i -= 1) {
        if (req.messages[i].role === 'user') {
            return String(req.messages[i].content);
        }
    }
    return '';
}

describe('Per-task non-blocking options, decorators, waiting barriers, and priority (Part B)', () => {
    it('normalizes Preset.triggerBarrierOverrides and defaults capsulePersistMode to auto_hide across defaults/normalize/legacy-cg', () => {
        const preset = createDefaultPreset({
            triggerBarrierOverrides: {
                wi_TestBook_1: 'self',
                tr_custom: 'none',
            },
        });
        expect(preset.triggerBarrierOverrides).toEqual({
            wi_TestBook_1: 'self',
            tr_custom: 'none',
        });

        const normalized = normalizePreset({
            ...preset,
            triggerBarrierOverrides: {
                wi_TestBook_1: 'self',
                tr_custom: 'none',
                tr_turn: 'turn',
                invalid_entry: 'bogus',
                '   ': 'self',
            },
        });
        expect(normalized.triggerBarrierOverrides).toEqual({
            wi_TestBook_1: 'self',
            tr_custom: 'none',
            tr_turn: 'turn',
        });

        // Preserved across export/import round-trip
        const exported = exportPreset(normalized);
        const imported = importPreset(exported);
        expect(imported.presets[0].triggerBarrierOverrides).toEqual({
            wi_TestBook_1: 'self',
            tr_custom: 'none',
            tr_turn: 'turn',
        });

        // capsulePersistMode defaults to auto_hide everywhere while preserving explicit 'keep'
        expect(createDefaultSettings().capsulePersistMode).toBe('auto_hide');
        expect(normalizeSettings({}).capsulePersistMode).toBe('auto_hide');
        expect(normalizeSettings({ capsulePersistMode: 'keep' }).capsulePersistMode).toBe('keep');

        const migrated = migrateFromCustomGeneration(legacyCustomGeneration);
        expect(migrated.settings.capsulePersistMode).toBe('auto_hide');
    });

    it('parses @@nowait / @@noblock / @@non_blocking and inline nowait/barrier= across legacy and new trigger decorators without polluting tags', () => {
        expect(AGENTIC_DECORATORS).toEqual(
            expect.arrayContaining(['@@nowait', '@@noblock', '@@non_blocking']),
        );
        expect(AGENTIC_CONTROL_DECORATORS.has('@@nowait')).toBe(true);
        expect(AGENTIC_CONTROL_DECORATORS.has('@@noblock')).toBe(true);
        expect(AGENTIC_CONTROL_DECORATORS.has('@@non_blocking')).toBe(true);

        const parsedStandalone = DecoratorParser.parse('@@nowait\n@@variables_json\n更新状态。');
        expect(hasNoWaitDecorator(parsedStandalone.decorators)).toBe(true);
        expect(
            isAgenticControlEntry({
                comment: 'Test',
                content: '@@noblock\n@@variables_yaml\n更新状态。',
            }),
        ).toBe(true);

        const compiler = new DecoratorCompiler();
        const compiled = compiler.compile([
            // Default legacy @@variables_json remains blocking ('turn')
            makeLoreEntry({ uid: 1, comment: 'Legacy Default', content: '@@variables_json\n默认阻塞。' }),
            // Standalone @@nowait on @@variables_json -> 'self'
            makeLoreEntry({
                uid: 2,
                comment: 'Legacy Standalone NoWait',
                content: '@@nowait\n@@variables_json\n不阻塞变量更新。',
            }),
            // Standalone @@noblock none on @@variables_yaml -> 'none'
            makeLoreEntry({
                uid: 3,
                comment: 'Legacy NoBlock None',
                content: '@@noblock none\n@@variables_yaml\n完全无阻塞。',
            }),
            // Standalone @@non_blocking on @@variables_jsonpatch -> 'self'
            makeLoreEntry({
                uid: 4,
                comment: 'Legacy NonBlocking Patch',
                content: '@@non_blocking\n@@variables_jsonpatch\n增量补丁不阻塞。',
            }),
            // Inline bare nowait on @@variables_json -> 'self', tag must remain undefined!
            makeLoreEntry({
                uid: 5,
                comment: 'Inline Bare NoWait',
                content: '@@variables_json nowait\n行内 nowait。',
            }),
            // Inline tag + nowait=true -> 'self' with preserved tag
            makeLoreEntry({
                uid: 6,
                comment: 'Inline Tag + NoWait',
                content: '@@variables_json stats nowait=true\n带 tag 且不阻塞。',
            }),
            // Inline barrier=none on @@variables_json_before -> before_turn + 'none'
            makeLoreEntry({
                uid: 7,
                comment: 'Before Vars None',
                content: '@@variables_json_before barrier=none\n前置不阻塞。',
            }),
            // Inline nowait on @@replace_before -> before_turn + 'self'
            makeLoreEntry({
                uid: 8,
                comment: 'Before Replace NoWait',
                content: '@@replace_before nowait\n前置档案更新不阻塞。',
            }),
            // Inline barrier=self on @@evaluate_ejs_before -> before_turn + 'self'
            makeLoreEntry({
                uid: 9,
                comment: 'Before EJS Self',
                content: '@@evaluate_ejs_before barrier=self\n<% /* bg */ %>',
            }),
            // New @@trigger phase=before with @@nowait -> 'self'
            makeLoreEntry({
                uid: 10,
                comment: 'Trigger Before NoWait',
                content: '@@nowait\n@@trigger phase=before\n新装饰器前置不阻塞。',
            }),
            // Inline barrier=turn overrides standalone @@nowait
            makeLoreEntry({
                uid: 11,
                comment: 'Explicit Turn Wins',
                content: '@@nowait\n@@variables_json barrier=turn\n显式 barrier=turn 优先生效。',
            }),
        ]);

        const byUid = (uid: number) =>
            compiled.triggers.find((t) => t.sourceEntryUid === uid)!;

        expect(byUid(1).barrier).toBe('turn');
        expect(byUid(2).barrier).toBe('self');
        expect(byUid(3).barrier).toBe('none');
        expect(byUid(4).barrier).toBe('self');
        expect(byUid(5).barrier).toBe('self');
        expect(byUid(5).tag).toBeUndefined();
        expect(byUid(6).barrier).toBe('self');
        expect(byUid(6).tag).toBe('stats');
        expect(byUid(7).phase).toBe('before_turn');
        expect(byUid(7).barrier).toBe('none');
        expect(byUid(8).phase).toBe('before_turn');
        expect(byUid(8).barrier).toBe('self');
        expect(byUid(8).tag).toBeUndefined();
        expect(byUid(9).phase).toBe('before_turn');
        expect(byUid(9).barrier).toBe('self');
        expect(byUid(10).phase).toBe('before_turn');
        expect(byUid(10).barrier).toBe('self');
        expect(byUid(11).barrier).toBe('turn');
    });

    it('separates blocking (turn) from non-blocking (self/none) rules during grouping and honors preset.triggerBarrierOverrides on WI rules', () => {
        const compiler = new DecoratorCompiler();
        const rule1Id = buildWorldInfoTriggerRuleId('TestBook', 20);
        const rule2Id = buildWorldInfoTriggerRuleId('TestBook', 21);
        const rule3Id = buildWorldInfoTriggerRuleId('TestBook', 22);

        const preset = createDefaultPreset({
            triggerBarrierOverrides: {
                // Override rule2 from default 'turn' to 'self' without editing WI text!
                [rule2Id]: 'self',
            },
        });

        const compiled = compiler.compile(
            [
                // Auto-grouped legacy @@variables_json rules:
                makeLoreEntry({ uid: 20, comment: 'Vars Blocking', content: '@@variables_json\n阻塞变量A' }),
                makeLoreEntry({ uid: 21, comment: 'Vars UI Overridden', content: '@@variables_json\nUI覆写为不阻塞B' }),
                makeLoreEntry({ uid: 22, comment: 'Vars NoWait', content: '@@nowait\n@@variables_json\n装饰器不阻塞C' }),
                // Explicit @@group with mixed barriers:
                makeLoreEntry({
                    uid: 23,
                    comment: 'Explicit Group Blocking',
                    content: '@@trigger phase=after order=2 barrier=turn group=mixed\n阻塞组任务',
                }),
                makeLoreEntry({
                    uid: 24,
                    comment: 'Explicit Group NonBlocking',
                    content: '@@trigger phase=after order=2 barrier=self group=mixed\n不阻塞组任务',
                }),
            ],
            { preset },
        );

        expect(compiled.triggers.find((t) => t.id === rule1Id)?.barrier).toBe('turn');
        expect(compiled.triggers.find((t) => t.id === rule2Id)?.barrier).toBe('self');
        expect(compiled.triggers.find((t) => t.id === rule3Id)?.barrier).toBe('self');

        const units = groupTriggersForExecution(compiled.triggers);

        // Auto-grouped variables split cleanly into: [Vars Blocking (turn)] AND [Vars UI Overridden + Vars NoWait (self)]
        const varsUnits = units.filter((u) => u.groupName === 'variables');
        expect(varsUnits).toHaveLength(2);
        const blockingVarsUnit = varsUnits.find((u) => u.barrier === 'turn');
        const nonBlockingVarsUnit = varsUnits.find((u) => u.barrier !== 'turn');
        expect(blockingVarsUnit?.triggers.map((t) => t.label)).toEqual(['Vars Blocking']);
        expect(nonBlockingVarsUnit?.barrier).toBe('self');
        expect(nonBlockingVarsUnit?.triggers.map((t) => t.label)).toEqual([
            'Vars UI Overridden',
            'Vars NoWait',
        ]);

        // Explicit @@group mixed also splits blocking from non-blocking
        const mixedUnits = units.filter((u) => u.groupName === 'mixed');
        expect(mixedUnits).toHaveLength(2);
        expect(mixedUnits.find((u) => u.barrier === 'turn')?.triggers.map((t) => t.label)).toEqual([
            'Explicit Group Blocking',
        ]);
        expect(mixedUnits.find((u) => u.barrier === 'self')?.triggers.map((t) => t.label)).toEqual([
            'Explicit Group NonBlocking',
        ]);
    });

    it('emits live waiting_barrier updates as tasks settle and supports one-shot bypassTurnBarriers without aborting background tasks', async () => {
        const coordinator = new BarrierCoordinator();
        const gateA = createAbortableGate();
        const gateB = createAbortableGate();

        const taskA = coordinator.dispatch(
            {
                target: { messageId: 1, swipeId: 0 },
                phase: 'after_turn',
                barrier: 'turn',
                agentProfileId: 'vars_agent',
                label: '状态变量更新',
                currentStep: '正在更新状态',
            },
            async (ctx) => {
                await gateA.wait(ctx.signal);
                return 'A done';
            },
        );
        const taskB = coordinator.dispatch(
            {
                target: { messageId: 1, swipeId: 0 },
                phase: 'after_turn',
                barrier: 'turn',
                agentProfileId: 'lore_agent',
                label: '剧情总结归档',
            },
            async (ctx) => {
                await gateB.wait(ctx.signal);
                return 'B done';
            },
        );
        // Non-blocking task should never appear in listBlockingTurnTasks
        const taskNonBlock = coordinator.dispatch(
            {
                target: { messageId: 1, swipeId: 0 },
                phase: 'after_turn',
                barrier: 'self',
                agentProfileId: 'img_agent',
                label: '后台生图',
            },
            async (ctx) => {
                await gateB.wait(ctx.signal);
                return 'img done';
            },
        );

        expect(coordinator.listBlockingTurnTasks().map((t) => t.label)).toEqual([
            '状态变量更新',
            '剧情总结归档',
        ]);

        const waitingSnapshots: string[][] = [];
        const waitPromise = coordinator.awaitTurnBarriers({
            onWaiting: (tasks) => {
                waitingSnapshots.push(tasks.map((t) => t.label));
            },
        });

        await Promise.resolve();
        expect(waitingSnapshots[0]).toEqual(['状态变量更新', '剧情总结归档']);

        // Complete Task A -> waiting snapshot shrinks live to ONLY Task B
        gateA.release();
        await taskA.promise;
        await new Promise((r) => setTimeout(r, 10));
        expect(waitingSnapshots[waitingSnapshots.length - 1]).toEqual(['剧情总结归档']);

        // One-shot bypass -> resolves waitPromise immediately WITHOUT aborting Task B!
        expect(coordinator.bypassActiveTurnWaiters()).toBe(true);
        await waitPromise;
        expect(waitingSnapshots[waitingSnapshots.length - 1]).toEqual([]);
        expect(taskB.getStatus().state).toBe('running');
        expect(taskB.controller.signal.aborted).toBe(false);

        // Task B & non-blocking task still complete normally later!
        gateB.release();
        await expect(taskB.promise).resolves.toBe('B done');
        await expect(taskNonBlock.promise).resolves.toBe('img done');
    });

    it('emits waiting_barrier in PipelineOrchestrator, supports bypassTurnBarriers(), runs non-blocking before_turn asynchronously, and tracks fine-grained stage_changed + rounds', async () => {
        const turn1AfterGate = createAbortableGate();
        const turn1AfterStarted = createDeferred<void>();
        const nonBlockBeforeGate = createAbortableGate();
        const nonBlockBeforeStarted = createDeferred<void>();
        let nonBlockBeforeFinished = false;
        let turn2MainEntered = false;

        const transport: LLMTransport = {
            async complete(req: LLMRequest): Promise<LLMResponse> {
                const prompt = getLastUserText(req);
                if (prompt.includes('SLOW_AFTER_VARS')) {
                    turn1AfterStarted.resolve();
                    await turn1AfterGate.wait(req.signal);
                    return makeTextResponse('vars updated');
                }
                if (prompt.includes('NONBLOCK_BEFORE_PROMPT')) {
                    nonBlockBeforeStarted.resolve();
                    await nonBlockBeforeGate.wait(req.signal);
                    nonBlockBeforeFinished = true;
                    return makeTextResponse('bg before done');
                }
                if (prompt.includes('BLOCKING_BEFORE_PROMPT')) {
                    return makeTextResponse('Pre-turn tactical brief');
                }
                if (prompt.includes('TURN_2_USER')) {
                    turn2MainEntered = true;
                    // Non-blocking before_turn MUST NOT have finished before Turn 2 main starts!
                    expect(nonBlockBeforeFinished).toBe(false);
                    const toolMsgs = req.messages.filter((m) => m.role === 'tool');
                    if (toolMsgs.length === 0) {
                        return {
                            content: '',
                            reasoningContent: '先查变量再回复',
                            toolCalls: [
                                {
                                    id: 'call_read_v',
                                    name: 'read_variables',
                                    arguments: '{}',
                                },
                            ],
                            usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
                            finishReason: 'tool_calls',
                        };
                    }
                    if (toolMsgs.length === 1) {
                        return makeWriteOutputResponse('第二回合正文回复。', 'call_w2');
                    }
                    return makeTextResponse('turn2 finish');
                }
                // Turn 1 main_turn
                if (req.messages.some((m) => m.role === 'tool')) {
                    return makeTextResponse('turn1 finish');
                }
                return makeWriteOutputResponse('第一回合正文回复。', 'call_w1');
            },
            async *stream(req: LLMRequest): AsyncIterable<LLMStreamChunk> {
                const prompt = getLastUserText(req);
                const isTriggerPrompt =
                    prompt.includes('SLOW_AFTER_VARS')
                    || prompt.includes('NONBLOCK_BEFORE_PROMPT')
                    || prompt.includes('BLOCKING_BEFORE_PROMPT');
                if (!isTriggerPrompt && prompt.includes('TURN_2_USER')) {
                    turn2MainEntered = true;
                    expect(nonBlockBeforeFinished).toBe(false);
                    const turn2Idx = req.messages.findIndex(
                        (m) => m.role === 'user' && String(m.content).includes('TURN_2_USER'),
                    );
                    const toolMsgs = req.messages
                        .slice(Math.max(0, turn2Idx + 1))
                        .filter((m) => m.role === 'tool');
                    if (toolMsgs.length === 0) {
                        yield { type: 'reasoning_delta', reasoningDelta: '先思考一下...' };
                        yield {
                            type: 'tool_call_delta',
                            toolCallIndex: 0,
                            toolCallId: 'call_read_v',
                            toolName: 'read_variables',
                            argumentsDelta: '{}',
                        };
                        yield {
                            type: 'usage',
                            usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
                        };
                        yield { type: 'done', finishReason: 'tool_calls' };
                        return;
                    }
                    if (toolMsgs.length === 1) {
                        yield {
                            type: 'tool_call_delta',
                            toolCallIndex: 0,
                            toolCallId: 'call_w2',
                            toolName: 'write_file',
                            argumentsDelta: '{"path":"/output.md","content":"第二回合流式正文。"}',
                        };
                        yield {
                            type: 'usage',
                            usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
                        };
                        yield { type: 'done', finishReason: 'tool_calls' };
                        return;
                    }
                    yield { type: 'text_delta', textDelta: 'done' };
                    yield {
                        type: 'usage',
                        usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 2, totalTokens: 12 },
                    };
                    yield { type: 'done', finishReason: 'stop' };
                    return;
                }
                const resp = await this.complete(req);
                if (resp.content) {
                    yield { type: 'text_delta', textDelta: resp.content };
                }
                for (let i = 0; i < resp.toolCalls.length; i += 1) {
                    const tc = resp.toolCalls[i];
                    yield {
                        type: 'tool_call_delta',
                        toolCallIndex: i,
                        toolCallId: tc.id,
                        toolName: tc.name,
                        argumentsDelta: tc.arguments,
                    };
                }
                yield { type: 'usage', usage: resp.usage };
                yield { type: 'done', finishReason: resp.finishReason ?? 'stop' };
            },
        };

        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'turn1', swipeId: 0 },
                { id: 1, name: 'Assistant', isUser: false, mes: '', swipeId: 0 },
                { id: 2, name: 'User', isUser: true, mes: 'TURN_2_USER', swipeId: 0 },
                { id: 3, name: 'Assistant', isUser: false, mes: '', swipeId: 0 },
            ],
        });
        const conn = createDefaultConnection({ id: 'conn_stage', model: 'm-stage', stream: true });
        const mainAgent = createDefaultMainAgent({ id: 'main', connectionId: 'conn_stage' });
        const auxAgent = createDefaultMainAgent({
            id: 'aux',
            name: 'Aux',
            connectionId: 'conn_stage',
            sessionMode: 'ephemeral',
        });

        const triggers: TriggerRule[] = [
            {
                id: 'tr_after_slow',
                label: '状态结算任务',
                source: 'preset',
                phase: 'after_turn',
                order: 1,
                barrier: 'turn',
                agentProfileId: 'aux',
                kind: 'agent',
                condition: { type: 'interval', interval: 1 },
                instructionTemplate: 'SLOW_AFTER_VARS',
                enabled: true,
            },
            {
                id: 'tr_before_blocking',
                label: '前置战况推演',
                source: 'preset',
                phase: 'before_turn',
                order: 1,
                barrier: 'turn',
                agentProfileId: 'aux',
                kind: 'agent',
                condition: { type: 'keyword', keys: ['TURN_2_USER'] },
                instructionTemplate: 'BLOCKING_BEFORE_PROMPT',
                enabled: true,
            },
            {
                id: 'tr_before_nonblocking',
                label: '后台氛围预热',
                source: 'preset',
                phase: 'before_turn',
                order: 1,
                barrier: 'turn', // Overridden below via preset.triggerBarrierOverrides to 'self'!
                agentProfileId: 'aux',
                kind: 'agent',
                condition: { type: 'keyword', keys: ['TURN_2_USER'] },
                instructionTemplate: 'NONBLOCK_BEFORE_PROMPT',
                enabled: true,
            },
        ];

        const preset = createDefaultPreset({
            id: 'p_stage',
            mainAgentId: 'main',
            agents: { main: mainAgent, aux: auxAgent },
            triggers,
            triggerBarrierOverrides: {
                tr_before_nonblocking: 'self',
            },
        });
        const settings: Settings = createDefaultSettings({
            runMode: 'takeover',
            connections: { [conn.id]: conn },
            currentConnectionId: conn.id,
            presets: { [preset.id]: preset },
            currentPresetId: preset.id,
        });

        const traceLogger = new TraceLogger();
        const events: GenerationEventPayload[] = [];
        traceLogger.subscribe((ev) => events.push(ev));

        const orchestrator = new PipelineOrchestrator({
            bridge,
            transport,
            settings: () => settings,
            traceLogger,
        });

        // Turn 1: finishes main_turn and dispatches slow blocking after_turn task
        const t1 = await orchestrator.runTurn({
            action: 'normal',
            target: { messageId: 1, swipeId: 0 },
            userInput: 'turn1',
            turnNumber: 1,
        });
        await turn1AfterStarted.promise;
        expect(t1.afterTurnTasks).toHaveLength(1);
        expect(t1.afterTurnTasks[0].getStatus().state).toBe('running');

        // Turn 2: enters waiting_barrier waiting on Turn 1's '状态结算任务'
        const waitingHistory: BackgroundTaskStatus[][] = [];
        const stagesSeen: Array<{ stage: GenerationStage; stageDetail?: string; round?: number }> =
            [];

        const t2Promise = orchestrator.runTurn({
            action: 'normal',
            target: { messageId: 3, swipeId: 0 },
            userInput: 'TURN_2_USER',
            turnNumber: 2,
            onWaitingBarriers: (tasks) => waitingHistory.push(tasks),
            onStageChanged: (info) =>
                stagesSeen.push({
                    stage: info.stage,
                    stageDetail: info.stageDetail,
                    round: info.round,
                }),
        });

        // Wait briefly for Turn 2 to park on awaitTurnBarriers
        await new Promise((r) => setTimeout(r, 15));
        expect(waitingHistory.length).toBeGreaterThanOrEqual(1);
        expect(waitingHistory[0].map((t) => t.label)).toEqual(['状态结算任务']);
        expect(turn2MainEntered).toBe(false);

        // One-shot bypass releases Turn 2 immediately WITHOUT aborting Turn 1's after_turn task!
        expect(orchestrator.bypassTurnBarriers()).toBe(true);

        const t2 = await t2Promise;
        expect(t2.content).toBe('第二回合流式正文。');
        expect(t2.beforeTurnBrief).toBe('Pre-turn tactical brief');
        // Non-blocking before_turn was dispatched asynchronously and did NOT block Turn 2!
        expect(t2.beforeTurnTasks).toHaveLength(1);
        expect(nonBlockBeforeFinished).toBe(false);
        // Turn 1's blocking task is STILL running (was never cancelled by bypass!)
        expect(t1.afterTurnTasks[0].getStatus().state).toBe('running');
        expect(t1.afterTurnTasks[0].controller.signal.aborted).toBe(false);

        // Verify waiting_barrier cleared cleanly
        expect(waitingHistory[waitingHistory.length - 1]).toEqual([]);
        const waitingBarrierEvents = events.filter((e) => e.kind === 'waiting_barrier');
        expect(waitingBarrierEvents[0]?.waitingTasks?.map((t) => t.label)).toEqual([
            '状态结算任务',
        ]);
        expect(waitingBarrierEvents[waitingBarrierEvents.length - 1]?.waitingTasks).toEqual([]);

        // Verify fine-grained stage_changed progression across Turn 2!
        const stageSequence = stagesSeen.map((s) => s.stage);
        expect(stageSequence).toContain('waiting_barrier');
        expect(stageSequence).toContain('before_turn');
        expect(stageSequence).toContain('waiting_response');
        expect(stageSequence).toContain('thinking');
        expect(stageSequence).toContain('preparing_tools');
        expect(stageSequence).toContain('executing_tools');
        expect(stageSequence).toContain('waiting_tool_response');
        expect(stageSequence).toContain('streaming');

        expect(stagesSeen.find((s) => s.stage === 'before_turn')?.stageDetail).toBe('前置战况推演');
        expect(stagesSeen.find((s) => s.stage === 'waiting_response')?.round).toBe(1);
        expect(stagesSeen.find((s) => s.stage === 'executing_tools')?.stageDetail).toBe(
            'read_variables',
        );
        expect(stagesSeen.find((s) => s.stage === 'waiting_tool_response')?.round).toBe(2);

        // Now let all background tasks finish cleanly
        turn1AfterGate.release();
        await nonBlockBeforeStarted.promise;
        nonBlockBeforeGate.release();
        await orchestrator.barrierCoordinator.awaitAllSettled();
        expect(nonBlockBeforeFinished).toBe(true);
        expect(t1.afterTurnTasks[0].getStatus().state).toBe('completed');
    });

    it('prioritizes high-priority requests in ConcurrencyLimiter and FetchLLMTransport so main_turn is never starved by queued background triggers', async () => {
        // 1. Direct ConcurrencyLimiter priority order test
        const limiter = new ConcurrencyLimiter(1);
        const order: string[] = [];
        const releaseFirst = await limiter.acquire();

        const pNormal1 = limiter.run(() => {
            order.push('normal_1');
        }, { priority: 'normal' });
        const pNormal2 = limiter.run(() => {
            order.push('normal_2');
        }, { priority: 'normal' });
        const pHigh1 = limiter.run(() => {
            order.push('high_1');
        }, { priority: 'high' });
        const pHigh2 = limiter.run(() => {
            order.push('high_2');
        }, { priority: 'high' });

        releaseFirst();
        await Promise.all([pNormal1, pNormal2, pHigh1, pHigh2]);
        expect(order).toEqual(['high_1', 'high_2', 'normal_1', 'normal_2']);

        // 2. End-to-end FetchLLMTransport + AgentRunner (maxConcurrency: 1):
        //    slot is occupied by bg_0; bg_1 queues as 'normal', then main_turn queues as 'high' -> main_turn runs BEFORE bg_1!
        const fetchOrder: string[] = [];
        const firstSlotGate = createAbortableGate();
        const firstSlotStarted = createDeferred<void>();

        const conn = createDefaultConnection({
            id: 'conn_prio',
            model: 'm-prio',
            providerFormat: 'openai',
            baseUrl: 'https://example.invalid/v1',
            apiKey: 'k',
            maxConcurrency: 1,
            stream: false,
        });

        const transport = new FetchLLMTransport({
            connections: { [conn.id]: conn },
            retry: false,
            fetchImpl: async (_url, init) => {
                const body = JSON.parse(String(init?.body ?? '{}')) as {
                    messages?: Array<{ role: string; content: string }>;
                };
                const lastText = String(body.messages?.[body.messages.length - 1]?.content ?? '');
                if (lastText.includes('BG_OCCUPY_0')) {
                    fetchOrder.push('BG_OCCUPY_0');
                    firstSlotStarted.resolve();
                    await firstSlotGate.wait(init?.signal ?? undefined);
                } else if (lastText.includes('BG_QUEUED_1')) {
                    fetchOrder.push('BG_QUEUED_1');
                } else if (lastText.includes('MAIN_PRIORITY_TURN')) {
                    fetchOrder.push('MAIN_PRIORITY_TURN');
                }
                return new Response(
                    JSON.stringify({
                        id: 'chatcmpl-1',
                        choices: [
                            {
                                index: 0,
                                finish_reason: 'stop',
                                message: { role: 'assistant', content: 'ok' },
                            },
                        ],
                        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            },
        });

        const bridge = new MemoryHostBridge();
        const mainAgent = createDefaultMainAgent({ id: 'main', connectionId: conn.id });
        const preset = createDefaultPreset({
            id: 'p_prio',
            mainAgentId: 'main',
            agents: { main: mainAgent },
        });
        const settings = createDefaultSettings({
            connections: { [conn.id]: conn },
            currentConnectionId: conn.id,
            presets: { [preset.id]: preset },
            currentPresetId: preset.id,
        });

        const runner = new AgentRunner({
            bridge,
            transport,
            settings: () => settings,
        });

        // Occupy slot 1 with an active after_turn request
        const pBg0 = runner.run({
            agent: mainAgent,
            preset,
            target: { messageId: 1, swipeId: 0 },
            phase: 'after_turn',
            userInput: 'BG_OCCUPY_0',
            requireOutputFile: false,
            stream: false,
        });
        await firstSlotStarted.promise;

        // Queue a normal background request FIRST, then queue a main_turn request SECOND
        const pBg1 = runner.run({
            agent: mainAgent,
            preset,
            target: { messageId: 1, swipeId: 0 },
            phase: 'after_turn',
            userInput: 'BG_QUEUED_1',
            requireOutputFile: false,
            stream: false,
        });
        // Give pBg1 a tick to enter ConcurrencyLimiter normalQueue before main_turn enters highQueue
        await new Promise((r) => setTimeout(r, 15));

        const pMain = runner.run({
            agent: mainAgent,
            preset,
            target: { messageId: 2, swipeId: 0 },
            phase: 'main_turn',
            userInput: 'MAIN_PRIORITY_TURN',
            requireOutputFile: false,
            stream: false,
        });
        await new Promise((r) => setTimeout(r, 15));

        // Release slot 1 -> MAIN_PRIORITY_TURN MUST preempt BG_QUEUED_1!
        firstSlotGate.release();
        await Promise.all([pBg0, pBg1, pMain]);

        expect(fetchOrder).toEqual(['BG_OCCUPY_0', 'MAIN_PRIORITY_TURN', 'BG_QUEUED_1']);
    });

    it('emits waiting_subagent during call_agent without child sub-agent clobbering parent stage_changed stream', async () => {
        const transport: LLMTransport = {
            async complete(req: LLMRequest): Promise<LLMResponse> {
                const prompt = getLastUserText(req);
                if (prompt.includes('Lookup faction lore')) {
                    return makeTextResponse('Faction summary');
                }
                const toolMsgs = req.messages.filter((m) => m.role === 'tool');
                if (toolMsgs.length === 0) {
                    return {
                        content: '',
                        toolCalls: [
                            {
                                id: 'call_sub_stage',
                                name: 'call_agent',
                                arguments: JSON.stringify({
                                    agent: 'LoreScout',
                                    task: 'Lookup faction lore',
                                }),
                            },
                        ],
                        usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
                        finishReason: 'tool_calls',
                    };
                }
                if (toolMsgs.length === 1) {
                    return makeWriteOutputResponse('整合后的设定回复。', 'call_w_sub');
                }
                return makeTextResponse('done');
            },
            async *stream(req: LLMRequest): AsyncIterable<LLMStreamChunk> {
                const resp = await this.complete(req);
                if (resp.content) {
                    yield { type: 'text_delta', textDelta: resp.content };
                }
                for (let i = 0; i < resp.toolCalls.length; i += 1) {
                    const tc = resp.toolCalls[i];
                    yield {
                        type: 'tool_call_delta',
                        toolCallIndex: i,
                        toolCallId: tc.id,
                        toolName: tc.name,
                        argumentsDelta: tc.arguments,
                    };
                }
                yield { type: 'usage', usage: resp.usage };
                yield { type: 'done', finishReason: resp.finishReason ?? 'stop' };
            },
        };

        const loreEntries: RawLoreEntry[] = [
            makeLoreEntry({
                uid: 99,
                comment: 'LoreScout',
                content: '@@agent LoreScout\nInspect faction lore.',
            }),
        ];

        const bridge = new MemoryHostBridge({ lorebooks: { TestBook: loreEntries } });
        const conn = createDefaultConnection({ id: 'conn_ws', model: 'm-ws', stream: false });
        const mainAgent = createDefaultMainAgent({
            id: 'main',
            connectionId: conn.id,
            enabledTools: ['read_file', 'write_file', 'call_agent'],
        });
        const preset = createDefaultPreset({
            id: 'p_ws',
            mainAgentId: 'main',
            agents: { main: mainAgent },
        });
        const settings = createDefaultSettings({
            connections: { [conn.id]: conn },
            currentConnectionId: conn.id,
            presets: { [preset.id]: preset },
            currentPresetId: preset.id,
        });

        const traceLogger = new TraceLogger();
        const stageEvents: GenerationEventPayload[] = [];
        traceLogger.subscribe((ev) => {
            if (ev.kind === 'stage_changed') {
                stageEvents.push(ev);
            }
        });

        const runner = new AgentRunner({
            bridge,
            transport,
            settings: () => settings,
            traceLogger,
        });

        const res = await runner.run({
            agent: mainAgent,
            preset,
            target: { messageId: 1, swipeId: 0 },
            phase: 'main_turn',
            userInput: 'tell me about the faction',
            loreEntries,
            stream: false,
        });

        expect(res.content).toBe('整合后的设定回复。');
        // Child sub-agent (delegationDepth === 1) must NOT emit stage_changed events onto traceLogger
        expect(stageEvents.every((ev) => ev.agentProfileId === 'main')).toBe(true);
        const subStage = stageEvents.find((ev) => ev.stage === 'waiting_subagent');
        expect(subStage).toBeDefined();
        expect(subStage?.stageDetail).toBe('LoreScout');
        expect(stageEvents.some((ev) => ev.stage === 'waiting_response' && ev.round === 1)).toBe(true);
        expect(stageEvents.some((ev) => ev.stage === 'waiting_tool_response' && ev.round === 2)).toBe(true);
    });
});
