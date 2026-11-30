import { useEffect, useState } from 'preact/hooks';
import type {
    AgenticLocale,
    LocaleDictionary,
    LocaleListener,
    TranslationParams,
} from './types';

const registeredDictionaries = new Map<string, LocaleDictionary>();
let mergedZhTw: Record<string, string> = Object.create(null) as Record<string, string>;
let mergedEn: Record<string, string> = Object.create(null) as Record<string, string>;

let activeLocale: AgenticLocale = 'zh-CN';
const localeListeners = new Set<LocaleListener>();

function rebuildMergedDictionaries(): void {
    const nextZhTw = Object.create(null) as Record<string, string>;
    const nextEn = Object.create(null) as Record<string, string>;

    for (const dict of registeredDictionaries.values()) {
        for (const [key, value] of Object.entries(dict['zh-TW'])) {
            nextZhTw[key] = value;
        }
        for (const [key, value] of Object.entries(dict.en)) {
            nextEn[key] = value;
        }
    }

    mergedZhTw = nextZhTw;
    mergedEn = nextEn;
}

/**
 * Resolve any raw locale tag (e.g. from SillyTavern's `getCurrentLocale()`)
 * into one of the 3 supported ST-Agentic locales: `'zh-CN' | 'zh-TW' | 'en'`.
 *
 * Empty/null/undefined defaults to `'zh-CN'` so standalone tests keep deterministic
 * Simplified Chinese output unless explicitly switched.
 */
export function resolveAgenticLocale(raw?: string | null): AgenticLocale {
    if (typeof raw !== 'string') {
        return 'zh-CN';
    }
    const normalized = raw.trim().toLowerCase().replace(/_/g, '-');
    if (!normalized) {
        return 'zh-CN';
    }
    if (
        normalized.startsWith('zh-tw')
        || normalized.startsWith('zh-hk')
        || normalized.startsWith('zh-mo')
        || normalized.startsWith('zh-hant')
    ) {
        return 'zh-TW';
    }
    if (normalized.startsWith('zh')) {
        return 'zh-CN';
    }
    return 'en';
}

export function registerLocaleDictionary(name: string, dict: LocaleDictionary): void {
    registeredDictionaries.set(name, {
        'zh-TW': { ...dict['zh-TW'] },
        en: { ...dict.en },
    });
    rebuildMergedDictionaries();
}

export function getRegisteredDictionaries(): Readonly<Record<string, LocaleDictionary>> {
    const snapshot: Record<string, LocaleDictionary> = {};
    for (const [name, dict] of registeredDictionaries.entries()) {
        snapshot[name] = {
            'zh-TW': { ...dict['zh-TW'] },
            en: { ...dict.en },
        };
    }
    return snapshot;
}

export function getLocale(): AgenticLocale {
    return activeLocale;
}

export function setLocale(next: AgenticLocale): void {
    if (activeLocale === next) {
        return;
    }
    activeLocale = next;
    for (const listener of Array.from(localeListeners)) {
        try {
            listener(activeLocale);
        } catch (error) {
            console.error('[ST-Agentic i18n] Locale listener failed:', error);
        }
    }
}

export function subscribeLocale(listener: LocaleListener): () => void {
    localeListeners.add(listener);
    return () => {
        localeListeners.delete(listener);
    };
}

function interpolate(template: string, params?: TranslationParams): string {
    if (!params) {
        return template;
    }
    return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
        if (Object.prototype.hasOwnProperty.call(params, key)) {
            const value = params[key];
            return value === undefined || value === null ? '' : String(value);
        }
        return match;
    });
}

export function t(zhText: string, params?: TranslationParams, context?: string): string {
    let template = zhText;
    if (activeLocale === 'zh-TW') {
        const contextual = context ? mergedZhTw[`${context}::${zhText}`] : undefined;
        const candidate =
            typeof contextual === 'string' && contextual.length > 0
                ? contextual
                : mergedZhTw[zhText];
        if (typeof candidate === 'string' && candidate.length > 0) {
            template = candidate;
        }
    } else if (activeLocale === 'en') {
        const contextual = context ? mergedEn[`${context}::${zhText}`] : undefined;
        const candidate =
            typeof contextual === 'string' && contextual.length > 0
                ? contextual
                : mergedEn[zhText];
        if (typeof candidate === 'string' && candidate.length > 0) {
            template = candidate;
        }
    }
    return interpolate(template, params);
}

export function useI18n(): { locale: AgenticLocale; t: typeof t } {
    const [locale, setCurrentLocale] = useState<AgenticLocale>(() => getLocale());

    useEffect(() => {
        setCurrentLocale(getLocale());
        return subscribeLocale((next) => {
            setCurrentLocale(next);
        });
    }, []);

    return { locale, t };
}
