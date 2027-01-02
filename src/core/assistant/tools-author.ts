import { z } from 'zod';
import type { HostAuthorBridge } from '@/core/bridge';
import { DecoratorParser, parseDecoratorLine } from '@/core/lore';
import type {
    AssistantAttachment,
    AssistantToolScreenshot,
    HostCharacterFull,
    HostCharacterPatch,
    HostPersonaEntry,
    HostPersonaPatch,
    HostRegexScript,
    LorebookReferences,
    RawLoreEntry,
    WorldInfoBookSnapshot,
    WorldInfoEntryUpsert,
} from '@/core/types';
import { canonicalClone } from '@/core/utils';
import {
    countLines,
    formatByteSize,
    formatFileReadResult,
    grepLinesInText,
    utf8ByteLength,
} from '@/core/vfs';
import { computeDiffLines } from './approval';
import { redactWithReport } from './redact';
import {
    finalizeMutationToolResult,
    finalizeReadToolResult,
    finalizeToolError,
    foldInlineBase64,
    rewriteReadFooterHint,
    throwIfAssistantAborted,
    truncateSummary,
    type AssistantToolContext,
    type AssistantToolDefinition,
} from './tools-chat';

/** Official `ST-Prompt-Template` leading `@@` decorators accepted by `lintWorldInfoContent` without warnings. */
const ST_PROMPT_TEMPLATE_DECORATORS: ReadonlySet<string> = new Set([
    '@@activate',
    '@@dont_activate',
    '@@message_formatting',
    '@@generate_before',
    '@@generate_after',
    '@@render_before',
    '@@render_after',
    '@@dont_preload',
    '@@preload',
    '@@only_preload',
    '@@initial_variables',
    '@@always_enabled',
    '@@private',
    '@@if',
    '@@iframe',
    '@@preprocessing',
]);

/**
 * Lightweight, non-blocking syntax checker for raw World Info entries authored in
 * `author` / `full` modes. Flags unclosed `<%` EJS tags and unknown leading `@@`
 * decorators without mutating or blocking the write.
 */
export function lintWorldInfoContent(content: string): string[] {
    if (!content) {
        return [];
    }

    const warnings: string[] = [];
    const lines = content.split(/\r?\n/);

    // 1. Check leading @@ decorator lines (stop once non-@@ body begins)
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!line.startsWith('@@')) {
            break;
        }
        if (line.startsWith('@@@')) {
            // Escaped literal @@, stop decorator header scan
            break;
        }
        const parsed = parseDecoratorLine(line);
        if (
            parsed
            && !DecoratorParser.isKnownDecorator(parsed.name)
            && !ST_PROMPT_TEMPLATE_DECORATORS.has(parsed.name)
        ) {
            warnings.push(
                `Line ${i + 1}: unknown decorator "${parsed.name}" (non-blocking warning).`,
            );
        }
    }

    // 2. Check EJS `<% ... %>` balance
    let cursor = 0;
    let openCount = 0;
    while (cursor < content.length) {
        const openIdx = content.indexOf('<%', cursor);
        const closeIdx = content.indexOf('%>', cursor);

        if (openIdx === -1 && closeIdx === -1) {
            break;
        }

        if (openIdx !== -1 && (closeIdx === -1 || openIdx < closeIdx)) {
            if (openCount > 0) {
                warnings.push(
                    `Nested or unclosed EJS opening tag "<%" near offset ${openIdx} (non-blocking warning).`,
                );
            }
            openCount += 1;
            cursor = openIdx + 2;
        } else {
            if (openCount === 0) {
                warnings.push(
                    `Unmatched EJS closing tag "%>" near offset ${closeIdx} (non-blocking warning).`,
                );
            } else {
                openCount -= 1;
            }
            cursor = closeIdx + 2;
        }
    }

    if (openCount > 0) {
        warnings.push('Unclosed EJS tag "<%" detected without matching "%>" (non-blocking warning).');
    }

    return warnings;
}

export function requireAuthorBridge(ctx: AssistantToolContext): HostAuthorBridge {
    if (!ctx.bridge.author) {
        throw new Error('HostAuthorBridge is not available in this environment.');
    }
    return ctx.bridge.author;
}

export const WORLD_INFO_ENTRY_FIELDS_SHAPE = {
    uid: z.number().int().min(0).optional().describe('Existing entry UID to update; omit to create new entry.'),
    comment: z.string().optional().describe('Entry title / comment.'),
    content: z
        .string()
        .describe('Raw entry content. Raw @@ decorators and <% ... %> EJS code are preserved verbatim.'),
    keys: z.array(z.string()).optional().describe('Primary activation keywords.'),
    keysecondary: z.array(z.string()).optional(),
    constant: z.boolean().optional(),
    selective: z.boolean().optional(),
    selectiveLogic: z.number().int().optional(),
    disable: z.boolean().optional(),
    position: z.number().int().optional(),
    depth: z.number().int().optional(),
    order: z.number().int().optional(),
    role: z.number().int().optional(),
    caseSensitive: z.boolean().nullable().optional(),
    matchWholeWords: z.union([z.boolean(), z.number().int()]).nullable().optional(),
    probability: z.number().optional(),
    useProbability: z.boolean().optional(),
    group: z.string().optional(),
    groupOverride: z.boolean().optional(),
    groupWeight: z.number().optional(),
    useGroupScoring: z.boolean().nullable().optional(),
    scanDepth: z.number().int().nullable().optional(),
    excludeRecursion: z.boolean().optional(),
    preventRecursion: z.boolean().optional(),
    delayUntilRecursion: z.union([z.boolean(), z.number().int()]).optional(),
    sticky: z.number().int().nullable().optional(),
    cooldown: z.number().int().nullable().optional(),
    delay: z.number().int().nullable().optional(),
    matchPersonaDescription: z.boolean().optional(),
    matchCharacterDescription: z.boolean().optional(),
    matchCharacterPersonality: z.boolean().optional(),
    matchCharacterDepthPrompt: z.boolean().optional(),
    matchScenario: z.boolean().optional(),
    matchCreatorNotes: z.boolean().optional(),
    ignoreBudget: z.boolean().optional(),
    triggers: z.array(z.string()).optional(),
    outletName: z.string().optional(),
    extensions: z.record(z.string(), z.unknown()).optional(),
};

export function toWorldInfoUpsertPayload(
    args: {
        uid?: number;
        comment?: string;
        content: string;
        keys?: string[];
        keysecondary?: string[];
        constant?: boolean;
        selective?: boolean;
        selectiveLogic?: number;
        disable?: boolean;
        position?: number;
        depth?: number;
        order?: number;
        role?: number;
        caseSensitive?: boolean | null;
        matchWholeWords?: boolean | number | null;
        probability?: number;
        useProbability?: boolean;
        group?: string;
        groupOverride?: boolean;
        groupWeight?: number;
        useGroupScoring?: boolean | null;
        scanDepth?: number | null;
        excludeRecursion?: boolean;
        preventRecursion?: boolean;
        delayUntilRecursion?: boolean | number;
        sticky?: number | null;
        cooldown?: number | null;
        delay?: number | null;
        matchPersonaDescription?: boolean;
        matchCharacterDescription?: boolean;
        matchCharacterPersonality?: boolean;
        matchCharacterDepthPrompt?: boolean;
        matchScenario?: boolean;
        matchCreatorNotes?: boolean;
        ignoreBudget?: boolean;
        triggers?: string[];
        outletName?: string;
        extensions?: Record<string, unknown>;
    },
    existing?: RawLoreEntry,
): WorldInfoEntryUpsert {
    return {
        ...(args.uid !== undefined ? { uid: args.uid } : {}),
        ...(args.comment !== undefined ? { comment: args.comment } : {}),
        content: args.content,
        keys: args.keys !== undefined ? [...args.keys] : existing ? [...existing.keys] : [],
        ...(args.keysecondary !== undefined ? { keysecondary: [...args.keysecondary] } : {}),
        ...(args.constant !== undefined ? { constant: args.constant } : {}),
        ...(args.selective !== undefined ? { selective: args.selective } : {}),
        ...(args.selectiveLogic !== undefined ? { selectiveLogic: args.selectiveLogic } : {}),
        ...(args.disable !== undefined ? { disable: args.disable } : {}),
        ...(args.position !== undefined ? { position: args.position } : {}),
        ...(args.depth !== undefined ? { depth: args.depth } : {}),
        ...(args.order !== undefined ? { order: args.order } : {}),
        ...(args.role !== undefined ? { role: args.role } : {}),
        ...(args.caseSensitive !== undefined ? { caseSensitive: args.caseSensitive } : {}),
        ...(args.matchWholeWords !== undefined ? { matchWholeWords: args.matchWholeWords } : {}),
        ...(args.probability !== undefined ? { probability: args.probability } : {}),
        ...(args.useProbability !== undefined ? { useProbability: args.useProbability } : {}),
        ...(args.group !== undefined ? { group: args.group } : {}),
        ...(args.groupOverride !== undefined ? { groupOverride: args.groupOverride } : {}),
        ...(args.groupWeight !== undefined ? { groupWeight: args.groupWeight } : {}),
        ...(args.useGroupScoring !== undefined ? { useGroupScoring: args.useGroupScoring } : {}),
        ...(args.scanDepth !== undefined ? { scanDepth: args.scanDepth } : {}),
        ...(args.excludeRecursion !== undefined ? { excludeRecursion: args.excludeRecursion } : {}),
        ...(args.preventRecursion !== undefined ? { preventRecursion: args.preventRecursion } : {}),
        ...(args.delayUntilRecursion !== undefined
            ? { delayUntilRecursion: args.delayUntilRecursion }
            : {}),
        ...(args.sticky !== undefined ? { sticky: args.sticky } : {}),
        ...(args.cooldown !== undefined ? { cooldown: args.cooldown } : {}),
        ...(args.delay !== undefined ? { delay: args.delay } : {}),
        ...(args.matchPersonaDescription !== undefined
            ? { matchPersonaDescription: args.matchPersonaDescription }
            : {}),
        ...(args.matchCharacterDescription !== undefined
            ? { matchCharacterDescription: args.matchCharacterDescription }
            : {}),
        ...(args.matchCharacterPersonality !== undefined
            ? { matchCharacterPersonality: args.matchCharacterPersonality }
            : {}),
        ...(args.matchCharacterDepthPrompt !== undefined
            ? { matchCharacterDepthPrompt: args.matchCharacterDepthPrompt }
            : {}),
        ...(args.matchScenario !== undefined ? { matchScenario: args.matchScenario } : {}),
        ...(args.matchCreatorNotes !== undefined
            ? { matchCreatorNotes: args.matchCreatorNotes }
            : {}),
        ...(args.ignoreBudget !== undefined ? { ignoreBudget: args.ignoreBudget } : {}),
        ...(args.triggers !== undefined ? { triggers: [...args.triggers] } : {}),
        ...(args.outletName !== undefined ? { outletName: args.outletName } : {}),
        ...(args.extensions !== undefined ? { extensions: canonicalClone(args.extensions) } : {}),
    };
}

export interface WorldInfoReadQueryArgs {
    bookName?: string;
    uid?: number;
    query?: string;
    regex?: boolean;
    case_sensitive?: boolean;
    context_lines?: number;
    max_matches?: number;
    summaryOnly?: boolean;
    stripBase64?: boolean;
    start_line?: number;
    end_line?: number;
    line_numbers?: boolean;
    char_offset?: number;
    char_limit?: number;
}

/**
 * Shared read/search/paginate/catalog formatter for raw World Info book tools
 * (`wi_read_raw_book` and `wi_read_chat_book`).
 */
export function formatWorldInfoBookReadResult(
    snapshot: WorldInfoBookSnapshot,
    args: WorldInfoReadQueryArgs,
    options: {
        toolName: 'wi_read_raw_book' | 'wi_read_chat_book';
        signal?: AbortSignal;
        includeBookArgInHint?: boolean;
        references?: LorebookReferences | null;
    },
) {
    if (
        args.start_line !== undefined
        && args.end_line !== undefined
        && args.start_line > args.end_line
    ) {
        return finalizeToolError(
            `Invalid line range: start_line (${args.start_line}) must be <= end_line (${args.end_line}).`,
            options.signal,
        );
    }

    const stripBase64 = args.stripBase64 !== false;
    const refsExtra = options.references ? { references: options.references } : {};

    if (args.query) {
        const targetEntries =
            args.uid !== undefined
                ? snapshot.entries.filter((e) => e.uid === args.uid)
                : snapshot.entries;
        const maxMatches = args.max_matches ?? 30;
        const matches: Array<Record<string, unknown>> = [];
        for (const entry of targetEntries) {
            if (matches.length >= maxMatches) {
                break;
            }
            const rawText = entry.content ?? '';
            const searchText = stripBase64 ? foldInlineBase64(rawText).text : rawText;
            const hits = grepLinesInText({
                path: `wi:${snapshot.name}#${entry.uid}`,
                title: entry.comment,
                content: searchText,
                query: args.query,
                caseSensitive: args.case_sensitive ?? false,
                regex: args.regex ?? false,
                contextLines: args.context_lines ?? 2,
                maxMatches: maxMatches - matches.length,
            });
            for (const hit of hits) {
                matches.push({
                    uid: entry.uid,
                    comment: entry.comment,
                    line: hit.line,
                    totalLines: hit.totalLines,
                    snippet: hit.snippet,
                    ...(hit.context ? { context: hit.context } : {}),
                });
            }
        }
        return finalizeReadToolResult({
            ok: true,
            mode: 'search',
            bookName: snapshot.name,
            ...refsExtra,
            query: args.query,
            entryCount: snapshot.entries.length,
            matchCount: matches.length,
            truncated: matches.length >= maxMatches,
            matches,
        });
    }

    if (args.uid !== undefined) {
        const entry = snapshot.entries.find((e) => e.uid === args.uid);
        if (!entry) {
            return finalizeToolError(
                `World Info entry uid=${args.uid} was not found in "${snapshot.name}". Available UIDs: ${snapshot.entries.map((e) => e.uid).slice(0, 30).join(', ')}`,
                options.signal,
            );
        }
        const rawContent = entry.content ?? '';
        const rawBytes = utf8ByteLength(rawContent);
        const folded = stripBase64
            ? foldInlineBase64(rawContent)
            : { text: rawContent, count: 0, bytes: 0 };
        const formatted = formatFileReadResult({
            path: `wi:${snapshot.name}#${entry.uid} (${entry.comment || 'untitled'})`,
            rawContent: folded.text,
            startLine: args.start_line,
            endLine: args.end_line,
            lineNumbers: args.line_numbers ?? true,
            charOffset: args.char_offset,
            charLimit: args.char_limit,
        });
        const bookArg = options.includeBookArgInHint
            ? `, bookName: ${JSON.stringify(snapshot.name)}`
            : '';
        const nextEnd = Math.min(formatted.totalLines, formatted.shownEndLine + 200);
        const renderedContent = rewriteReadFooterHint(
            formatted.text,
            `Use ${options.toolName}({ uid: ${entry.uid}${bookArg}, start_line: ${formatted.shownEndLine + 1}, end_line: ${nextEnd} }) to continue.`,
        );
        return finalizeReadToolResult({
            ok: true,
            mode: 'entry',
            bookName: snapshot.name,
            ...refsExtra,
            uid: entry.uid,
            comment: entry.comment,
            keys: entry.keys,
            keysecondary: entry.keysecondary,
            disable: entry.disable,
            constant: entry.constant,
            position: entry.position,
            depth: entry.depth,
            order: entry.order,
            rawBytes,
            foldedBase64Count: folded.count,
            totalLines: formatted.totalLines,
            shownStartLine: formatted.shownStartLine,
            shownEndLine: formatted.shownEndLine,
            hasMore: formatted.hasMore,
            content: renderedContent,
        });
    }

    const totalBytes = utf8ByteLength(JSON.stringify(snapshot.entries));
    const shouldSummarize =
        args.summaryOnly === true || (args.summaryOnly !== false && totalBytes > 24 * 1024);

    if (shouldSummarize) {
        const catalog = snapshot.entries.map((entry) => {
            const text = entry.content ?? '';
            const cleanPreview = foldInlineBase64(text)
                .text.replace(/\s+/g, ' ')
                .trim();
            const preview =
                cleanPreview.length <= 100
                    ? cleanPreview
                    : `${cleanPreview.slice(0, 97).trimEnd()}...`;
            return {
                uid: entry.uid,
                comment: entry.comment,
                keys: entry.keys,
                keysecondary: entry.keysecondary,
                disable: entry.disable,
                constant: entry.constant,
                position: entry.position,
                order: entry.order,
                contentBytes: utf8ByteLength(text),
                contentLines: countLines(text),
                preview,
            };
        });
        const catalogBookArg = options.includeBookArgInHint
            ? `bookName: ${JSON.stringify(snapshot.name)}, `
            : '';
        return finalizeReadToolResult({
            ok: true,
            mode: 'catalog',
            summaryOnly: true,
            bookName: snapshot.name,
            ...refsExtra,
            entryCount: snapshot.entries.length,
            totalBytes,
            totalSize: formatByteSize(totalBytes),
            hint: `Book exceeded 24 KB; returned entry catalog. Call ${options.toolName}({ ${catalogBookArg}uid, start_line?, end_line? }) to read raw content, or pass query to search.`,
            entries: catalog,
        });
    }

    return finalizeReadToolResult({
        ok: true,
        bookName: snapshot.name,
        ...refsExtra,
        entryCount: snapshot.entries.length,
        entries: snapshot.entries,
    });
}

export const REGEX_SCRIPT_OBJECT_SCHEMA = z.object({
    id: z.string().optional(),
    scriptName: z.string().min(1),
    findRegex: z.string(),
    replaceString: z.string(),
    trimStrings: z.array(z.string()).optional(),
    placement: z.array(z.number().int()).optional(),
    disabled: z.boolean().optional(),
    markdownOnly: z.boolean().optional(),
    promptOnly: z.boolean().optional(),
    runOnEdit: z.boolean().optional(),
    substituteRegex: z.number().int().optional(),
    minDepth: z.number().int().nullable().optional(),
    maxDepth: z.number().int().nullable().optional(),
});

export const REGEX_UPSERT_SCHEMA = z.object({
    script: REGEX_SCRIPT_OBJECT_SCHEMA.optional(),
    id: z.string().optional(),
    scriptName: z.string().min(1).optional(),
    findRegex: z.string().optional(),
    replaceString: z.string().optional(),
    trimStrings: z.array(z.string()).optional(),
    placement: z.array(z.number().int()).optional(),
    disabled: z.boolean().optional(),
    markdownOnly: z.boolean().optional(),
    promptOnly: z.boolean().optional(),
    runOnEdit: z.boolean().optional(),
    substituteRegex: z.number().int().optional(),
    minDepth: z.number().int().nullable().optional(),
    maxDepth: z.number().int().nullable().optional(),
});

export function normalizeRegexUpsertInput(
    args: z.infer<typeof REGEX_UPSERT_SCHEMA>,
    idPrefix: string,
): HostRegexScript {
    const src = args.script ?? args;
    if (!src.scriptName || src.findRegex === undefined || src.replaceString === undefined) {
        throw new Error(
            'Regex upsert requires scriptName, findRegex, and replaceString (either top-level or inside `script`).',
        );
    }
    const id = src.id?.trim() || `${idPrefix}_${Date.now()}`;
    return {
        id,
        scriptName: src.scriptName,
        findRegex: src.findRegex,
        replaceString: src.replaceString,
        ...(src.trimStrings !== undefined ? { trimStrings: [...src.trimStrings] } : {}),
        ...(src.placement !== undefined ? { placement: [...src.placement] } : {}),
        ...(src.disabled !== undefined ? { disabled: src.disabled } : {}),
        ...(src.markdownOnly !== undefined ? { markdownOnly: src.markdownOnly } : {}),
        ...(src.promptOnly !== undefined ? { promptOnly: src.promptOnly } : {}),
        ...(src.runOnEdit !== undefined ? { runOnEdit: src.runOnEdit } : {}),
        ...(src.substituteRegex !== undefined ? { substituteRegex: src.substituteRegex } : {}),
        ...(src.minDepth !== undefined ? { minDepth: src.minDepth } : {}),
        ...(src.maxDepth !== undefined ? { maxDepth: src.maxDepth } : {}),
    };
}

export function extractPreviousCharacterFields(
    before: HostCharacterFull,
    patch: HostCharacterPatch,
): HostCharacterPatch {
    const prev: HostCharacterPatch = {};
    for (const key of Object.keys(patch)) {
        const val = before[key];
        prev[key] = val !== undefined ? canonicalClone(val) : '';
    }
    return prev;
}

// ============================================================================
// Zod Parameter Schemas for `author` Tools (9 tools)
// ============================================================================

const CARD_READ_FULL_SCHEMA = z.object({});

const CARD_PATCH_ACTIVE_SCHEMA = z.object({
    fields: z
        .record(z.string(), z.unknown())
        .describe('Character card fields to permanently merge into the active character card.'),
});

const WI_READ_RAW_BOOK_SCHEMA = z.object({
    bookName: z
        .string()
        .optional()
        .describe(
            'World Info book name. Omit to read the active character primary World Info book; pass a book name to read any currently enabled book (including globally enabled books) or any book when ST Admin is enabled.',
        ),
    uid: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Optional entry UID to read in full with 1-based line numbers and pagination.'),
    query: z
        .string()
        .min(1)
        .optional()
        .describe('Optional text/regex search query across entries in this book (returns line numbers and context).'),
    regex: z.boolean().optional().default(false).describe('Treat query as RegExp.'),
    case_sensitive: z.boolean().optional().default(false),
    context_lines: z.number().int().min(0).max(10).optional().default(2),
    max_matches: z.number().int().min(1).max(100).optional().default(30),
    summaryOnly: z
        .boolean()
        .optional()
        .describe('When true, return only entry metadata catalog; auto-enabled above 24 KB if uid/query are omitted.'),
    stripBase64: z
        .boolean()
        .optional()
        .default(true)
        .describe('Fold oversized inline Base64 blobs when reading/searching entry content.'),
    start_line: z.number().int().min(1).optional(),
    end_line: z.number().int().min(1).optional(),
    line_numbers: z.boolean().optional().default(true),
    char_offset: z.number().int().min(0).optional(),
    char_limit: z.number().int().min(200).max(20000).optional(),
});

const WI_BIND_PRIMARY_BOOK_SCHEMA = z.object({
    bookName: z
        .string()
        .optional()
        .describe(
            'Explicit World Info book name to bind as the active character card primary World Info book (required unless unbind is true).',
        ),
    createIfMissing: z
        .boolean()
        .optional()
        .default(false)
        .describe(
            'When true and bookName does not exist yet, create a new empty World Info book before binding. Defaults to false.',
        ),
    unbind: z
        .boolean()
        .optional()
        .default(false)
        .describe('Set true to unbind the active character card primary World Info book.'),
});

const WI_UPSERT_PRIMARY_ENTRY_SCHEMA = z.object({
    bookName: z
        .string()
        .optional()
        .describe('Optional primary World Info book name (must match active character primary world if provided).'),
    ...WORLD_INFO_ENTRY_FIELDS_SHAPE,
});

const WI_DELETE_PRIMARY_ENTRY_SCHEMA = z.object({
    bookName: z.string().optional(),
    uid: z.number().int().min(0).describe('UID of the primary World Info entry to permanently delete.'),
});

const PERSONA_READ_SCHEMA = z.object({});

const PERSONA_UPDATE_SCHEMA = z.object({
    name: z.string().optional().describe('Updated display name for the active player persona.'),
    title: z.string().optional().describe('Updated title/memo for the active player persona.'),
    description: z.string().optional().describe('Updated description text for the active player persona.'),
});

const REGEX_LIST_SCOPED_SCHEMA = z.object({});

const REGEX_DELETE_SCOPED_SCHEMA = z.object({
    id: z.string().min(1).describe('ID of the character-scoped regex script to delete.'),
});

const CARD_EMBED_AGENTIC_SCHEMA = z.object({
    includePreset: z.boolean().optional().default(true),
    presetId: z.string().optional(),
    includeFiles: z.boolean().optional().default(false),
    filePaths: z.array(z.string()).optional(),
    files: z.record(z.string(), z.string()).optional(),
});

const UI_SCREENSHOT_SCHEMA = z.object({
    target: z
        .enum(['preview', 'message', 'selector'])
        .describe(
            'What to capture: "preview" renders supplied html in an offscreen iframe; "message" captures rendered chat message .mes_text (including embedded status-bar iframes); "selector" captures a CSS selector in the host page.',
        ),
    html: z
        .string()
        .optional()
        .describe('HTML document or fragment for target "preview". JS-Slash-Runner variable/event APIs are shimmed.'),
    messageId: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('0-based chat message ID for target "message".'),
    selector: z
        .string()
        .optional()
        .describe('CSS selector for target "selector", e.g. "#chat .mes[mesid=\\"3\\"] .mes_text".'),
    width: z
        .number()
        .int()
        .min(120)
        .max(1200)
        .optional()
        .describe('Viewport/capture width in CSS pixels (default 800 for preview, element width otherwise).'),
    height: z
        .number()
        .int()
        .min(120)
        .max(4000)
        .optional()
        .describe('Viewport/capture height in CSS pixels (default 600 for preview, element height otherwise).'),
    fullPage: z
        .boolean()
        .optional()
        .default(false)
        .describe('For element captures, expand height to the element scrollHeight (clamped to 4000px).'),
    waitMs: z
        .number()
        .int()
        .min(0)
        .max(5000)
        .optional()
        .default(400)
        .describe('Extra delay after load/fonts settle before rasterizing (default 400ms).'),
    theme: z
        .enum(['dark', 'light', 'auto'])
        .optional()
        .default('auto')
        .describe('Preview background/theme fallback; "auto" follows the SillyTavern theme.'),
});

const CHAT_RELOAD_MESSAGES_SCHEMA = z.object({
    messageIds: z
        .array(z.number().int().min(0))
        .optional()
        .describe('Optional specific 0-based chat message IDs to reload; omit to reload recent displayed messages.'),
    limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .default(50)
        .describe('Maximum number of displayed messages to reload when messageIds is omitted.'),
    emitUpdateEvent: z
        .boolean()
        .optional()
        .default(true)
        .describe('Emit MESSAGE_UPDATED so active message-rendering extensions can re-mount or update UI immediately.'),
});

async function resolvePrimaryBookName(
    author: HostAuthorBridge,
    requestedBookName?: string,
): Promise<string> {
    const primary = await author.getPrimaryWorldName();
    if (!primary) {
        throw new Error(
            'Active character has no primary bound World Info book. Call wi_bind_primary_book({ bookName, createIfMissing? }) first to bind one explicitly (requires manual user confirmation).',
        );
    }
    if (requestedBookName && requestedBookName.trim() !== '' && requestedBookName !== primary) {
        throw new Error(
            `Book "${requestedBookName}" is not the active character's primary World Info book ("${primary}"). Use full mode for other enabled books.`,
        );
    }
    return primary;
}

async function readActivePersonaWithFallback(
    ctx: AssistantToolContext,
): Promise<HostPersonaEntry | null> {
    if (ctx.bridge.author?.getActivePersona) {
        const persona = await ctx.bridge.author.getActivePersona();
        if (persona) {
            return persona;
        }
    }
    if (ctx.bridge.admin?.listPersonas) {
        const personas = await ctx.bridge.admin.listPersonas();
        const active = personas.find((p) => p.active);
        if (active) {
            return active;
        }
    }
    const identity = ctx.bridge.getActiveIdentity();
    const desc = ctx.bridge.getPersonaDescription();
    if (!identity.personaAvatar && !identity.userName && !desc) {
        return null;
    }
    return {
        key: identity.personaAvatar || identity.userName || 'default',
        name: identity.userName || 'User',
        description: desc,
        active: true,
    };
}

async function updateActivePersonaWithFallback(
    ctx: AssistantToolContext,
    before: HostPersonaEntry,
    patch: HostPersonaPatch,
): Promise<HostPersonaEntry> {
    if (ctx.bridge.author?.updateActivePersona) {
        return await ctx.bridge.author.updateActivePersona(patch);
    }
    if (ctx.bridge.admin?.upsertPersona) {
        const nextDesc = patch.description !== undefined ? patch.description : before.description;
        const nextTitle = patch.title !== undefined ? patch.title : before.title;
        return await ctx.bridge.admin.upsertPersona(before.key, nextDesc, nextTitle);
    }
    throw new Error(
        'HostAuthorBridge.updateActivePersona is not available in this environment.',
    );
}

async function resolveReadableRawBookName(
    ctx: AssistantToolContext,
    author: HostAuthorBridge,
    requestedBookName?: string,
): Promise<string> {
    const requested = requestedBookName?.trim() ?? '';
    if (requested) {
        if (ctx.mode === 'full' && ctx.stAdminEnabled) {
            return requested;
        }
        const enabled = await ctx.bridge.listEnabledLorebooks();
        if (enabled.has(requested)) {
            return requested;
        }
        const primary = await author.getPrimaryWorldName();
        if (primary === requested) {
            return primary;
        }
        throw new Error(
            `World Info book "${requested}" is not currently enabled. Enable it or enable ST Admin (stAdminEnabled: true) to read disabled books.`,
        );
    }

    const primary = await author.getPrimaryWorldName();
    if (primary) {
        return primary;
    }

    const enabled = await ctx.bridge.listEnabledLorebooks();
    if (enabled.size > 0) {
        const enabledNames = Array.from(enabled.keys()).slice(0, 20).join(', ');
        throw new Error(
            `Active character has no primary bound World Info book. Pass bookName explicitly to read an enabled book (currently enabled: ${enabledNames}).`,
        );
    }

    throw new Error(
        'Active character has no primary bound World Info book, and no World Info books are currently enabled.',
    );
}

/**
 * Create the 9 `author` mode tools (`AUTHOR_TOOLS`): active character card,
 * primary World Info (raw `@@` & `<% ... %>` EJS, NO `escapeAt`), scoped regex,
 * and card-embed.
 */
export function createAuthorTools(): AssistantToolDefinition[] {
    const cardReadFullTool: AssistantToolDefinition<typeof CARD_READ_FULL_SCHEMA> = {
        name: 'card_read_full',
        description:
            'Read the complete active character card fields, data, and extensions via HostAuthorBridge. Read-only.',
        parameters: CARD_READ_FULL_SCHEMA,
        tier: 'author',
        readOnly: true,
        async execute(_args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const author = requireAuthorBridge(ctx);
            const card = await author.getActiveCharacterFull();
            if (!card) {
                return finalizeToolError('No active character card is selected.', ctx.signal);
            }
            return finalizeReadToolResult({ ok: true, character: card });
        },
    };

    const cardPatchActiveTool: AssistantToolDefinition<typeof CARD_PATCH_ACTIVE_SCHEMA> = {
        name: 'card_patch_active',
        description:
            'Permanently patch fields on the active character card via HostAuthorBridge. Requires approval unless autoApproveAuthor is enabled. Captures pre-write UndoRecord.',
        parameters: CARD_PATCH_ACTIVE_SCHEMA,
        tier: 'author',
        readOnly: false,
        async preview(args, ctx) {
            const author = requireAuthorBridge(ctx);
            const before = await author.getActiveCharacterFull();
            const fields = args.fields as HostCharacterPatch;
            const beforeSubset: Record<string, unknown> = {};
            for (const key of Object.keys(fields)) {
                beforeSubset[key] = before ? before[key] ?? '' : '';
            }
            const beforeRedacted = redactWithReport(beforeSubset).value;
            const afterRedacted = redactWithReport(fields).value;
            const beforeText = JSON.stringify(beforeRedacted, null, 2);
            const afterText = JSON.stringify(afterRedacted, null, 2);
            const fieldList = Object.keys(fields).join(', ');
            return {
                title: `Patch active character card (${before?.name ?? 'Active Card'})`,
                summary: `Permanently update fields: ${fieldList || '(none)'}.`,
                targetLabel: `Active Card: ${before?.name ?? 'current'}`,
                beforeText,
                afterText,
                rawContent: afterText,
                diffLines: computeDiffLines(beforeText, afterText),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const author = requireAuthorBridge(ctx);
            const fields = args.fields as HostCharacterPatch;
            if (!fields || Object.keys(fields).length === 0) {
                return finalizeToolError('card_patch_active requires at least one field to patch.', ctx.signal);
            }

            const before = await author.getActiveCharacterFull();
            if (!before) {
                return finalizeToolError('No active character card is selected.', ctx.signal);
            }

            const previousFields = extractPreviousCharacterFields(before, fields);
            const updated = await author.patchActiveCharacter(fields, {
                sessionId: ctx.sessionId,
                toolCallId: ctx.toolCallId,
                reason: 'assistant:card_patch_active',
            });

            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                        sessionId: ctx.sessionId,
                        toolCallId: ctx.toolCallId,
                        toolName: 'card_patch_active',
                        kind: 'character',
                        label: `Patch active card: ${before.name}`,
                        scope: `card:active:${before.chid}`,
                        beforeSummary: truncateSummary(JSON.stringify(previousFields)),
                        afterSummary: truncateSummary(JSON.stringify(fields)),
                        snapshot: {
                            scope: 'active',
                            chid: before.chid,
                            previousFields,
                        },
                        target: ctx.target,
                    }).id;

            return finalizeMutationToolResult(
                {
                    chid: updated.chid,
                    name: updated.name,
                    patchedFields: Object.keys(fields),
                    character: updated,
                },
                { undoId },
            );
        },
    };

    const wiReadRawBookTool: AssistantToolDefinition<typeof WI_READ_RAW_BOOK_SCHEMA> = {
        name: 'wi_read_raw_book',
        description:
            'Read or search raw entries (including raw @@ decorators and <% ... %> EJS code) from the active character primary World Info book, any currently enabled/global World Info book (pass bookName), or any disabled book when ST Admin is enabled. Large books auto-summarize to a catalog; pass uid (with optional start_line/end_line) or query to drill down without hitting output limits. Read-only.',
        parameters: WI_READ_RAW_BOOK_SCHEMA,
        tier: 'author',
        readOnly: true,
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const author = requireAuthorBridge(ctx);
            const targetBook = await resolveReadableRawBookName(ctx, author, args.bookName);
            const snapshot = await author.readWorldInfoBook(targetBook);
            if (!snapshot) {
                return finalizeToolError(
                    `World Info book "${targetBook}" was not found.`,
                    ctx.signal,
                );
            }

            return formatWorldInfoBookReadResult(snapshot, args, {
                toolName: 'wi_read_raw_book',
                signal: ctx.signal,
                includeBookArgInHint: Boolean(args.bookName?.trim()),
            });
        },
    };

    const wiBindPrimaryBookTool: AssistantToolDefinition<typeof WI_BIND_PRIMARY_BOOK_SCHEMA> = {
        name: 'wi_bind_primary_book',
        description:
            'Explicitly bind or unbind the active character card primary World Info book (extensions.world). ALWAYS requires manual user confirmation (mandatoryConfirm). Never auto-creates unless createIfMissing: true is explicitly requested and approved. Captures pre-write UndoRecord.',
        parameters: WI_BIND_PRIMARY_BOOK_SCHEMA,
        tier: 'author',
        readOnly: false,
        async preview(args, ctx) {
            const author = requireAuthorBridge(ctx);
            const previousBook = await author.getPrimaryWorldName();
            const targetName = args.unbind ? null : args.bookName?.trim() || null;
            const beforeText = `primaryWorld: ${previousBook ?? '(none)'}`;
            const afterText = `primaryWorld: ${targetName ?? '(none)'}`;
            const createNote =
                !args.unbind && targetName && args.createIfMissing
                    ? '（若该世界书不存在则同时新建空世界书）'
                    : '';
            const summary = args.unbind
                ? `解绑当前角色卡主世界书（原绑定：${previousBook ?? '无'}）。`
                : targetName
                  ? `将当前角色卡主世界书绑定为「${targetName}」${createNote}（原绑定：${previousBook ?? '无'}）。`
                  : '缺少明确的 bookName（或设置 unbind: true）。';
            return {
                title: args.unbind
                    ? '解绑角色主世界书'
                    : `绑定角色主世界书「${targetName ?? '未指定'}」`,
                summary,
                targetLabel: args.unbind
                    ? 'Primary WI: unbind'
                    : `Primary WI: ${targetName ?? '(missing)'}`,
                beforeText,
                afterText,
                rawContent: afterText,
                diffLines: computeDiffLines(beforeText, afterText),
                ...(!args.unbind && !targetName
                    ? { warnings: ['必须提供明确的 bookName，或设置 unbind: true。'] }
                    : {}),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const author = requireAuthorBridge(ctx);
            if (!author.bindPrimaryLorebook) {
                return finalizeToolError(
                    'HostAuthorBridge.bindPrimaryLorebook is not available in this environment.',
                    ctx.signal,
                );
            }
            const targetName = args.unbind ? null : args.bookName?.trim() || null;
            if (!args.unbind && !targetName) {
                return finalizeToolError(
                    'wi_bind_primary_book requires an explicit non-empty "bookName", or pass { unbind: true } to unbind.',
                    ctx.signal,
                );
            }

            const result = await author.bindPrimaryLorebook({
                bookName: targetName,
                createIfMissing: args.unbind ? false : Boolean(args.createIfMissing),
            });

            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                          sessionId: ctx.sessionId,
                          toolCallId: ctx.toolCallId,
                          toolName: 'wi_bind_primary_book',
                          kind: 'worldinfo',
                          label: result.bookName
                              ? `绑定角色主世界书「${result.bookName}」`
                              : '解绑角色主世界书',
                          scope: result.bookName
                              ? `wi:primary:${result.bookName}`
                              : 'wi:primary:unbind',
                          beforeSummary: result.previousBookName ?? '（未绑定）',
                          afterSummary: result.bookName ?? '（未绑定）',
                          snapshot: {
                              action: 'wi_bind_primary_book',
                              previousBookName: result.previousBookName,
                              bookName: result.bookName,
                              created: result.created,
                          },
                          target: ctx.target,
                      }).id;

            return finalizeMutationToolResult(
                {
                    previousBookName: result.previousBookName,
                    bookName: result.bookName,
                    created: result.created,
                },
                { undoId },
            );
        },
    };

    const wiUpsertPrimaryEntryTool: AssistantToolDefinition<typeof WI_UPSERT_PRIMARY_ENTRY_SCHEMA> = {
        name: 'wi_upsert_primary_entry',
        description:
            'Permanently create or update an entry in the active character primary World Info book. Preserves raw @@ decorators and <% ... %> EJS verbatim (no escapeAt) with non-blocking syntax warnings.',
        parameters: WI_UPSERT_PRIMARY_ENTRY_SCHEMA,
        tier: 'author',
        readOnly: false,
        async preview(args, ctx) {
            const author = requireAuthorBridge(ctx);
            const primaryBook = await resolvePrimaryBookName(author, args.bookName);
            const book = await author.readWorldInfoBook(primaryBook);
            const existing =
                args.uid !== undefined
                    ? book?.entries.find((e) => e.uid === args.uid)
                    : undefined;
            const beforeText = existing?.content ?? '';
            const warnings = lintWorldInfoContent(args.content);
            const warnNote = warnings.length > 0 ? ` (${warnings.length} syntax warning(s))` : '';
            const uidLabel = args.uid !== undefined ? `#${args.uid}` : 'new entry';
            return {
                title: `${existing ? 'Update' : 'Create'} primary WI ${uidLabel}${args.comment ? ` (${args.comment})` : ''}`,
                summary: `Write raw World Info entry to "${primaryBook}"${warnNote}.`,
                targetLabel: `WI: ${primaryBook} / ${uidLabel}`,
                beforeText,
                afterText: args.content,
                rawContent: args.content,
                diffLines: computeDiffLines(beforeText, args.content),
                ...(warnings.length > 0 ? { warnings } : {}),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const author = requireAuthorBridge(ctx);
            const primaryBook = await resolvePrimaryBookName(author, args.bookName);
            const book = await author.readWorldInfoBook(primaryBook);
            const existing =
                args.uid !== undefined
                    ? book?.entries.find((e) => e.uid === args.uid)
                    : undefined;

            const warnings = lintWorldInfoContent(args.content);
            const payload = toWorldInfoUpsertPayload(args, existing);

            // CRITICAL: rawDirect: true passes raw @@ decorators and <% ... %> EJS verbatim WITHOUT escapeAt
            const saved = await author.upsertWorldInfoEntry(primaryBook, payload, {
                rawDirect: true,
                undoMeta: {
                    sessionId: ctx.sessionId,
                    toolCallId: ctx.toolCallId,
                    reason: 'assistant:wi_upsert_primary_entry',
                },
            });

            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                        sessionId: ctx.sessionId,
                        toolCallId: ctx.toolCallId,
                        toolName: 'wi_upsert_primary_entry',
                        kind: 'worldinfo',
                        label: `${existing ? 'Update' : 'Create'} WI ${primaryBook} #${saved.uid}`,
                        scope: `wi:${primaryBook}#${saved.uid}`,
                        beforeSummary: existing
                            ? truncateSummary(existing.content)
                            : '(new entry)',
                        afterSummary: truncateSummary(saved.content),
                        snapshot: {
                            action: existing ? 'update_entry' : 'create_entry',
                            bookName: primaryBook,
                            uid: saved.uid,
                            previousEntry: existing ? canonicalClone(existing) : null,
                        },
                        target: ctx.target,
                    }).id;

            return finalizeMutationToolResult(
                {
                    bookName: primaryBook,
                    entry: saved,
                },
                { undoId, warnings },
            );
        },
    };

    const wiDeletePrimaryEntryTool: AssistantToolDefinition<typeof WI_DELETE_PRIMARY_ENTRY_SCHEMA> = {
        name: 'wi_delete_primary_entry',
        description:
            'Permanently delete an entry by UID from the active character primary World Info book. High-risk mandatoryConfirm operation.',
        parameters: WI_DELETE_PRIMARY_ENTRY_SCHEMA,
        tier: 'author',
        readOnly: false,
        async preview(args, ctx) {
            const author = requireAuthorBridge(ctx);
            const primaryBook = await resolvePrimaryBookName(author, args.bookName);
            const book = await author.readWorldInfoBook(primaryBook);
            const existing = book?.entries.find((e) => e.uid === args.uid);
            const beforeText = existing?.content ?? `(entry #${args.uid} not found)`;
            return {
                title: `Delete primary WI #${args.uid}${existing?.comment ? ` (${existing.comment})` : ''}`,
                summary: `Permanently delete entry #${args.uid} from "${primaryBook}".`,
                targetLabel: `WI: ${primaryBook} / #${args.uid}`,
                beforeText,
                afterText: '',
                rawContent: '',
                diffLines: computeDiffLines(beforeText, ''),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const author = requireAuthorBridge(ctx);
            const primaryBook = await resolvePrimaryBookName(author, args.bookName);
            const book = await author.readWorldInfoBook(primaryBook);
            const existing = book?.entries.find((e) => e.uid === args.uid);
            if (!existing) {
                return finalizeToolError(
                    `World Info entry #${args.uid} not found in "${primaryBook}".`,
                    ctx.signal,
                );
            }

            const deleted = await author.deleteWorldInfoEntry(primaryBook, args.uid);
            if (!deleted) {
                return finalizeToolError(
                    `Failed to delete World Info entry #${args.uid} from "${primaryBook}".`,
                    ctx.signal,
                );
            }

            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                        sessionId: ctx.sessionId,
                        toolCallId: ctx.toolCallId,
                        toolName: 'wi_delete_primary_entry',
                        kind: 'worldinfo',
                        label: `Delete WI ${primaryBook} #${args.uid}`,
                        scope: `wi:${primaryBook}#${args.uid}`,
                        beforeSummary: truncateSummary(existing.content),
                        afterSummary: '(deleted)',
                        snapshot: {
                            action: 'delete_entry',
                            bookName: primaryBook,
                            uid: args.uid,
                            previousEntry: canonicalClone(existing),
                        },
                        target: ctx.target,
                    }).id;

            return finalizeMutationToolResult(
                {
                    bookName: primaryBook,
                    deletedUid: args.uid,
                },
                { undoId },
            );
        },
    };

    const personaReadTool: AssistantToolDefinition<typeof PERSONA_READ_SCHEMA> = {
        name: 'persona_read',
        description:
            'Read the currently active SillyTavern player persona (key, name, title, description). Available in author mode and higher. Read-only.',
        parameters: PERSONA_READ_SCHEMA,
        tier: 'author',
        readOnly: true,
        async execute(_args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const persona = await readActivePersonaWithFallback(ctx);
            if (!persona) {
                return finalizeToolError('No active player persona is selected.', ctx.signal);
            }
            return finalizeReadToolResult({ ok: true, persona });
        },
    };

    const personaUpdateTool: AssistantToolDefinition<typeof PERSONA_UPDATE_SCHEMA> = {
        name: 'persona_update',
        description:
            'Permanently update the currently active SillyTavern player persona (name, title, and/or description) without requiring ST Admin mode. Requires approval unless autoApproveAuthor is enabled. Captures pre-write UndoRecord.',
        parameters: PERSONA_UPDATE_SCHEMA,
        tier: 'author',
        readOnly: false,
        async preview(args, ctx) {
            const before = await readActivePersonaWithFallback(ctx);
            const beforeObj = {
                name: before?.name ?? '',
                title: before?.title ?? '',
                description: before?.description ?? '',
            };
            const afterObj = {
                name: args.name !== undefined ? args.name : beforeObj.name,
                title: args.title !== undefined ? args.title : beforeObj.title,
                description: args.description !== undefined ? args.description : beforeObj.description,
            };
            const beforeText = JSON.stringify(beforeObj, null, 2);
            const afterText = JSON.stringify(afterObj, null, 2);
            const changedKeys = (['name', 'title', 'description'] as const).filter(
                (k) => args[k] !== undefined,
            );
            return {
                title: `更新玩家人设「${before?.name || before?.key || '当前人设'}」`,
                summary: `永久更新当前玩家人设字段：${changedKeys.join(', ') || '（无字段）'}。`,
                targetLabel: `Persona: ${before?.name || before?.key || 'active'}`,
                beforeText,
                afterText,
                rawContent: afterText,
                diffLines: computeDiffLines(beforeText, afterText),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const patch: HostPersonaPatch = {
                ...(args.name !== undefined ? { name: args.name } : {}),
                ...(args.title !== undefined ? { title: args.title } : {}),
                ...(args.description !== undefined ? { description: args.description } : {}),
            };
            if (Object.keys(patch).length === 0) {
                return finalizeToolError(
                    'persona_update requires at least one of "name", "title", or "description".',
                    ctx.signal,
                );
            }

            const before = await readActivePersonaWithFallback(ctx);
            if (!before) {
                return finalizeToolError('No active player persona is selected.', ctx.signal);
            }

            const updated = await updateActivePersonaWithFallback(ctx, before, patch);

            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                          sessionId: ctx.sessionId,
                          toolCallId: ctx.toolCallId,
                          toolName: 'persona_update',
                          kind: 'character',
                          label: `更新玩家人设「${before.name || before.key}」`,
                          scope: `persona:${before.key}`,
                          beforeSummary: truncateSummary(
                              JSON.stringify({
                                  name: before.name,
                                  title: before.title,
                                  description: before.description,
                              }),
                          ),
                          afterSummary: truncateSummary(
                              JSON.stringify({
                                  name: updated.name,
                                  title: updated.title,
                                  description: updated.description,
                              }),
                          ),
                          snapshot: {
                              action: 'persona_patch',
                              key: before.key,
                              previousPersona: canonicalClone(before),
                          },
                          target: ctx.target,
                      }).id;

            return finalizeMutationToolResult(
                {
                    persona: updated,
                    patchedFields: Object.keys(patch),
                },
                { undoId },
            );
        },
    };

    const regexListScopedTool: AssistantToolDefinition<typeof REGEX_LIST_SCOPED_SCHEMA> = {
        name: 'regex_list_scoped',
        description:
            'List character-scoped regex scripts (SCRIPT_TYPES.SCOPED) for the active character. Read-only.',
        parameters: REGEX_LIST_SCOPED_SCHEMA,
        tier: 'author',
        readOnly: true,
        async execute(_args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const author = requireAuthorBridge(ctx);
            const scripts = await author.listScopedRegex();
            return finalizeReadToolResult({
                ok: true,
                total: scripts.length,
                scripts,
            });
        },
    };

    const regexUpsertScopedTool: AssistantToolDefinition<typeof REGEX_UPSERT_SCHEMA> = {
        name: 'regex_upsert_scoped',
        description:
            'Create or update a character-scoped regex script (SCRIPT_TYPES.SCOPED). Captures pre-write UndoRecord.',
        parameters: REGEX_UPSERT_SCHEMA,
        tier: 'author',
        readOnly: false,
        async preview(args, ctx) {
            const author = requireAuthorBridge(ctx);
            const before = await author.listScopedRegex();
            const candidate = normalizeRegexUpsertInput(args, 'regex_scoped');
            const existing = before.find((s) => s.id === candidate.id);
            const beforeText = existing ? JSON.stringify(existing, null, 2) : '';
            const afterText = JSON.stringify(candidate, null, 2);
            return {
                title: `${existing ? 'Update' : 'Add'} scoped regex "${candidate.scriptName}"`,
                summary: `${existing ? 'Modify' : 'Create'} character-scoped regex "${candidate.scriptName}" (${candidate.id}).`,
                targetLabel: `Scoped Regex: ${candidate.scriptName}`,
                beforeText,
                afterText,
                rawContent: afterText,
                diffLines: computeDiffLines(beforeText, afterText),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const author = requireAuthorBridge(ctx);
            const previousScripts = canonicalClone(await author.listScopedRegex());
            const script = normalizeRegexUpsertInput(args, 'regex_scoped');

            const nextScripts = canonicalClone(previousScripts);
            const idx = nextScripts.findIndex((s) => s.id === script.id);
            if (idx >= 0) {
                nextScripts[idx] = script;
            } else {
                nextScripts.push(script);
            }

            await author.saveScopedRegex(nextScripts);

            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                        sessionId: ctx.sessionId,
                        toolCallId: ctx.toolCallId,
                        toolName: 'regex_upsert_scoped',
                        kind: 'regex',
                        label: `${idx >= 0 ? 'Update' : 'Create'} scoped regex: ${script.scriptName}`,
                        scope: `regex:scoped:${script.id}`,
                        beforeSummary: `${previousScripts.length} scoped regex script(s)`,
                        afterSummary: `${nextScripts.length} scoped regex script(s) (${script.scriptName})`,
                        snapshot: {
                            scope: 'scoped',
                            previousScripts,
                        },
                        target: ctx.target,
                    }).id;

            return finalizeMutationToolResult(
                {
                    script,
                    total: nextScripts.length,
                },
                { undoId },
            );
        },
    };

    const regexDeleteScopedTool: AssistantToolDefinition<typeof REGEX_DELETE_SCOPED_SCHEMA> = {
        name: 'regex_delete_scoped',
        description:
            'Permanently delete a character-scoped regex script by ID. High-risk mandatoryConfirm operation.',
        parameters: REGEX_DELETE_SCOPED_SCHEMA,
        tier: 'author',
        readOnly: false,
        async preview(args, ctx) {
            const author = requireAuthorBridge(ctx);
            const before = await author.listScopedRegex();
            const existing = before.find((s) => s.id === args.id);
            const beforeText = existing
                ? JSON.stringify(existing, null, 2)
                : `(scoped regex "${args.id}" not found)`;
            return {
                title: `Delete scoped regex "${existing?.scriptName ?? args.id}"`,
                summary: `Permanently delete character-scoped regex "${args.id}".`,
                targetLabel: `Scoped Regex: ${existing?.scriptName ?? args.id}`,
                beforeText,
                afterText: '',
                rawContent: '',
                diffLines: computeDiffLines(beforeText, ''),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const author = requireAuthorBridge(ctx);
            const previousScripts = canonicalClone(await author.listScopedRegex());
            const existing = previousScripts.find((s) => s.id === args.id);
            if (!existing) {
                return finalizeToolError(`Scoped regex "${args.id}" not found.`, ctx.signal);
            }

            const nextScripts = previousScripts.filter((s) => s.id !== args.id);
            await author.saveScopedRegex(nextScripts);

            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                        sessionId: ctx.sessionId,
                        toolCallId: ctx.toolCallId,
                        toolName: 'regex_delete_scoped',
                        kind: 'regex',
                        label: `Delete scoped regex: ${existing.scriptName}`,
                        scope: `regex:scoped:${args.id}`,
                        beforeSummary: truncateSummary(JSON.stringify(existing)),
                        afterSummary: '(deleted)',
                        snapshot: {
                            scope: 'scoped',
                            previousScripts,
                        },
                        target: ctx.target,
                    }).id;

            return finalizeMutationToolResult(
                {
                    deletedId: args.id,
                    remaining: nextScripts.length,
                },
                { undoId },
            );
        },
    };

    const cardEmbedAgenticTool: AssistantToolDefinition<typeof CARD_EMBED_AGENTIC_SCHEMA> = {
        name: 'card_embed_agentic',
        description:
            'Package and embed ST-Agentic presets and/or files into the active character card extensions.',
        parameters: CARD_EMBED_AGENTIC_SCHEMA,
        tier: 'author',
        readOnly: false,
        async preview(args, ctx) {
            const author = requireAuthorBridge(ctx);
            const before = await author.getActiveCharacterFull();
            const beforeExt = JSON.stringify(before?.extensions ?? {}, null, 2);
            const afterPayload = JSON.stringify(args, null, 2);
            return {
                title: `Embed ST-Agentic payload into ${before?.name ?? 'active card'}`,
                summary: `Embed preset=${String(args.includePreset)}, files=${String(args.includeFiles)} into character extensions.`,
                targetLabel: `Card Embed: ${before?.name ?? 'active'}`,
                beforeText: beforeExt,
                afterText: afterPayload,
                rawContent: afterPayload,
                diffLines: computeDiffLines(beforeExt, afterPayload),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const author = requireAuthorBridge(ctx);
            const before = await author.getActiveCharacterFull();
            const result = await author.embedAgenticPayload(args);

            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                        sessionId: ctx.sessionId,
                        toolCallId: ctx.toolCallId,
                        toolName: 'card_embed_agentic',
                        kind: 'character',
                        label: `Embed Agentic payload (${before?.name ?? 'active'})`,
                        scope: `card:embed:${before?.chid ?? 'active'}`,
                        beforeSummary: truncateSummary(JSON.stringify(before?.extensions ?? {})),
                        afterSummary: result.message,
                        snapshot: {
                            scope: 'active',
                            chid: before?.chid,
                            previousFields: {
                                extensions: canonicalClone(before?.extensions ?? {}),
                            },
                        },
                        target: ctx.target,
                    }).id;

            return finalizeMutationToolResult(
                {
                    embedResult: result,
                },
                { undoId },
            );
        },
    };

    const uiScreenshotTool: AssistantToolDefinition<typeof UI_SCREENSHOT_SCHEMA> = {
        name: 'ui_screenshot',
        description:
            'Capture a PNG screenshot for UI debugging and return it to the model as an image attachment. Read-only. Use target "preview" to render candidate status-bar/custom HTML with mocked JS-Slash-Runner variables, or target "message"/"selector" to capture the actual rendered chat UI after chat_reload_messages. The screenshot is delivered on the next model round; text output contains only metadata.',
        parameters: UI_SCREENSHOT_SCHEMA,
        tier: 'author',
        readOnly: true,
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const capture = ctx.bridge.captureUiScreenshot;
            if (!capture) {
                return finalizeToolError(
                    'UI screenshot capture is not available on this host.',
                    ctx.signal,
                );
            }
            if (args.target === 'preview' && (!args.html || !args.html.trim())) {
                return finalizeToolError(
                    'ui_screenshot target "preview" requires a non-empty html string.',
                    ctx.signal,
                );
            }
            if (args.target === 'message' && args.messageId === undefined) {
                return finalizeToolError(
                    'ui_screenshot target "message" requires messageId.',
                    ctx.signal,
                );
            }
            if (args.target === 'selector' && (!args.selector || !args.selector.trim())) {
                return finalizeToolError(
                    'ui_screenshot target "selector" requires a CSS selector.',
                    ctx.signal,
                );
            }

            const result = await capture.call(ctx.bridge, {
                target: args.target,
                ...(args.html !== undefined ? { html: args.html } : {}),
                ...(args.messageId !== undefined ? { messageId: args.messageId } : {}),
                ...(args.selector !== undefined ? { selector: args.selector } : {}),
                ...(args.width !== undefined ? { width: args.width } : {}),
                ...(args.height !== undefined ? { height: args.height } : {}),
                fullPage: args.fullPage,
                waitMs: args.waitMs,
                theme: args.theme,
            });

            if (!result.ok || !result.dataUrl) {
                return finalizeToolError(
                    result.error ?? 'UI screenshot capture failed.',
                    ctx.signal,
                    result.warnings?.length ? { warnings: result.warnings } : undefined,
                );
            }

            const mimeType = result.mimeType ?? 'image/png';
            const commaIdx = result.dataUrl.indexOf(',');
            const base64Length = commaIdx >= 0 ? result.dataUrl.length - commaIdx - 1 : result.dataUrl.length;
            const size = Math.max(1, Math.ceil(base64Length * 0.75));
            const label =
                args.target === 'message' && args.messageId !== undefined
                    ? `ui-screenshot-message-${args.messageId}.png`
                    : args.target === 'selector'
                        ? 'ui-screenshot-selector.png'
                        : 'ui-screenshot-preview.png';
            const attachment: AssistantAttachment = {
                id: `ui-shot-${ctx.toolCallId}`,
                kind: 'image',
                name: label,
                mimeType,
                size,
                dataUrl: result.dataUrl,
            };
            const screenshot: AssistantToolScreenshot = {
                name: label,
                mimeType,
                dataUrl: result.thumbnailDataUrl ?? result.dataUrl,
                width: result.width,
                height: result.height,
                size,
            };

            return finalizeReadToolResult(
                {
                    ok: true,
                    target: args.target,
                    ...(args.messageId !== undefined ? { messageId: args.messageId } : {}),
                    ...(args.selector !== undefined ? { selector: args.selector } : {}),
                    ...(result.capturedSelector ? { capturedSelector: result.capturedSelector } : {}),
                    width: result.width,
                    height: result.height,
                    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
                    note: 'Screenshot image is attached to the next model round as a user image message.',
                },
                {
                    attachments: [attachment],
                    screenshots: [screenshot],
                    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
                },
            );
        },
    };

    const chatReloadMessagesTool: AssistantToolDefinition<typeof CHAT_RELOAD_MESSAGES_SCHEMA> = {
        name: 'chat_reload_messages',
        description:
            'Re-render displayed chat messages in place (re-applying ST formatting, regex rules, and any active third-party message renderers) without reloading the whole chat or triggering after_turn generation hooks. Read-only display refresh.',
        parameters: CHAT_RELOAD_MESSAGES_SCHEMA,
        tier: 'author',
        readOnly: true,
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            if (ctx.bridge.reloadDisplayedMessages) {
                const res = await ctx.bridge.reloadDisplayedMessages({
                    ...(args.messageIds ? { messageIds: args.messageIds } : {}),
                    limit: args.limit,
                    emitUpdateEvent: args.emitUpdateEvent,
                });
                return finalizeReadToolResult({
                    ok: true,
                    ...res,
                });
            }

            const chat = ctx.bridge.getChat();
            const limit = args.limit ?? 50;
            const candidateIds =
                args.messageIds && args.messageIds.length > 0
                    ? Array.from(new Set(args.messageIds))
                    : chat
                        .slice(Math.max(0, chat.length - limit))
                        .map((_, offset) => Math.max(0, chat.length - limit) + offset);

            const reloadedIds: number[] = [];
            const skippedIds: number[] = [];
            let emittedEvents = 0;

            for (const id of candidateIds) {
                if (id < 0 || id >= chat.length || !chat[id]) {
                    skippedIds.push(id);
                    continue;
                }
                const swipeId = chat[id]?.swipeId ?? 0;
                await ctx.bridge.refreshMessageView({ messageId: id, swipeId });
                reloadedIds.push(id);
                if (args.emitUpdateEvent !== false) {
                    ctx.bridge.emitHostEvent?.('message_updated', id);
                    emittedEvents += 1;
                }
            }

            return finalizeReadToolResult({
                ok: true,
                reloadedIds,
                skippedIds,
                emittedEvents,
            });
        },
    };

    return [
        cardReadFullTool,
        cardPatchActiveTool,
        wiReadRawBookTool,
        wiBindPrimaryBookTool,
        wiUpsertPrimaryEntryTool,
        wiDeletePrimaryEntryTool,
        personaReadTool,
        personaUpdateTool,
        regexListScopedTool,
        regexUpsertScopedTool,
        regexDeleteScopedTool,
        cardEmbedAgenticTool,
        chatReloadMessagesTool,
        uiScreenshotTool,
    ];
}
