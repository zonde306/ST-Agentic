import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentRunner } from '@/core/agents';
import type { HostBridge, LLMRequest, LLMResponse, LLMStreamChunk, LLMTransport } from '@/core/bridge';
import { createDefaultSettings, resolveActivePreset } from '@/core/config';
import { TrajectoryStore } from '@/core/context';
import { FetchLLMTransport, parseSSEStream } from '@/core/llm';
import { TraceLogger } from '@/core/logger';
import { ChatDataStore } from '@/core/store';
import { createBuiltinToolRegistry, createToolExecutionContext, isAbortError } from '@/core/tools';
import { BarrierCoordinator, PipelineOrchestrator } from '@/core/triggers';
import type { AgentRunTrace, ApiConnection } from '@/core/types';
import { VirtualFileSystem } from '@/core/vfs';
import { AppStore, createMockUIServices } from '@/ui/store';
import { MemoryHostBridge } from '../../mocks/memory-host-bridge';

function createBaseSetup(options?: {
    transport?: LLMTransport;
    bridgeOverrides?: Partial<HostBridge>;
}) {
    const bridge = new MemoryHostBridge({
        chat: [
            { id: 0, name: 'User', isUser: true, mes: 'draw a scene', swipeId: 0 },
            {
                id: 1,
                name: 'Assistant',
                isUser: false,
                mes: 'A quiet rain falls over the lantern street.',
                swipeId: 0,
                swipes: ['A quiet rain falls over the lantern street.'],
            },
        ],
    });
    if (options?.bridgeOverrides) {
        Object.assign(bridge, options.bridgeOverrides);
    }

    const settings = createDefaultSettings();
    const store = new ChatDataStore(bridge);
    const vfs = new VirtualFileSystem({ bridge, store });
    const traceLogger = new TraceLogger();
    const trajectoryStore = new TrajectoryStore();
    const barrierCoordinator = new BarrierCoordinator({ traceLogger });

    const hangingTransport: LLMTransport =
        options?.transport
        ?? {
            async complete(_req: LLMRequest): Promise<LLMResponse> {
                return await new Promise<LLMResponse>(() => {
                    // Intentionally never resolves (ignores signal) to verify racePromiseWithAbort.
                });
            },
            async *stream(_req: LLMRequest): AsyncIterable<LLMStreamChunk> {
                await new Promise<void>(() => {
                    // Intentionally never resolves.
                });
                yield { type: 'done' };
            },
        };

    const agentRunner = new AgentRunner({
        bridge,
        transport: hangingTransport,
        settings: () => settings,
        store,
        vfs,
        trajectoryStore,
        traceLogger,
    });

    const orchestrator = new PipelineOrchestrator({
        bridge,
        transport: hangingTransport,
        settings: () => settings,
        store,
        vfs,
        trajectoryStore,
        traceLogger,
        barrierCoordinator,
        agentRunner,
    });

    return {
        bridge,
        settings,
        store,
        vfs,
        traceLogger,
        trajectoryStore,
        barrierCoordinator,
        agentRunner,
        orchestrator,
    };
}

describe('Stop button abort & trace transition reliability', () => {
    it('immediately aborts an after_turn run stuck in a non-aborting LLM complete() call and never lets refreshTraces clobber aborted back to running', async () => {
        let onRequestStarted!: () => void;
        const requestStarted = new Promise<void>((resolve) => {
            onRequestStarted = resolve;
        });

        const hangingNonStreamingTransport: LLMTransport = {
            async complete(): Promise<LLMResponse> {
                onRequestStarted();
                return await new Promise<LLMResponse>(() => {});
            },
            async *stream(): AsyncIterable<LLMStreamChunk> {
                onRequestStarted();
                await new Promise<void>(() => {});
                yield { type: 'done' };
            },
        };

        const {
            settings,
            traceLogger,
            barrierCoordinator,
            orchestrator,
        } = createBaseSetup({ transport: hangingNonStreamingTransport });

        // Force non-streaming to hit the exact tightest microtask race window between
        // synchronous listTraces() capture and AgentRunner catch -> recordTrace('aborted').
        const defaultConn = settings.connections[settings.currentConnectionId];
        defaultConn.stream = false;

        const preset = resolveActivePreset(settings);
        preset.triggers.push({
            id: 'trig_draw',
            label: '🎨生图调用',
            source: 'preset',
            phase: 'after_turn',
            order: 1,
            barrier: 'self',
            kind: 'agent',
            agentProfileId: preset.mainAgentId,
            enabled: true,
            condition: { type: 'always' },
            instructionTemplate: 'Generate image prompt',
        });

        const appStore = new AppStore({
            initialSettings: settings,
            initialTraces: [],
            services: {
                ...createMockUIServices(),
                listTraces: async () => traceLogger.listTraces(),
                stopTrace: (trace: AgentRunTrace) => {
                    const abortedRun = orchestrator.abortRun(trace.runId, 'Stopped from logs');
                    const cancelledTask = trace.taskId
                        ? orchestrator.cancelBackgroundTask(trace.taskId, 'Stopped from logs')
                        : false;
                    return abortedRun || cancelledTask;
                },
                subscribeEvents: (listener) => traceLogger.subscribe(listener),
            },
        });

        const handles = await orchestrator.rerunAfterTurn({ messageId: 1, swipeId: 0 });
        expect(handles).toHaveLength(1);
        await requestStarted;

        const runningTraces = appStore.getSnapshot().traces;
        expect(runningTraces).toHaveLength(1);
        expect(runningTraces[0].status).toBe('running');
        const targetTrace = runningTraces[0];

        // Simulate LogsView.handleStopTrace clicking Stop and calling refreshTraces()
        // immediately in the same microtask tick as stopTrace().
        const stopped = appStore.services.stopTrace!(targetTrace);
        expect(stopped).toBe(true);

        const refreshPromise = appStore.refreshTraces();
        await Promise.allSettled([refreshPromise, handles[0].promise]);

        expect(barrierCoordinator.getTask(handles[0].taskId)?.state).toBe('aborted');
        expect(traceLogger.getTrace(targetTrace.runId)?.status).toBe('aborted');
        expect(appStore.getSnapshot().traces[0]?.status).toBe('aborted');

        appStore.dispose();
    });

    it('immediately aborts an AgentRunner run hung inside a non-aborting host output_postprocess hook', async () => {
        let onPostprocessEntered!: () => void;
        const postprocessEntered = new Promise<void>((resolve) => {
            onPostprocessEntered = resolve;
        });

        const quickTransport: LLMTransport = {
            async complete(): Promise<LLMResponse> {
                return {
                    content: 'Done generating',
                    toolCalls: [],
                    usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
                    finishReason: 'stop',
                };
            },
            async *stream(): AsyncIterable<LLMStreamChunk> {
                yield { type: 'text_delta', textDelta: 'Done generating' };
                yield {
                    type: 'usage',
                    usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
                };
                yield { type: 'done', finishReason: 'stop' };
            },
        };

        const { agentRunner, traceLogger } = createBaseSetup({
            transport: quickTransport,
            bridgeOverrides: {
                hasOutputPostprocessListeners: () => true,
                postprocessOutputResponse: async () => {
                    onPostprocessEntered();
                    // Simulate a hanging third-party ST extension listener that ignores payload.signal.
                    await new Promise<void>(() => {});
                },
            },
        });

        const runPromise = agentRunner.run({
            agent: 'main',
            target: { messageId: 1, swipeId: 0 },
            phase: 'after_turn',
            userInput: 'run postprocess test',
            stream: false,
            requireOutputFile: false,
        });

        await postprocessEntered;
        const runningTrace = traceLogger.listTraces()[0];
        expect(runningTrace?.status).toBe('running');
        expect(agentRunner.isRunActive(runningTrace.runId)).toBe(true);

        // Abort directly by runId (no external AbortController required).
        expect(agentRunner.abortRun(runningTrace.runId, 'Stopped from logs')).toBe(true);

        await expect(runPromise).rejects.toSatisfy((err: unknown) => isAbortError(err));
        expect(traceLogger.getTrace(runningTrace.runId)?.status).toBe('aborted');
        expect(agentRunner.isRunActive(runningTrace.runId)).toBe(false);
    });

    it('immediately aborts an AgentRunner run hung inside a non-aborting host output_process hook', async () => {
        let onOutputProcessEntered!: () => void;
        const outputProcessEntered = new Promise<void>((resolve) => {
            onOutputProcessEntered = resolve;
        });

        const quickTransport: LLMTransport = {
            async complete(): Promise<LLMResponse> {
                return {
                    content: 'Plain response',
                    toolCalls: [],
                    usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
                    finishReason: 'stop',
                };
            },
            async *stream(): AsyncIterable<LLMStreamChunk> {
                yield { type: 'text_delta', textDelta: 'Plain response' };
                yield { type: 'done', finishReason: 'stop' };
            },
        };

        const { agentRunner, traceLogger } = createBaseSetup({
            transport: quickTransport,
            bridgeOverrides: {
                processOutputText: async () => {
                    onOutputProcessEntered();
                    return await new Promise(() => {});
                },
            },
        });

        const runPromise = agentRunner.run({
            agent: 'main',
            target: { messageId: 1, swipeId: 0 },
            phase: 'after_turn',
            userInput: 'run output_process test',
            stream: false,
            requireOutputFile: false,
        });

        await outputProcessEntered;
        const runningTrace = traceLogger.listTraces()[0];
        expect(runningTrace?.status).toBe('running');

        expect(agentRunner.abortRun(runningTrace.runId, 'Stopped from logs')).toBe(true);

        await expect(runPromise).rejects.toSatisfy((err: unknown) => isAbortError(err));
        expect(traceLogger.getTrace(runningTrace.runId)?.status).toBe('aborted');
    });

    it('immediately aborts ToolRegistry.executeToolCall when a tool ignores ctx.signal', async () => {
        const { bridge, store, vfs } = createBaseSetup();
        const registry = createBuiltinToolRegistry();
        let entered = false;
        registry.register({
            name: 'hanging_custom_tool',
            description: 'Never resolves',
            parameters: z.object({}),
            execute: async () => {
                entered = true;
                return await new Promise<string>(() => {});
            },
        });

        const controller = new AbortController();
        const ctx = createToolExecutionContext({
            bridge,
            vfs,
            store,
            target: { messageId: 1, swipeId: 0 },
            signal: controller.signal,
            staged: false,
        });

        const execPromise = registry.executeToolCall('hanging_custom_tool', '{}', ctx);
        await Promise.resolve();
        expect(entered).toBe(true);

        controller.abort(Object.assign(new Error('Stopped from logs'), { name: 'AbortError' }));
        await expect(execPromise).rejects.toSatisfy((err: unknown) => isAbortError(err));
    });

    it('does not block FetchLLMTransport.stream concurrency release when reader.cancel() hangs on abort', async () => {
        const cancelSpy = vi.fn(() => new Promise<void>(() => {
            // Stalled TCP/proxy stream whose cancel() never resolves.
        }));

        const stalledStream = new ReadableStream<Uint8Array>({
            pull() {
                return new Promise<void>(() => {
                    // Never yields chunks.
                });
            },
            cancel() {
                return cancelSpy();
            },
        });

        const baseConn = createDefaultSettings().connections.default;
        const conn: ApiConnection = {
            ...baseConn,
            id: 'conn_single',
            name: 'Single Slot',
            providerFormat: 'openai',
            baseUrl: 'https://example.invalid/v1',
            apiKey: 'test-key',
            model: 'gemini-4-hydrogen',
            maxTokens: 1024,
            temperature: 0.7,
            maxConcurrency: 1,
            stream: true,
        };

        const transport = new FetchLLMTransport({
            connections: { conn_single: conn },
            retry: false,
            fetchImpl: async () =>
                new Response(stalledStream, {
                    status: 200,
                    headers: { 'content-type': 'text/event-stream' },
                }),
        });

        const controller = new AbortController();
        const stream = transport.stream({
            connectionId: 'conn_single',
            connection: conn,
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
            stream: true,
            signal: controller.signal,
        });
        const iter = stream[Symbol.asyncIterator]();

        const nextPromise = iter.next();
        // Let fetch resolve and enter parseSSEStream.readNextWithAbort
        await new Promise((r) => setTimeout(r, 10));
        expect(transport.getLimiter('conn_single')?.activeCount).toBe(1);

        controller.abort(Object.assign(new Error('Stopped from logs'), { name: 'AbortError' }));

        await expect(nextPromise).rejects.toSatisfy((err: unknown) => isAbortError(err));
        expect(cancelSpy).toHaveBeenCalled();
        // ConcurrencyLimiter slot must be released immediately even though reader.cancel() never settled!
        expect(transport.getLimiter('conn_single')?.activeCount).toBe(0);
    });

    it('parseSSEStream exits immediately on abort even if reader.cancel() hangs', async () => {
        const body = new ReadableStream<Uint8Array>({
            pull() {
                return new Promise<void>(() => {});
            },
            cancel() {
                return new Promise<void>(() => {});
            },
        });

        const controller = new AbortController();
        const gen = parseSSEStream(body, { signal: controller.signal })[Symbol.asyncIterator]();
        const nextPromise = gen.next();
        await Promise.resolve();

        controller.abort();
        await expect(nextPromise).rejects.toSatisfy((err: unknown) => isAbortError(err));
    });
});
