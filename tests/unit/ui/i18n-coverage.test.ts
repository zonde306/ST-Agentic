import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_PROMPT_TRIGGER_GROUPS } from '@/core/config';
import {
    ASSISTANT_LOCALE_DICT,
    HOST_LOCALE_DICT,
    type LocaleDictionary,
    SESSION_LOCALE_DICT,
    SHELL_LOCALE_DICT,
    STUDIO_LOCALE_DICT,
    getRegisteredDictionaries,
    setLocale,
    t,
} from '@/ui/i18n';

interface FsDirentLike {
    name: string;
    isDirectory(): boolean;
}

interface FsLike {
    readdirSync(dir: string, options: { withFileTypes: true }): FsDirentLike[];
    readFileSync(filePath: string, encoding: 'utf8'): string;
}

interface PathLike {
    join(...segments: string[]): string;
    relative(from: string, to: string): string;
    resolve(...segments: string[]): string;
}

interface UrlLike {
    fileURLToPath(url: URL | string): string;
}

const REGISTERED_DICT_LIST: ReadonlyArray<{
    name: string;
    fileName: string;
    dict: LocaleDictionary;
}> = [
    { name: 'host', fileName: 'dict-host.ts', dict: HOST_LOCALE_DICT },
    { name: 'shell', fileName: 'dict-shell.ts', dict: SHELL_LOCALE_DICT },
    { name: 'assistant', fileName: 'dict-assistant.ts', dict: ASSISTANT_LOCALE_DICT },
    { name: 'session', fileName: 'dict-session.ts', dict: SESSION_LOCALE_DICT },
    { name: 'studio', fileName: 'dict-studio.ts', dict: STUDIO_LOCALE_DICT },
];

// Matches Han ideographs, CJK Symbols & Punctuation (U+3000..U+303F),
// and Fullwidth ASCII/Punctuation forms (U+FF01..U+FF60, U+FFE0..U+FFE6).
const CJK_OR_FULLWIDTH_PATTERN = /[\u4e00-\u9fff\u3000-\u303f\uff01-\uff60\uffe0-\uffe6]/;
const CONTEXT_PREFIX_PATTERN = /^[a-z0-9_-]+::/;

function stripContextPrefix(key: string): string {
    return key.replace(CONTEXT_PREFIX_PATTERN, '');
}

/**
 * Extract single-brace `{placeholder}` tokens while ignoring double-brace
 * SillyTavern macros such as `{{user}}`, `{{char}}`, or `{{name}}`.
 */
function extractPlaceholders(template: string): string[] {
    const matches = Array.from(template.matchAll(/(?<!\{)\{([a-zA-Z0-9_]+)\}(?!\})/g)).map(
        (match) => match[1],
    );
    return Array.from(new Set(matches)).sort();
}

async function loadNodeHelpers(): Promise<{
    fs: FsLike;
    path: PathLike;
    repoRoot: string;
}> {
    const fsModuleName = 'node:fs';
    const pathModuleName = 'node:path';
    const urlModuleName = 'node:url';
    const [fs, path, url] = await Promise.all([
        import(fsModuleName) as Promise<FsLike>,
        import(pathModuleName) as Promise<PathLike>,
        import(urlModuleName) as Promise<UrlLike>,
    ]);
    const currentFile = url.fileURLToPath(import.meta.url);
    const repoRoot = path.resolve(currentFile, '../../../..');
    return { fs, path, repoRoot };
}

function walkTsFiles(fs: FsLike, path: PathLike, dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walkTsFiles(fs, path, fullPath, out);
        } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
            out.push(fullPath);
        }
    }
    return out;
}

function extractStringCandidates(expr: ts.Expression): string[] {
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
        return [expr.text];
    }
    if (ts.isParenthesizedExpression(expr)) {
        return extractStringCandidates(expr.expression);
    }
    if (ts.isConditionalExpression(expr)) {
        return [
            ...extractStringCandidates(expr.whenTrue),
            ...extractStringCandidates(expr.whenFalse),
        ];
    }
    if (
        ts.isBinaryExpression(expr)
        && expr.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
        const left = extractStringCandidates(expr.left);
        const right = extractStringCandidates(expr.right);
        if (left.length === 1 && right.length === 1) {
            return [left[0] + right[0]];
        }
    }
    return [];
}

function getPropertyNameText(name: ts.PropertyName): string | null {
    if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
        return name.text;
    }
    if (ts.isIdentifier(name)) {
        return name.text;
    }
    return null;
}

describe('ST-Agentic cross-dictionary i18n coverage & integrity (#21)', () => {
    afterEach(() => {
        setLocale('zh-CN');
    });

    it('resolves contextual disambiguation cleanly across zh-CN, zh-TW, and en without breaking zh-CN output', () => {
        const cases: ReadonlyArray<{
            key: string;
            params?: Record<string, string | number>;
            context: string;
            zhCn: string;
            zhTw: string;
            enDefault: string;
            enContext: string;
        }> = [
            {
                key: '复制',
                context: 'duplicate',
                zhCn: '复制',
                zhTw: '複製',
                enDefault: 'Copy',
                enContext: 'Duplicate',
            },
            {
                key: '{count} 条',
                params: { count: 7 },
                context: 'items',
                zhCn: '7 条',
                zhTw: '7 條',
                enDefault: '7 msgs',
                enContext: '7',
            },
            {
                key: '编辑消息',
                context: 'event',
                zhCn: '编辑消息',
                zhTw: '編輯訊息',
                enDefault: 'Edit message',
                enContext: 'Message Edited',
            },
            {
                key: '删除消息',
                context: 'event',
                zhCn: '删除消息',
                zhTw: '刪除訊息',
                enDefault: 'Delete message',
                enContext: 'Message Deleted',
            },
            {
                key: '提示词',
                context: 'singular',
                zhCn: '提示词',
                zhTw: '提示詞',
                enDefault: 'Prompts',
                enContext: 'Prompt',
            },
            {
                key: 'API 连接',
                context: 'field',
                zhCn: 'API 连接',
                zhTw: 'API 連線',
                enDefault: 'API Connections',
                enContext: 'API Connection',
            },
            {
                key: '{count} 轮',
                params: { count: 4 },
                context: 'turns',
                zhCn: '4 轮',
                zhTw: '4 輪',
                enDefault: '4 rounds',
                enContext: '4 turns',
            },
            {
                key: '；',
                context: 'join',
                zhCn: '；',
                zhTw: '；',
                enDefault: ';',
                enContext: '; ',
            },
            {
                key: '脚本',
                context: 'filter',
                zhCn: '脚本',
                zhTw: '腳本',
                enDefault: 'Script',
                enContext: 'Scripts',
            },
            {
                key: '工具名称',
                context: 'inline',
                zhCn: '工具名称',
                zhTw: '工具名稱',
                enDefault: 'Tool Name',
                enContext: 'tool name',
            },
            {
                key: '支线对话',
                context: 'scope',
                zhCn: '支线对话',
                zhTw: '支線對話',
                enDefault: 'Side Sessions',
                enContext: 'SideGen Chat',
            },
            {
                key: '主生成',
                context: 'phase',
                zhCn: '主生成',
                zhTw: '主生成',
                enDefault: 'Main Generation',
                enContext: 'Main Turn',
            },
        ];

        for (const item of cases) {
            setLocale('zh-CN');
            expect(t(item.key, item.params)).toBe(item.zhCn);
            expect(t(item.key, item.params, item.context)).toBe(item.zhCn);

            setLocale('zh-TW');
            expect(t(item.key, item.params)).toBe(item.zhTw);
            expect(t(item.key, item.params, item.context)).toBe(item.zhTw);

            setLocale('en');
            expect(t(item.key, item.params)).toBe(item.enDefault);
            expect(t(item.key, item.params, item.context)).toBe(item.enContext);
            // Unknown context must fall back gracefully to the base key translation.
            expect(t(item.key, item.params, 'nonexistent_context')).toBe(item.enDefault);
        }
    });

    it('has zero conflicting duplicate keys across all 5 registered dictionaries and zero intra-dictionary duplicates', async () => {
        const registered = getRegisteredDictionaries();
        for (const { name } of REGISTERED_DICT_LIST) {
            expect(registered[name], `Missing registered dictionary "${name}"`).toBeDefined();
        }

        const zhTwOwners = new Map<string, { dict: string; value: string }>();
        const enOwners = new Map<string, { dict: string; value: string }>();
        const conflicts: string[] = [];

        for (const { name, dict } of REGISTERED_DICT_LIST) {
            const twKeys = Object.keys(dict['zh-TW']).sort();
            const enKeys = Object.keys(dict.en).sort();
            expect(enKeys, `Key mismatch between zh-TW and en in dict-${name}.ts`).toEqual(twKeys);

            for (const [key, value] of Object.entries(dict['zh-TW'])) {
                const prev = zhTwOwners.get(key);
                if (prev && prev.value !== value) {
                    conflicts.push(
                        `[zh-TW] ${JSON.stringify(key)}: ${prev.dict}=${JSON.stringify(prev.value)} vs ${name}=${JSON.stringify(value)}`,
                    );
                } else if (!prev) {
                    zhTwOwners.set(key, { dict: name, value });
                }
            }

            for (const [key, value] of Object.entries(dict.en)) {
                const prev = enOwners.get(key);
                if (prev && prev.value !== value) {
                    conflicts.push(
                        `[en] ${JSON.stringify(key)}: ${prev.dict}=${JSON.stringify(prev.value)} vs ${name}=${JSON.stringify(value)}`,
                    );
                } else if (!prev) {
                    enOwners.set(key, { dict: name, value });
                }
            }
        }

        expect(conflicts).toEqual([]);

        // AST check for duplicate literal property keys inside any single dict-*.ts file.
        const { fs, path, repoRoot } = await loadNodeHelpers();
        const intraDuplicates: string[] = [];

        for (const { fileName } of REGISTERED_DICT_LIST) {
            const filePath = path.join(repoRoot, 'src', 'ui', 'i18n', fileName);
            const source = fs.readFileSync(filePath, 'utf8');
            const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);

            const visit = (node: ts.Node) => {
                if (ts.isPropertyAssignment(node)) {
                    const section = getPropertyNameText(node.name);
                    if (
                        (section === 'zh-TW' || section === 'en')
                        && ts.isObjectLiteralExpression(node.initializer)
                    ) {
                        const seen = new Set<string>();
                        for (const prop of node.initializer.properties) {
                            if (ts.isPropertyAssignment(prop)) {
                                const propKey = getPropertyNameText(prop.name);
                                if (propKey !== null) {
                                    if (seen.has(propKey)) {
                                        intraDuplicates.push(
                                            `${fileName}[${section}]: duplicate key ${JSON.stringify(propKey)}`,
                                        );
                                    }
                                    seen.add(propKey);
                                }
                            }
                        }
                    }
                }
                ts.forEachChild(node, visit);
            };
            visit(sf);
        }

        expect(intraDuplicates).toEqual([]);
    });

    it('enforces non-empty translations, exact {placeholder} parity, and zero CJK/fullwidth leaks in en across all 5 dictionaries', () => {
        const emptyViolations: string[] = [];
        const placeholderViolations: string[] = [];
        const cjkLeakViolations: string[] = [];

        for (const { name, dict } of REGISTERED_DICT_LIST) {
            for (const key of Object.keys(dict['zh-TW'])) {
                const twValue = dict['zh-TW'][key];
                const enValue = dict.en[key];
                const baseKey = stripContextPrefix(key);
                const expectedPlaceholders = extractPlaceholders(baseKey);

                if (typeof twValue !== 'string' || twValue.trim().length === 0) {
                    emptyViolations.push(`dict-${name}[zh-TW]: ${JSON.stringify(key)}`);
                }
                if (typeof enValue !== 'string' || enValue.trim().length === 0) {
                    emptyViolations.push(`dict-${name}[en]: ${JSON.stringify(key)}`);
                }

                const twPlaceholders = extractPlaceholders(twValue);
                if (JSON.stringify(twPlaceholders) !== JSON.stringify(expectedPlaceholders)) {
                    placeholderViolations.push(
                        `dict-${name}[zh-TW] ${JSON.stringify(key)}: expected ${JSON.stringify(expectedPlaceholders)}, got ${JSON.stringify(twPlaceholders)}`,
                    );
                }

                const enPlaceholders = extractPlaceholders(enValue);
                if (JSON.stringify(enPlaceholders) !== JSON.stringify(expectedPlaceholders)) {
                    placeholderViolations.push(
                        `dict-${name}[en] ${JSON.stringify(key)}: expected ${JSON.stringify(expectedPlaceholders)}, got ${JSON.stringify(enPlaceholders)}`,
                    );
                }

                if (CJK_OR_FULLWIDTH_PATTERN.test(enValue)) {
                    cjkLeakViolations.push(
                        `dict-${name}[en] ${JSON.stringify(key)} -> ${JSON.stringify(enValue)}`,
                    );
                }
            }
        }

        expect(emptyViolations).toEqual([]);
        expect(placeholderViolations).toEqual([]);
        expect(cjkLeakViolations).toEqual([]);
    });

    it('covers every static t(...) call (including 3rd context arg) across src/ui/**, src/host/**, src/index.ts, and builtin prompt triggers', async () => {
        const { fs, path, repoRoot } = await loadNodeHelpers();
        const i18nDir = path.join(repoRoot, 'src', 'ui', 'i18n');

        const targetFiles = [
            path.join(repoRoot, 'src', 'index.ts'),
            ...walkTsFiles(fs, path, path.join(repoRoot, 'src', 'host')),
            ...walkTsFiles(fs, path, path.join(repoRoot, 'src', 'ui')).filter(
                (file) => !file.startsWith(i18nDir),
            ),
        ];

        const mergedZhTw: Record<string, string> = Object.create(null) as Record<string, string>;
        const mergedEn: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const { dict } of REGISTERED_DICT_LIST) {
            Object.assign(mergedZhTw, dict['zh-TW']);
            Object.assign(mergedEn, dict.en);
        }

        const missingEntries: string[] = [];
        let scannedCallCount = 0;

        for (const filePath of targetFiles) {
            const source = fs.readFileSync(filePath, 'utf8');
            const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
            const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);
            const relPath = path.relative(repoRoot, filePath).replace(/\\/g, '/');

            const visit = (node: ts.Node) => {
                if (
                    ts.isCallExpression(node)
                    && ts.isIdentifier(node.expression)
                    && node.expression.text === 't'
                    && node.arguments.length >= 1
                ) {
                    const keyCandidates = extractStringCandidates(node.arguments[0]);
                    const contextCandidates = node.arguments[2]
                        ? extractStringCandidates(node.arguments[2])
                        : [undefined];

                    if (keyCandidates.length > 0) {
                        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
                        const resolvedContexts =
                            contextCandidates.length > 0 ? contextCandidates : [undefined];

                        for (const key of keyCandidates) {
                            for (const ctx of resolvedContexts) {
                                scannedCallCount += 1;
                                const lookupKey = ctx ? `${ctx}::${key}` : key;
                                const twVal = mergedZhTw[lookupKey];
                                const enVal = mergedEn[lookupKey];

                                if (typeof twVal !== 'string' || twVal.trim().length === 0) {
                                    missingEntries.push(
                                        `${relPath}:${line} missing zh-TW for ${JSON.stringify(lookupKey)}`,
                                    );
                                }
                                if (typeof enVal !== 'string' || enVal.trim().length === 0) {
                                    missingEntries.push(
                                        `${relPath}:${line} missing en for ${JSON.stringify(lookupKey)}`,
                                    );
                                }
                            }
                        }
                    }
                }
                ts.forEachChild(node, visit);
            };
            visit(sf);
        }

        // Also cover dynamic prompt trigger labels/descriptions localized in PromptTriggerPicker & studio-helpers.
        for (const group of BUILTIN_PROMPT_TRIGGER_GROUPS) {
            const triggerStrings = [
                group.label,
                ...group.options.flatMap((opt) => [opt.label, opt.shortLabel, opt.desc]),
            ];
            for (const label of triggerStrings) {
                if (typeof mergedZhTw[label] !== 'string' || mergedZhTw[label].trim().length === 0) {
                    missingEntries.push(`BUILTIN_PROMPT_TRIGGER_GROUPS missing zh-TW: ${JSON.stringify(label)}`);
                }
                if (typeof mergedEn[label] !== 'string' || mergedEn[label].trim().length === 0) {
                    missingEntries.push(`BUILTIN_PROMPT_TRIGGER_GROUPS missing en: ${JSON.stringify(label)}`);
                }
            }
        }

        expect(scannedCallCount).toBeGreaterThan(2000);
        expect(missingEntries).toEqual([]);
    });
});
