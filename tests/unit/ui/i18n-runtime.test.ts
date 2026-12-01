import { afterEach, describe, expect, it, vi } from 'vitest';
import zhCnLocale from '../../../locales/zh-cn.json';
import zhTwLocale from '../../../locales/zh-tw.json';

const embedCardMocks = vi.hoisted(() => ({
    characters: [] as Array<Record<string, unknown>>,
    chat: [] as Array<Record<string, unknown>>,
    chat_metadata: {} as Record<string, unknown>,
    this_chid: undefined as number | undefined,
    saveCharacterDebounced: vi.fn(),
    saveMetadata: vi.fn(async () => undefined),
    saveMetadataDebounced: vi.fn(),
    eventSource: {
        on: vi.fn(),
        removeListener: vi.fn(),
        emit: vi.fn(),
    },
    event_types: {
        CHARACTER_EDITOR_OPENED: 'character_editor_opened',
        CHARACTER_MANAGEMENT_DROPDOWN: 'character_management_dropdown',
        MESSAGE_UPDATED: 'message_updated',
    },
}));

vi.mock('@st/script.js', () => ({
    get characters() {
        return embedCardMocks.characters;
    },
    get chat() {
        return embedCardMocks.chat;
    },
    get chat_metadata() {
        return embedCardMocks.chat_metadata;
    },
    get this_chid() {
        return embedCardMocks.this_chid;
    },
    saveCharacterDebounced: embedCardMocks.saveCharacterDebounced,
    saveMetadata: embedCardMocks.saveMetadata,
}));

vi.mock('@st/scripts/events.js', () => ({
    eventSource: embedCardMocks.eventSource,
    event_types: embedCardMocks.event_types,
}));

vi.mock('@st/scripts/extensions.js', () => ({
    saveMetadataDebounced: embedCardMocks.saveMetadataDebounced,
}));

vi.mock('@st/scripts/power-user.js', () => ({
    power_user: { world_import_dialog: true },
}));

vi.mock('@st/scripts/util/AccountStorage.js', () => ({
    accountStorage: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
    },
}));

import { createDefaultSettings } from '@/core/config';
import {
    embedFilesToCard,
    embedPresetToCard,
    getEmbeddedCardStatus,
    importEmbeddedFromCard,
} from '@/host/embed-card';
import { AgenticCapsuleElement } from '@/ui/capsule/AgenticCapsuleElement';
import { mountExtensionsMenuItems } from '@/ui/capsule/HostEntryWidgets';
import {
    HOST_LOCALE_DICT,
    type AgenticLocale,
    getLocale,
    getRegisteredDictionaries,
    registerLocaleDictionary,
    resolveAgenticLocale,
    setLocale,
    subscribeLocale,
    t,
} from '@/ui/i18n';
import { AppStore, createMockUIServices } from '@/ui/store';

function extractPlaceholders(text: string): string[] {
    const matches = Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)).map((m) => m[1]);
    return Array.from(new Set(matches)).sort();
}

function extractStaticTCalls(source: string): string[] {
    const keys: string[] = [];
    // Match t('...') or t("...") including escaped characters like \n inside single/double quotes.
    const pattern = /\bt\(\s*('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")\s*(?:,|\))/g;
    for (const match of source.matchAll(pattern)) {
        const rawLiteral = match[1];
        if (!rawLiteral) {
            continue;
        }
        const inner = rawLiteral.slice(1, -1);
        const unescaped = inner
            .replace(/\\n/g, '\n')
            .replace(/\\t/g, '\t')
            .replace(/\\'/g, "'")
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, '\\');
        keys.push(unescaped);
    }
    return keys;
}

interface MiniDomNode {
    tagName: string;
    id: string;
    className: string;
    tabIndex: number;
    title: string;
    textContent: string;
    type: string;
    hidden: boolean;
    disabled: boolean;
    dataset: Record<string, string>;
    children: MiniDomNode[];
    attrs: Map<string, string>;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    hasAttribute(k: string): boolean;
    removeAttribute(k: string): void;
    append(...nodes: MiniDomNode[]): void;
    appendChild(node: MiniDomNode): MiniDomNode;
    replaceChildren(...nodes: MiniDomNode[]): void;
    remove(): void;
    addEventListener(): void;
    removeEventListener(): void;
    querySelectorAll(): MiniDomNode[];
    querySelector(): MiniDomNode | null;
}

function createMiniDomNode(tagName = 'div'): MiniDomNode {
    const node: MiniDomNode = {
        tagName: tagName.toUpperCase(),
        id: '',
        className: '',
        tabIndex: -1,
        title: '',
        textContent: '',
        type: '',
        hidden: false,
        disabled: false,
        dataset: {},
        children: [],
        attrs: new Map(),
        setAttribute(k, v) {
            this.attrs.set(k, v);
        },
        getAttribute(k) {
            return this.attrs.get(k) ?? null;
        },
        hasAttribute(k) {
            return this.attrs.has(k);
        },
        removeAttribute(k) {
            this.attrs.delete(k);
        },
        append(...nodes) {
            nodes.forEach((n) => this.appendChild(n));
        },
        appendChild(child) {
            this.children.push(child);
            return child;
        },
        replaceChildren(...nodes) {
            this.children.length = 0;
            nodes.forEach((n) => this.children.push(n));
        },
        remove() {
            // no-op for stub
        },
        addEventListener() {
            // no-op
        },
        removeEventListener() {
            // no-op
        },
        querySelectorAll() {
            return [];
        },
        querySelector() {
            return null;
        },
    };
    return node;
}

describe('ST-Agentic 3-locale i18n runtime (#21)', () => {
    afterEach(() => {
        setLocale('zh-CN');
        embedCardMocks.characters.length = 0;
        embedCardMocks.chat.length = 0;
        embedCardMocks.this_chid = undefined;
        vi.clearAllMocks();
    });

    it('resolves all raw locale variants into zh-CN, zh-TW, or en', () => {
        // Empty / missing -> zh-CN (deterministic default for standalone tests)
        expect(resolveAgenticLocale()).toBe('zh-CN');
        expect(resolveAgenticLocale(undefined)).toBe('zh-CN');
        expect(resolveAgenticLocale(null)).toBe('zh-CN');
        expect(resolveAgenticLocale('')).toBe('zh-CN');
        expect(resolveAgenticLocale('   ')).toBe('zh-CN');

        // Traditional Chinese variants -> zh-TW
        for (const raw of [
            'zh-tw',
            'zh-TW',
            'zh_TW',
            'zh-hk',
            'zh-HK',
            'zh-mo',
            'zh-MO',
            'zh-hant',
            'zh-Hant',
            'zh-Hant-TW',
            '  zh-Hant-HK  ',
        ]) {
            expect(resolveAgenticLocale(raw), `raw=${raw}`).toBe('zh-TW');
        }

        // Simplified / generic Chinese variants -> zh-CN
        for (const raw of [
            'zh',
            'zh-cn',
            'zh-CN',
            'zh_CN',
            'zh-sg',
            'zh-SG',
            'zh-hans',
            'zh-Hans',
            'zh-Hans-CN',
            ' ZH-CN ',
        ]) {
            expect(resolveAgenticLocale(raw), `raw=${raw}`).toBe('zh-CN');
        }

        // All non-Chinese locales -> en
        for (const raw of [
            'en',
            'en-us',
            'en-US',
            'en_GB',
            'ja',
            'ja-jp',
            'ko-kr',
            'fr-FR',
            'de-DE',
            'es-419',
        ]) {
            expect(resolveAgenticLocale(raw), `raw=${raw}`).toBe('en');
        }
    });

    it('registers all 5 modular dictionaries and interpolates placeholders across zh-CN, zh-TW, and en', () => {
        const dicts = getRegisteredDictionaries();
        expect(Object.keys(dicts)).toEqual(
            expect.arrayContaining(['host', 'shell', 'assistant', 'session', 'studio']),
        );

        registerLocaleDictionary('test_interp', {
            'zh-TW': {
                '共 {count} 项 ({label})': '共 {count} 項 ({label})',
            },
            en: {
                '共 {count} 项 ({label})': '{count} items ({label})',
            },
        });

        setLocale('zh-CN');
        expect(t('共 {count} 项 ({label})', { count: 5, label: 'A$&$1' })).toBe('共 5 项 (A$&$1)');

        setLocale('zh-TW');
        expect(t('共 {count} 项 ({label})', { count: 5, label: 'A$&$1' })).toBe('共 5 項 (A$&$1)');

        setLocale('en');
        expect(t('共 {count} 项 ({label})', { count: 5, label: 'A$&$1' })).toBe('5 items (A$&$1)');

        // Unknown placeholders stay untouched; missing keys fall back to zhText cleanly.
        expect(t('未注册文案 {missing} {known}', { known: 42 })).toBe('未注册文案 {missing} 42');
    });

    it('notifies subscribeLocale listeners on locale change and stops after unsubscribe', () => {
        const seen: AgenticLocale[] = [];
        const unsubscribe = subscribeLocale((next) => {
            seen.push(next);
        });

        expect(getLocale()).toBe('zh-CN');
        // Setting same locale must not fire duplicate notifications.
        setLocale('zh-CN');
        expect(seen).toEqual([]);

        setLocale('en');
        setLocale('zh-TW');
        setLocale('zh-TW');
        expect(seen).toEqual(['en', 'zh-TW']);

        unsubscribe();
        setLocale('zh-CN');
        expect(seen).toEqual(['en', 'zh-TW']);
    });

    it('ensures every key in dict-host.ts has non-empty zh-TW and en values, matching placeholders, and zero CJK in en', () => {
        const zhTwKeys = Object.keys(HOST_LOCALE_DICT['zh-TW']).sort();
        const enKeys = Object.keys(HOST_LOCALE_DICT.en).sort();

        expect(zhTwKeys.length).toBeGreaterThan(0);
        expect(enKeys).toEqual(zhTwKeys);

        for (const key of zhTwKeys) {
            const twVal = HOST_LOCALE_DICT['zh-TW'][key];
            const enVal = HOST_LOCALE_DICT.en[key];

            expect(twVal.trim().length, `zh-TW missing/empty for "${key}"`).toBeGreaterThan(0);
            expect(enVal.trim().length, `en missing/empty for "${key}"`).toBeGreaterThan(0);
            expect(/[\u4e00-\u9fff]/.test(enVal), `en value still has CJK for "${key}": ${enVal}`).toBe(
                false,
            );

            const expectedPlaceholders = extractPlaceholders(key);
            expect(extractPlaceholders(twVal), `zh-TW placeholder mismatch for "${key}"`).toEqual(
                expectedPlaceholders,
            );
            expect(extractPlaceholders(enVal), `en placeholder mismatch for "${key}"`).toEqual(
                expectedPlaceholders,
            );
        }
    });

    it('covers every static t(...) call across src/index.ts, src/host/embed-card.ts, and src/ui/capsule/**', async () => {
        const fsModuleName = 'node:fs';
        const { readFileSync } = (await import(fsModuleName)) as {
            readFileSync: (path: URL, encoding: string) => string;
        };

        const targetFiles = [
            '../../../src/index.ts',
            '../../../src/host/embed-card.ts',
            '../../../src/ui/capsule/AgenticCapsuleElement.ts',
            '../../../src/ui/capsule/HostEntryWidgets.tsx',
        ];

        const missingZhTw: string[] = [];
        const missingEn: string[] = [];

        for (const relPath of targetFiles) {
            const content = readFileSync(new URL(relPath, import.meta.url), 'utf8');
            const calls = extractStaticTCalls(content);
            expect(calls.length, `Expected localized t(...) calls in ${relPath}`).toBeGreaterThan(0);
            for (const key of calls) {
                if (!Object.prototype.hasOwnProperty.call(HOST_LOCALE_DICT['zh-TW'], key)) {
                    missingZhTw.push(`${relPath}: ${key}`);
                }
                if (!Object.prototype.hasOwnProperty.call(HOST_LOCALE_DICT.en, key)) {
                    missingEn.push(`${relPath}: ${key}`);
                }
            }
        }

        expect(missingZhTw).toEqual([]);
        expect(missingEn).toEqual([]);
    });

    it('keeps locales/zh-cn.json and locales/zh-tw.json valid JSON with identical key sets', () => {
        const zhCn = zhCnLocale as Record<string, string>;
        const zhTw = zhTwLocale as Record<string, string>;

        expect(Object.keys(zhTw).sort()).toEqual(Object.keys(zhCn).sort());
        for (const key of Object.keys(zhCn)) {
            expect(zhCn[key].trim().length, `zh-cn empty for ${key}`).toBeGreaterThan(0);
            expect(zhTw[key].trim().length, `zh-tw empty for ${key}`).toBeGreaterThan(0);
        }
    });

    it('localizes embed-card.ts in English without ever falling back to Chinese', async () => {
        setLocale('en');
        const noCharStatus = await getEmbeddedCardStatus();
        expect(noCharStatus.characterName).toBe('No character selected');
        expect(/[\u4e00-\u9fff]/.test(noCharStatus.characterName)).toBe(false);

        await expect(embedPresetToCard('missing')).rejects.toThrow(
            'No active character selected; unable to embed preset.',
        );
        await expect(embedFilesToCard({})).rejects.toThrow(
            'No active character selected; unable to embed files.',
        );
        await expect(importEmbeddedFromCard()).rejects.toThrow(
            'No active character selected; unable to import embedded data.',
        );

        const settings = createDefaultSettings();
        const store = new AppStore({
            initialSettings: settings,
            services: createMockUIServices(),
        });
        try {
            embedCardMocks.characters.push({
                name: 'Alice',
                avatar: 'alice.png',
                data: { extensions: {} },
            });
            embedCardMocks.this_chid = 0;

            const emptyImport = await importEmbeddedFromCard(0, { store });
            expect(emptyImport.message).toBe(
                'No embedded presets or files found on this character card.',
            );

            const activePreset = store.getActivePreset();
            const embedMsg = await embedPresetToCard(activePreset, 0, { store });
            expect(embedMsg).toContain('Embedded preset');
            expect(/[\u4e00-\u9fff]/.test(embedMsg)).toBe(false);

            const importRes = await importEmbeddedFromCard(0, { store });
            expect(importRes.message).toContain('Imported 1 preset(s) and 0 workspace file(s) from "Alice"');
            expect(/[\u4e00-\u9fff]/.test(importRes.message)).toBe(false);

            setLocale('zh-TW');
            const twImport = await importEmbeddedFromCard(0, { store });
            expect(twImport.message).toContain('已從角色卡「Alice」匯入');
        } finally {
            store.dispose();
        }
    });

    it('dynamically updates mounted #extensionsMenu wand items and AgenticCapsuleElement on locale switches', () => {
        const originalDoc = (globalThis as { document?: unknown }).document;
        (globalThis as { document?: unknown }).document = {
            createElement: (tag: string) => createMiniDomNode(tag),
            createElementNS: (_ns: string, tag: string) => createMiniDomNode(tag),
        };

        try {
            // 1. Wand menu items react to setLocale()
            const container = createMiniDomNode('div');
            const store = {
                getSnapshot: () => ({ activeTarget: { messageId: 0, swipeId: 0 } }),
                openConsole: vi.fn(),
                rerunAfterTurn: vi.fn(async () => undefined),
                pushToast: vi.fn(),
            } as unknown as AppStore;

            const unmount = mountExtensionsMenuItems(container as unknown as HTMLElement, store);
            expect(container.children.map((c) => c.children[1]?.textContent)).toEqual([
                '打开 Agentic 助手',
                '重新运行后置触发',
            ]);

            setLocale('en');
            expect(container.children.map((c) => c.children[1]?.textContent)).toEqual([
                'Open Agentic Assistant',
                'Rerun After-Turn Triggers',
            ]);

            setLocale('zh-TW');
            expect(container.children.map((c) => c.children[1]?.textContent)).toEqual([
                '開啟 Agentic 助手',
                '重新執行後置觸發',
            ]);
            unmount();

            // 2. AgenticCapsuleElement re-renders live on subscribeLocale
            setLocale('zh-CN');
            const shadowRoot = createMiniDomNode('shadow-root');
            const capsule = new AgenticCapsuleElement();
            const capAny = capsule as unknown as {
                _shadow: unknown;
                _summaryMainEl: MiniDomNode | null;
                _summaryMetaEl: MiniDomNode | null;
                _resumePillEl: MiniDomNode | null;
                hasAttribute: (k: string) => boolean;
                setAttribute: (k: string, v: string) => void;
                initShadowDom: () => void;
            };
            capAny._shadow = shadowRoot;
            capAny.hasAttribute = () => true;
            capAny.setAttribute = () => {};
            capAny.initShadowDom();

            capsule.connectedCallback();
            capsule.setState({
                status: 'interrupted',
                interruptedReason: 'user_stop',
                canResume: true,
                stepCount: 2,
                cacheHitRate: 0.925,
            });
            expect(capAny._summaryMainEl?.textContent).toBe('已手动停止，可继续生成');
            expect(capAny._summaryMetaEl?.textContent).toBe('');
            expect(capAny._resumePillEl?.textContent).toBe('↻ 恢复');

            setLocale('en');
            expect(capAny._summaryMainEl?.textContent).toBe('Stopped by user, resumable');
            expect(capAny._summaryMetaEl?.textContent).toBe('');
            expect(capAny._resumePillEl?.textContent).toBe('↻ Resume');

            setLocale('zh-TW');
            expect(capAny._summaryMainEl?.textContent).toBe('已手動停止，可繼續生成');
            expect(capAny._summaryMetaEl?.textContent).toBe('');
            expect(capAny._resumePillEl?.textContent).toBe('↻ 恢復');

            // Also verify streaming step + cache hit badge formatting in English
            setLocale('en');
            capsule.setState({ status: 'streaming', stepCount: 1, cacheHitRate: 0.925 });
            expect(capAny._summaryMainEl?.textContent).toBe('Generating response');
            expect(capAny._summaryMetaEl?.textContent).toBe('1 step · Cache 92.5%');

            capsule.setState({ status: 'streaming', stepCount: 3, cacheHitRate: 0.925 });
            expect(capAny._summaryMetaEl?.textContent).toBe('3 steps · Cache 92.5%');

            capsule.disconnectedCallback();
        } finally {
            if (originalDoc === undefined) {
                delete (globalThis as { document?: unknown }).document;
            } else {
                (globalThis as { document?: unknown }).document = originalDoc;
            }
        }
    });
});
