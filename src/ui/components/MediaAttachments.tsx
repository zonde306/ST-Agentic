import { useCallback, useState } from 'preact/hooks';
import type { MediaAttachment, MediaAttachmentType } from '@/core/types';
import { useI18n } from '../i18n';
import { Button, ShadowModal } from './CommonControls';
import { IconDownload, IconFileText, IconMaximize } from './Icons';

export interface MediaAttachmentGalleryProps {
    media?: readonly MediaAttachment[] | null;
    className?: string;
    compact?: boolean;
    /** Optional override for image preview click; defaults to built-in ShadowModal lightbox. */
    onPreviewImage?: (item: MediaAttachment, safeUrl: string) => void;
    /** Optional identifier for DOM hooks and browser tests (e.g. message ID). */
    contextId?: string;
}

interface LightboxState {
    item: MediaAttachment;
    safeUrl: string;
    filename: string;
}

const DISALLOWED_DATA_MIMES = new Set([
    'text/html',
    'application/xhtml+xml',
    'text/javascript',
    'application/javascript',
    'application/x-javascript',
    'text/ecmascript',
]);

const MIME_EXTENSION_MAP: Readonly<Record<string, string>> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/svg+xml': '.svg',
    'image/bmp': '.bmp',
    'image/avif': '.avif',
    'audio/wav': '.wav',
    'audio/x-wav': '.wav',
    'audio/wave': '.wav',
    'audio/mpeg': '.mp3',
    'audio/mp3': '.mp3',
    'audio/ogg': '.ogg',
    'audio/opus': '.opus',
    'audio/flac': '.flac',
    'audio/aac': '.aac',
    'audio/mp4': '.m4a',
    'audio/webm': '.webm',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
    'video/x-matroska': '.mkv',
    'video/x-msvideo': '.avi',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
};

/**
 * Validates and sanitizes a media attachment URL, allowing `data:` (non-HTML/JS),
 * `http:`, `https:`, `blob:`, and relative paths while rejecting `javascript:`,
 * `vbscript:`, `file:`, and other unsafe schemes.
 */
export function sanitizeMediaUrl(rawUrl: string | undefined | null): string | null {
    if (typeof rawUrl !== 'string') {
        return null;
    }
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return null;
    }

    // Strip ASCII control characters before inspecting scheme to thwart obfuscation like `java\tscript:`.
    // eslint-disable-next-line no-control-regex
    const normalized = trimmed.replace(/[\u0000-\u001f\u007f]+/g, '');
    if (!normalized) {
        return null;
    }

    const lower = normalized.toLowerCase();
    if (lower.startsWith('data:')) {
        const commaIdx = normalized.indexOf(',');
        if (commaIdx < 0) {
            return null;
        }
        const meta = normalized.slice(5, commaIdx);
        const mime = meta.split(';', 1)[0].trim().toLowerCase();
        if (!mime || DISALLOWED_DATA_MIMES.has(mime)) {
            return null;
        }
        return trimmed;
    }

    if (
        lower.startsWith('https://')
        || lower.startsWith('http://')
        || lower.startsWith('blob:')
    ) {
        return trimmed;
    }

    // Relative URLs without a scheme before `/`, `?`, or `#`
    if (
        normalized.startsWith('/')
        || normalized.startsWith('./')
        || normalized.startsWith('../')
    ) {
        if (normalized.startsWith('//')) {
            return null;
        }
        return trimmed;
    }

    const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(normalized);
    if (schemeMatch) {
        return null;
    }

    return trimmed;
}

function extractMimeFromDataUrl(url: string): string | undefined {
    if (!url.toLowerCase().startsWith('data:')) {
        return undefined;
    }
    const commaIdx = url.indexOf(',');
    if (commaIdx < 0) {
        return undefined;
    }
    const mime = url.slice(5, commaIdx).split(';', 1)[0].trim().toLowerCase();
    return mime || undefined;
}

function defaultExtensionForType(type: MediaAttachmentType): string {
    if (type === 'image') return '.png';
    if (type === 'audio') return '.wav';
    if (type === 'video') return '.mp4';
    return '.bin';
}

export function deriveMediaDownloadName(item: MediaAttachment, index: number): string {
    const rawName = item.name?.trim();
    if (rawName) {
        const sanitized = rawName.replace(/[\\/]+/g, '_').trim();
        if (sanitized) {
            return sanitized;
        }
    }
    const mime = (item.mimeType?.split(';', 1)[0].trim().toLowerCase())
        ?? extractMimeFromDataUrl(item.url);
    let ext = (mime && MIME_EXTENSION_MAP[mime]) || '';
    if (!ext && !item.url.startsWith('data:')) {
        const cleanPath = item.url.split(/[?#]/, 1)[0];
        const match = /(\.[a-z0-9]{1,6})$/i.exec(cleanPath);
        if (match) {
            ext = match[1].toLowerCase();
        }
    }
    if (!ext) {
        ext = defaultExtensionForType(item.type);
    }
    return `media-${item.type}-${index + 1}${ext}`;
}

export function formatMediaMimeBadge(item: MediaAttachment): string {
    const mime = (item.mimeType?.split(';', 1)[0].trim().toLowerCase())
        ?? extractMimeFromDataUrl(item.url);
    if (mime) {
        const slashIdx = mime.indexOf('/');
        const subtype = slashIdx >= 0 ? mime.slice(slashIdx + 1) : mime;
        const short = subtype.replace(/^x-/, '').split('+')[0].toUpperCase();
        if (short === 'MPEG') return 'MP3';
        if (short === 'QUICKTIME') return 'MOV';
        if (short) return short;
    }
    return item.type.toUpperCase();
}

function isDirectDownloadUrl(url: string): boolean {
    const lower = url.toLowerCase();
    return lower.startsWith('data:') || lower.startsWith('blob:') || lower.startsWith('/');
}

/**
 * Reusable Shadow-DOM-safe gallery for model-emitted images, audio, video, and files
 * (used in Assistant Workbench & SideGen transcripts; never touches mainline `#chat`).
 */
export function MediaAttachmentGallery({
    media,
    className,
    compact = false,
    onPreviewImage,
    contextId,
}: MediaAttachmentGalleryProps) {
    const { t } = useI18n();
    const [lightbox, setLightbox] = useState<LightboxState | null>(null);

    const openImagePreview = useCallback(
        (item: MediaAttachment, safeUrl: string, filename: string) => {
            if (onPreviewImage) {
                onPreviewImage(item, safeUrl);
                return;
            }
            setLightbox({ item, safeUrl, filename });
        },
        [onPreviewImage],
    );

    const safeItems = Array.isArray(media)
        ? media
              .map((item, index) => {
                  const safeUrl = sanitizeMediaUrl(item?.url);
                  if (!safeUrl) {
                      return null;
                  }
                  return {
                      item,
                      safeUrl,
                      index,
                      filename: deriveMediaDownloadName(item, index),
                      mimeBadge: formatMediaMimeBadge(item),
                  };
              })
              .filter(
                  (
                      entry,
                  ): entry is {
                      item: MediaAttachment;
                      safeUrl: string;
                      index: number;
                      filename: string;
                      mimeBadge: string;
                  } => entry !== null,
              )
        : [];

    if (safeItems.length === 0) {
        return null;
    }

    const galleryClass = [
        'ag-media-gallery',
        compact ? 'ag-media-gallery-compact' : '',
        className ?? '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <>
            <div
                class={galleryClass}
                data-media-gallery={contextId ?? 'true'}
            >
                {safeItems.map(({ item, safeUrl, index, filename, mimeBadge }) => {
                    const directDownload = isDirectDownloadUrl(safeUrl);
                    const downloadProps = directDownload
                        ? { download: filename }
                        : {
                              download: filename,
                              target: '_blank',
                              rel: 'noopener noreferrer',
                          };

                    if (item.type === 'image') {
                        const altText = item.caption || item.name || filename;
                        return (
                            <figure
                                key={`img-${index}-${filename}`}
                                class="ag-media-card ag-media-card-image"
                                data-media-card="image"
                                data-media-index={index}
                            >
                                <button
                                    type="button"
                                    class="ag-media-img-trigger"
                                    data-media-preview-btn={index}
                                    aria-label={t('放大预览图片 {filename}', { filename })}
                                    title={t('点击放大预览：{filename}', { filename })}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        openImagePreview(item, safeUrl, filename);
                                    }}
                                >
                                    <img
                                        src={safeUrl}
                                        alt={altText}
                                        class="ag-media-img"
                                        loading="lazy"
                                    />
                                </button>
                                <figcaption class="ag-media-meta">
                                    <div class="ag-media-meta-text">
                                        <span class="ag-media-name" title={item.caption || filename}>
                                            {item.name || filename}
                                        </span>
                                        <span class="ag-media-mime ag-mono">{mimeBadge}</span>
                                    </div>
                                    <div class="ag-media-actions">
                                        <button
                                            type="button"
                                            class="ag-media-action-btn"
                                            data-media-zoom-btn={index}
                                            aria-label={t('放大查看 {filename}', { filename })}
                                            title={t('放大查看')}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                openImagePreview(item, safeUrl, filename);
                                            }}
                                        >
                                            <IconMaximize size={15} />
                                        </button>
                                        <a
                                            href={safeUrl}
                                            {...downloadProps}
                                            class="ag-media-action-btn"
                                            data-media-download-btn={index}
                                            aria-label={t('下载 {filename}', { filename })}
                                            title={t('下载 {filename}', { filename })}
                                            onClick={(e) => e.stopPropagation()}
                                        >
                                            <IconDownload size={15} />
                                        </a>
                                    </div>
                                </figcaption>
                                {item.caption ? (
                                    <div class="ag-media-caption">{item.caption}</div>
                                ) : null}
                            </figure>
                        );
                    }

                    if (item.type === 'audio') {
                        return (
                            <div
                                key={`aud-${index}-${filename}`}
                                class="ag-media-card ag-media-card-audio"
                                data-media-card="audio"
                                data-media-index={index}
                            >
                                <div class="ag-media-meta">
                                    <div class="ag-media-meta-text">
                                        <span class="ag-media-name" title={filename}>
                                            {item.name || filename}
                                        </span>
                                        <span
                                            class="ag-media-mime ag-mono"
                                            title={item.mimeType ?? mimeBadge}
                                        >
                                            {mimeBadge}
                                        </span>
                                    </div>
                                    <div class="ag-media-actions">
                                        <a
                                            href={safeUrl}
                                            {...downloadProps}
                                            class="ag-media-action-btn"
                                            data-media-download-btn={index}
                                            aria-label={t('下载音频 {filename}', { filename })}
                                            title={t('下载 {filename}', { filename })}
                                            onClick={(e) => e.stopPropagation()}
                                        >
                                            <IconDownload size={15} />
                                        </a>
                                    </div>
                                </div>
                                <audio
                                    controls
                                    preload="metadata"
                                    src={safeUrl}
                                    class="ag-media-audio"
                                    onClick={(e) => e.stopPropagation()}
                                />
                                {item.caption ? (
                                    <div class="ag-media-caption">{item.caption}</div>
                                ) : null}
                            </div>
                        );
                    }

                    if (item.type === 'video') {
                        return (
                            <div
                                key={`vid-${index}-${filename}`}
                                class="ag-media-card ag-media-card-video"
                                data-media-card="video"
                                data-media-index={index}
                            >
                                <video
                                    controls
                                    playsInline
                                    preload="metadata"
                                    src={safeUrl}
                                    class="ag-media-video"
                                    onClick={(e) => e.stopPropagation()}
                                />
                                <div class="ag-media-meta">
                                    <div class="ag-media-meta-text">
                                        <span class="ag-media-name" title={filename}>
                                            {item.name || filename}
                                        </span>
                                        <span
                                            class="ag-media-mime ag-mono"
                                            title={item.mimeType ?? mimeBadge}
                                        >
                                            {mimeBadge}
                                        </span>
                                    </div>
                                    <div class="ag-media-actions">
                                        <a
                                            href={safeUrl}
                                            {...downloadProps}
                                            class="ag-media-action-btn"
                                            data-media-download-btn={index}
                                            aria-label={t('下载视频 {filename}', { filename })}
                                            title={t('下载 {filename}', { filename })}
                                            onClick={(e) => e.stopPropagation()}
                                        >
                                            <IconDownload size={15} />
                                        </a>
                                    </div>
                                </div>
                                {item.caption ? (
                                    <div class="ag-media-caption">{item.caption}</div>
                                ) : null}
                            </div>
                        );
                    }

                    return (
                        <div
                            key={`file-${index}-${filename}`}
                            class="ag-media-card ag-media-card-file"
                            data-media-card="file"
                            data-media-index={index}
                        >
                            <div class="ag-media-meta">
                                <div class="ag-media-meta-text">
                                    <span class="ag-media-file-icon" aria-hidden="true">
                                        <IconFileText size={15} />
                                    </span>
                                    <span class="ag-media-name" title={filename}>
                                        {item.name || filename}
                                    </span>
                                    <span class="ag-media-mime ag-mono">{mimeBadge}</span>
                                </div>
                                <div class="ag-media-actions">
                                    <a
                                        href={safeUrl}
                                        {...downloadProps}
                                        class="ag-media-action-btn"
                                        data-media-download-btn={index}
                                        aria-label={t('下载文件 {filename}', { filename })}
                                        title={t('下载 {filename}', { filename })}
                                        onClick={(e) => e.stopPropagation()}
                                    >
                                        <IconDownload size={15} />
                                    </a>
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>

            <ShadowModal
                open={lightbox !== null}
                title={
                    lightbox
                        ? t('图片预览 · {filename}', { filename: lightbox.filename })
                        : t('图片预览')
                }
                maxWidth="820px"
                onClose={() => setLightbox(null)}
                footer={
                    lightbox ? (
                        <div class="ag-media-lightbox-footer">
                            <a
                                href={lightbox.safeUrl}
                                download={lightbox.filename}
                                {...(isDirectDownloadUrl(lightbox.safeUrl)
                                    ? {}
                                    : { target: '_blank', rel: 'noopener noreferrer' })}
                                class="ag-btn ag-btn-secondary ag-btn-sm"
                                data-media-lightbox-download="true"
                            >
                                <span class="ag-btn-icon" aria-hidden="true">
                                    <IconDownload size={14} />
                                </span>
                                <span class="ag-btn-label">{t('下载原图')}</span>
                            </a>
                            <Button
                                variant="primary"
                                size="sm"
                                onClick={() => setLightbox(null)}
                            >
                                {t('关闭窗口')}
                            </Button>
                        </div>
                    ) : null
                }
            >
                {lightbox ? (
                    <div class="ag-media-lightbox" data-media-lightbox="true">
                        <img
                            src={lightbox.safeUrl}
                            alt={lightbox.item.caption || lightbox.filename}
                            class="ag-media-lightbox-img"
                        />
                        {lightbox.item.caption ? (
                            <div class="ag-media-lightbox-caption">{lightbox.item.caption}</div>
                        ) : null}
                    </div>
                ) : null}
            </ShadowModal>
        </>
    );
}
