import { describe, expect, it } from 'vitest';
import type { LLMRequest, LLMResponse, LLMStreamChunk, LLMTransport } from '@/core/bridge';
import { createDefaultConnection } from '@/core/config';
import { SideGenService, SideSessionStore } from '@/core/sidegen';
import type { CanonicalContentPart, MediaAttachment } from '@/core/types';
import { createOffMainlineTestBridge } from '../../fixtures/off-mainline-fixtures';

class MediaMockTransport implements LLMTransport {
    public readonly requests: LLMRequest[] = [];
    private readonly queue: Array<{
        response?: LLMResponse;
        chunks?: LLMStreamChunk[];
    }>;

    constructor(
        queue: Array<{
            response?: LLMResponse;
            chunks?: LLMStreamChunk[];
        }>,
    ) {
        this.queue = [...queue];
    }

    async complete(request: LLMRequest): Promise<LLMResponse> {
        this.requests.push(request);
        const next = this.queue.shift();
        if (!next?.response) {
            throw new Error('Unexpected complete() call');
        }
        return next.response;
    }

    async *stream(request: LLMRequest): AsyncIterable<LLMStreamChunk> {
        this.requests.push(request);
        const next = this.queue.shift();
        if (!next?.chunks) {
            throw new Error('Unexpected stream() call');
        }
        for (const chunk of next.chunks) {
            yield chunk;
        }
    }
}

describe('SideGenService & SideSessionStore — Media Output Propagation', () => {
    it('propagates media on runOnce() for both non-streaming and streaming (including media-only responses)', async () => {
        const bridge = createOffMainlineTestBridge();
        const imgMedia: MediaAttachment = {
            type: 'image',
            url: 'data:image/png;base64,iVBORw0KGgo=',
            mimeType: 'image/png',
            inline: true,
            thoughtSignature: 'sig-once-img',
        };
        const audioMedia: MediaAttachment = {
            type: 'audio',
            url: 'data:audio/wav;base64,UklGRg==',
            mimeType: 'audio/wav',
            caption: 'Spoken cue',
            inline: true,
        };

        const nonStreamConn = createDefaultConnection({
            id: 'conn-nonstream',
            stream: false,
            providerFormat: 'gemini',
            model: 'gemini-2.5-flash-image',
        });
        const streamConn = createDefaultConnection({
            id: 'conn-stream',
            stream: true,
            providerFormat: 'gemini',
            model: 'gemini-2.5-flash-preview-tts',
        });

        const transport = new MediaMockTransport([
            {
                response: {
                    content: 'Generated portrait',
                    toolCalls: [],
                    media: [imgMedia],
                    mediaParts: [
                        {
                            type: 'image',
                            data: 'iVBORw0KGgo=',
                            url: imgMedia.url,
                            mimeType: 'image/png',
                            thoughtSignature: 'sig-once-img',
                        },
                    ],
                    usage: {
                        inputTokens: 100,
                        cachedTokens: 0,
                        outputTokens: 30,
                        totalTokens: 130,
                        cacheHitRate: 0,
                    },
                    finishReason: 'STOP',
                },
            },
            {
                // Pure TTS audio response with empty text must NOT trigger EMPTY_RESPONSE!
                chunks: [
                    {
                        type: 'media_part',
                        media: audioMedia,
                        mediaPart: {
                            type: 'audio',
                            data: 'UklGRg==',
                            url: audioMedia.url,
                            mimeType: 'audio/wav',
                        },
                    },
                    {
                        type: 'usage',
                        usage: {
                            inputTokens: 40,
                            cachedTokens: 0,
                            outputTokens: 12,
                            totalTokens: 52,
                            cacheHitRate: 0,
                        },
                    },
                    { type: 'done', finishReason: 'STOP' },
                ],
            },
        ]);

        const service = new SideGenService({
            bridge,
            transport,
            resolveConnection: (id) =>
                id === 'conn-stream' ? streamConn : nonStreamConn,
        });

        const res1 = await service.runOnce({
            prompt: 'Draw portrait',
            connectionId: 'conn-nonstream',
        });
        expect(res1.text).toBe('Generated portrait');
        expect(res1.media).toEqual([imgMedia]);

        const res2 = await service.runOnce({
            prompt: 'Read aloud',
            connectionId: 'conn-stream',
        });
        expect(res2.text).toBe('');
        expect(res2.media).toEqual([audioMedia]);
    });

    it('persists transcript media across reloadFromHost, echoes thoughtSignature on next turn, and rolls back cleanly on branch switch', async () => {
        const bridge = createOffMainlineTestBridge(); // anchor 1#0
        const img1: MediaAttachment = {
            type: 'image',
            url: 'data:image/png;base64,iVBORw0KGgo=',
            mimeType: 'image/png',
            name: 'lighthouse-v1.png',
            caption: 'Version 1',
            inline: true,
            thoughtSignature: 'sig-turn-1',
        };
        const img1Part: CanonicalContentPart = {
            type: 'image',
            data: 'iVBORw0KGgo=',
            url: img1.url,
            mimeType: 'image/png',
            filename: 'lighthouse-v1.png',
            thoughtSignature: 'sig-turn-1',
        };
        const img2: MediaAttachment = {
            type: 'image',
            url: 'data:image/png;base64,AAAA',
            mimeType: 'image/png',
            name: 'lighthouse-v2.png',
            inline: true,
            thoughtSignature: 'sig-turn-2',
        };
        const img2Part: CanonicalContentPart = {
            type: 'image',
            data: 'AAAA',
            url: img2.url,
            mimeType: 'image/png',
            filename: 'lighthouse-v2.png',
            thoughtSignature: 'sig-turn-2',
        };

        const streamConn = createDefaultConnection({
            id: 'conn-gem-stream',
            stream: true,
            providerFormat: 'gemini',
            model: 'gemini-2.5-flash-image',
        });

        const transport = new MediaMockTransport([
            {
                chunks: [
                    { type: 'text_delta', textDelta: 'First draft ready.' },
                    { type: 'media_part', media: img1, mediaPart: img1Part, thoughtSignature: 'sig-turn-1' },
                    { type: 'done', finishReason: 'STOP' },
                ],
            },
            {
                chunks: [
                    { type: 'text_delta', textDelta: 'Updated with storm clouds.' },
                    { type: 'media_part', media: img2, mediaPart: img2Part, thoughtSignature: 'sig-turn-2' },
                    { type: 'done', finishReason: 'STOP' },
                ],
            },
        ]);

        const service = new SideGenService({
            bridge,
            transport,
            resolveConnection: () => streamConn,
        });

        await service.createSession({
            id: 'studio:art',
            title: '插画共创',
            scope: 'branch',
            systemPrompt: '你是插画助手。',
            connectionId: 'conn-gem-stream',
        });

        // Turn 1 at anchor 1#0
        const r1 = await service.send('studio:art', '画一座灯塔');
        expect(r1.text).toBe('First draft ready.');
        expect(r1.media).toEqual([img1]);

        // Advance main chat to msg 2 (2#0) and send Turn 2
        bridge.pushMessage({ name: '调查员', isUser: true, mes: '继续前进', swipeId: 0 });
        const r2 = await service.send('studio:art', '加上暴风雨');
        expect(r2.media).toEqual([img2]);

        // Verify Turn 2 request echoed Turn 1's image part + thoughtSignature back for Gemini multi-turn editing
        const turn2AssistantMsg = transport.requests[1].messages.find((m) => m.role === 'assistant');
        expect(Array.isArray(turn2AssistantMsg?.content)).toBe(true);
        const turn2Parts = turn2AssistantMsg!.content as CanonicalContentPart[];
        expect(turn2Parts).toContainEqual(img1Part);

        // Reload fresh SideSessionStore + SideGenService from host metadata and verify media persisted
        const reloadedStore = new SideSessionStore({ bridge });
        const reloadedService = new SideGenService({
            bridge,
            transport,
            sessionStore: reloadedStore,
        });

        const transcriptBeforeRollback = await reloadedService.getTranscript('studio:art');
        expect(transcriptBeforeRollback).toHaveLength(5);
        expect(transcriptBeforeRollback[2]).toEqual({
            role: 'assistant',
            content: 'First draft ready.',
            media: [img1],
        });
        expect(transcriptBeforeRollback[4]).toEqual({
            role: 'assistant',
            content: 'Updated with storm clouds.',
            media: [img2],
        });

        // Swipe msg 2 to swipe 1 (2#1) -> rolls back to ancestor 1#0, discarding Turn 2's media while preserving Turn 1's media
        bridge.chat[2].swipeId = 1;
        reloadedService.onBranchChanged({ messageId: 2, swipeId: 1 });
        const transcriptAfterRollback = await reloadedService.getTranscript('studio:art');
        expect(transcriptAfterRollback).toHaveLength(3);
        expect(transcriptAfterRollback[2]).toEqual({
            role: 'assistant',
            content: 'First draft ready.',
            media: [img1],
        });
    });
});
