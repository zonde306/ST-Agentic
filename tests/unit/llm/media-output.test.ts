import { describe, expect, it, vi } from 'vitest';
import type { LLMRequest, LLMStreamChunk } from '@/core/bridge';
import {
    assembleStreamChunks,
    decodeBase64ToBytes,
    encodeBytesToBase64,
    FetchLLMTransport,
    isRawPcmMimeType,
    LLMTransportError,
    parseCompletionResponse,
    parsePcmMimeParams,
    PayloadCompiler,
    pcmBase64ToWavBase64,
    pcmBytesToWavBytes,
    SSEParser,
} from '@/core/llm';
import type { ApiConnection, CanonicalMessage } from '@/core/types';

function makeConnection(overrides: Partial<ApiConnection> = {}): ApiConnection {
    return {
        id: 'conn-media',
        name: 'Media Connection',
        providerFormat: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIza-test-key',
        model: 'gemini-2.5-flash-image',
        contextSize: 64000,
        maxTokens: 4096,
        temperature: 0.7,
        topK: 0,
        topP: 0.95,
        frequencyPenalty: 0,
        presencePenalty: 0,
        stream: true,
        includeHeaders: {},
        includeBody: {},
        excludeBody: {},
        maxConcurrency: 2,
        cachePolicy: 'none',
        ...overrides,
    };
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
    return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

describe('Pure-JS Base64 & PCM-to-WAV helpers', () => {
    it('round-trips arbitrary binary payloads across all padding lengths and URL-safe base64', () => {
        for (const len of [0, 1, 2, 3, 4, 17, 255, 1024]) {
            const bytes = new Uint8Array(len);
            for (let i = 0; i < len; i += 1) {
                bytes[i] = (i * 37 + 11) & 0xff;
            }
            const b64 = encodeBytesToBase64(bytes);
            expect(decodeBase64ToBytes(b64)).toEqual(bytes);
        }

        // Whitespace and URL-safe characters (- and _)
        const sample = new Uint8Array([0xfb, 0xff, 0xfe, 0x00, 0x7f]);
        const std = encodeBytesToBase64(sample);
        const urlSafe = std.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        expect(decodeBase64ToBytes(`  ${urlSafe.slice(0, 3)}\n${urlSafe.slice(3)}  `)).toEqual(sample);
    });

    it('detects raw PCM MIME types and parses rate/channels/bits/endianness parameters', () => {
        expect(isRawPcmMimeType('audio/L16;codec=pcm;rate=24000')).toBe(true);
        expect(isRawPcmMimeType('audio/pcm')).toBe(true);
        expect(isRawPcmMimeType('audio/l16')).toBe(true);
        expect(isRawPcmMimeType('audio/wav')).toBe(false);
        expect(isRawPcmMimeType('audio/mpeg')).toBe(false);

        expect(parsePcmMimeParams('audio/L16;codec=pcm;rate=24000')).toEqual({
            sampleRate: 24000,
            channels: 1,
            bitsPerSample: 16,
            bigEndian: false,
        });
        expect(parsePcmMimeParams('audio/L16; rate=48000; channels=2; endianness=big')).toEqual({
            sampleRate: 48000,
            channels: 2,
            bitsPerSample: 16,
            bigEndian: true,
        });
        expect(parsePcmMimeParams('audio/pcm')).toEqual({
            sampleRate: 24000,
            channels: 1,
            bitsPerSample: 16,
            bigEndian: false,
        });
    });

    it('wraps Gemini TTS little-endian PCM bytes in a valid 44-byte RIFF/WAVE header without double-wrapping', () => {
        // 4 signed 16-bit LE samples: 0x0001, 0x7fff, -32768 (0x8000), -1 (0xffff)
        const pcm = new Uint8Array([0x01, 0x00, 0xff, 0x7f, 0x00, 0x80, 0xff, 0xff]);
        const wav = pcmBytesToWavBytes(pcm, parsePcmMimeParams('audio/L16;codec=pcm;rate=24000'));

        expect(wav.byteLength).toBe(44 + pcm.byteLength);
        const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

        expect(readAscii(wav, 0, 4)).toBe('RIFF');
        expect(view.getUint32(4, true)).toBe(36 + pcm.byteLength);
        expect(readAscii(wav, 8, 4)).toBe('WAVE');
        expect(readAscii(wav, 12, 4)).toBe('fmt ');
        expect(view.getUint32(16, true)).toBe(16); // PCM subchunk size
        expect(view.getUint16(20, true)).toBe(1); // Linear PCM
        expect(view.getUint16(22, true)).toBe(1); // Mono
        expect(view.getUint32(24, true)).toBe(24000); // Sample rate
        expect(view.getUint32(28, true)).toBe(48000); // Byte rate = 24000 * 1 * 2
        expect(view.getUint16(32, true)).toBe(2); // Block align
        expect(view.getUint16(34, true)).toBe(16); // Bits per sample
        expect(readAscii(wav, 36, 4)).toBe('data');
        expect(view.getUint32(40, true)).toBe(pcm.byteLength);
        expect(wav.subarray(44)).toEqual(pcm);

        // Big-endian explicit L16 swaps byte pairs into LE WAV samples
        const bePcm = new Uint8Array([0x12, 0x34, 0xab, 0xcd]);
        const wavFromBe = pcmBytesToWavBytes(bePcm, {
            sampleRate: 16000,
            channels: 2,
            bitsPerSample: 16,
            bigEndian: true,
        });
        const beView = new DataView(wavFromBe.buffer, wavFromBe.byteOffset, wavFromBe.byteLength);
        expect(beView.getUint32(24, true)).toBe(16000);
        expect(beView.getUint16(22, true)).toBe(2);
        expect(beView.getUint32(28, true)).toBe(64000);
        expect(wavFromBe.subarray(44)).toEqual(new Uint8Array([0x34, 0x12, 0xcd, 0xab]));

        // Already-wrapped WAV is returned unchanged (no double 44-byte header)
        const twice = pcmBytesToWavBytes(wav, { sampleRate: 24000 });
        expect(twice).toEqual(wav);
    });
});

describe('Gemini & OpenAI Media Output Parsing', () => {
    it('parses Gemini streaming inlineData image/video, fileData, and TTS L16 PCM->WAV with thoughtSignature', () => {
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const pngB64 = encodeBytesToBase64(pngBytes);
        const pcmBytes = new Uint8Array([0x10, 0x00, 0x20, 0x00, 0xf0, 0xff, 0xe0, 0xff]);
        const pcmB64 = encodeBytesToBase64(pcmBytes);

        const parser = new SSEParser({ providerFormat: 'gemini' });
        const sse = [
            `data: {"candidates":[{"content":{"parts":[{"text":"Here is your scene:"},{"inlineData":{"mimeType":"image/png","data":"${pngB64}"},"thoughtSignature":"sig-img-1"}]}}]}\n\n`,
            `data: {"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"audio/L16;codec=pcm;rate=24000","data":"${pcmB64}"},"thought_signature":"sig-tts-2"},{"fileData":{"mimeType":"video/mp4","fileUri":"https://cdn.example.com/clip.mp4"},"thoughtSignature":"sig-vid-3"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":40,"totalTokenCount":160}}\n\n`,
        ].join('');

        const chunks = [...parser.feed(sse), ...parser.flush()];
        const mediaChunks = chunks.filter((c) => c.type === 'media_part');
        expect(mediaChunks).toHaveLength(3);

        // 1. Image inlineData with thoughtSignature
        expect(mediaChunks[0].thoughtSignature).toBe('sig-img-1');
        expect(mediaChunks[0].media).toEqual({
            type: 'image',
            url: `data:image/png;base64,${pngB64}`,
            mimeType: 'image/png',
            inline: true,
            thoughtSignature: 'sig-img-1',
        });
        expect(mediaChunks[0].mediaPart).toEqual({
            type: 'image',
            data: pngB64,
            url: `data:image/png;base64,${pngB64}`,
            mimeType: 'image/png',
            thoughtSignature: 'sig-img-1',
        });

        // 2. Gemini TTS raw PCM wrapped into valid audio/wav data URL
        const expectedWavB64 = pcmBase64ToWavBase64(pcmB64, 'audio/L16;codec=pcm;rate=24000');
        expect(mediaChunks[1].media).toEqual({
            type: 'audio',
            url: `data:audio/wav;base64,${expectedWavB64}`,
            mimeType: 'audio/wav',
            inline: true,
            thoughtSignature: 'sig-tts-2',
        });
        const decodedWav = decodeBase64ToBytes(expectedWavB64);
        expect(readAscii(decodedWav, 0, 4)).toBe('RIFF');
        expect(readAscii(decodedWav, 8, 4)).toBe('WAVE');
        expect(new DataView(decodedWav.buffer).getUint32(24, true)).toBe(24000);

        // 3. Remote video fileData
        expect(mediaChunks[2].media).toEqual({
            type: 'video',
            url: 'https://cdn.example.com/clip.mp4',
            mimeType: 'video/mp4',
            inline: false,
            thoughtSignature: 'sig-vid-3',
        });

        // Folded result from both parser.getResult() and assembleStreamChunks()
        const folded = assembleStreamChunks(chunks);
        expect(folded.content).toBe('Here is your scene:');
        expect(folded.media).toHaveLength(3);
        expect(folded.mediaParts).toHaveLength(3);
        expect(parser.getResult().media).toEqual(folded.media);
        expect(parser.getResult().mediaParts).toEqual(folded.mediaParts);
    });

    it('parses non-streaming Gemini JSON responses with inlineData image + TTS PCM audio', () => {
        const pcmBytes = new Uint8Array([0x00, 0x01, 0x00, 0x02]);
        const pcmB64 = encodeBytesToBase64(pcmBytes);

        const resp = parseCompletionResponse(
            {
                candidates: [
                    {
                        content: {
                            parts: [
                                {
                                    inlineData: {
                                        mimeType: 'audio/L16;codec=pcm;rate=24000',
                                        data: pcmB64,
                                    },
                                    thoughtSignature: 'sig-nonstream-tts',
                                },
                            ],
                        },
                        finishReason: 'STOP',
                    },
                ],
                usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
            },
            'gemini',
        );

        expect(resp.content).toBe('');
        expect(resp.media).toHaveLength(1);
        expect(resp.media![0].type).toBe('audio');
        expect(resp.media![0].mimeType).toBe('audio/wav');
        expect(resp.media![0].url.startsWith('data:audio/wav;base64,')).toBe(true);
        expect(resp.media![0].thoughtSignature).toBe('sig-nonstream-tts');
        expect(resp.mediaParts![0]).toMatchObject({
            type: 'audio',
            mimeType: 'audio/wav',
            thoughtSignature: 'sig-nonstream-tts',
        });
    });

    it('parses OpenAI non-streaming & streaming audio, images, and multimodal content arrays', () => {
        // 1. Non-streaming OpenAI gpt-4o-audio-preview + images
        const wavBytes = pcmBytesToWavBytes(new Uint8Array([0x01, 0x02, 0x03, 0x04]), {
            sampleRate: 24000,
        });
        const wavB64 = encodeBytesToBase64(wavBytes);
        const nonStream = parseCompletionResponse(
            {
                choices: [
                    {
                        message: {
                            role: 'assistant',
                            content: null,
                            audio: {
                                id: 'audio_1',
                                data: wavB64,
                                format: 'wav',
                                transcript: 'Good evening, detective.',
                            },
                            images: [
                                {
                                    type: 'image_url',
                                    image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' },
                                },
                            ],
                        },
                        finish_reason: 'stop',
                    },
                ],
                usage: { prompt_tokens: 30, completion_tokens: 12 },
            },
            'openai',
        );

        expect(nonStream.content).toBe('Good evening, detective.');
        expect(nonStream.media).toHaveLength(2);
        expect(nonStream.media![0]).toMatchObject({
            type: 'audio',
            mimeType: 'audio/wav',
            url: `data:audio/wav;base64,${wavB64}`,
            caption: 'Good evening, detective.',
        });
        expect(nonStream.media![1]).toMatchObject({
            type: 'image',
            mimeType: 'image/png',
            url: 'data:image/png;base64,iVBORw0KGgo=',
        });

        // 2. Streaming OpenAI delta.audio split across multiple pcm16 chunks + delta.content array
        const pcmPart1 = encodeBytesToBase64(new Uint8Array([0x11, 0x00, 0x22, 0x00]));
        const pcmPart2 = encodeBytesToBase64(new Uint8Array([0x33, 0x00, 0x44, 0x00]));
        const parser = new SSEParser({ providerFormat: 'openai' });
        const sse = [
            `data: {"choices":[{"index":0,"delta":{"audio":{"id":"a1","format":"pcm16","data":"${pcmPart1}","transcript":"Hello "}}}]}\n\n`,
            `data: {"choices":[{"index":0,"delta":{"audio":{"data":"${pcmPart2}","transcript":"world!"}}}]}\n\n`,
            'data: {"choices":[{"index":0,"delta":{"content":[{"type":"video_url","video_url":{"url":"https://cdn.example.com/demo.mp4"}}]}}]}\n\n',
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
        ].join('');

        const chunks = [...parser.feed(sse), ...parser.flush()];
        const assembled = assembleStreamChunks(chunks);
        expect(assembled.content).toBe('Hello world!');
        expect(assembled.media).toHaveLength(2);

        const videoMedia = assembled.media!.find((m) => m.type === 'video');
        expect(videoMedia).toMatchObject({
            type: 'video',
            url: 'https://cdn.example.com/demo.mp4',
            inline: false,
        });

        const audioMedia = assembled.media!.find((m) => m.type === 'audio');
        expect(audioMedia?.mimeType).toBe('audio/wav');
        expect(audioMedia?.caption).toBe('Hello world!');
        const mergedWav = decodeBase64ToBytes(audioMedia!.url.split(',')[1]);
        expect(readAscii(mergedWav, 0, 4)).toBe('RIFF');
        expect(mergedWav.subarray(44)).toEqual(new Uint8Array([0x11, 0x00, 0x22, 0x00, 0x33, 0x00, 0x44, 0x00]));

        // 3. Non-streaming OpenAI array content parts (text + image_url + audio + video)
        const arrayResp = parseCompletionResponse(
            {
                choices: [
                    {
                        message: {
                            role: 'assistant',
                            content: [
                                { type: 'text', text: 'Attached media:' },
                                { type: 'image_url', image_url: { url: 'https://cdn.example.com/art.webp' } },
                                { type: 'audio', audio: { data: wavB64, format: 'wav' } },
                                { type: 'video', url: 'https://cdn.example.com/scene.webm', mime_type: 'video/webm' },
                            ],
                        },
                        finish_reason: 'stop',
                    },
                ],
            },
            'openai',
        );
        expect(arrayResp.content).toBe('Attached media:');
        expect(arrayResp.media?.map((m) => m.type)).toEqual(['image', 'audio', 'video']);
    });

    it('propagates media_part through FetchLLMTransport stream() JSON fallback and prevents silent mid-stream retries', async () => {
        const pngB64 = encodeBytesToBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
        const conn = makeConnection();

        // 1. JSON fallback inside stream() yields media_part
        const jsonTransport = new FetchLLMTransport({
            fetchImpl: async () =>
                new Response(
                    JSON.stringify({
                        candidates: [
                            {
                                content: {
                                    parts: [
                                        { text: 'Rendered' },
                                        {
                                            inlineData: { mimeType: 'image/png', data: pngB64 },
                                            thoughtSignature: 'sig-json-fallback',
                                        },
                                    ],
                                },
                                finishReason: 'STOP',
                            },
                        ],
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                ),
            connections: { [conn.id]: conn },
            retry: false,
        });

        const chunks: LLMStreamChunk[] = [];
        for await (const c of jsonTransport.stream({
            connectionId: conn.id,
            messages: [{ role: 'user', content: 'draw' }],
            tools: [],
        })) {
            chunks.push(c);
        }
        const mediaChunk = chunks.find((c) => c.type === 'media_part');
        expect(mediaChunk?.media?.url).toBe(`data:image/png;base64,${pngB64}`);
        expect(mediaChunk?.thoughtSignature).toBe('sig-json-fallback');

        // 2. Stream error AFTER yielding media_part does NOT retry silently
        const enc = new TextEncoder();
        const fetchSpy = vi.fn(async () => {
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(
                        enc.encode(
                            `data: {"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"image/png","data":"${pngB64}"}}]}}]}\n\n`,
                        ),
                    );
                },
                pull() {
                    return Promise.reject(new TypeError('connection dropped after media'));
                },
            });
            return new Response(body, {
                status: 200,
                headers: { 'Content-Type': 'text/event-stream' },
            });
        });

        const retryTransport = new FetchLLMTransport({
            fetchImpl: fetchSpy,
            connections: { [conn.id]: conn },
            retry: { maxAttempts: 3, initialDelayMs: 0, maxDelayMs: 0, backoffFactor: 1 },
        });

        const received: LLMStreamChunk[] = [];
        let caught: unknown;
        try {
            for await (const c of retryTransport.stream({
                connectionId: conn.id,
                messages: [{ role: 'user', content: 'draw' }],
                tools: [],
            })) {
                received.push(c);
            }
        } catch (err) {
            caught = err;
        }
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(received.filter((c) => c.type === 'media_part')).toHaveLength(1);
        expect(caught).toBeInstanceOf(LLMTransportError);
    });
});

describe('PayloadCompiler — Multi-turn Gemini thoughtSignature & Media Round-Trip', () => {
    const compiler = new PayloadCompiler();

    it('serializes canonical image/audio/video parts with thoughtSignature cleanly for Gemini multi-turn editing', () => {
        const messages: CanonicalMessage[] = [
            { role: 'user', content: 'Draw a red lighthouse.' },
            {
                role: 'assistant',
                content: [
                    { type: 'text', text: 'Here is the lighthouse.', thoughtSignature: 'sig-text-1' },
                    {
                        type: 'image',
                        data: 'iVBORw0KGgo=',
                        url: 'data:image/png;base64,iVBORw0KGgo=',
                        mimeType: 'image/png',
                        thoughtSignature: 'sig-img-2',
                    },
                    {
                        type: 'video',
                        data: '',
                        url: 'https://generativelanguage.googleapis.com/v1beta/files/vid123',
                        mimeType: 'video/mp4',
                        thoughtSignature: 'sig-vid-3',
                    },
                    {
                        type: 'audio',
                        data: 'UklGRg==',
                        mimeType: 'audio/wav',
                        thoughtSignature: 'sig-aud-4',
                    },
                ],
                toolCalls: [
                    {
                        id: 'call_1',
                        name: 'save_asset',
                        arguments: '{"slot":"cover"}',
                        thoughtSignature: 'sig-fn-5',
                    },
                ],
            },
            { role: 'tool', toolCallId: 'call_1', toolName: 'save_asset', content: '{"ok":true}' },
            { role: 'user', content: 'Make the sky stormy.' },
        ];

        const request: LLMRequest = {
            connectionId: 'conn-gemini',
            messages,
            tools: [],
            stream: false,
        };

        const compiled = compiler.compile(
            request,
            makeConnection({ promptPostProcessing: 'merge' }),
        );
        const contents = compiled.body.contents as Array<{
            role: string;
            parts: Array<Record<string, unknown>>;
        }>;

        expect(contents[1].role).toBe('model');
        expect(contents[1].parts).toEqual([
            { text: 'Here is the lighthouse.', thoughtSignature: 'sig-text-1' },
            {
                inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
                thoughtSignature: 'sig-img-2',
            },
            {
                fileData: {
                    mimeType: 'video/mp4',
                    fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/vid123',
                },
                thoughtSignature: 'sig-vid-3',
            },
            {
                inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' },
                thoughtSignature: 'sig-aud-4',
            },
            {
                functionCall: { name: 'save_asset', args: { slot: 'cover' } },
                thoughtSignature: 'sig-fn-5',
            },
        ]);
    });

    it('preserves text thoughtSignature when postProcessCanonicalMessages merges consecutive model messages', () => {
        const compiled = compiler.compile(
            {
                connectionId: 'conn-gemini',
                messages: [
                    { role: 'user', content: 'Edit' },
                    {
                        role: 'assistant',
                        content: [{ type: 'text', text: 'Part A', thoughtSignature: 'sig-a' }],
                    },
                    {
                        role: 'assistant',
                        content: [{ type: 'text', text: 'Part B', thoughtSignature: 'sig-b' }],
                    },
                    { role: 'user', content: 'Next' },
                ],
                tools: [],
                stream: false,
            },
            makeConnection({ promptPostProcessing: 'merge' }),
        );

        const contents = compiled.body.contents as Array<{
            role: string;
            parts: Array<Record<string, unknown>>;
        }>;
        expect(contents[1].parts).toEqual([
            { text: 'Part A', thoughtSignature: 'sig-a' },
            { text: 'Part B', thoughtSignature: 'sig-b' },
        ]);
    });

    it('compiles canonical image/audio/video parts safely for OpenAI and Anthropic without crashing', () => {
        const messages: CanonicalMessage[] = [
            {
                role: 'assistant',
                content: [
                    { type: 'text', text: 'Media turn' },
                    { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
                    { type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav' },
                    { type: 'audio', data: '', url: 'https://cdn.example.com/voice.mp3', mimeType: 'audio/mpeg' },
                    { type: 'video', data: '', url: 'https://cdn.example.com/clip.mp4', mimeType: 'video/mp4' },
                ],
            },
        ];

        const openaiOut = compiler.compile(
            { connectionId: 'oai', messages, tools: [], stream: false },
            makeConnection({
                providerFormat: 'openai',
                baseUrl: 'https://api.openai.com/v1',
                model: 'gpt-4o',
            }),
        );
        const oaiMsgs = openaiOut.body.messages as Array<{ content: Array<Record<string, unknown>> }>;
        expect(oaiMsgs[0].content).toEqual([
            { type: 'text', text: 'Media turn' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
            { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } },
            {
                type: 'file',
                file: { file_data: 'https://cdn.example.com/voice.mp3', mime_type: 'audio/mpeg' },
            },
            { type: 'video_url', video_url: { url: 'https://cdn.example.com/clip.mp4' } },
        ]);

        const anthropicOut = compiler.compile(
            { connectionId: 'ant', messages, tools: [], stream: false },
            makeConnection({
                providerFormat: 'anthropic',
                baseUrl: 'https://api.anthropic.com',
                model: 'claude-sonnet-4-5',
            }),
        );
        const antMsgs = anthropicOut.body.messages as Array<{
            role: string;
            content: Array<Record<string, unknown>>;
        }>;
        const assistantMsg = antMsgs.find((m) => m.role === 'assistant');
        expect(assistantMsg?.content).toEqual([
            { type: 'text', text: 'Media turn' },
            {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
            },
            {
                type: 'document',
                source: { type: 'base64', media_type: 'audio/wav', data: 'UklGRg==' },
            },
            {
                type: 'document',
                source: { type: 'url', url: 'https://cdn.example.com/voice.mp3' },
            },
            {
                type: 'document',
                source: { type: 'url', url: 'https://cdn.example.com/clip.mp4' },
            },
        ]);
    });
});
