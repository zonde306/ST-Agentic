import { describe, expect, it } from 'vitest';
import { AgentRunner } from '@/core/agents';
import type { LLMRequest, LLMResponse, LLMStreamChunk, LLMTransport } from '@/core/bridge';
import {
    createDefaultConnection,
    createDefaultMainAgent,
    createDefaultPreset,
    createDefaultSettings,
} from '@/core/config';
import { TraceLogger } from '@/core/logger';
import { SideGenService } from '@/core/sidegen';
import { isAbortError } from '@/core/tools';
import { PipelineOrchestrator } from '@/core/triggers';
import type { RawLoreEntry, Settings, TriggerRule } from '@/core/types';
import { IframeJsSandbox } from '@/sandbox';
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
        usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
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
        usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
        finishReason: 'tool_calls',
    };
}

function createPromptRoutingTransport(
    handler: (req: LLMRequest) => Promise<LLMResponse> | LLMResponse,
): LLMTransport {
    return {
        async complete(req: LLMRequest): Promise<LLMResponse> {
            return await handler(req);
        },
        async *stream(req: LLMRequest): AsyncIterable<LLMStreamChunk> {
            const resp = await handler(req);
            if (resp.content) {
                yield { type: 'text_delta', textDelta: resp.content };
            }
            yield { type: 'usage', usage: resp.usage };
            yield { type: 'done', finishReason: resp.finishReason ?? 'stop' };
        },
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

describe('Single-task stop isolation (Part A)', () => {
    it('dispatches each unit in after_turn order batches (batchIdx > 0) with independent taskId & signal so stopping one unit does not cancel siblings or subsequent batches', async () => {
        const order1Gate = createAbortableGate();
        const order2AStarted = createDeferred<void>();
        const order2BStarted = createDeferred<void>();
        const order2AGate = createAbortableGate();
        const order2BGate = createAbortableGate();
        const order3Ran = createDeferred<void>();

        let order1Completed = false;
        let order2BCompleted = false;
        let order3Completed = false;

        const transport = createPromptRoutingTransport(async (req) => {
            const prompt = getLastUserText(req);
            if (prompt.includes('ORDER1_TASK')) {
                await order1Gate.wait(req.signal);
                order1Completed = true;
                return makeTextResponse('order1 done');
            }
            if (prompt.includes('ORDER2_UNIT_A')) {
                order2AStarted.resolve();
                await order2AGate.wait(req.signal);
                return makeTextResponse('order2A done');
            }
            if (prompt.includes('ORDER2_UNIT_B')) {
                order2BStarted.resolve();
                await order2BGate.wait(req.signal);
                order2BCompleted = true;
                return makeTextResponse('order2B done');
            }
            if (prompt.includes('ORDER3_UNIT')) {
                expect(order1Completed).toBe(true);
                expect(order2BCompleted).toBe(true);
                order3Completed = true;
                order3Ran.resolve();
                return makeTextResponse('order3 done');
            }
            // main_turn
            if (req.messages.some((m) => m.role === 'tool')) {
                return makeTextResponse('main done');
            }
            return makeWriteOutputResponse('主回复完成。');
        });

        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'hello', swipeId: 0 },
                { id: 1, name: 'Assistant', isUser: false, mes: '', swipeId: 0 },
            ],
        });
        const conn = createDefaultConnection({ id: 'conn_iso', model: 'm-iso', stream: false });
        const mainAgent = createDefaultMainAgent({ id: 'main', connectionId: 'conn_iso' });
        const workerA = createDefaultMainAgent({
            id: 'ag_a',
            name: 'Worker A',
            connectionId: 'conn_iso',
            sessionMode: 'ephemeral',
        });
        const workerB = createDefaultMainAgent({
            id: 'ag_b',
            name: 'Worker B',
            connectionId: 'conn_iso',
            sessionMode: 'ephemeral',
        });
        const workerC = createDefaultMainAgent({
            id: 'ag_c',
            name: 'Worker C',
            connectionId: 'conn_iso',
            sessionMode: 'ephemeral',
        });

        const triggers: TriggerRule[] = [
            {
                id: 'tr_o1',
                label: 'Order1 Vars',
                source: 'preset',
                phase: 'after_turn',
                order: 1,
                barrier: 'turn',
                agentProfileId: 'ag_a',
                kind: 'agent',
                condition: { type: 'always' },
                instructionTemplate: 'ORDER1_TASK',
                enabled: true,
            },
            {
                id: 'tr_o2_a',
                label: 'Order2 Draw A',
                source: 'preset',
                phase: 'after_turn',
                order: 2,
                barrier: 'self',
                agentProfileId: 'ag_a',
                kind: 'agent',
                condition: { type: 'always' },
                instructionTemplate: 'ORDER2_UNIT_A',
                enabled: true,
            },
            {
                id: 'tr_o2_b',
                label: 'Order2 Summary B',
                source: 'preset',
                phase: 'after_turn',
                order: 2,
                barrier: 'self',
                agentProfileId: 'ag_b',
                kind: 'agent',
                condition: { type: 'always' },
                instructionTemplate: 'ORDER2_UNIT_B',
                enabled: true,
            },
            {
                id: 'tr_o3',
                label: 'Order3 Archive',
                source: 'preset',
                phase: 'after_turn',
                order: 3,
                barrier: 'none',
                agentProfileId: 'ag_c',
                kind: 'agent',
                condition: { type: 'always' },
                instructionTemplate: 'ORDER3_UNIT',
                enabled: true,
            },
        ];

        const preset = createDefaultPreset({
            id: 'p_iso',
            mainAgentId: 'main',
            agents: { main: mainAgent, ag_a: workerA, ag_b: workerB, ag_c: workerC },
            triggers,
        });
        const settings: Settings = createDefaultSettings({
            runMode: 'takeover',
            connections: { [conn.id]: conn },
            currentConnectionId: conn.id,
            presets: { [preset.id]: preset },
            currentPresetId: preset.id,
        });

        const traceLogger = new TraceLogger();
        const orchestrator = new PipelineOrchestrator({
            bridge,
            transport,
            settings: () => settings,
            traceLogger,
        });

        const turnResult = await orchestrator.runTurn({
            action: 'normal',
            target: { messageId: 1, swipeId: 0 },
            userInput: 'start turn',
        });

        // Every unit across all 3 order batches gets its own distinct taskId and AbortController!
        expect(turnResult.afterTurnTasks).toHaveLength(4);
        const taskIds = turnResult.afterTurnTasks.map((h) => h.taskId);
        expect(new Set(taskIds).size).toBe(4);
        const [handleO1, handleO2A, handleO2B, handleO3] = turnResult.afterTurnTasks;

        // Release Order 1 -> Order 2A & 2B both start independently
        order1Gate.release();
        await Promise.all([order2AStarted.promise, order2BStarted.promise]);

        const runningTraces = traceLogger.listTraces().filter((t) => t.status === 'running');
        const traceA = runningTraces.find((t) => t.triggerId === 'tr_o2_a');
        const traceB = runningTraces.find((t) => t.triggerId === 'tr_o2_b');
        expect(traceA).toBeDefined();
        expect(traceB).toBeDefined();
        expect(traceA!.taskId).toBe(handleO2A.taskId);
        expect(traceB!.taskId).toBe(handleO2B.taskId);
        expect(traceA!.taskId).not.toBe(traceB!.taskId);

        // Stop ONLY Unit A (simulating clicking Stop on Unit A in LogsView)
        expect(orchestrator.abortRun(traceA!.runId, 'Stopped from logs')).toBe(true);
        expect(orchestrator.cancelBackgroundTask(handleO2A.taskId, 'Stopped from logs')).toBe(true);

        await expect(handleO2A.promise).rejects.toSatisfy((err: unknown) => isAbortError(err));
        expect(handleO2A.getStatus().state).toBe('aborted');
        expect(traceLogger.getTrace(traceA!.runId)?.status).toBe('aborted');

        // Sibling Unit B MUST still be running untouched!
        expect(handleO2B.getStatus().state).toBe('running');
        expect(handleO2B.controller.signal.aborted).toBe(false);
        expect(traceLogger.getTrace(traceB!.runId)?.status).toBe('running');

        // Release Unit B -> Unit B completes, then Order 3 runs and completes!
        order2BGate.release();
        await expect(handleO2B.promise).resolves.toMatchObject({ output: 'order2B done' });
        await order3Ran.promise;
        await expect(handleO3.promise).resolves.toMatchObject({ output: 'order3 done' });

        expect(handleO1.getStatus().state).toBe('completed');
        expect(handleO2B.getStatus().state).toBe('completed');
        expect(handleO3.getStatus().state).toBe('completed');
        expect(order3Completed).toBe(true);
    });

    it('isolates single-child abort in before_turn (executeOrderedSyncUnits) so sibling triggers and main_turn still complete', async () => {
        const beforeAStarted = createDeferred<void>();
        const beforeBStarted = createDeferred<void>();
        const beforeAGate = createAbortableGate();
        const beforeBGate = createAbortableGate();

        const transport = createPromptRoutingTransport(async (req) => {
            const prompt = getLastUserText(req);
            if (prompt.includes('BEFORE_A')) {
                beforeAStarted.resolve();
                await beforeAGate.wait(req.signal);
                return makeTextResponse('Brief A');
            }
            if (prompt.includes('BEFORE_B')) {
                beforeBStarted.resolve();
                await beforeBGate.wait(req.signal);
                return makeTextResponse('Brief B survived');
            }
            if (req.messages.some((m) => m.role === 'tool')) {
                return makeTextResponse('main finished');
            }
            return makeWriteOutputResponse('主生成成功继续。');
        });

        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'hi', swipeId: 0 },
                { id: 1, name: 'Assistant', isUser: false, mes: '', swipeId: 0 },
            ],
        });
        const conn = createDefaultConnection({ id: 'conn_b', model: 'm-b', stream: false });
        const mainAgent = createDefaultMainAgent({ id: 'main', connectionId: 'conn_b' });
        const preA = createDefaultMainAgent({
            id: 'pre_a',
            name: 'Pre A',
            connectionId: 'conn_b',
            sessionMode: 'ephemeral',
        });
        const preB = createDefaultMainAgent({
            id: 'pre_b',
            name: 'Pre B',
            connectionId: 'conn_b',
            sessionMode: 'ephemeral',
        });

        const preset = createDefaultPreset({
            id: 'p_before_iso',
            mainAgentId: 'main',
            agents: { main: mainAgent, pre_a: preA, pre_b: preB },
            triggers: [
                {
                    id: 'tr_pre_a',
                    label: 'Pre Task A',
                    source: 'preset',
                    phase: 'before_turn',
                    order: 1,
                    barrier: 'turn',
                    agentProfileId: 'pre_a',
                    kind: 'agent',
                    condition: { type: 'always' },
                    instructionTemplate: 'BEFORE_A',
                    enabled: true,
                },
                {
                    id: 'tr_pre_b',
                    label: 'Pre Task B',
                    source: 'preset',
                    phase: 'before_turn',
                    order: 1,
                    barrier: 'turn',
                    agentProfileId: 'pre_b',
                    kind: 'agent',
                    condition: { type: 'always' },
                    instructionTemplate: 'BEFORE_B',
                    enabled: true,
                },
            ],
        });
        const settings = createDefaultSettings({
            runMode: 'takeover',
            connections: { [conn.id]: conn },
            currentConnectionId: conn.id,
            presets: { [preset.id]: preset },
            currentPresetId: preset.id,
        });

        const traceLogger = new TraceLogger();
        const orchestrator = new PipelineOrchestrator({
            bridge,
            transport,
            settings: () => settings,
            traceLogger,
        });

        const turnPromise = orchestrator.runTurn({
            action: 'normal',
            target: { messageId: 1, swipeId: 0 },
            userInput: 'go',
        });

        await Promise.all([beforeAStarted.promise, beforeBStarted.promise]);

        const traceA = traceLogger
            .listTraces()
            .find((t) => t.triggerId === 'tr_pre_a' && t.status === 'running');
        const traceB = traceLogger
            .listTraces()
            .find((t) => t.triggerId === 'tr_pre_b' && t.status === 'running');
        expect(traceA).toBeDefined();
        expect(traceB).toBeDefined();

        // Stop ONLY Pre Task A while parent turnSignal is NOT aborted
        expect(orchestrator.abortRun(traceA!.runId, 'Stopped pre A')).toBe(true);
        // Release Pre Task B
        beforeBGate.release();

        const turnRes = await turnPromise;
        expect(turnRes.content).toBe('主生成成功继续。');
        expect(turnRes.beforeTurnBrief).toBe('Brief B survived');
        expect(traceLogger.getTrace(traceA!.runId)?.status).toBe('aborted');
        expect(traceLogger.getTrace(traceB!.runId)?.status).toBe('completed');
    });

    it('isolates individual child sub-agent abort in AgentRunner.executeChildSubAgent without killing parent turn, while still rethrowing on parent abort', async () => {
        const subStarted = createDeferred<void>();
        const subGate = createAbortableGate();
        let sawAbortedToolResult = false;

        const transport = createPromptRoutingTransport(async (req) => {
            const prompt = getLastUserText(req);
            if (prompt.includes('Analyze guild archives')) {
                subStarted.resolve();
                await subGate.wait(req.signal);
                return makeTextResponse('subagent result');
            }
            const toolMsgs = req.messages.filter((m) => m.role === 'tool');
            if (toolMsgs.length === 0) {
                return {
                    content: '',
                    toolCalls: [
                        {
                            id: 'call_sub_1',
                            name: 'call_agent',
                            arguments: JSON.stringify({
                                agent: 'Researcher',
                                task: 'Analyze guild archives',
                            }),
                        },
                    ],
                    usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
                    finishReason: 'tool_calls',
                };
            }
            if (toolMsgs.length === 1) {
                const parsed = JSON.parse(String(toolMsgs[0].content)) as Record<string, unknown>;
                expect(parsed.ok).toBe(false);
                expect(parsed.aborted).toBe(true);
                expect(parsed.agent).toBe('Researcher');
                sawAbortedToolResult = true;
                return makeWriteOutputResponse('子任务已手动停止，主回复已优雅继续。');
            }
            return makeTextResponse('done');
        });

        const loreEntries: RawLoreEntry[] = [
            {
                world: 'SubBook',
                uid: 1,
                comment: 'Researcher',
                content: '@@agent Researcher\nYou inspect archives.',
                keys: [],
                keysecondary: [],
                constant: true,
                selective: false,
                disable: false,
                position: 0,
                depth: 4,
                order: 1,
                role: 0,
            },
        ];

        const bridge = new MemoryHostBridge({ lorebooks: { SubBook: loreEntries } });
        const conn = createDefaultConnection({ id: 'conn_sub', model: 'm-sub', stream: false });
        const mainAgent = createDefaultMainAgent({
            id: 'main',
            connectionId: 'conn_sub',
            enabledTools: ['read_file', 'write_file', 'call_agent'],
        });
        const preset = createDefaultPreset({
            id: 'p_sub',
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
        const runner = new AgentRunner({
            bridge,
            transport,
            settings: () => settings,
            traceLogger,
        });

        // Case 1: Stop ONLY child sub-agent runId while parent signal stays active
        const runPromise = runner.run({
            agent: mainAgent,
            preset,
            target: { messageId: 1, swipeId: 0 },
            phase: 'main_turn',
            userInput: 'check guild archives',
            loreEntries,
            stream: false,
        });

        await subStarted.promise;
        const childTrace = traceLogger
            .listTraces()
            .find((t) => t.agentProfileId === 'subagent_researcher' && t.status === 'running');
        expect(childTrace).toBeDefined();

        expect(runner.abortRun(childTrace!.runId, 'User stopped subagent')).toBe(true);

        const parentResult = await runPromise;
        expect(sawAbortedToolResult).toBe(true);
        expect(parentResult.content).toBe('子任务已手动停止，主回复已优雅继续。');
        expect(traceLogger.getTrace(childTrace!.runId)?.status).toBe('aborted');

        // Case 2: Aborting parent turn signal MUST still abort the parent turn
        const sub2Started = createDeferred<void>();
        const sub2Gate = createAbortableGate();
        const parentAbortTransport = createPromptRoutingTransport(async (req) => {
            const prompt = getLastUserText(req);
            if (prompt.includes('Deep dive')) {
                sub2Started.resolve();
                await sub2Gate.wait(req.signal);
                return makeTextResponse('never');
            }
            return {
                content: '',
                toolCalls: [
                    {
                        id: 'call_sub_2',
                        name: 'call_agent',
                        arguments: JSON.stringify({ agent: 'Researcher', task: 'Deep dive' }),
                    },
                ],
                usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
                finishReason: 'tool_calls',
            };
        });
        const runner2 = new AgentRunner({
            bridge,
            transport: parentAbortTransport,
            settings: () => settings,
            traceLogger: new TraceLogger(),
        });
        const parentAc = new AbortController();
        const parentRun2 = runner2.run({
            agent: mainAgent,
            preset,
            target: { messageId: 2, swipeId: 0 },
            phase: 'main_turn',
            userInput: 'deep dive',
            loreEntries,
            stream: false,
            signal: parentAc.signal,
        });
        await sub2Started.promise;
        parentAc.abort();
        await expect(parentRun2).rejects.toSatisfy((err: unknown) => isAbortError(err));
    });

    it('isolates child abort in createToolAgentApi (ctx.agent.run) when child runId is stopped individually', async () => {
        const childStarted = createDeferred<void>();
        const childGate = createAbortableGate();
        const transport = createPromptRoutingTransport(async (req) => {
            const prompt = getLastUserText(req);
            if (prompt.includes('SCRIPT_CHILD_PROMPT')) {
                childStarted.resolve();
                await childGate.wait(req.signal);
                return makeTextResponse('child done');
            }
            if (req.messages.some((m) => m.role === 'tool')) {
                return makeTextResponse('main done');
            }
            return makeWriteOutputResponse('主回合完成。');
        });

        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'run script', swipeId: 0 },
                { id: 1, name: 'Assistant', isUser: false, mes: '', swipeId: 0 },
            ],
        });
        const conn = createDefaultConnection({ id: 'conn_sc', model: 'm-sc', stream: false });
        const mainAgent = createDefaultMainAgent({ id: 'main', connectionId: 'conn_sc' });
        const helperAgent = createDefaultMainAgent({
            id: 'helper',
            name: 'Helper',
            connectionId: 'conn_sc',
            sessionMode: 'ephemeral',
        });

        const preset = createDefaultPreset({
            id: 'p_sc',
            mainAgentId: 'main',
            agents: { main: mainAgent, helper: helperAgent },
            triggers: [
                {
                    id: 'tr_script_agent',
                    label: 'Script Calling Agent',
                    source: 'preset',
                    phase: 'before_turn',
                    order: 1,
                    barrier: 'turn',
                    agentProfileId: 'script',
                    kind: 'script',
                    condition: { type: 'always' },
                    instructionTemplate: '',
                    scriptCode: `
                        const res = await ctx.agent.run({ agentId: 'helper', prompt: 'SCRIPT_CHILD_PROMPT' });
                        return JSON.stringify({ ok: res.ok, hasError: Boolean(res.error) });
                    `,
                    enabled: true,
                },
            ],
        });
        const settings = createDefaultSettings({
            runMode: 'takeover',
            connections: { [conn.id]: conn },
            currentConnectionId: conn.id,
            presets: { [preset.id]: preset },
            currentPresetId: preset.id,
        });
        const traceLogger = new TraceLogger();
        const orchestrator = new PipelineOrchestrator({
            bridge,
            transport,
            settings: () => settings,
            traceLogger,
            sandbox: new IframeJsSandbox(),
        });

        const turnPromise = orchestrator.runTurn({
            action: 'normal',
            target: { messageId: 1, swipeId: 0 },
            userInput: 'go',
        });

        await childStarted.promise;
        const childTrace = traceLogger
            .listTraces()
            .find((t) => t.agentProfileId === 'helper' && t.status === 'running');
        expect(childTrace).toBeDefined();

        expect(orchestrator.abortRun(childTrace!.runId, 'Stopped child from logs')).toBe(true);

        const res = await turnPromise;
        expect(res.content).toBe('主回合完成。');
        expect(res.beforeTurnBrief).toBe(JSON.stringify({ ok: false, hasError: true }));
        expect(traceLogger.getTrace(childTrace!.runId)?.status).toBe('aborted');
    });

    it('supports targeted SideGenService.abortRun and abortSession without affecting other concurrent sidegen tasks', async () => {
        const gates = {
            onceA: createAbortableGate(),
            onceB: createAbortableGate(),
            sess1: createAbortableGate(),
            sess2: createAbortableGate(),
        };
        const started = {
            onceA: createDeferred<void>(),
            onceB: createDeferred<void>(),
            sess1: createDeferred<void>(),
            sess2: createDeferred<void>(),
        };

        const transport = createPromptRoutingTransport(async (req) => {
            const prompt = getLastUserText(req);
            if (prompt.includes('ONCE_A')) {
                started.onceA.resolve();
                await gates.onceA.wait(req.signal);
                return makeTextResponse('result once A');
            }
            if (prompt.includes('ONCE_B')) {
                started.onceB.resolve();
                await gates.onceB.wait(req.signal);
                return makeTextResponse('result once B');
            }
            if (prompt.includes('SESS_1')) {
                started.sess1.resolve();
                await gates.sess1.wait(req.signal);
                return makeTextResponse('result sess 1');
            }
            if (prompt.includes('SESS_2')) {
                started.sess2.resolve();
                await gates.sess2.wait(req.signal);
                return makeTextResponse('result sess 2');
            }
            return makeTextResponse('fallback');
        });

        const bridge = new MemoryHostBridge({
            chat: [{ id: 0, name: 'User', isUser: true, mes: 'hi', swipeId: 0 }],
        });
        const conn = createDefaultConnection({ id: 'side_conn', model: 'm-side', stream: false });
        const sideGen = new SideGenService({
            bridge,
            transport,
            getDefaultConnectionId: () => conn.id,
            resolveConnection: () => conn,
        });

        await sideGen.createSession({ id: 'sess_1', title: 'Session 1', systemPrompt: 'S1' });
        await sideGen.createSession({ id: 'sess_2', title: 'Session 2', systemPrompt: 'S2' });

        const pOnceA = sideGen.runOnce({ prompt: 'ONCE_A', runId: 'run_once_a' });
        const pOnceB = sideGen.runOnce({ prompt: 'ONCE_B', runId: 'run_once_b' });
        const pSess1 = sideGen.send('sess_1', 'SESS_1', { runId: 'run_sess_1' });
        const pSess2 = sideGen.send('sess_2', 'SESS_2', { runId: 'run_sess_2' });

        await Promise.all([
            started.onceA.promise,
            started.onceB.promise,
            started.sess1.promise,
            started.sess2.promise,
        ]);

        expect(sideGen.isRunActive('run_once_a')).toBe(true);
        expect(sideGen.isRunActive('run_once_b')).toBe(true);
        expect(sideGen.isSessionActive('sess_1')).toBe(true);
        expect(sideGen.isSessionActive('sess_2')).toBe(true);

        // 1. Targeted abortRun stops ONLY run_once_a
        expect(sideGen.abortRun('run_once_a', 'Stopped single run')).toBe(true);
        expect(sideGen.abortRun('non_existent_run')).toBe(false);
        await expect(pOnceA).rejects.toSatisfy((err: unknown) => isAbortError(err));

        expect(sideGen.isRunActive('run_once_b')).toBe(true);
        expect(sideGen.isSessionActive('sess_1')).toBe(true);
        expect(sideGen.isSessionActive('sess_2')).toBe(true);

        // 2. Targeted abortSession stops ONLY sess_1
        expect(sideGen.abortSession('sess_1', 'Stopped session 1')).toBe(true);
        expect(sideGen.abortSession('non_existent_session')).toBe(false);
        await expect(pSess1).rejects.toSatisfy((err: unknown) => isAbortError(err));

        // Sibling onceB & sess_2 remain completely intact and resolve normally
        gates.onceB.release();
        gates.sess2.release();
        await expect(pOnceB).resolves.toMatchObject({ text: 'result once B' });
        await expect(pSess2).resolves.toMatchObject({ text: 'result sess 2', sessionId: 'sess_2' });
    });
});
