import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type {
    AssistantSession,
    MediaAttachment,
    SideSessionInfo,
    SideSessionTranscriptEntry,
} from '@/core/types';
import { registerAssistantView } from '@/ui/assistant';
import { MediaAttachmentGallery, sanitizeMediaUrl } from '@/ui/components';
import { AgenticAppShell } from '@/ui/shell';
import { registerSideGenView } from '@/ui/sidegen';
import {
    AppStore,
    AppStoreProvider,
    type AssistantRuntimeBridge,
    type SideGenRuntimeBridge,
    createMockBackgroundTasks,
    createMockSettings,
    createMockTraces,
    createMockUIServices,
} from '@/ui/store';

// Valid tiny 1x1 PNG & minimal 44-byte RIFF/WAVE base64 fixtures for real browser rendering
const SAMPLE_PNG_DATA_URL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8L8AAAAASUVORK5CYII=';
const SAMPLE_WAV_DATA_URL =
    'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQQAAAAAAAAA';
const SAMPLE_VIDEO_DATA_URL = 'data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28y';

function nextAnimationFrame(): Promise<void> {
    return new Promise((resolve) => {
        requestAnimationFrame(() => resolve());
    });
}

async function settleLayout(frames = 4): Promise<void> {
    for (let i = 0; i < frames; i += 1) {
        await nextAnimationFrame();
    }
}

function isElementVisible(el: Element | null): boolean {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && el.getClientRects().length > 0;
}

function getShellShadowRoot(): { dialog: HTMLDialogElement; shadowRoot: ShadowRoot } {
    const dialog = document.querySelector('dialog#agentic-app') as HTMLDialogElement | null;
    if (!dialog) throw new Error('Expected <dialog id="agentic-app">');
    const host = dialog.querySelector('[data-agentic-shadow-host="true"]') as HTMLDivElement | null;
    if (!host?.shadowRoot) throw new Error('Expected ShadowRoot');
    return { dialog, shadowRoot: host.shadowRoot };
}

describe('Studio Media Renderer UI — MediaAttachmentGallery, Assistant MessageBubble & SideSessionsPane', () => {
    let mountContainer: HTMLDivElement;

    beforeEach(() => {
        registerAssistantView();
        registerSideGenView();
        mountContainer = document.createElement('div');
        document.body.appendChild(mountContainer);
    });

    afterEach(async () => {
        render(null, mountContainer);
        mountContainer.remove();
        await page.viewport(1280, 800);
    });

    it('sanitizes unsafe URLs and allows safe data/http(s)/blob/relative URLs', () => {
        expect(sanitizeMediaUrl('javascript:alert(1)')).toBeNull();
        expect(sanitizeMediaUrl('  JaVa\tScRiPt:alert(1)')).toBeNull();
        expect(sanitizeMediaUrl('vbscript:msgbox(1)')).toBeNull();
        expect(sanitizeMediaUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
        expect(sanitizeMediaUrl('data:application/javascript;base64,YWxlcnQoMSk=')).toBeNull();
        expect(sanitizeMediaUrl('//evil.example/a.png')).toBeNull();

        expect(sanitizeMediaUrl(SAMPLE_PNG_DATA_URL)).toBe(SAMPLE_PNG_DATA_URL);
        expect(sanitizeMediaUrl(SAMPLE_WAV_DATA_URL)).toBe(SAMPLE_WAV_DATA_URL);
        expect(sanitizeMediaUrl('https://cdn.example.com/art.png')).toBe('https://cdn.example.com/art.png');
        expect(sanitizeMediaUrl('blob:https://localhost/1234')).toBe('blob:https://localhost/1234');
        expect(sanitizeMediaUrl('/assets/pic.png')).toBe('/assets/pic.png');
    });

    it('renders image, audio, and video attachments inside Assistant MessageBubble with lightbox zoom, downloads, URL sanitization, and mobile compliance', async () => {
        await page.viewport(1280, 800);

        const mediaItems: MediaAttachment[] = [
            {
                type: 'image',
                url: SAMPLE_PNG_DATA_URL,
                mimeType: 'image/png',
                name: 'lighthouse.png',
                caption: '雾港灯塔草图',
                inline: true,
                thoughtSignature: 'sig-ui-1',
            },
            {
                type: 'audio',
                url: SAMPLE_WAV_DATA_URL,
                mimeType: 'audio/wav',
                name: 'voice-line.wav',
                caption: '三声雾笛响起。',
                inline: true,
            },
            {
                type: 'video',
                url: SAMPLE_VIDEO_DATA_URL,
                mimeType: 'video/mp4',
                name: 'harbor-clip.mp4',
                inline: true,
            },
            {
                // Unsafe URL must be filtered out completely!
                type: 'image',
                url: 'javascript:alert("xss")',
                name: 'evil.png',
            },
        ];

        const session: AssistantSession = {
            id: 'ast_media_1',
            title: '多模态媒体测试',
            mode: 'chat',
            stAdminEnabled: false,
            autoApproveAuthor: false,
            connectionId: 'inherit',
            updatedAt: 1732327000000,
            messages: [
                {
                    id: 'm_user_1',
                    role: 'user',
                    content: '生成灯塔概念图和语音',
                    timestamp: 1732326900000,
                },
                {
                    id: 'm_ast_1',
                    role: 'assistant',
                    content: '已为你生成概念图、配音与短片：',
                    media: mediaItems,
                    timestamp: 1732327000000,
                },
            ],
        };

        const runtime: AssistantRuntimeBridge = {
            listSessions: () => [structuredClone(session)],
            createSession: async () => structuredClone(session),
            sendPrompt: async () => session.messages[1],
            decideApproval: async () => null,
            retryApproval: async () => null,
            applyUndo: async () => true,
        };

        const store = new AppStore({
            initialSettings: createMockSettings(),
            initialTraces: createMockTraces(),
            initialBackgroundTasks: createMockBackgroundTasks(),
            services: createMockUIServices(),
            assistantRuntime: runtime,
        });
        store.setAssistantSessions([session]);
        store.openConsole('assistant', { assistantSessionId: session.id });

        render(
            <AppStoreProvider store={store}>
                <AgenticAppShell />
            </AppStoreProvider>,
            mountContainer,
        );
        await settleLayout();

        const { dialog, shadowRoot } = getShellShadowRoot();

        // Gallery renders 3 safe cards (unsafe javascript: item is dropped)
        const gallery = shadowRoot.querySelector('[data-media-gallery="m_ast_1"]');
        expect(gallery).not.toBeNull();
        const cards = gallery!.querySelectorAll('[data-media-card]');
        expect(cards).toHaveLength(3);

        // Verify Image card + lightbox zoom
        const imgEl = gallery!.querySelector('img.ag-media-img') as HTMLImageElement | null;
        expect(imgEl).not.toBeNull();
        expect(imgEl!.src).toBe(SAMPLE_PNG_DATA_URL);

        // Verify Audio card (<audio controls preload="metadata"> + WAV badge + caption)
        const audioEl = gallery!.querySelector('audio.ag-media-audio') as HTMLAudioElement | null;
        expect(audioEl).not.toBeNull();
        expect(audioEl!.controls).toBe(true);
        expect(audioEl!.getAttribute('preload')).toBe('metadata');
        expect(audioEl!.getAttribute('src')).toBe(SAMPLE_WAV_DATA_URL);
        expect(gallery!.textContent).toContain('WAV');
        expect(gallery!.textContent).toContain('三声雾笛响起。');

        // Verify Video card (<video controls playsInline preload="metadata">)
        const videoEl = gallery!.querySelector('video.ag-media-video') as HTMLVideoElement | null;
        expect(videoEl).not.toBeNull();
        expect(videoEl!.controls).toBe(true);
        expect(videoEl!.hasAttribute('playsinline')).toBe(true);
        expect(videoEl!.getAttribute('preload')).toBe('metadata');

        // Verify all download links exist and have valid filenames
        const downloadLinks = Array.from(
            gallery!.querySelectorAll('a[data-media-download-btn]'),
        ) as HTMLAnchorElement[];
        expect(downloadLinks).toHaveLength(3);
        expect(downloadLinks[0].getAttribute('download')).toBe('lighthouse.png');
        expect(downloadLinks[1].getAttribute('download')).toBe('voice-line.wav');
        expect(downloadLinks[2].getAttribute('download')).toBe('harbor-clip.mp4');

        // Click image preview -> opens ShadowModal lightbox
        const previewBtn = gallery!.querySelector('[data-media-preview-btn="0"]') as HTMLButtonElement;
        await userEvent.click(previewBtn);
        await settleLayout();

        const lightbox = shadowRoot.querySelector('[data-media-lightbox="true"]');
        expect(lightbox).not.toBeNull();
        const lightboxImg = lightbox!.querySelector('img.ag-media-lightbox-img') as HTMLImageElement;
        expect(lightboxImg.src).toBe(SAMPLE_PNG_DATA_URL);

        // Close lightbox via Escape or close button
        const closeBtn = shadowRoot.querySelector('.ag-modal-footer button') as HTMLButtonElement;
        await userEvent.click(closeBtn);
        await settleLayout();
        expect(shadowRoot.querySelector('[data-media-lightbox="true"]')).toBeNull();

        // Switch to Light theme + Mobile 390x844 viewport and verify >= 40x40 touch targets & zero horizontal overflow
        await store.setThemeMode('light');
        await page.viewport(390, 844);
        await settleLayout(6);

        const mobileGallery = shadowRoot.querySelector('[data-media-gallery="m_ast_1"]')!;
        const interactiveControls = Array.from(
            mobileGallery.querySelectorAll('button, a.ag-media-action-btn'),
        ).filter(isElementVisible);
        expect(interactiveControls.length).toBeGreaterThanOrEqual(4);
        for (const ctrl of interactiveControls) {
            const rect = ctrl.getBoundingClientRect();
            expect(rect.width).toBeGreaterThanOrEqual(40);
            expect(rect.height).toBeGreaterThanOrEqual(40);
        }
        expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth + 1);
        expect(mobileGallery.scrollWidth).toBeLessThanOrEqual(mobileGallery.clientWidth + 1);
    });

    it('renders MediaAttachmentGallery inside SideSessionsPane read-only transcript modal', async () => {
        await page.viewport(1280, 800);

        const sideSession: SideSessionInfo = {
            id: 'side:voice-art',
            title: '线外语音与概念图',
            scope: 'branch',
            systemPrompt: '你是线外媒体助手',
            connectionId: 'inherit',
            watermark: { high: 16000, low: 8000 },
            anchor: { messageId: 1, swipeId: 0 },
            turns: 1,
            estimatedTokens: 320,
            lastCacheHitRate: '80.0%',
            createdAt: 1732326000000,
            updatedAt: 1732327000000,
        };

        const transcript: SideSessionTranscriptEntry[] = [
            { role: 'system', content: '你是线外媒体助手' },
            { role: 'user', content: '生成配音和图片' },
            {
                role: 'assistant',
                content: '已完成线外生成：',
                media: [
                    {
                        type: 'image',
                        url: SAMPLE_PNG_DATA_URL,
                        mimeType: 'image/png',
                        name: 'side-sketch.png',
                    },
                    {
                        type: 'audio',
                        url: SAMPLE_WAV_DATA_URL,
                        mimeType: 'audio/wav',
                        name: 'side-tts.wav',
                    },
                ],
            },
        ];

        const sideGenRuntime = {
            runOnce: vi.fn(),
            createSession: vi.fn(),
            send: vi.fn(),
            getSession: vi.fn(async () => sideSession),
            listSessions: vi.fn(async () => [sideSession]),
            getTranscript: vi.fn(async () => transcript),
            compactSession: vi.fn(async () => ({ compacted: false, estimatedTokens: 320 })),
            deleteSession: vi.fn(async () => true),
            clues: {
                list: vi.fn(async () => []),
                read: vi.fn(async () => null),
                write: vi.fn(),
                delete: vi.fn(async () => true),
                setDelivery: vi.fn(),
                setStatus: vi.fn(),
                exportToWorldInfo: vi.fn(),
            },
        } as unknown as SideGenRuntimeBridge;

        const store = new AppStore({
            initialSettings: createMockSettings(),
            initialTraces: createMockTraces(),
            initialBackgroundTasks: createMockBackgroundTasks(),
            services: createMockUIServices(),
            sideGenRuntime,
        });
        store.setSideSessions([sideSession]);
        store.openConsole('sidegen', { sideGenSubTab: 'sessions' });

        render(
            <AppStoreProvider store={store}>
                <AgenticAppShell />
            </AppStoreProvider>,
            mountContainer,
        );
        await settleLayout();

        const { shadowRoot } = getShellShadowRoot();
        const buttons = Array.from(shadowRoot.querySelectorAll('button'));
        const viewTranscriptBtn = buttons.find((b) => b.textContent?.includes('查看记录'));
        expect(viewTranscriptBtn).toBeDefined();
        await userEvent.click(viewTranscriptBtn!);
        await settleLayout();

        const transcriptGallery = shadowRoot.querySelector('[data-media-gallery="side:voice-art:2"]');
        expect(transcriptGallery).not.toBeNull();
        expect(transcriptGallery!.querySelectorAll('[data-media-card="image"]')).toHaveLength(1);
        expect(transcriptGallery!.querySelectorAll('[data-media-card="audio"]')).toHaveLength(1);
    });

    it('renders nothing when media list is empty or contains only unsafe URLs', async () => {
        render(
            <MediaAttachmentGallery
                media={[{ type: 'image', url: 'javascript:void(0)' }]}
                contextId="empty-test"
            />,
            mountContainer,
        );
        await settleLayout();
        expect(mountContainer.querySelector('[data-media-gallery]')).toBeNull();
    });
});
