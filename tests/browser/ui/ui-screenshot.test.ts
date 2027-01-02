import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureUiScreenshot } from '@/host/ui-screenshot';

function makeTarget(): HTMLDivElement {
    const target = document.createElement('div');
    target.id = 'ui-shot-target';
    target.style.width = '400px';
    target.style.height = '200px';
    target.style.boxSizing = 'border-box';
    target.style.background = '#18181b';
    target.style.color = '#f4f4f5';
    target.style.fontFamily = 'sans-serif';
    target.style.fontSize = '20px';
    target.style.padding = '16px';
    target.textContent = 'HP 100 / 100';
    return target;
}

function expectPngDataUrl(dataUrl: string | undefined): void {
    expect(dataUrl).toBeTruthy();
    expect(dataUrl!.startsWith('data:image/png;base64,')).toBe(true);
    expect(dataUrl!.length).toBeGreaterThan(500);
}

describe('ui-screenshot DOM rasterizer', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        document.body.style.margin = '0';
        document.body.style.background = '#111111';
    });

    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('captures a selector element into PNG plus JPEG thumbnail', async () => {
        const target = makeTarget();
        document.body.appendChild(target);

        const result = await captureUiScreenshot({
            target: 'selector',
            selector: '#ui-shot-target',
            width: 400,
            height: 200,
            waitMs: 0,
        });

        expect(result.ok, result.error).toBe(true);
        expect(result.width).toBe(400);
        expect(result.height).toBe(200);
        expect(result.mimeType).toBe('image/png');
        expectPngDataUrl(result.dataUrl);
        expect(result.thumbnailDataUrl?.startsWith('data:image/jpeg;base64,')).toBe(true);
        expect(result.thumbnailDataUrl!.length).toBeGreaterThan(100);
        expect(result.warnings).toBeUndefined();
    });

    it('renders preview HTML with the JS-Slash-Runner shim and expands content height', async () => {
        const html = `<!DOCTYPE html><html><head><style>
            body { margin: 0; background: #101014; color: #fafafa; font-family: sans-serif; }
            .tall { height: 760px; padding: 12px; box-sizing: border-box; }
        </style></head><body>
            <div class="tall"><span id="out">loading</span></div>
            <script>
                const hp = getVariables({ type: 'message' }).hp;
                document.getElementById('out').textContent = 'HP ' + hp;
            </script>
        </body></html>`;

        const result = await captureUiScreenshot({
            target: 'preview',
            html,
            width: 360,
            height: 300,
            theme: 'dark',
            waitMs: 20,
        });

        expect(result.ok, result.error).toBe(true);
        expect(result.width).toBe(360);
        expect(result.height).toBeGreaterThanOrEqual(700);
        expectPngDataUrl(result.dataUrl);
    });

    it('captures a rendered chat message including embedded status-bar iframe content', async () => {
        const chat = document.createElement('div');
        chat.id = 'chat';
        const mes = document.createElement('div');
        mes.className = 'mes';
        mes.setAttribute('mesid', '0');
        const mesText = document.createElement('div');
        mesText.className = 'mes_text';
        mesText.style.width = '480px';
        mesText.style.boxSizing = 'border-box';
        mesText.style.background = '#1e1e2e';
        mesText.style.color = '#cdd6f4';
        mesText.style.padding = '12px';

        const iframe = document.createElement('iframe');
        iframe.style.width = '420px';
        iframe.style.height = '120px';
        iframe.style.border = '0';
        iframe.srcdoc =
            '<!DOCTYPE html><html><body style="margin:0;background:#313244;color:#f5e0dc;font-family:sans-serif">' +
            '<div style="padding:12px">Status Bar Ready</div></body></html>';
        mesText.appendChild(iframe);
        mes.appendChild(mesText);
        chat.appendChild(mes);
        document.body.appendChild(chat);

        const result = await captureUiScreenshot({
            target: 'message',
            messageId: 0,
            waitMs: 40,
        });

        expect(result.ok, result.error).toBe(true);
        expect(result.width).toBe(480);
        expect(result.height).toBeGreaterThanOrEqual(120);
        expectPngDataUrl(result.dataUrl);
        expect(result.warnings ?? []).not.toContain(
            'A cross-origin or unloaded iframe was replaced with an empty placeholder.',
        );
    });

    it('returns structured errors for missing elements and invalid selectors', async () => {
        const missing = await captureUiScreenshot({
            target: 'selector',
            selector: '#does-not-exist',
            waitMs: 0,
        });
        expect(missing.ok).toBe(false);
        expect(missing.error).toContain('No element matches selector');

        const invalid = await captureUiScreenshot({
            target: 'selector',
            selector: '###',
            waitMs: 0,
        });
        expect(invalid.ok).toBe(false);
        expect(invalid.error).toContain('Invalid CSS selector');

        const missingMessage = await captureUiScreenshot({
            target: 'message',
            messageId: 99,
            waitMs: 0,
        });
        expect(missingMessage.ok).toBe(false);
        expect(missingMessage.error).toContain('Message #99 is not rendered');

        const emptyPreview = await captureUiScreenshot({
            target: 'preview',
            html: '   ',
        });
        expect(emptyPreview.ok).toBe(false);
        expect(emptyPreview.error).toContain('requires non-empty html');
    });
});
