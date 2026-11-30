import { useEffect, useRef, useState } from 'preact/hooks';
import type {
    MessageTarget,
    SideClueDelivery,
    SideClueStatus,
} from '@/core/types';
import type { BadgeTone, SelectOption } from '@/ui/components';
import { t } from '@/ui/i18n';
import type { AppStore, AppStoreState } from '@/ui/store';

export interface DeliveryMeta {
    value: SideClueDelivery;
    label: string;
    shortLabel: string;
    tone: BadgeTone;
    pillClass: string;
    description: string;
}

export function getDeliveryMetaList(): readonly DeliveryMeta[] {
    return [
        {
            value: 'none',
            label: t('完全隐藏（主聊天 AI 看不到）'),
            shortLabel: t('完全隐藏'),
            tone: 'neutral',
            pillClass: 'ag-pill ag-pill-muted',
            description: t('完全隐藏，主聊天 AI 看不到这条笔记；仅保存在这里供你或支线对话查看。'),
        },
        {
            value: 'vfs_only',
            label: t('仅主动翻阅可见（不提醒，AI 自己查文件时可读）'),
            shortLabel: t('仅翻阅可见'),
            tone: 'primary',
            pillClass: 'ag-pill ag-pill-primary',
            description: t('不会主动提醒 AI；只有当 AI 自己搜索或翻阅文件时才会读到这条笔记。'),
        },
        {
            value: 'radar_hint',
            label: t('提到关键词时提醒 AI（默认）'),
            shortLabel: t('关键词提醒'),
            tone: 'success',
            pillClass: 'ag-pill ag-pill-success',
            description: t('当聊天提到设定的关键词时，自动提醒 AI 去查看这条笔记；AI 读过且未修改时不再重复提醒。'),
        },
        {
            value: 'next_turn_brief',
            label: t('下一轮直接发给 AI（仅一次）'),
            shortLabel: t('下轮直发'),
            tone: 'warning',
            pillClass: 'ag-pill ag-pill-warning',
            description: t('在下一轮对话时直接把这条笔记的摘要发给 AI，发送一次后自动标记为已用过。'),
        },
    ];
}

export function getDeliverySelectOptions(): readonly SelectOption<SideClueDelivery>[] {
    return getDeliveryMetaList().map((item) => ({
        value: item.value,
        label: item.label,
    }));
}

export function getDeliveryMeta(delivery: SideClueDelivery): DeliveryMeta {
    const list = getDeliveryMetaList();
    return list.find((item) => item.value === delivery) ?? list[2];
}

export interface StatusMeta {
    value: SideClueStatus;
    label: string;
    shortLabel: string;
    tone: BadgeTone;
    pillClass: string;
}

export function getStatusMetaList(): readonly StatusMeta[] {
    return [
        {
            value: 'dormant',
            label: t('未触发'),
            shortLabel: t('未触发'),
            tone: 'neutral',
            pillClass: 'ag-pill ag-pill-muted',
        },
        {
            value: 'surfaced',
            label: t('已用过'),
            shortLabel: t('已用过'),
            tone: 'primary',
            pillClass: 'ag-pill ag-pill-primary',
        },
        {
            value: 'resolved',
            label: t('已完结（停用）'),
            shortLabel: t('已完结'),
            tone: 'success',
            pillClass: 'ag-pill ag-pill-success',
        },
    ];
}

export function getStatusSelectOptions(): readonly SelectOption<SideClueStatus>[] {
    return getStatusMetaList().map((item) => ({
        value: item.value,
        label: item.label,
    }));
}

export function getStatusMeta(status: SideClueStatus): StatusMeta {
    const list = getStatusMetaList();
    return list.find((item) => item.value === status) ?? list[0];
}

/**
 * Parse comma/newline/Chinese-comma separated keyword text into deduplicated trimmed strings.
 */
export function parseKeywordsInput(raw: string): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const part of raw.split(/[,，\n]+/)) {
        const trimmed = part.trim();
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            result.push(trimmed);
        }
    }
    return result;
}

/** Format a causal anchor (`MessageTarget`) as `#messageId#swipeId`. */
export function formatAnchor(anchor: MessageTarget | string): string {
    if (typeof anchor === 'string') {
        return anchor.startsWith('#') ? anchor : `#${anchor}`;
    }
    return `#${anchor.messageId}#${anchor.swipeId}`;
}

export function formatTokenCount(tokens: number): string {
    if (!Number.isFinite(tokens) || tokens < 0) {
        return '0';
    }
    return Math.round(tokens).toLocaleString();
}

export function formatDurationMs(durationMs: number): string {
    if (!Number.isFinite(durationMs) || durationMs < 0) {
        return '0 ms';
    }
    if (durationMs < 1000) {
        return `${Math.round(durationMs)} ms`;
    }
    return `${(durationMs / 1000).toFixed(2)} s`;
}

export function formatShortTime(ts: number): string {
    if (!Number.isFinite(ts) || ts <= 0) {
        return '—';
    }
    try {
        return new Date(ts).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
        });
    } catch {
        return String(ts);
    }
}

export function formatErrorMessage(err: unknown): string {
    if (err instanceof Error && err.message) {
        return err.message;
    }
    return String(err ?? t('未知错误'));
}

/** Subscribe directly to an `AppStore` slice without depending on external view helpers. */
export function useSideGenStoreSlice<T>(
    store: AppStore,
    selector: (state: AppStoreState) => T,
): T {
    const selectorRef = useRef(selector);
    selectorRef.current = selector;

    const [selected, setSelected] = useState<T>(() => selectorRef.current(store.getSnapshot()));
    const latestSelectedRef = useRef<T>(selected);
    latestSelectedRef.current = selected;

    useEffect(() => {
        const sync = () => {
            const next = selectorRef.current(store.getSnapshot());
            if (!Object.is(latestSelectedRef.current, next)) {
                latestSelectedRef.current = next;
                setSelected(next);
            }
        };
        sync();
        return store.subscribe(sync);
    }, [store]);

    return selected;
}

/** Copy text to clipboard with fallback for restricted/embedded browser contexts. */
export async function copyTextSafe(text: string): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fall through to execCommand fallback.
        }
    }

    if (typeof document === 'undefined' || !document.body) {
        return false;
    }

    try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.left = '-9999px';
        textarea.style.top = '-9999px';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
        textarea.remove();
        return ok;
    } catch {
        return false;
    }
}

/** Normalize a user-provided filename/path into a valid flat `/side/<slug>.md` path. */
export function buildNewCluePath(rawName: string): string {
    const trimmed = rawName.trim().replace(/\\/g, '/');
    if (!trimmed) {
        return `/side/note-${Date.now().toString(36)}.md`;
    }
    if (trimmed.startsWith('/side/')) {
        const cleanRest = trimmed
            .slice('/side/'.length)
            .replace(/^\/+/, '')
            .replace(/\.{2,}/g, '')
            .replace(/\s+/g, '-');
        if (!cleanRest) {
            return `/side/note-${Date.now().toString(36)}.md`;
        }
        return cleanRest.endsWith('.md') ? `/side/${cleanRest}` : `/side/${cleanRest}.md`;
    }
    const cleanSlug = trimmed
        .replace(/^\/+/, '')
        .replace(/\.{2,}/g, '')
        .replace(/\s+/g, '-');
    if (!cleanSlug) {
        return `/side/note-${Date.now().toString(36)}.md`;
    }
    const withExt = cleanSlug.endsWith('.md') ? cleanSlug : `${cleanSlug}.md`;
    return `/side/${withExt}`;
}
