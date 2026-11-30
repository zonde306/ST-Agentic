export type AgenticLocale = 'zh-CN' | 'zh-TW' | 'en';

export type TranslationParams = Record<string, string | number>;

export interface LocaleDictionary {
    'zh-TW': Record<string, string>;
    en: Record<string, string>;
}

export type LocaleListener = (locale: AgenticLocale) => void;
