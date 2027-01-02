import type { UiScreenshotRequest, UiScreenshotResult } from '@/core/types';

const DEFAULT_PREVIEW_WIDTH = 800;
const DEFAULT_PREVIEW_HEIGHT = 600;
const MAX_CAPTURE_WIDTH = 1200;
const MAX_CAPTURE_HEIGHT = 4000;
const MAX_CAPTURE_PIXELS = 4_000_000;
const MAX_RENDER_SCALE = 2;
const THUMBNAIL_MAX_WIDTH = 360;
const DEFAULT_WAIT_MS = 400;
const IFRAME_LOAD_TIMEOUT_MS = 5000;
const IFRAME_CONTENT_TIMEOUT_MS = 2500;
const SVG_LOAD_TIMEOUT_MS = 15000;

const DARK_BACKGROUND = '#1e1e1e';
const LIGHT_BACKGROUND = '#ffffff';

export interface CaptureUiScreenshotOptions {
    luminance?: 'dark' | 'light';
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextFrame(): Promise<void> {
    return new Promise((resolve) => {
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => resolve());
        } else {
            setTimeout(resolve, 16);
        }
    });
}

function waitForEvent(target: EventTarget, event: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
        let done = false;
        const timer = setTimeout(() => finish(), timeoutMs);
        function finish(): void {
            if (done) {
                return;
            }
            done = true;
            clearTimeout(timer);
            target.removeEventListener(event, finish);
            resolve();
        }
        target.addEventListener(event, finish, { once: true });
    });
}

function resolveTheme(request: UiScreenshotRequest, options: CaptureUiScreenshotOptions): 'dark' | 'light' {
    if (request.theme === 'dark' || request.theme === 'light') {
        return request.theme;
    }
    if (options.luminance) {
        return options.luminance;
    }
    return document.body?.classList.contains('light') ? 'light' : 'dark';
}

function themeBackground(theme: 'dark' | 'light'): string {
    return theme === 'light' ? LIGHT_BACKGROUND : DARK_BACKGROUND;
}

function collectHostThemeCss(): string {
    const rootStyle = getComputedStyle(document.documentElement);
    const declarations: string[] = [];
    for (let i = 0; i < rootStyle.length; i += 1) {
        const prop = rootStyle[i];
        if (prop.startsWith('--')) {
            const value = rootStyle.getPropertyValue(prop).trim();
            if (value) {
                declarations.push(`${prop}:${value};`);
            }
        }
    }
    const bodyStyle = document.body ? getComputedStyle(document.body) : null;
    if (bodyStyle) {
        declarations.push(
            `font-family:${bodyStyle.fontFamily};`,
            `font-size:${bodyStyle.fontSize};`,
            `line-height:${bodyStyle.lineHeight};`,
        );
    }
    return `:root{${declarations.join('')}}`;
}

const PREVIEW_SHIM_SCRIPT = `(function(){
  var listeners = {};
  var vars = { message: { hp: 100, favorability: 50 }, chat: {}, global: {} };
  var msgId = 0;
  function scopeOf(option) {
    if (!option || !option.type) return 'message';
    return option.type;
  }
  function getVars(option) {
    var scope = scopeOf(option);
    if (scope === 'chat') return Object.assign({}, vars.chat);
    if (scope === 'global') return Object.assign({}, vars.global);
    return Object.assign({}, vars.message);
  }
  function replaceVars(next, option) {
    var scope = scopeOf(option);
    var copy = (next && typeof next === 'object') ? Object.assign({}, next) : {};
    if (scope === 'chat') vars.chat = copy;
    else if (scope === 'global') vars.global = copy;
    else vars.message = copy;
    return true;
  }
  function mergeVars(patch, option, onlyMissing) {
    var current = getVars(option);
    if (patch && typeof patch === 'object') {
      Object.keys(patch).forEach(function(key){
        if (onlyMissing && Object.prototype.hasOwnProperty.call(current, key)) return;
        current[key] = patch[key];
      });
    }
    replaceVars(current, option);
    return current;
  }
  window.getCurrentMessageId = function(){ return msgId; };
  window.getIframeName = function(){ return 'TH-message--0--0'; };
  window.getVariables = function(option){ return getVars(option); };
  window.getAllVariables = function(){
    return Object.assign({}, vars.global, vars.chat, vars.message);
  };
  window.replaceVariables = function(next, option){ return replaceVars(next, option); };
  window.updateVariablesWith = function(updater, option){
    var current = getVars(option);
    var next = typeof updater === 'function' ? updater(current) : current;
    replaceVars(next, option);
    return next;
  };
  window.insertOrAssignVariables = function(patch, option){ return mergeVars(patch, option, false); };
  window.insertVariables = function(patch, option){ return mergeVars(patch, option, true); };
  window.deleteVariable = function(key, option){
    var current = getVars(option);
    delete current[key];
    replaceVars(current, option);
    return true;
  };
  window.eventOn = function(name, fn){ (listeners[name] || (listeners[name] = [])).push(fn); };
  window.eventOnce = function(name, fn){
    var wrapper = function(){
      window.eventRemoveListener(name, wrapper);
      return fn.apply(null, arguments);
    };
    window.eventOn(name, wrapper);
  };
  window.eventEmit = function(name){
    var args = Array.prototype.slice.call(arguments, 1);
    (listeners[name] || []).slice().forEach(function(fn){ try { fn.apply(null, args); } catch (err) {} });
    return true;
  };
  window.eventRemoveListener = function(name, fn){
    var list = listeners[name];
    if (!list) return;
    var idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  };
  window.eventClearAll = function(){ listeners = {}; };
  window.triggerSlash = function(){ return Promise.resolve(''); };
  window.reloadIframe = function(){};
  window.toastr = window.toastr || { success: function(){}, info: function(){}, warning: function(){}, error: function(){} };
  window.tavern_events = window.tavern_events || new Proxy({}, { get: function(_t, prop){ return String(prop); } });
})();`;

function injectIntoPreviewHtml(html: string, theme: 'dark' | 'light'): string {
    const headInjection =
        `<style>${collectHostThemeCss()}</style>` +
        `<script>${PREVIEW_SHIM_SCRIPT}</script>`;
    const hasDocumentMarkers = /<html[\s>]|<head[\s>]|<body[\s>]/i.test(html);
    if (!hasDocumentMarkers) {
        return `<!DOCTYPE html><html><head><meta charset="utf-8">${headInjection}` +
            `<style>html,body{margin:0;padding:0;background:${themeBackground(theme)};}</style></head>` +
            `<body>${html}</body></html>`;
    }

    if (/<head[^>]*>/i.test(html)) {
        return html.replace(/<head[^>]*>/i, (match) => `${match}${headInjection}`);
    }
    if (/<html[^>]*>/i.test(html)) {
        return html.replace(/<html[^>]*>/i, (match) => `${match}<head>${headInjection}</head>`);
    }
    return `${headInjection}${html}`;
}

function resolveMessageElement(messageId: number): HTMLElement | null {
    return document.querySelector<HTMLElement>(
        `#chat .mes[mesid="${messageId}"] .mes_text`,
    ) ?? document.querySelector<HTMLElement>(`#chat .mes[mesid="${messageId}"]`);
}

async function waitForIframes(root: Document | Element, timeoutMs: number): Promise<void> {
    const iframes = Array.from(root.querySelectorAll('iframe'));
    if (iframes.length === 0) {
        return;
    }

    await Promise.all(
        iframes.map(async (iframe) => {
            const doc = iframe.contentDocument;
            if (!doc) {
                return;
            }
            if (doc.readyState === 'loading') {
                await waitForEvent(iframe, 'load', timeoutMs);
            }
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const body = doc.body;
                if (body && (body.childElementCount > 0 || (body.textContent ?? '').trim().length > 0)) {
                    break;
                }
                await delay(80);
            }
        }),
    );
}

async function waitForImages(root: Document | Element, timeoutMs: number): Promise<void> {
    const images = Array.from(root.querySelectorAll('img'));
    await Promise.all(
        images.map(async (img) => {
            if (img.complete) {
                return;
            }
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, timeoutMs);
                const done = () => {
                    clearTimeout(timer);
                    resolve();
                };
                img.addEventListener('load', done, { once: true });
                img.addEventListener('error', done, { once: true });
            });
        }),
    );
}

function blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
        reader.readAsDataURL(blob);
    });
}

async function inlineUrlToDataUrl(url: string): Promise<string | null> {
    if (!url || url.startsWith('data:')) {
        return url.startsWith('data:') ? url : null;
    }
    try {
        const response = await fetch(url, { credentials: 'same-origin' });
        if (!response.ok) {
            return null;
        }
        const blob = await response.blob();
        return await blobToDataUrl(blob);
    } catch {
        return null;
    }
}

const SKIPPED_TAGS = new Set([
    'SCRIPT',
    'LINK',
    'META',
    'NOSCRIPT',
    'TEMPLATE',
    'STYLE',
    'TITLE',
    'HEAD',
]);

function copyComputedStyle(source: Element, target: HTMLElement, pseudo?: '::before' | '::after'): CSSStyleDeclaration | null {
    const computed = getComputedStyle(source, pseudo);
    if (!computed) {
        return null;
    }
    if (pseudo) {
        const content = computed.getPropertyValue('content');
        if (!content || content === 'none' || content === 'normal') {
            return null;
        }
    }
    for (let i = 0; i < computed.length; i += 1) {
        const prop = computed[i];
        if (prop === 'content') {
            continue;
        }
        const value = computed.getPropertyValue(prop);
        if (value) {
            target.style.setProperty(prop, value);
        }
    }
    return computed;
}

function extractPseudoText(computed: CSSStyleDeclaration): string {
    const raw = computed.getPropertyValue('content');
    if (!raw) {
        return '';
    }
    const trimmed = raw.trim();
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
        return trimmed.slice(1, -1);
    }
    return '';
}

function appendPseudoElement(
    source: Element,
    target: HTMLElement,
    pseudo: '::before' | '::after',
    doc: Document,
): void {
    const computed = getComputedStyle(source, pseudo);
    const content = computed.getPropertyValue('content');
    if (!content || content === 'none' || content === 'normal') {
        return;
    }
    const span = doc.createElement('span');
    copyComputedStyle(source, span, pseudo);
    span.setAttribute('data-ui-screenshot-pseudo', pseudo.slice(2));
    span.textContent = extractPseudoText(computed);
    if (pseudo === '::before') {
        target.insertBefore(span, target.firstChild);
    } else {
        target.appendChild(span);
    }
}

async function cloneSubtreeForCapture(
    source: Element,
    doc: Document,
    warnings: string[],
): Promise<HTMLElement | null> {
    if ((source as HTMLElement).dataset?.uiScreenshotIgnore === 'true') {
        return null;
    }

    const tag = source.tagName.toUpperCase();
    if (SKIPPED_TAGS.has(tag)) {
        return null;
    }

    if (tag === 'CANVAS' && source instanceof HTMLCanvasElement) {
        const img = doc.createElement('img');
        try {
            img.src = source.toDataURL('image/png');
        } catch {
            warnings.push('A canvas element could not be captured.');
        }
        copyComputedStyle(source, img);
        return img;
    }

    if (tag === 'IFRAME' && source instanceof HTMLIFrameElement) {
        const wrapper = doc.createElement('div');
        const rect = source.getBoundingClientRect();
        wrapper.style.width = `${Math.max(1, Math.round(rect.width || source.clientWidth || 300))}px`;
        wrapper.style.height = `${Math.max(1, Math.round(rect.height || source.clientHeight || 150))}px`;
        wrapper.style.overflow = 'hidden';
        wrapper.style.position = 'relative';
        wrapper.style.display = 'block';
        const frameDoc = source.contentDocument;
        if (frameDoc?.body) {
            copyComputedStyle(frameDoc.body, wrapper);
            wrapper.style.overflow = 'hidden';
            const bodyClone = await cloneSubtreeForCapture(frameDoc.body, doc, warnings);
            if (bodyClone) {
                wrapper.appendChild(bodyClone);
            }
        } else {
            warnings.push('A cross-origin or unloaded iframe was replaced with an empty placeholder.');
        }
        return wrapper;
    }

    if (tag === 'IMG' && source instanceof HTMLImageElement) {
        const img = doc.createElement('img');
        copyComputedStyle(source, img);
        const rawSrc = source.currentSrc || source.getAttribute('src') || '';
        const inlined = rawSrc ? await inlineUrlToDataUrl(rawSrc) : null;
        if (inlined) {
            img.src = inlined;
        } else if (rawSrc) {
            warnings.push('An image could not be inlined into the screenshot.');
        }
        if (source.alt) {
            img.alt = source.alt;
        }
        return img;
    }

    if (tag === 'VIDEO' && source instanceof HTMLVideoElement) {
        const img = doc.createElement('img');
        copyComputedStyle(source, img);
        if (source.poster) {
            const inlined = await inlineUrlToDataUrl(source.poster);
            if (inlined) {
                img.src = inlined;
            }
        }
        return img;
    }

    const isSvg = source.namespaceURI === 'http://www.w3.org/2000/svg';
    const target: HTMLElement = isSvg
        ? (doc.createElementNS('http://www.w3.org/2000/svg', tag.toLowerCase()) as unknown as HTMLElement)
        : doc.createElement(tag.toLowerCase());
    const computed = copyComputedStyle(source, target);
    if (!computed) {
        return null;
    }

    // Copy background images with inlined data URLs where possible.
    const backgroundImage = computed.getPropertyValue('background-image');
    if (backgroundImage && backgroundImage.includes('url(')) {
        const urlMatches = Array.from(backgroundImage.matchAll(/url\((['"]?)(.*?)\1\)/g));
        let nextBackground = backgroundImage;
        let changed = false;
        for (const match of urlMatches) {
            const rawUrl = match[2];
            if (!rawUrl || rawUrl.startsWith('data:')) {
                continue;
            }
            const inlined = await inlineUrlToDataUrl(rawUrl);
            if (inlined) {
                nextBackground = nextBackground.replace(match[0], `url("${inlined}")`);
                changed = true;
            } else {
                warnings.push('A background image could not be inlined into the screenshot.');
            }
        }
        if (changed) {
            target.style.setProperty('background-image', nextBackground);
        }
    }

    if (source instanceof HTMLInputElement || source instanceof HTMLTextAreaElement || source instanceof HTMLSelectElement) {
        const value = source instanceof HTMLSelectElement
            ? Array.from(source.selectedOptions).map((opt) => opt.value).join(',')
            : source.value;
        target.setAttribute('value', value);
        if (source instanceof HTMLTextAreaElement) {
            target.textContent = value;
        }
    }

    if (source instanceof HTMLElement && source.scrollTop > 0) {
        // Static snapshots cannot preserve inner scroll positions; capture visible content only.
    }

    appendPseudoElement(source, target, '::before', doc);

    const sourceChildren = Array.from(source.childNodes);
    for (const child of sourceChildren) {
        if (child.nodeType === Node.ELEMENT_NODE) {
            const clonedChild = await cloneSubtreeForCapture(child as Element, doc, warnings);
            if (clonedChild) {
                target.appendChild(clonedChild);
            }
        } else if (child.nodeType === Node.TEXT_NODE && child.textContent) {
            target.appendChild(doc.createTextNode(child.textContent));
        }
    }

    appendPseudoElement(source, target, '::after', doc);

    return target;
}

function svgToDataUrl(svg: string): string {
    const bytes = new TextEncoder().encode(svg);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return `data:image/svg+xml;base64,${btoa(binary)}`;
}

function findBackgroundColor(element: Element | null, fallback: string): string {
    let current: Element | null = element;
    while (current) {
        const bg = getComputedStyle(current).backgroundColor;
        if (bg && bg !== 'transparent' && !/rgba\(\s*0,\s*0,\s*0,\s*0\s*\)/.test(bg)) {
            return bg;
        }
        current = current.parentElement;
    }
    return fallback;
}

function computeCaptureScale(width: number, height: number): number {
    const dpr = typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
        ? window.devicePixelRatio
        : 1;
    const pixelScale = Math.sqrt(MAX_CAPTURE_PIXELS / Math.max(1, width * height));
    return Math.max(1, Math.min(MAX_RENDER_SCALE, dpr, pixelScale));
}

async function rasterizeSvgSnapshot(
    xhtml: string,
    width: number,
    height: number,
    background: string,
    warnings: string[],
): Promise<{ dataUrl: string; thumbnailDataUrl: string }> {
    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
        `<foreignObject x="0" y="0" width="${width}" height="${height}">${xhtml}</foreignObject>` +
        `</svg>`;
    // Blob URLs taint the canvas in Chromium when the SVG contains foreignObject;
    // a base64 data URL keeps the image same-origin so toDataURL() succeeds.
    const url = svgToDataUrl(svg);
    try {
        const image = new Image();
        image.decoding = 'sync';
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new Error('Timed out rasterizing the DOM snapshot.')),
                SVG_LOAD_TIMEOUT_MS,
            );
            image.onload = () => {
                clearTimeout(timer);
                resolve();
            };
            image.onerror = () => {
                clearTimeout(timer);
                reject(new Error('Failed to rasterize the DOM snapshot (SVG foreignObject).'));
            };
            image.src = url;
        });

        const scale = computeCaptureScale(width, height);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            throw new Error('2D canvas context is unavailable.');
        }
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.drawImage(image, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/png');

        let thumbnailDataUrl = dataUrl;
        if (canvas.width > THUMBNAIL_MAX_WIDTH) {
            const thumbScale = THUMBNAIL_MAX_WIDTH / canvas.width;
            const thumbCanvas = document.createElement('canvas');
            thumbCanvas.width = THUMBNAIL_MAX_WIDTH;
            thumbCanvas.height = Math.max(1, Math.round(canvas.height * thumbScale));
            const thumbCtx = thumbCanvas.getContext('2d');
            if (thumbCtx) {
                thumbCtx.fillStyle = background;
                thumbCtx.fillRect(0, 0, thumbCanvas.width, thumbCanvas.height);
                thumbCtx.drawImage(canvas, 0, 0, thumbCanvas.width, thumbCanvas.height);
                thumbnailDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.72);
            }
        }

        return { dataUrl, thumbnailDataUrl };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/tainted|SecurityError/i.test(message)) {
            warnings.push('The screenshot canvas was tainted by a cross-origin resource.');
        }
        throw error;
    }
}

async function captureElement(
    source: Element,
    request: UiScreenshotRequest,
    options: CaptureUiScreenshotOptions,
    fallbackBackground: string,
): Promise<UiScreenshotResult> {
    const warnings: string[] = [];
    const sourceDoc = source.ownerDocument;
    const theme = resolveTheme(request, options);
    const rect = source.getBoundingClientRect();
    const width = clamp(
        Math.round(request.width ?? Math.max(1, rect.width)),
        1,
        MAX_CAPTURE_WIDTH,
    );
    let height: number;
    if (typeof request.height === 'number') {
        height = clamp(Math.round(request.height), 1, MAX_CAPTURE_HEIGHT);
    } else if (request.fullPage) {
        const scrollHeight = source instanceof HTMLElement ? source.scrollHeight : rect.height;
        height = clamp(Math.round(Math.max(rect.height, scrollHeight)), 1, MAX_CAPTURE_HEIGHT);
    } else {
        height = clamp(Math.round(Math.max(1, rect.height)), 1, MAX_CAPTURE_HEIGHT);
    }

    const background = findBackgroundColor(source, fallbackBackground || themeBackground(theme));
    const root = sourceDoc.createElement('div');
    root.style.width = `${width}px`;
    root.style.height = `${height}px`;
    root.style.overflow = 'hidden';
    root.style.background = background;
    root.style.boxSizing = 'border-box';

    const cloned = await cloneSubtreeForCapture(source, sourceDoc, warnings);
    if (cloned) {
        root.appendChild(cloned);
    }

    const xhtml = new XMLSerializer().serializeToString(root);
    const { dataUrl, thumbnailDataUrl } = await rasterizeSvgSnapshot(
        xhtml,
        width,
        height,
        background,
        warnings,
    );
    return {
        ok: true,
        dataUrl,
        thumbnailDataUrl,
        mimeType: 'image/png',
        width,
        height,
        warnings: warnings.length > 0 ? warnings : undefined,
    };
}

async function capturePreview(
    request: UiScreenshotRequest,
    options: CaptureUiScreenshotOptions,
): Promise<UiScreenshotResult> {
    if (!request.html || !request.html.trim()) {
        return { ok: false, error: 'target "preview" requires non-empty html.' };
    }
    const warnings: string[] = [];
    const theme = resolveTheme(request, options);
    const width = clamp(
        Math.round(request.width ?? DEFAULT_PREVIEW_WIDTH),
        1,
        MAX_CAPTURE_WIDTH,
    );
    const height = clamp(
        Math.round(request.height ?? DEFAULT_PREVIEW_HEIGHT),
        1,
        MAX_CAPTURE_HEIGHT,
    );

    const iframe = document.createElement('iframe');
    iframe.setAttribute('data-ui-screenshot-frame', 'true');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.position = 'fixed';
    iframe.style.left = '-100000px';
    iframe.style.top = '0';
    iframe.style.width = `${width}px`;
    iframe.style.height = `${height}px`;
    iframe.style.border = '0';
    iframe.style.pointerEvents = 'none';
    iframe.style.background = themeBackground(theme);
    iframe.srcdoc = injectIntoPreviewHtml(request.html, theme);

    document.body.appendChild(iframe);
    try {
        const loadPromise = waitForEvent(iframe, 'load', IFRAME_LOAD_TIMEOUT_MS);
        await loadPromise;
        const frameDoc = iframe.contentDocument;
        if (!frameDoc?.body) {
            return { ok: false, error: 'Preview iframe did not produce an accessible document.' };
        }
        await waitForImages(frameDoc, 2000);
        await waitForIframes(frameDoc, IFRAME_CONTENT_TIMEOUT_MS);
        if (frameDoc.fonts?.ready) {
            await Promise.race([frameDoc.fonts.ready, delay(1500)]);
        }
        const waitMs = clamp(Math.round(request.waitMs ?? DEFAULT_WAIT_MS), 0, 5000);
        if (waitMs > 0) {
            await delay(waitMs);
        }
        await nextFrame();
        await nextFrame();

        const body = frameDoc.body;
        const contentHeight = clamp(
            Math.max(height, Math.ceil(body.scrollHeight || 0), Math.ceil(body.getBoundingClientRect().height || 0)),
            1,
            MAX_CAPTURE_HEIGHT,
        );
        if (contentHeight > height && iframe.style.height !== `${contentHeight}px`) {
            iframe.style.height = `${contentHeight}px`;
            await nextFrame();
            await nextFrame();
        }

        const bg = findBackgroundColor(body, themeBackground(theme));
        const result = await captureElement(body, {
            ...request,
            width,
            height: contentHeight,
        }, { luminance: theme }, bg);
        if (warnings.length > 0) {
            result.warnings = [...(result.warnings ?? []), ...warnings];
        }
        return result;
    } catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            warnings: warnings.length > 0 ? warnings : undefined,
        };
    } finally {
        iframe.remove();
    }
}

/**
 * Capture a PNG screenshot of a preview HTML document, a rendered chat message, or a CSS
 * selector. Uses a zero-dependency DOM -> XHTML -> SVG foreignObject -> canvas pipeline.
 */
export async function captureUiScreenshot(
    request: UiScreenshotRequest,
    options: CaptureUiScreenshotOptions = {},
): Promise<UiScreenshotResult> {
    if (typeof document === 'undefined') {
        return { ok: false, error: 'UI screenshot capture requires a browser DOM.' };
    }
    if (typeof XMLSerializer === 'undefined' || typeof Blob === 'undefined') {
        return { ok: false, error: 'UI screenshot capture is unavailable in this environment.' };
    }

    try {
        if (request.target === 'preview') {
            return await capturePreview(request, options);
        }

        let source: HTMLElement | null = null;
        if (request.target === 'message') {
            if (typeof request.messageId !== 'number' || !Number.isInteger(request.messageId) || request.messageId < 0) {
                return { ok: false, error: 'target "message" requires a non-negative integer messageId.' };
            }
            source = resolveMessageElement(request.messageId);
            if (!source) {
                return { ok: false, error: `Message #${request.messageId} is not rendered in the chat DOM.` };
            }
        } else if (request.target === 'selector') {
            if (!request.selector || !request.selector.trim()) {
                return { ok: false, error: 'target "selector" requires a CSS selector.' };
            }
            try {
                source = document.querySelector<HTMLElement>(request.selector);
            } catch {
                return { ok: false, error: `Invalid CSS selector: ${request.selector}` };
            }
            if (!source) {
                return { ok: false, error: `No element matches selector: ${request.selector}` };
            }
        } else {
            return { ok: false, error: `Unknown screenshot target: ${String(request.target)}` };
        }

        const chatContainer = document.querySelector<HTMLElement>('#chat');
        const previousScrollTop = chatContainer?.scrollTop ?? null;
        const hasIframes = source.querySelector('iframe') !== null;
        if (hasIframes) {
            source.scrollIntoView({ block: 'center', inline: 'nearest' });
            await delay(60);
            await waitForIframes(source, IFRAME_CONTENT_TIMEOUT_MS);
        }
        await waitForImages(source, 1500);
        if (document.fonts?.ready) {
            await Promise.race([document.fonts.ready, delay(1000)]);
        }
        const waitMs = clamp(Math.round(request.waitMs ?? 0), 0, 5000);
        if (waitMs > 0) {
            await delay(waitMs);
        }
        await nextFrame();
        await nextFrame();

        try {
            const theme = resolveTheme(request, options);
            const fallbackBg = findBackgroundColor(document.body, themeBackground(theme));
            return await captureElement(source, request, options, fallbackBg);
        } finally {
            if (chatContainer && previousScrollTop !== null) {
                chatContainer.scrollTop = previousScrollTop;
            }
        }
    } catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}
