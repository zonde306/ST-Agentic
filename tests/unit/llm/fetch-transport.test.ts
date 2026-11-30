import { describe, expect, it, vi } from 'vitest';
import type { LLMRequest, LLMStreamChunk } from '@/core/bridge';
import type { ApiConnection } from '@/core/types';
import { FetchLLMTransport, LLMTransportError, parseModelsResponse } from '@/core/llm';
import { DeferredGate } from '../../mocks';

function makeConnection(overrides: Partial<ApiConnection> = {}): ApiConnection {
    return {
        id: 'conn-openai',
        name: 'OpenAI',
        providerFormat: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-live-test',
        model: 'gpt-4o',
        contextSize: 64000,
        maxTokens: 1024,
        temperature: 0.7,
        topK: 0,
        topP: 1,
        frequencyPenalty: 0,
        presencePenalty: 0,
        stream: true,
        includeHeaders: {},
        includeBody: {},
        excludeBody: {},
        maxConcurrency: 2,
        cachePolicy: 'auto_prefix',
        ...overrides,
    };
}

function makeSSEStream(frames: string[], delayBetweenMs: number = 0): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
        async start(controller) {
            for (const frame of frames) {
                if (delayBetweenMs > 0) {
                    await new Promise((r) => setTimeout(r, delayBetweenMs));
                }
                controller.enqueue(encoder.encode(frame));
            }
            controller.close();
        },
    });
}

describe('FetchLLMTransport', () => {
    it('executes complete() and stream() via resolveConnection and parses OpenAI SSE chunks', async () => {
        const conn = makeConnection();
        const calls: Array<{ url: string; init?: RequestInit }> = [];

        const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input.toString();
            calls.push({ url, init });

            const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            if (parsedBody.stream) {
                const body = makeSSEStream([
                    'data: {"choices":[{"index":0,"delta":{"reasoning_content":"Plan "}}]}\n\n',
                    'data: {"choices":[{"index":0,"delta":{"content":"Hello "}}]}\n\n',
                    'data: {"choices":[{"index":0,"delta":{"content":"world","tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"p\\":"}}]}}]}\n\n',
                    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"x\\"}"}}]}}]}\n\n',
                    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
                    'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":900}}}\n\n',
                    'data: [DONE]\n\n',
                ]);
                return new Response(body, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                });
            }

            return new Response(
                JSON.stringify({
                    choices: [
                        {
                            message: {
                                role: 'assistant',
                                content: '<think>hidden</think>Visible reply',
                                tool_calls: [],
                            },
                            finish_reason: 'stop',
                        },
                    ],
                    usage: {
                        prompt_tokens: 500,
                        completion_tokens: 15,
                        prompt_tokens_details: { cached_tokens: 400 },
                    },
                }),
                {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                },
            );
        });

        const transport = new FetchLLMTransport({
            fetchImpl: fetchMock,
            resolveConnection: (id) => (id === conn.id ? conn : undefined),
            retry: false,
        });

        const req: LLMRequest = {
            connectionId: conn.id,
            messages: [
                { role: 'system', content: 'Sys' },
                { role: 'user', content: 'Hi' },
            ],
            tools: [],
        };

        const completed = await transport.complete(req);
        expect(completed.content).toBe('Visible reply');
        expect(completed.reasoningContent).toBe('hidden');
        expect(completed.usage.cachedTokens).toBe(400);
        expect(calls[0].url).toBe('https://api.openai.com/v1/chat/completions');

        const streamed: LLMStreamChunk[] = [];
        for await (const chunk of transport.stream(req)) {
            streamed.push(chunk);
        }

        expect(streamed.filter((c) => c.type === 'text_delta').map((c) => c.textDelta).join('')).toBe(
            'Hello world',
        );
        expect(streamed.filter((c) => c.type === 'reasoning_delta').map((c) => c.reasoningDelta).join('')).toBe(
            'Plan ',
        );
        const toolDeltas = streamed.filter((c) => c.type === 'tool_call_delta');
        expect(toolDeltas.map((c) => c.argumentsDelta).join('')).toBe('{"p":"x"}');
        expect(streamed.find((c) => c.type === 'usage')?.usage?.cachedTokens).toBe(900);
    });

    it('retries transient 429/503 responses and stops immediately on 401', async () => {
        let attempt = 0;
        const fetchMock = vi.fn(async () => {
            attempt += 1;
            if (attempt === 1) {
                return new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
                    status: 429,
                    headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
                });
            }
            if (attempt === 2) {
                return new Response('Bad gateway', { status: 502 });
            }
            return new Response(
                JSON.stringify({
                    type: 'message',
                    content: [{ type: 'text', text: 'Claude OK' }],
                    stop_reason: 'end_turn',
                    usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 },
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        });

        const anthropicConn = makeConnection({
            id: 'claude',
            providerFormat: 'anthropic',
            baseUrl: 'https://api.anthropic.com',
            cachePolicy: 'anthropic_explicit',
        });

        const transport = new FetchLLMTransport({
            fetchImpl: fetchMock,
            connections: { [anthropicConn.id]: anthropicConn },
            retry: { maxAttempts: 4, initialDelayMs: 5, backoffFactor: 2 },
        });

        const res = await transport.complete({
            connectionId: 'claude',
            messages: [{ role: 'user', content: 'Hello' }],
            tools: [],
        });

        expect(attempt).toBe(3);
        expect(res.content).toBe('Claude OK');
        expect(res.usage.cachedTokens).toBe(90);
        expect(res.usage.inputTokens).toBe(100);

        const authFailMock = vi.fn(async () =>
            new Response(JSON.stringify({ error: { message: 'Invalid x-api-key' } }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
            }),
        );
        const failTransport = new FetchLLMTransport({
            fetchImpl: authFailMock,
            connections: { [anthropicConn.id]: anthropicConn },
            retry: { maxAttempts: 4, initialDelayMs: 5 },
        });

        await expect(
            failTransport.complete({
                connectionId: 'claude',
                messages: [{ role: 'user', content: 'Hello' }],
                tools: [],
            }),
        ).rejects.toBeInstanceOf(LLMTransportError);
        expect(authFailMock).toHaveBeenCalledTimes(1);
    });

    it('enforces per-connection maxConcurrency across parallel requests', async () => {
        const gate1 = new DeferredGate<void>();
        const gate2 = new DeferredGate<void>();
        let inFlight = 0;
        let peak = 0;
        let callCount = 0;

        const fetchMock = vi.fn(async () => {
            callCount += 1;
            const current = callCount;
            inFlight += 1;
            peak = Math.max(peak, inFlight);

            if (current === 1) {
                await gate1.wait();
            } else if (current === 2) {
                await gate2.wait();
            }

            inFlight -= 1;
            return new Response(
                JSON.stringify({
                    choices: [{ message: { content: `ok-${current}` }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 10, completion_tokens: 5 },
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        });

        const conn = makeConnection({ maxConcurrency: 1 });
        const transport = new FetchLLMTransport({
            fetchImpl: fetchMock,
            connections: { [conn.id]: conn },
            retry: false,
        });

        const req: LLMRequest = {
            connectionId: conn.id,
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
        };

        const p1 = transport.complete(req);
        const p2 = transport.complete(req);

        await gate1.waitUntilWaiting();
        expect(callCount).toBe(1);
        expect(peak).toBe(1);

        gate1.resolve();
        await gate2.waitUntilWaiting();
        expect(callCount).toBe(2);
        expect(peak).toBe(1);

        gate2.resolve();
        const results = await Promise.all([p1, p2]);
        expect(results.map((r) => r.content)).toEqual(['ok-1', 'ok-2']);
        expect(peak).toBe(1);
    });

    it('cancels stalled streaming responses immediately on AbortSignal', async () => {
        const streamCancelSpy = vi.fn();
        const encoder = new TextEncoder();

        const stalledStream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(
                    encoder.encode('data: {"choices":[{"index":0,"delta":{"content":"first "}}]}\n\n'),
                );
                // Intentionally never closes or pushes another chunk unless cancelled
            },
            cancel() {
                streamCancelSpy();
            },
        });

        const fetchMock = vi.fn(async () =>
            new Response(stalledStream, {
                status: 200,
                headers: { 'Content-Type': 'text/event-stream' },
            }),
        );

        const conn = makeConnection();
        const transport = new FetchLLMTransport({
            fetchImpl: fetchMock,
            retry: false,
        });

        const controller = new AbortController();
        const received: string[] = [];

        const startTime = Date.now();
        await expect(
            (async () => {
                for await (const chunk of transport.stream({
                    connectionId: conn.id,
                    connection: conn,
                    messages: [{ role: 'user', content: 'stream' }],
                    tools: [],
                    signal: controller.signal,
                })) {
                    if (chunk.type === 'text_delta' && chunk.textDelta) {
                        received.push(chunk.textDelta);
                        setTimeout(() => controller.abort(), 15);
                    }
                }
            })(),
        ).rejects.toMatchObject({ name: 'AbortError' });

        expect(received).toEqual(['first ']);
        expect(streamCancelSpy).toHaveBeenCalledTimes(1);
        expect(Date.now() - startTime).toBeLessThan(500);

        // Concurrency slot must also be released after aborted stream
        const limiter = transport.getLimiter(conn.id);
        expect(limiter?.activeCount ?? 0).toBe(0);
    });

    it('rejects immediately on unknown connection without invoking fetch', async () => {
        const fetchMock = vi.fn();
        const transport = new FetchLLMTransport({
            fetchImpl: fetchMock,
            retry: false,
        });

        await expect(
            transport.complete({
                connectionId: 'missing-id',
                messages: [{ role: 'user', content: 'hi' }],
                tools: [],
            }),
        ).rejects.toThrow(/missing-id/);

        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('aborts hung fetch and retry backoff immediately on AbortSignal, and cleans up on early stream break', async () => {
        const conn = makeConnection({ maxConcurrency: 1 });

        // 1. Hung fetch (ignores init.signal) must still abort promptly
        const hungFetch = vi.fn(() => new Promise<Response>(() => {}));
        const hungTransport = new FetchLLMTransport({
            fetchImpl: hungFetch,
            connections: { [conn.id]: conn },
            retry: false,
        });
        const abortHung = new AbortController();
        setTimeout(() => abortHung.abort(), 15);
        const t0 = Date.now();
        await expect(
            hungTransport.complete({
                connectionId: conn.id,
                messages: [{ role: 'user', content: 'hi' }],
                tools: [],
                signal: abortHung.signal,
            }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(Date.now() - t0).toBeLessThan(500);
        expect(hungTransport.getLimiter(conn.id)?.activeCount).toBe(0);

        // 2. Abort during retry backoff
        const fail503 = vi.fn(async () => new Response('Unavailable', { status: 503 }));
        const retryTransport = new FetchLLMTransport({
            fetchImpl: fail503,
            connections: { [conn.id]: conn },
            retry: { maxAttempts: 5, initialDelayMs: 10_000 },
        });
        const abortRetry = new AbortController();
        setTimeout(() => abortRetry.abort(), 15);
        const t1 = Date.now();
        await expect(
            retryTransport.complete({
                connectionId: conn.id,
                messages: [{ role: 'user', content: 'hi' }],
                tools: [],
                signal: abortRetry.signal,
            }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(fail503).toHaveBeenCalledTimes(1);
        expect(Date.now() - t1).toBeLessThan(500);

        // 3. Early break from stream() cancels reader and frees concurrency slot
        const cancelSpy = vi.fn();
        const multiChunkStream = new ReadableStream<Uint8Array>({
            start(controller) {
                const enc = new TextEncoder();
                controller.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{"content":"one"}}]}\n\n'));
                controller.enqueue(enc.encode('data: {"choices":[{"index":0,"delta":{"content":"two"}}]}\n\n'));
            },
            cancel() {
                cancelSpy();
            },
        });
        const streamTransport = new FetchLLMTransport({
            fetchImpl: async () =>
                new Response(multiChunkStream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                }),
            connections: { [conn.id]: conn },
            retry: false,
        });
        for await (const chunk of streamTransport.stream({
            connectionId: conn.id,
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
        })) {
            if (chunk.type === 'text_delta') {
                break;
            }
        }
        expect(cancelSpy).toHaveBeenCalledTimes(1);
        expect(streamTransport.getLimiter(conn.id)?.activeCount).toBe(0);
    });

    it('lists, deduplicates, and sorts OpenAI models while parsing alternative model payload shapes', async () => {
        const calls: Array<{ url: string; init?: RequestInit }> = [];
        const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input.toString();
            calls.push({ url, init });
            return new Response(
                JSON.stringify({
                    object: 'list',
                    data: [
                        { id: 'gpt-4.1', owned_by: 'openai', context_length: 1047576 },
                        { id: 'claude-sonnet-4.5', owned_by: 'anthropic' },
                        { id: 'gpt-4.1', display_name: 'GPT-4.1', context_length: 1047576 },
                    ],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        });

        const conn = makeConnection({
            providerFormat: 'openai',
            baseUrl: 'https://api.openai.com/v1/chat/completions',
            apiKey: 'sk-list',
        });
        const transport = new FetchLLMTransport({
            fetchImpl: fetchMock,
            connections: { [conn.id]: conn },
        });

        const models = await transport.listModels({ connectionId: conn.id });
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe('https://api.openai.com/v1/models');
        expect(calls[0].init?.method).toBe('GET');
        expect((calls[0].init?.headers as Record<string, string>)['Content-Type']).toBeUndefined();
        expect(models).toEqual([
            { id: 'claude-sonnet-4.5', ownedBy: 'anthropic' },
            {
                id: 'gpt-4.1',
                displayName: 'GPT-4.1',
                ownedBy: 'openai',
                contextLength: 1047576,
            },
        ]);

        const geminiPage = parseModelsResponse({
            models: [
                {
                    name: 'models/gemini-2.5-flash',
                    displayName: 'Gemini 2.5 Flash',
                    input_token_limit: 1048576,
                },
            ],
        });
        expect(geminiPage.models).toEqual([
            {
                id: 'gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash',
                contextLength: 1048576,
            },
        ]);

        const bareArrayPage = parseModelsResponse(['llama3.3:70b', '  ', 'qwen3:32b']);
        expect(bareArrayPage.models).toEqual([{ id: 'llama3.3:70b' }, { id: 'qwen3:32b' }]);
    });

    it('follows Anthropic model pagination cursors and fails fast on errors or AbortSignal', async () => {
        const urls: string[] = [];
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
            const url = typeof input === 'string' ? input : input.toString();
            urls.push(url);
            if (!url.includes('after_id=')) {
                return new Response(
                    JSON.stringify({
                        data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }],
                        has_more: true,
                        last_id: 'claude-sonnet-4-5',
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                );
            }
            return new Response(
                JSON.stringify({
                    data: [{ id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' }],
                    has_more: false,
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        });

        const antConn = makeConnection({
            id: 'ant-models',
            providerFormat: 'anthropic',
            baseUrl: 'https://api.anthropic.com',
            apiKey: 'sk-ant',
        });
        const transport = new FetchLLMTransport({ fetchImpl: fetchMock });
        const paged = await transport.listModels({ connection: antConn });
        expect(urls).toEqual([
            'https://api.anthropic.com/v1/models',
            'https://api.anthropic.com/v1/models?after_id=claude-sonnet-4-5',
        ]);
        expect(paged).toEqual([
            { id: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5' },
            { id: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5' },
        ]);

        // Inline HTTP 200 error payload
        const inlineErrorTransport = new FetchLLMTransport({
            fetchImpl: async () =>
                new Response(JSON.stringify({ error: { message: 'Relay token expired' } }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                }),
        });
        await expect(inlineErrorTransport.listModels({ connection: antConn })).rejects.toThrow(
            'Relay token expired',
        );

        // HTTP 401/404 fails in 1 call without retry
        const http401Mock = vi.fn(async () =>
            new Response(JSON.stringify({ error: { message: 'Unauthorized key' } }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
            }),
        );
        const failTransport = new FetchLLMTransport({
            fetchImpl: http401Mock,
            retry: { maxAttempts: 4, initialDelayMs: 5 },
        });
        await expect(failTransport.listModels({ connection: antConn })).rejects.toMatchObject({
            name: 'LLMTransportError',
            status: 401,
            message: 'Unauthorized key',
        });
        expect(http401Mock).toHaveBeenCalledTimes(1);

        // Local connection with empty apiKey omits Authorization header
        const localHeaders: Record<string, string>[] = [];
        const localTransport = new FetchLLMTransport({
            fetchImpl: async (_url, init) => {
                localHeaders.push((init?.headers ?? {}) as Record<string, string>);
                return new Response(JSON.stringify({ data: [{ id: 'local-model' }] }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            },
        });
        await localTransport.listModels({
            connection: makeConnection({ baseUrl: 'http://127.0.0.1:1234/v1', apiKey: '' }),
        });
        expect(localHeaders[0].Authorization).toBeUndefined();

        // Pre-aborted AbortSignal rejects with AbortError without hitting fetch
        const neverFetch = vi.fn();
        const abortController = new AbortController();
        abortController.abort();
        const abortTransport = new FetchLLMTransport({ fetchImpl: neverFetch });
        await expect(
            abortTransport.listModels({ connection: antConn, signal: abortController.signal }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(neverFetch).not.toHaveBeenCalled();
    });

    it('retries pre-chunk SSE transient errors and stream read failures, but never duplicates already-yielded stream chunks', async () => {
        const conn = makeConnection();
        const enc = new TextEncoder();

        // 1. Pre-chunk inline overloaded_error (attempt 1) + pre-chunk stream drop (attempt 2) -> succeeds on attempt 3
        let preChunkAttempt = 0;
        const preChunkTransport = new FetchLLMTransport({
            fetchImpl: async () => {
                preChunkAttempt += 1;
                if (preChunkAttempt === 1) {
                    return new Response(
                        makeSSEStream([
                            'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Server overloaded"}}\n\n',
                        ]),
                        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
                    );
                }
                if (preChunkAttempt === 2) {
                    const failingBody = new ReadableStream<Uint8Array>({
                        pull() {
                            return Promise.reject(new TypeError('network reset before first token'));
                        },
                    });
                    return new Response(failingBody, {
                        status: 200,
                        headers: { 'Content-Type': 'text/event-stream' },
                    });
                }
                return new Response(
                    makeSSEStream([
                        'data: {"choices":[{"index":0,"delta":{"content":"Recovered!"}}]}\n\n',
                        'data: [DONE]\n\n',
                    ]),
                    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
                );
            },
            connections: { [conn.id]: conn },
            retry: { maxAttempts: 3, initialDelayMs: 5, backoffFactor: 1 },
        });

        const preChunkReceived: string[] = [];
        for await (const chunk of preChunkTransport.stream({
            connectionId: conn.id,
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
        })) {
            if (chunk.type === 'text_delta' && chunk.textDelta) {
                preChunkReceived.push(chunk.textDelta);
            }
        }
        expect(preChunkAttempt).toBe(3);
        expect(preChunkReceived.join('')).toBe('Recovered!');

        // 2. Error AFTER an observable chunk was already yielded -> does NOT retry silently in transport
        let midStreamCalls = 0;
        const midStreamTransport = new FetchLLMTransport({
            fetchImpl: async () => {
                midStreamCalls += 1;
                const partialThenFail = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(
                            enc.encode('data: {"choices":[{"index":0,"delta":{"content":"half"}}]}\n\n'),
                        );
                    },
                    pull() {
                        return Promise.reject(new TypeError('socket hang up mid-stream'));
                    },
                });
                return new Response(partialThenFail, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                });
            },
            connections: { [conn.id]: conn },
            retry: { maxAttempts: 3, initialDelayMs: 5 },
        });

        const midChunks: string[] = [];
        let midErr: unknown;
        try {
            for await (const chunk of midStreamTransport.stream({
                connectionId: conn.id,
                messages: [{ role: 'user', content: 'hi' }],
                tools: [],
            })) {
                if (chunk.type === 'text_delta' && chunk.textDelta) {
                    midChunks.push(chunk.textDelta);
                }
            }
        } catch (err) {
            midErr = err;
        }
        expect(midStreamCalls).toBe(1);
        expect(midChunks).toEqual(['half']);
        expect(midErr).toBeInstanceOf(LLMTransportError);
        expect((midErr as LLMTransportError).retryable).toBe(true);
    });

    it('supports end-to-end Gemini complete(), stream(), model discovery pagination, and array-wrapped HTTP errors', async () => {
        const calls: Array<{ url: string; init?: RequestInit }> = [];

        const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input.toString();
            calls.push({ url, init });

            if (url.includes(':streamGenerateContent')) {
                const body = makeSSEStream([
                    'data: {"candidates":[{"content":{"parts":[{"text":"Plan","thought":true},{"text":"Done "}]}}]}\n\n',
                    'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_file","args":{"path":"/x.md"}},"thoughtSignature":"sig-stream"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":400,"cachedContentTokenCount":200,"candidatesTokenCount":15,"thoughtsTokenCount":5,"totalTokenCount":420}}\n\n',
                ]);
                return new Response(body, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                });
            }

            if (url.includes(':generateContent')) {
                return new Response(
                    JSON.stringify({
                        candidates: [
                            {
                                content: {
                                    parts: [{ text: 'Gemini complete OK' }],
                                },
                                finishReason: 'STOP',
                            },
                        ],
                        usageMetadata: {
                            promptTokenCount: 100,
                            cachedContentTokenCount: 80,
                            candidatesTokenCount: 10,
                            totalTokenCount: 110,
                        },
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                );
            }

            // /models discovery with nextPageToken pagination & supportedGenerationMethods filtering
            if (!url.includes('pageToken=')) {
                return new Response(
                    JSON.stringify({
                        models: [
                            {
                                name: 'models/gemini-2.5-pro',
                                displayName: 'Gemini 2.5 Pro',
                                inputTokenLimit: 1048576,
                                supportedGenerationMethods: ['generateContent', 'countTokens'],
                            },
                            {
                                name: 'models/text-embedding-004',
                                displayName: 'Embedding 004',
                                supportedGenerationMethods: ['embedContent'],
                            },
                        ],
                        nextPageToken: 'page-2-token',
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                );
            }

            return new Response(
                JSON.stringify({
                    models: [
                        {
                            name: 'models/gemini-2.5-flash',
                            displayName: 'Gemini 2.5 Flash',
                            inputTokenLimit: 1048576,
                            supportedGenerationMethods: ['generateContent'],
                        },
                    ],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        });

        const geminiConn = makeConnection({
            id: 'conn-gemini',
            providerFormat: 'gemini',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            apiKey: 'AIza-test-key',
            model: 'gemini-2.5-pro',
        });

        const transport = new FetchLLMTransport({
            fetchImpl: fetchMock,
            connections: { [geminiConn.id]: geminiConn },
            retry: false,
        });

        const completed = await transport.complete({
            connectionId: geminiConn.id,
            messages: [{ role: 'user', content: 'Hello Gemini' }],
            tools: [],
        });
        expect(completed.content).toBe('Gemini complete OK');
        expect(completed.usage.cachedTokens).toBe(80);
        expect(calls[0].url).toBe(
            'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
        );
        expect((calls[0].init?.headers as Record<string, string>)['x-goog-api-key']).toBe('AIza-test-key');

        const streamed: LLMStreamChunk[] = [];
        for await (const chunk of transport.stream({
            connectionId: geminiConn.id,
            messages: [{ role: 'user', content: 'Stream Gemini' }],
            tools: [],
        })) {
            streamed.push(chunk);
        }
        expect(calls[1].url).toBe(
            'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        );
        expect(streamed.find((c) => c.type === 'reasoning_delta')?.reasoningDelta).toBe('Plan');
        expect(streamed.find((c) => c.type === 'text_delta')?.textDelta).toBe('Done ');
        expect(streamed.find((c) => c.type === 'tool_call_delta')?.thoughtSignature).toBe('sig-stream');
        expect(streamed.find((c) => c.type === 'usage')?.usage?.outputTokens).toBe(20);

        const models = await transport.listModels({ connectionId: geminiConn.id });
        expect(calls[2].url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
        expect(calls[3].url).toBe(
            'https://generativelanguage.googleapis.com/v1beta/models?pageToken=page-2-token',
        );
        expect(models).toEqual([
            {
                id: 'gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash',
                contextLength: 1048576,
            },
            {
                id: 'gemini-2.5-pro',
                displayName: 'Gemini 2.5 Pro',
                contextLength: 1048576,
            },
        ]);

        // Array-wrapped Gemini HTTP 400 error extraction
        const errTransport = new FetchLLMTransport({
            fetchImpl: async () =>
                new Response(
                    JSON.stringify([
                        { error: { code: 400, message: 'Invalid field in generationConfig', status: 'INVALID_ARGUMENT' } },
                    ]),
                    { status: 400, headers: { 'Content-Type': 'application/json' } },
                ),
            retry: false,
        });
        await expect(
            errTransport.complete({
                connectionId: geminiConn.id,
                connection: geminiConn,
                messages: [{ role: 'user', content: 'hi' }],
                tools: [],
            }),
        ).rejects.toMatchObject({
            name: 'LLMTransportError',
            status: 400,
            message: 'Invalid field in generationConfig',
        });
    });

    it('retries empty HTTP 200 and HTML gateway HTTP 200 responses in complete() while keeping malformed JSON non-retryable', async () => {
        const conn = makeConnection({ id: 'conn-retry-body', stream: false });

        let transientAttempts = 0;
        const transientTransport = new FetchLLMTransport({
            fetchImpl: async () => {
                transientAttempts += 1;
                if (transientAttempts === 1) {
                    return new Response('', { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                if (transientAttempts === 2) {
                    return new Response('<html><body>502 Bad Gateway</body></html>', {
                        status: 200,
                        headers: { 'Content-Type': 'text/html' },
                    });
                }
                return new Response(
                    JSON.stringify({
                        choices: [{ message: { content: 'Recovered after transient body' }, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 10, completion_tokens: 5 },
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                );
            },
            connections: { [conn.id]: conn },
            retry: { maxAttempts: 3, initialDelayMs: 0, maxDelayMs: 0, backoffFactor: 1, jitterRatio: 0 },
        });

        const okResp = await transientTransport.complete({
            connectionId: conn.id,
            messages: [{ role: 'user', content: 'ping' }],
            tools: [],
        });
        expect(okResp.content).toBe('Recovered after transient body');
        expect(transientAttempts).toBe(3);

        let malformedAttempts = 0;
        const malformedTransport = new FetchLLMTransport({
            fetchImpl: async () => {
                malformedAttempts += 1;
                return new Response('{"truncated": ', {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            },
            connections: { [conn.id]: conn },
            retry: { maxAttempts: 3, initialDelayMs: 0, maxDelayMs: 0, backoffFactor: 1, jitterRatio: 0 },
        });

        await expect(
            malformedTransport.complete({
                connectionId: conn.id,
                messages: [{ role: 'user', content: 'ping' }],
                tools: [],
            }),
        ).rejects.toMatchObject({
            name: 'LLMTransportError',
            retryable: false,
            message: 'Failed to parse LLM JSON response',
        });
        expect(malformedAttempts).toBe(1);
    });

    it('retries stream() when HTTP 200 streaming response has null body (EMPTY_RESPONSE)', async () => {
        const conn = makeConnection({ id: 'conn-null-stream-body', stream: true });
        let attempts = 0;

        const transport = new FetchLLMTransport({
            fetchImpl: async () => {
                attempts += 1;
                if (attempts === 1) {
                    return new Response(null, {
                        status: 200,
                        headers: { 'Content-Type': 'text/event-stream' },
                    });
                }
                return new Response(
                    makeSSEStream([
                        'data: {"choices":[{"index":0,"delta":{"content":"Recovered stream"}}]}\n\n',
                        'data: [DONE]\n\n',
                    ]),
                    {
                        status: 200,
                        headers: { 'Content-Type': 'text/event-stream' },
                    },
                );
            },
            connections: { [conn.id]: conn },
            retry: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0, backoffFactor: 1, jitterRatio: 0 },
        });

        const chunks: string[] = [];
        for await (const chunk of transport.stream({
            connectionId: conn.id,
            messages: [{ role: 'user', content: 'ping' }],
            tools: [],
        })) {
            if (chunk.type === 'text_delta' && chunk.textDelta) {
                chunks.push(chunk.textDelta);
            }
        }
        expect(attempts).toBe(2);
        expect(chunks.join('')).toBe('Recovered stream');

        // Exhausting retries surfaces EMPTY_RESPONSE LLMTransportError with retryable: true
        const alwaysNullTransport = new FetchLLMTransport({
            fetchImpl: async () =>
                new Response(null, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                }),
            connections: { [conn.id]: conn },
            retry: false,
        });

        let caught: unknown;
        try {
            for await (const chunk of alwaysNullTransport.stream({
                connectionId: conn.id,
                messages: [{ role: 'user', content: 'ping' }],
                tools: [],
            })) {
                void chunk;
            }
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(LLMTransportError);
        expect(caught).toMatchObject({
            code: 'EMPTY_RESPONSE',
            retryable: true,
        });
    });

    it('measures per-attempt TTFT excluding retry backoff sleep and ignores ping/usage frames (#19)', async () => {
        const conn = makeConnection({
            id: 'conn-ttft',
            model: 'requested-alias',
        });

        // 1. Stream with retry backoff (80ms) + ping/usage frames before first content token (~40ms delay)
        let streamAttempt = 0;
        const streamTransport = new FetchLLMTransport({
            fetchImpl: async () => {
                streamAttempt += 1;
                if (streamAttempt === 1) {
                    return new Response('overloaded', { status: 503 });
                }
                const encoder = new TextEncoder();
                const body = new ReadableStream<Uint8Array>({
                    async start(controller) {
                        // Ping comment and empty role-only delta arrive immediately — MUST NOT trigger TTFT
                        controller.enqueue(encoder.encode(': keep-alive\n\n'));
                        controller.enqueue(
                            encoder.encode(
                                'data: {"model":"actual-routed-model-v2","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n',
                            ),
                        );
                        await new Promise((r) => setTimeout(r, 35));
                        // First content-bearing chunk arrives ~35ms after attempt 2 started
                        controller.enqueue(
                            encoder.encode(
                                'data: {"model":"actual-routed-model-v2","choices":[{"index":0,"delta":{"content":"First"}}]}\n\n',
                            ),
                        );
                        await new Promise((r) => setTimeout(r, 45));
                        controller.enqueue(
                            encoder.encode(
                                'data: {"model":"actual-routed-model-v2","choices":[{"index":0,"delta":{"content":" second"},"finish_reason":"stop"}]}\n\n',
                            ),
                        );
                        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                        controller.close();
                    },
                });
                return new Response(body, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                });
            },
            connections: { [conn.id]: conn },
            retry: {
                maxAttempts: 2,
                initialDelayMs: 90,
                maxDelayMs: 90,
                backoffFactor: 1,
                jitterRatio: 0,
            },
        });

        const chunks: LLMStreamChunk[] = [];
        for await (const chunk of streamTransport.stream({
            connectionId: conn.id,
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
        })) {
            chunks.push(chunk);
        }

        expect(streamAttempt).toBe(2);
        const firstText = chunks.find((c) => c.type === 'text_delta');
        const doneChunk = chunks.find((c) => c.type === 'done');
        expect(firstText?.responseModel).toBe('actual-routed-model-v2');
        expect(doneChunk?.responseModel).toBe('actual-routed-model-v2');
        expect(typeof firstText?.ttftMs).toBe('number');
        expect(doneChunk?.ttftMs).toBe(firstText?.ttftMs);
        // Must include the ~35ms pre-content wait, and MUST exclude the 90ms retry backoff sleep!
        expect(firstText!.ttftMs!).toBeGreaterThanOrEqual(20);
        expect(firstText!.ttftMs!).toBeLessThan(85);

        // 2. Empty SSE stream falls back to recording ttftMs on `done`
        const emptyStreamTransport = new FetchLLMTransport({
            fetchImpl: async () =>
                new Response(
                    makeSSEStream([
                        'data: {"model":"empty-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
                        'data: [DONE]\n\n',
                    ]),
                    {
                        status: 200,
                        headers: { 'Content-Type': 'text/event-stream' },
                    },
                ),
            connections: { [conn.id]: conn },
            retry: false,
        });
        const emptyChunks: LLMStreamChunk[] = [];
        for await (const chunk of emptyStreamTransport.stream({
            connectionId: conn.id,
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
        })) {
            emptyChunks.push(chunk);
        }
        const emptyDone = emptyChunks.find((c) => c.type === 'done');
        expect(typeof emptyDone?.ttftMs).toBe('number');
        expect(emptyDone?.responseModel).toBe('empty-model');

        // 3. complete() excludes retry backoff sleep and attaches responseModel & ttftMs
        let completeAttempt = 0;
        const completeTransport = new FetchLLMTransport({
            fetchImpl: async () => {
                completeAttempt += 1;
                if (completeAttempt === 1) {
                    return new Response('retry me', { status: 502 });
                }
                await new Promise((r) => setTimeout(r, 25));
                return new Response(
                    JSON.stringify({
                        model: 'gpt-4o-2025-08-06',
                        choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 5, completion_tokens: 1 },
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                );
            },
            connections: { [conn.id]: conn },
            retry: {
                maxAttempts: 2,
                initialDelayMs: 90,
                maxDelayMs: 90,
                backoffFactor: 1,
                jitterRatio: 0,
            },
        });
        const compRes = await completeTransport.complete({
            connectionId: conn.id,
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
        });
        expect(completeAttempt).toBe(2);
        expect(compRes.responseModel).toBe('gpt-4o-2025-08-06');
        expect(typeof compRes.ttftMs).toBe('number');
        expect(compRes.ttftMs!).toBeGreaterThanOrEqual(15);
        expect(compRes.ttftMs!).toBeLessThan(85);
    });
});
