import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentRunner, FINISH_TURN_TOOL_NAME, TurnInterruptedError } from '@/core/agents';
import {
    createDefaultConnection,
    createDefaultMainAgent,
    createDefaultPreset,
    createDefaultSettings,
} from '@/core/config';
import { TrajectoryStore } from '@/core/context';
import { LLMTransportError } from '@/core/llm';
import { TraceLogger } from '@/core/logger';
import { ChatDataStore } from '@/core/store';
import { createBuiltinToolRegistry, isAbortError } from '@/core/tools';
import { PipelineOrchestrator } from '@/core/triggers';
import type { RawLoreEntry, Settings, TriggerRule } from '@/core/types';
import { VirtualFileSystem } from '@/core/vfs';
import { IframeJsSandbox } from '@/sandbox';
import { MemoryHostBridge, ScriptedLLMTransport } from '../../mocks';

function createContinueHarness(options: {
    strictToolLoop?: boolean;
    triggers?: TriggerRule[];
    lorebooks?: Record<string, RawLoreEntry[]>;
} = {}) {
    const bridge = new MemoryHostBridge({
        identity: { userName: '沈默', charName: '林晚' },
        chat: [
            { id: 0, name: '沈默', isUser: true, mes: '调查灰港码头', swipeId: 0 },
            { id: 1, name: '林晚', isUser: false, mes: '', swipeId: 0 },
        ],
        lorebooks: options.lorebooks,
    });

    const conn = createDefaultConnection({
        id: 'conn_main',
        model: 'primary-model',
        stream: false,
        strictToolLoop: options.strictToolLoop ?? true,
        roundMaxRetries: 0,
    });

    const mainAgent = createDefaultMainAgent({
        id: 'main',
        connectionId: conn.id,
        sessionMode: 'persistent',
        enabledTools: [
            'read_file',
            'write_file',
            'append_file',
            'edit_file',
            'read_variables',
            'patch_variables',
        ],
        permissions: {
            read: ['/**'],
            write: ['/output.md', '/memory/**', '/state/variables.json'],
        },
    });

    const preset = createDefaultPreset({
        id: 'preset_continue',
        mainAgentId: 'main',
        agents: { main: mainAgent },
        triggers: options.triggers ?? [],
    });

    const settings: Settings = createDefaultSettings({
        runMode: 'takeover',
        connections: { [conn.id]: conn },
        currentConnectionId: conn.id,
        presets: { [preset.id]: preset },
        currentPresetId: preset.id,
    });

    const transport = new ScriptedLLMTransport();
    const store = new ChatDataStore(bridge);
    const vfs = new VirtualFileSystem({ bridge, store });
    const trajectoryStore = new TrajectoryStore();
    const traceLogger = new TraceLogger();
    const sandbox = new IframeJsSandbox();

    const orchestrator = new PipelineOrchestrator({
        bridge,
        transport,
        settings: () => settings,
        store,
        vfs,
        trajectoryStore,
        traceLogger,
        sandbox,
    });

    return {
        bridge,
        settings,
        transport,
        store,
        vfs,
        trajectoryStore,
        traceLogger,
        sandbox,
        orchestrator,
    };
}

describe('#20 Continue prior tool-call chain preservation & #5 abort responsiveness', () => {
    it('preserves prior toolSteps, assistantRounds, cumulative usage, and updates same runId in-place across multiple Continue hops while promoting trace to top', async () => {
        const { transport, traceLogger, orchestrator, vfs } = createContinueHarness({
            strictToolLoop: true,
        });
        const target = { messageId: 1, swipeId: 0 };

        // Seed a memory file to read
        await vfs.writeFile('/memory/clue.md', '银怀表指向北码头', { target, staged: false });

        // Segment 1: Round 0 calls read_file + write_file (steps #0, #1), then Round 1 fails with non-retryable error
        transport.enqueue(
            {
                reasoningContent: '第一段思考：先读线索再写前半段',
                content: '',
                usage: { inputTokens: 100, cachedTokens: 0, outputTokens: 30 },
                toolCalls: [
                    {
                        id: 'tc_0',
                        name: 'read_file',
                        arguments: JSON.stringify({ path: '/memory/clue.md' }),
                    },
                    {
                        id: 'tc_1',
                        name: 'write_file',
                        arguments: JSON.stringify({ path: '/output.md', content: '第一段正文。' }),
                    },
                ],
            },
            () => {
                throw new LLMTransportError('Upstream drop after round 0', {
                    status: 500,
                    retryable: false,
                });
            },
        );

        let firstErr: unknown;
        try {
            await orchestrator.runTurn({
                action: 'normal',
                target,
                userInput: '调查灰港码头',
                stream: false,
            });
        } catch (err) {
            firstErr = err;
        }
        expect(firstErr).toBeInstanceOf(TurnInterruptedError);
        const interrupted1 = firstErr as TurnInterruptedError;
        const originalRunId = interrupted1.trace.runId;
        expect(interrupted1.trace.toolSteps.map((s) => s.stepIndex)).toEqual([0, 1]);
        expect(interrupted1.checkpoint.runId).toBe(originalRunId);
        expect(interrupted1.checkpoint.priorToolSteps).toHaveLength(2);
        expect(interrupted1.checkpoint.priorAssistantRounds).toHaveLength(1);

        // Record an unrelated trace while paused so originalRunId is no longer at top of ring buffer
        traceLogger.recordTrace({
            runId: 'other_interleaved_run',
            target: { messageId: 0, swipeId: 0 },
            phase: 'after_turn',
            agentProfileId: 'side',
            agentName: 'Side',
            connectionId: 'conn_main',
            model: 'primary-model',
            status: 'completed',
            startedAt: Date.now(),
            endedAt: Date.now(),
            durationMs: 5,
            usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
            toolSteps: [],
        });
        expect(traceLogger.listTraces()[0].runId).toBe('other_interleaved_run');

        // Simulate idle pause between interruption and Continue (must NOT inflate active durationMs)
        const pauseStart = Date.now();
        await new Promise((r) => setTimeout(r, 120));
        const pauseElapsed = Date.now() - pauseStart;

        // Segment 2 (Continue #1): appends step #2 (append_file), then interrupts on length
        transport.enqueue(
            {
                reasoningContent: '第二段思考：续写后半段',
                content: '',
                usage: { inputTokens: 150, cachedTokens: 100, outputTokens: 25 },
                toolCalls: [
                    {
                        id: 'tc_2',
                        name: 'append_file',
                        arguments: JSON.stringify({ path: '/output.md', content: '第二段正文。' }),
                    },
                ],
            },
            {
                reasoningContent: '长度截断',
                content: 'truncated',
                finishReason: 'length',
                usage: { inputTokens: 180, cachedTokens: 120, outputTokens: 40 },
                toolCalls: [],
            },
        );

        let secondErr: unknown;
        try {
            await orchestrator.resumeTurn({ target, stream: false });
        } catch (err) {
            secondErr = err;
        }
        expect(secondErr).toBeInstanceOf(TurnInterruptedError);
        const interrupted2 = secondErr as TurnInterruptedError;
        expect(interrupted2.trace.runId).toBe(originalRunId);
        expect(interrupted2.trace.toolSteps.map((s) => s.stepIndex)).toEqual([0, 1, 2]);
        expect(interrupted2.trace.resumeSegments).toHaveLength(1);
        expect(interrupted2.trace.resumeSegments?.[0]).toMatchObject({
            beforeStepIndex: 2,
            reason: 'error',
        });
        // Resumed trace was promoted back to the newest end (index 0 in desc order)
        expect(traceLogger.listTraces()[0].runId).toBe(originalRunId);

        // Segment 3 (Continue #2): executes step #3 (read_variables) and calls finish_turn
        transport.enqueue(
            {
                reasoningContent: '第三段思考：核对变量并结束',
                content: '',
                usage: { inputTokens: 200, cachedTokens: 150, outputTokens: 20 },
                toolCalls: [
                    {
                        id: 'tc_3',
                        name: 'read_variables',
                        arguments: '{}',
                    },
                ],
            },
            {
                reasoningContent: '收尾完成',
                content: '',
                usage: { inputTokens: 220, cachedTokens: 180, outputTokens: 10 },
                toolCalls: [
                    {
                        id: 'tc_finish',
                        name: FINISH_TURN_TOOL_NAME,
                        arguments: JSON.stringify({ step_brief: '两段续写已完成。' }),
                    },
                ],
            },
        );

        const finalRes = await orchestrator.resumeTurn({ target, stream: false });
        expect(finalRes.content).toBe('第一段正文。第二段正文。');
        expect(finalRes.mainRun.runId).toBe(originalRunId);

        // Single trace in-place (NO duplicate ghost traces!) and sits at top of TraceLogger
        const mainTraces = traceLogger.listTraces({ phase: 'main_turn' });
        expect(mainTraces).toHaveLength(1);
        expect(traceLogger.listTraces()[0].runId).toBe(originalRunId);

        const finalTrace = finalRes.mainRun.trace;
        expect(finalTrace.status).toBe('completed');
        expect(finalTrace.toolSteps.map((s) => s.stepIndex)).toEqual([0, 1, 2, 3]);
        expect(finalTrace.toolSteps.map((s) => s.toolName)).toEqual([
            'read_file',
            'write_file',
            'append_file',
            'read_variables',
        ]);
        // Round indices monotonically increase without colliding across resumes
        // (Round 2 was the length-truncated round preserved in assistantRounds, so Continue #2 begins at Round 3)
        expect(finalTrace.toolSteps[0].roundIndex).toBe(0);
        expect(finalTrace.toolSteps[1].roundIndex).toBe(0);
        expect(finalTrace.toolSteps[2].roundIndex).toBe(1);
        expect(finalTrace.toolSteps[3].roundIndex).toBe(3);
        expect(
            finalTrace.assistantRounds?.some(
                (r) => r.roundIndex === 2 && r.reasoning === '长度截断',
            ),
        ).toBe(true);

        // Resume segment boundaries match the 2 Continue points
        expect(finalTrace.resumeSegments).toHaveLength(2);
        expect(finalTrace.resumeSegments?.[0]).toMatchObject({
            beforeStepIndex: 2,
            reason: 'error',
        });
        expect(finalTrace.resumeSegments?.[1]).toMatchObject({
            beforeStepIndex: 3,
            reason: 'length',
        });

        // Assistant rounds preserved across all segments + final isFinishTurn round
        expect(finalTrace.assistantRounds?.some((r) => r.reasoning === '第一段思考：先读线索再写前半段')).toBe(true);
        expect(finalTrace.assistantRounds?.some((r) => r.reasoning === '第二段思考：续写后半段')).toBe(true);
        expect(finalTrace.assistantRounds?.some((r) => r.isFinishTurn === true)).toBe(true);

        // Cumulative usage sums all rounds across all 3 segments
        expect(finalTrace.usage.inputTokens).toBe(100 + 150 + 180 + 200 + 220);
        expect(finalTrace.usage.outputTokens).toBe(30 + 25 + 40 + 20 + 10);
        // Active duration strictly excludes the idle pause window compared to wall-clock elapsed time
        const wallClockElapsed = (finalTrace.endedAt ?? Date.now()) - finalTrace.startedAt;
        expect(wallClockElapsed).toBeGreaterThanOrEqual(pauseElapsed);
        expect(finalTrace.durationMs).toBeLessThanOrEqual(wallClockElapsed - pauseElapsed + 20);
    });

    it('slices rolled-back tool steps and assistant round on rollbackLastToolRound Continue and marks rolledBackLastRound', async () => {
        const { transport, orchestrator, traceLogger } = createContinueHarness({
            strictToolLoop: true,
        });
        const target = { messageId: 1, swipeId: 0 };

        // Round 0 writes /memory/note.md (step #0); Round 1 writes bad /output.md (step #1); Round 2 fails
        transport.enqueue(
            {
                reasoningContent: 'Round 0: 记录笔记',
                content: '',
                toolCalls: [
                    {
                        id: 'tc_r0_note',
                        name: 'write_file',
                        arguments: JSON.stringify({ path: '/memory/note.md', content: '线索A' }),
                    },
                ],
            },
            {
                reasoningContent: 'Round 1: 写入有误的正文',
                content: '',
                toolCalls: [
                    {
                        id: 'tc_r1_bad',
                        name: 'write_file',
                        arguments: JSON.stringify({ path: '/output.md', content: '错误正文' }),
                    },
                ],
            },
            () => {
                throw new LLMTransportError('Model crashed after bad draft', {
                    status: 500,
                    retryable: false,
                });
            },
        );

        let err1: unknown;
        try {
            await orchestrator.runTurn({
                action: 'normal',
                target,
                userInput: '调查灰港码头',
                stream: false,
            });
        } catch (e) {
            err1 = e;
        }
        expect(err1).toBeInstanceOf(TurnInterruptedError);
        const origRunId = (err1 as TurnInterruptedError).trace.runId;
        const cp = (err1 as TurnInterruptedError).checkpoint;
        expect(cp.priorToolSteps).toHaveLength(2);
        expect(cp.previousRoundSnapshot?.toolStepsSnapshot).toHaveLength(1);
        expect(cp.previousRoundSnapshot?.assistantRoundsSnapshot).toHaveLength(1);

        // Resume WITH rollbackLastToolRound: true -> drops step #1 & Round 1's AssistantRoundLog
        transport.enqueue(
            {
                reasoningContent: '回滚后重写正确正文',
                content: '',
                toolCalls: [
                    {
                        id: 'tc_r1_good',
                        name: 'write_file',
                        arguments: JSON.stringify({ path: '/output.md', content: '修正后的正确正文' }),
                    },
                ],
            },
            {
                content: '',
                toolCalls: [
                    {
                        id: 'tc_fin',
                        name: FINISH_TURN_TOOL_NAME,
                        arguments: JSON.stringify({ step_brief: '修正完成' }),
                    },
                ],
            },
        );

        const resumed = await orchestrator.resumeTurn({
            target,
            rollbackLastToolRound: true,
            stream: false,
        });

        expect(resumed.content).toBe('修正后的正确正文');
        expect(resumed.mainRun.runId).toBe(origRunId);
        expect(traceLogger.listTraces({ phase: 'main_turn' })).toHaveLength(1);

        const trace = resumed.mainRun.trace;
        expect(trace.toolSteps.map((s) => s.toolCallId)).toEqual(['tc_r0_note', 'tc_r1_good']);
        expect(trace.toolSteps.map((s) => s.stepIndex)).toEqual([0, 1]);
        expect(trace.assistantRounds?.some((r) => r.reasoning === 'Round 0: 记录笔记')).toBe(true);
        expect(trace.assistantRounds?.some((r) => r.reasoning === 'Round 1: 写入有误的正文')).toBe(false);
        expect(trace.assistantRounds?.some((r) => r.reasoning === '回滚后重写正确正文')).toBe(true);
        expect(trace.resumeSegments).toHaveLength(1);
        expect(trace.resumeSegments?.[0]).toMatchObject({
            beforeStepIndex: 1,
            reason: 'error',
            rolledBackLastRound: true,
        });
        expect(trace.resumeSegments?.[0].rolledBackToolSummary).toContain('write_file');
    });

    it('preserves prior tool-call chain and updates same runId in-place in resumeTriggerTask', async () => {
        const afterTrigger: TriggerRule = {
            id: 'tr_after_summary',
            label: '摘要更新',
            source: 'preset',
            phase: 'after_turn',
            order: 1,
            barrier: 'self',
            agentProfileId: 'main',
            kind: 'agent',
            condition: { type: 'always' },
            instructionTemplate: '更新 /memory/summary.md',
            targetPath: '/memory/summary.md',
            enabled: true,
        };

        const { transport, orchestrator, traceLogger } = createContinueHarness({
            strictToolLoop: true,
            triggers: [afterTrigger],
        });
        const target = { messageId: 1, swipeId: 0 };

        // Initial after_turn executes 1 tool step then fails
        transport.enqueue(
            {
                reasoningContent: '触发器第1步：写摘要初稿',
                content: '',
                toolCalls: [
                    {
                        id: 'tc_tr_0',
                        name: 'write_file',
                        arguments: JSON.stringify({ path: '/memory/summary.md', content: '初稿' }),
                    },
                ],
            },
            () => {
                throw new LLMTransportError('Trigger crashed', { status: 503, retryable: false });
            },
        );

        const handles = await orchestrator.rerunAfterTurn(target, {
            triggerIds: ['tr_after_summary'],
        });
        await expect(handles[0].promise).rejects.toThrow();

        const afterTracesBefore = traceLogger.listTraces({ phase: 'after_turn' });
        expect(afterTracesBefore).toHaveLength(1);
        const origTriggerRunId = afterTracesBefore[0].runId;
        expect(afterTracesBefore[0].toolSteps).toHaveLength(1);

        // Resume trigger task: appends step #1 (append_file) and calls finish_turn
        transport.enqueue(
            {
                reasoningContent: '触发器续写：补充结论',
                content: '',
                toolCalls: [
                    {
                        id: 'tc_tr_1',
                        name: 'append_file',
                        arguments: JSON.stringify({ path: '/memory/summary.md', content: ' + 结论' }),
                    },
                ],
            },
            {
                content: '',
                toolCalls: [
                    {
                        id: 'tc_tr_fin',
                        name: FINISH_TURN_TOOL_NAME,
                        arguments: JSON.stringify({ step_brief: '摘要已完成' }),
                    },
                ],
            },
        );

        const resumedHandles = await orchestrator.resumeTriggerTask(target, 'tr_after_summary');
        const resumedRes = await resumedHandles[0].promise;
        expect(resumedRes.agentResult?.runId).toBe(origTriggerRunId);

        const afterTracesAfter = traceLogger.listTraces({ phase: 'after_turn' });
        expect(afterTracesAfter).toHaveLength(1);
        expect(afterTracesAfter[0].status).toBe('completed');
        expect(afterTracesAfter[0].toolSteps.map((s) => s.stepIndex)).toEqual([0, 1]);
        expect(afterTracesAfter[0].toolSteps.map((s) => s.toolCallId)).toEqual(['tc_tr_0', 'tc_tr_1']);
        expect(afterTracesAfter[0].resumeSegments).toHaveLength(1);
        expect(afterTracesAfter[0].resumeSegments?.[0]).toMatchObject({
            beforeStepIndex: 1,
            reason: 'error',
        });
    });

    it('honors AbortSignal immediately during compileTurnEnvironment, hanging tool execution, and non-blocking user_stop salvage (#5 synergy)', async () => {
        // 1. Abort while compileTurnEnvironment is stalled in listEnabledLorebooks()
        const { bridge, orchestrator } = createContinueHarness();
        vi.spyOn(bridge, 'listEnabledLorebooks').mockImplementation(
            () => new Promise(() => {
                // Intentionally never resolves
            }),
        );
        const ac1 = new AbortController();
        setTimeout(() => ac1.abort(), 20);
        const t0 = Date.now();
        await expect(
            orchestrator.runTurn({
                action: 'normal',
                target: { messageId: 1, swipeId: 0 },
                userInput: 'test abort',
                signal: ac1.signal,
            }),
        ).rejects.toSatisfy((err: unknown) => isAbortError(err));
        expect(Date.now() - t0).toBeLessThan(400);

        // 2. Abort while a custom tool hangs inside executeToolCall -> unblocks immediately via racePromiseWithAbort
        const {
            bridge: b2,
            settings: s2,
            transport: tr2,
            store: st2,
            vfs: vfs2,
        } = createContinueHarness({ strictToolLoop: false });
        const customRegistry = createBuiltinToolRegistry();
        customRegistry.register({
            name: 'hanging_tool',
            description: 'Never resolves',
            parameters: z.object({}),
            source: 'custom_js',
            execute: async () => await new Promise(() => {}),
        });
        s2.presets[s2.currentPresetId].agents.main.enabledTools.push('hanging_tool');
        tr2.enqueue({
            content: '',
            toolCalls: [{ id: 'tc_hang', name: 'hanging_tool', arguments: '{}' }],
        });
        const runner = new AgentRunner({
            bridge: b2,
            transport: tr2,
            settings: () => s2,
            store: st2,
            vfs: vfs2,
            toolRegistry: customRegistry,
        });
        const ac2 = new AbortController();
        setTimeout(() => ac2.abort(), 25);
        const t1 = Date.now();
        await expect(
            runner.run({
                agent: 'main',
                target: { messageId: 1, swipeId: 0 },
                phase: 'main_turn',
                userInput: 'hang tool',
                stream: false,
                signal: ac2.signal,
            }),
        ).rejects.toSatisfy((err: unknown) => isAbortError(err));
        expect(Date.now() - t1).toBeLessThan(400);

        // 3. user_stop salvage passes emitRenderEvent: false and does NOT block on hanging turn_interrupted hook
        const slowHookLore: RawLoreEntry = {
            world: 'HookWorld',
            uid: 1,
            comment: 'Slow turn_interrupted hook',
            content: [
                '@@script on=turn_interrupted order=1',
                'await new Promise((r) => setTimeout(r, 5000));',
            ].join('\n'),
            keys: [],
            keysecondary: [],
            constant: true,
            selective: false,
            disable: false,
            position: 1,
            depth: 4,
            order: 1,
            role: 0,
        };
        const {
            bridge: b3,
            settings: s3,
            store: st3,
            vfs: vfs3,
            trajectoryStore: traj3,
            traceLogger: log3,
            sandbox: sb3,
        } = createContinueHarness({
            strictToolLoop: false,
            lorebooks: { HookWorld: [slowHookLore] },
        });
        const writeSpy = vi.spyOn(vfs3, 'writeFile');
        const ac3 = new AbortController();

        // Stream a partial write_file("/output.md", ...) delta, then abort mid-stream so salvage triggers!
        const partialStreamTransport = {
            async complete() {
                throw new Error('unused');
            },
            async *stream() {
                yield {
                    type: 'tool_call_delta' as const,
                    toolCallIndex: 0,
                    toolCallId: 'tc_stream_salvage',
                    toolName: 'write_file',
                    argumentsDelta: '{"path":"/output.md","content":"半截流式正文',
                };
                ac3.abort();
                await new Promise<void>(() => {});
                yield { type: 'done' as const };
            },
        };
        const orch3 = new PipelineOrchestrator({
            bridge: b3,
            transport: partialStreamTransport,
            settings: () => s3,
            store: st3,
            vfs: vfs3,
            trajectoryStore: traj3,
            traceLogger: log3,
            sandbox: sb3,
        });

        const t2 = Date.now();
        await expect(
            orch3.runTurn({
                action: 'normal',
                target: { messageId: 1, swipeId: 0 },
                userInput: 'stop me',
                stream: true,
                signal: ac3.signal,
            }),
        ).rejects.toBeInstanceOf(TurnInterruptedError);
        // Returned immediately without waiting 5000ms for the turn_interrupted hook!
        expect(Date.now() - t2).toBeLessThan(800);

        // Salvage writeFile call on user_stop MUST pass emitRenderEvent: false
        const salvageWrites = writeSpy.mock.calls.filter((c) => c[2]?.source === 'salvage');
        expect(salvageWrites).toHaveLength(1);
        expect(salvageWrites[0][1]).toBe('半截流式正文');
        expect(salvageWrites[0][2]?.emitRenderEvent).toBe(false);
    });
});
