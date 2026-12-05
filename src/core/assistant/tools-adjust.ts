import { z } from 'zod';
import type { DeletedChatMessageSnapshot, ToolEditOperation } from '@/core/bridge';
import { DEFAULT_MAIN_AGENT_ID } from '@/core/config';
import { DATA_NAMESPACES, MESSAGE_OVERRIDE_KEY } from '@/core/store';
import { VfsVarsAdapter } from '@/core/tools';
import type {
    ChatAuthorsNote,
    ChatCharacterOverrides,
    ChatEditSyncTrajectory,
    LorebookReferences,
    MessageTarget,
    VariableScope,
} from '@/core/types';
import { canonicalClone, normalizeVfsPath } from '@/core/utils';
import {
    applyTextEdits,
    countLines,
    OUTPUT_FILE_PATH,
    scopeToVariablesPath,
    utf8ByteLength,
    VfsError,
    VfsNotFoundError,
} from '@/core/vfs';
import { computeDiffLines } from './approval';
import {
    describeSharedLorebookWarning,
    isSharedLorebookReferences,
    isVfsWritePathAllowed,
} from './policy';
import {
    formatWorldInfoBookReadResult,
    lintWorldInfoContent,
    requireAuthorBridge,
    toWorldInfoUpsertPayload,
    WORLD_INFO_ENTRY_FIELDS_SHAPE,
} from './tools-author';
import {
    finalizeMutationToolResult,
    finalizeReadToolResult,
    finalizeToolError,
    throwIfAssistantAborted,
    truncateSummary,
    type AssistantToolContext,
    type AssistantToolDefinition,
} from './tools-chat';
import { isChatBoundUndoRecord, resolveCurrentChatKey } from './undo-store';

const JSON_PATCH_OP_SCHEMA = z.object({
    op: z.enum(['add', 'remove', 'replace', 'move', 'copy', 'test']),
    path: z.string(),
    from: z.string().optional(),
    value: z.unknown().optional(),
});

const PATCH_VARIABLES_SCHEMA = z.object({
    scope: z
        .enum(['message', 'chat', 'global'])
        .optional()
        .default('message')
        .describe(
            'Variable scope: "message" (default, /state/variables.json), "chat" (/chat/variables.json), or "global" (/global/variables.json).',
        ),
    json_merge: z.record(z.string(), z.unknown()).optional(),
    json_patch: z.array(JSON_PATCH_OP_SCHEMA).optional(),
});

const WRITE_FILE_SCHEMA = z.object({
    path: z
        .string()
        .min(1)
        .describe(
            'Writable VFS path strictly under /workspace/**, /state/**, /chat/**, /lorebooks/**, or /side/**.',
        ),
    content: z.string().describe('Full replacement content.'),
});

const APPEND_FILE_SCHEMA = z.object({
    path: z
        .string()
        .min(1)
        .describe(
            'Writable VFS path strictly under /workspace/**, /state/**, /chat/**, /lorebooks/**, or /side/**.',
        ),
    content: z.string().describe('Content to append verbatim.'),
});

const ADJUST_EDIT_OPERATION_SCHEMA = z.object({
    search: z.string().min(1).optional().describe('Exact text snippet to replace (do NOT include "N| " line-number prefixes).'),
    replace: z.string().optional().describe('Replacement text.'),
    oldText: z.string().min(1).optional().describe('Alias for search.'),
    newText: z.string().optional().describe('Alias for replace.'),
    start_line: z.number().int().min(1).optional().describe('Optional 1-based inclusive start line to scope matching.'),
    end_line: z.number().int().min(1).optional().describe('Optional 1-based inclusive end line to scope matching.'),
    replace_all: z.boolean().optional().default(false).describe('Replace every match within scope.'),
});

const EDIT_FILE_SCHEMA = z.object({
    path: z
        .string()
        .min(1)
        .describe(
            'Writable VFS path strictly under /workspace/**, /state/**, /chat/**, /lorebooks/**, or /side/**.',
        ),
    search: z.string().min(1).optional().describe('Exact text snippet to replace (do NOT include "N| " line-number prefixes).'),
    replace: z.string().optional().describe('Replacement text.'),
    oldText: z.string().min(1).optional().describe('Alias for search.'),
    newText: z.string().optional().describe('Alias for replace.'),
    start_line: z.number().int().min(1).optional().describe('Optional 1-based inclusive start line to disambiguate matching.'),
    end_line: z.number().int().min(1).optional().describe('Optional 1-based inclusive end line to disambiguate matching.'),
    replace_all: z.boolean().optional().default(false).describe('Replace every match within scope instead of failing on ambiguity.'),
    edits: z
        .array(ADJUST_EDIT_OPERATION_SCHEMA)
        .min(1)
        .max(50)
        .optional()
        .describe('Optional batch of atomic non-overlapping edits (all line numbers refer to the file before edits).'),
});

function resolveAdjustEditOps(
    args: z.infer<typeof EDIT_FILE_SCHEMA>,
): ToolEditOperation[] | null {
    if (args.edits && args.edits.length > 0) {
        const ops: ToolEditOperation[] = [];
        for (const item of args.edits) {
            const search = item.search ?? item.oldText;
            const replace = item.replace ?? item.newText;
            if (!search || replace === undefined) {
                return null;
            }
            ops.push({
                search,
                replace,
                ...(item.start_line !== undefined ? { startLine: item.start_line } : {}),
                ...(item.end_line !== undefined ? { endLine: item.end_line } : {}),
                ...(item.replace_all !== undefined ? { replaceAll: item.replace_all } : {}),
            });
        }
        return ops;
    }

    const search = args.search ?? args.oldText;
    const replace = args.replace ?? args.newText;
    if (!search || replace === undefined) {
        return null;
    }
    return [
        {
            search,
            replace,
            ...(args.start_line !== undefined ? { startLine: args.start_line } : {}),
            ...(args.end_line !== undefined ? { endLine: args.end_line } : {}),
            ...(args.replace_all !== undefined ? { replaceAll: args.replace_all } : {}),
        },
    ];
}

const MESSAGE_TARGET_SCHEMA = z.object({
    messageId: z.number().int().min(0),
    swipeId: z.number().int().min(0).optional().default(0),
});

const CHAT_CREATE_MESSAGE_SCHEMA = z.object({
    role: z
        .enum(['user', 'assistant', 'system'])
        .describe('Message speaker role: "user", "assistant", or "system".'),
    content: z.string().describe('Raw markdown/text content of the new message.'),
    name: z
        .string()
        .optional()
        .describe('Optional display name override; defaults to current user, character, or System name.'),
    insertAt: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Optional 0-based insertion index (0..chat.length). Omit to append at the end of chat.'),
    hidden: z
        .boolean()
        .optional()
        .describe('Optional is_system visibility override (defaults to true for "system", false otherwise).'),
    syncTrajectory: z
        .enum(['none', 'rewrite'])
        .optional()
        .default('none')
        .describe(
            'Mainline trajectory sync strategy. Defaults to "none" (zero mutation to mainline TrajectoryStore prefix cache).',
        ),
});

const CHAT_DELETE_MESSAGE_SCHEMA = z.object({
    messageId: z.number().int().min(0).optional().describe('Single 0-based chat message index to delete.'),
    messageIds: z
        .array(z.number().int().min(0))
        .min(1)
        .optional()
        .describe('Optional array of 0-based chat message indices to delete atomically.'),
    syncTrajectory: z
        .enum(['none', 'rewrite'])
        .optional()
        .default('none')
        .describe(
            'Mainline trajectory sync strategy. Defaults to "none" (zero mutation to mainline TrajectoryStore prefix cache).',
        ),
});

const CHAT_EDIT_MESSAGE_SCHEMA = z.object({
    target: MESSAGE_TARGET_SCHEMA.describe('Target chat message { messageId, swipeId }.'),
    oldText: z
        .string()
        .optional()
        .describe('Optional exact snippet to replace inside the target message; omit to replace entire content.'),
    newText: z.string().describe('Replacement text (or full new content when oldText is omitted).'),
    syncTrajectory: z
        .enum(['none', 'rewrite', 'fork'])
        .optional()
        .default('none')
        .describe(
            'Mainline trajectory sync strategy. Defaults to "none" (zero mutation to mainline TrajectoryStore prefix cache).',
        ),
});

const CHAT_TOGGLE_HIDE_MESSAGE_SCHEMA = z.object({
    messageId: z.number().int().min(0).describe('0-based chat message index.'),
    hidden: z.boolean().describe('true to mark as hidden/system message (is_system), false to show.'),
});

const MESSAGE_OVERRIDE_DISPLAY_SCHEMA = z.object({
    target: MESSAGE_TARGET_SCHEMA.describe('Target chat message { messageId, swipeId }.'),
    content: z.string().describe('Display-only override content (does not alter LLM context).'),
});

const EMPTY_ADJUST_SCHEMA = z.object({});

const CHAT_UPDATE_AUTHORS_NOTE_SCHEMA = z.object({
    prompt: z
        .string()
        .optional()
        .describe("Chat-level Author's Note prompt text (pass \"\" to clear)."),
    interval: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Insertion interval (0 = disabled, 1 = every turn, N = every N turns).'),
    depth: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('In-chat injection depth (used when position=1).'),
    position: z
        .number()
        .int()
        .min(0)
        .max(2)
        .optional()
        .describe('0 = after scenario (IN_PROMPT), 1 = in-chat @ depth (IN_CHAT), 2 = before scenario (BEFORE_PROMPT).'),
    role: z
        .number()
        .int()
        .min(0)
        .max(2)
        .optional()
        .describe('0 = system, 1 = user, 2 = assistant.'),
});

const CHAT_UPDATE_CHARACTER_OVERRIDES_SCHEMA = z.object({
    system_prompt: z
        .string()
        .optional()
        .describe('Chat-level system_prompt override (pass "" to clear override and fall back to card default).'),
    scenario: z
        .string()
        .optional()
        .describe('Chat-level scenario override (pass "" to clear override and fall back to card default).'),
    mes_example: z
        .string()
        .optional()
        .describe('Chat-level example dialogue (mes_example) override (pass "" to clear override).'),
});

const WI_BIND_CHAT_BOOK_SCHEMA = z.object({
    bookName: z
        .string()
        .optional()
        .describe(
            'Explicit World Info book name to bind as the current chat lorebook (required unless unbind is true).',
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
        .describe('Set true to unbind the current chat World Info book (clears chat_metadata.world_info).'),
});

const WI_READ_CHAT_BOOK_SCHEMA = z.object({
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
        .describe('Optional text/regex search query across entries in the currently bound chat lorebook.'),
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

const WI_UPSERT_CHAT_ENTRY_SCHEMA = z.object({
    ...WORLD_INFO_ENTRY_FIELDS_SHAPE,
});

const WI_DELETE_CHAT_ENTRY_SCHEMA = z.object({
    uid: z
        .number()
        .int()
        .min(0)
        .describe('UID of the entry to delete from the currently bound chat World Info book.'),
});

function readAuthorsNoteWithFallback(ctx: AssistantToolContext): ChatAuthorsNote {
    if (ctx.bridge.readAuthorsNote) {
        return canonicalClone(ctx.bridge.readAuthorsNote());
    }
    const meta = ctx.bridge.getMetadata();
    return {
        prompt: typeof meta.note_prompt === 'string' ? meta.note_prompt : '',
        interval:
            typeof meta.note_interval === 'number' && Number.isFinite(meta.note_interval)
                ? Math.floor(meta.note_interval)
                : 1,
        depth:
            typeof meta.note_depth === 'number' && Number.isFinite(meta.note_depth)
                ? Math.floor(meta.note_depth)
                : 4,
        position:
            typeof meta.note_position === 'number' && Number.isFinite(meta.note_position)
                ? Math.floor(meta.note_position)
                : 1,
        role:
            typeof meta.note_role === 'number' && Number.isFinite(meta.note_role)
                ? Math.floor(meta.note_role)
                : 0,
    };
}

async function writeAuthorsNoteWithFallback(
    ctx: AssistantToolContext,
    note: Partial<ChatAuthorsNote>,
): Promise<ChatAuthorsNote> {
    if (ctx.bridge.writeAuthorsNote) {
        await ctx.bridge.writeAuthorsNote(note);
        return readAuthorsNoteWithFallback(ctx);
    }
    const meta = ctx.bridge.getMetadata();
    if (note.prompt !== undefined) meta.note_prompt = note.prompt;
    if (note.interval !== undefined) meta.note_interval = note.interval;
    if (note.depth !== undefined) meta.note_depth = note.depth;
    if (note.position !== undefined) meta.note_position = note.position;
    if (note.role !== undefined) meta.note_role = note.role;
    ctx.bridge.saveChatDebounced();
    return readAuthorsNoteWithFallback(ctx);
}

function readChatCharacterOverridesWithFallback(
    ctx: AssistantToolContext,
): ChatCharacterOverrides {
    if (ctx.bridge.readChatCharacterOverrides) {
        return canonicalClone(ctx.bridge.readChatCharacterOverrides());
    }
    const meta = ctx.bridge.getMetadata();
    const out: ChatCharacterOverrides = {};
    if (typeof meta.system_prompt === 'string' && meta.system_prompt.length > 0) {
        out.system_prompt = meta.system_prompt;
    }
    if (typeof meta.scenario === 'string' && meta.scenario.length > 0) {
        out.scenario = meta.scenario;
    }
    if (typeof meta.mes_example === 'string' && meta.mes_example.length > 0) {
        out.mes_example = meta.mes_example;
    }
    return out;
}

async function writeChatCharacterOverridesWithFallback(
    ctx: AssistantToolContext,
    overrides: Partial<ChatCharacterOverrides>,
): Promise<ChatCharacterOverrides> {
    if (ctx.bridge.writeChatCharacterOverrides) {
        await ctx.bridge.writeChatCharacterOverrides(overrides);
        return readChatCharacterOverridesWithFallback(ctx);
    }
    const meta = ctx.bridge.getMetadata();
    for (const key of ['system_prompt', 'scenario', 'mes_example'] as const) {
        if (overrides[key] === undefined) {
            continue;
        }
        if (overrides[key] === '') {
            delete meta[key];
        } else {
            meta[key] = overrides[key];
        }
    }
    ctx.bridge.saveChatDebounced();
    return readChatCharacterOverridesWithFallback(ctx);
}

export async function resolveBoundChatWorldName(
    ctx: Pick<AssistantToolContext, 'bridge'>,
): Promise<string | null> {
    if (ctx.bridge.author?.getChatWorldName) {
        const name = await ctx.bridge.author.getChatWorldName();
        const trimmed = typeof name === 'string' ? name.trim() : '';
        if (trimmed) {
            return trimmed;
        }
    }
    if (ctx.bridge.getChatWorldName) {
        const name = ctx.bridge.getChatWorldName();
        const trimmed = typeof name === 'string' ? name.trim() : '';
        if (trimmed) {
            return trimmed;
        }
    }
    const meta = ctx.bridge.getMetadata();
    const rawMetaWorld = typeof meta.world_info === 'string' ? meta.world_info.trim() : '';
    return rawMetaWorld || null;
}

async function readLorebookReferencesSafe(
    ctx: Pick<AssistantToolContext, 'bridge'>,
    bookName: string,
): Promise<LorebookReferences | null> {
    if (!ctx.bridge.author?.getLorebookReferences) {
        return null;
    }
    try {
        return await ctx.bridge.author.getLorebookReferences(bookName);
    } catch {
        return null;
    }
}

function buildUnboundChatLorebookError(signal?: AbortSignal) {
    return finalizeToolError(
        '当前聊天尚未绑定聊天世界书（chat_metadata.world_info 为空）。请先调用 wi_bind_chat_book({ bookName, createIfMissing? }) 明确指定并绑定一本聊天世界书（该操作需用户手动确认），再读写聊天世界书条目。',
        signal,
        { code: 'CHAT_LOREBOOK_UNBOUND' },
    );
}

interface VfsPreWriteSnapshot {
    path: string;
    existed: boolean;
    hadOverride: boolean;
    previousContent: string | null;
}

async function captureVfsSnapshot(
    normalizedPath: string,
    ctx: AssistantToolContext,
): Promise<VfsPreWriteSnapshot> {
    const stat = await ctx.vfs.stat(normalizedPath, { target: ctx.target, staged: false });
    if (!stat || stat.kind !== 'file') {
        return {
            path: normalizedPath,
            existed: false,
            hadOverride: false,
            previousContent: null,
        };
    }

    let previousContent: string | null = null;
    try {
        previousContent = await ctx.vfs.readFile(normalizedPath, {
            target: ctx.target,
            staged: false,
            raw: true,
        });
    } catch (error) {
        if (!(error instanceof VfsNotFoundError)) {
            throw error;
        }
    }

    return {
        path: normalizedPath,
        existed: previousContent !== null,
        hadOverride: Boolean(stat.overridden),
        previousContent,
    };
}

function resolveChatBoundKey(
    ctx: AssistantToolContext,
    kind: Parameters<typeof isChatBoundUndoRecord>[0]['kind'],
    snapshot: Record<string, unknown>,
): string | undefined {
    if (!isChatBoundUndoRecord({ kind, snapshot })) {
        return undefined;
    }
    const key = ctx.chatKey?.trim() || resolveCurrentChatKey(ctx.bridge) || undefined;
    return key;
}

function recordVfsUndo(
    ctx: AssistantToolContext,
    toolName: string,
    snapshot: VfsPreWriteSnapshot,
    afterContent: string,
): string | undefined {
    if (ctx.captureUndo === false) {
        return undefined;
    }
    const undoSnapshot = {
        path: snapshot.path,
        existed: snapshot.existed,
        hadOverride: snapshot.hadOverride,
        isLorebook: snapshot.path.startsWith('/lorebooks/'),
        previousContent: snapshot.previousContent,
    };
    const chatKey = resolveChatBoundKey(ctx, 'vfs_file', undoSnapshot);
    const rec = ctx.undoStore.push({
        sessionId: ctx.sessionId,
        toolCallId: ctx.toolCallId,
        toolName,
        kind: 'vfs_file',
        label: `${toolName}: ${snapshot.path}`,
        scope: `vfs:${snapshot.path}`,
        beforeSummary: snapshot.existed
            ? truncateSummary(snapshot.previousContent ?? '')
            : '(file did not exist)',
        afterSummary: truncateSummary(afterContent),
        snapshot: undoSnapshot,
        target: ctx.target,
        ...(chatKey ? { chatKey } : {}),
    });
    return rec.id;
}

function assertAllowedAdjustPath(rawPath: string): string {
    if (!isVfsWritePathAllowed(rawPath)) {
        throw new Error(
            `VFS write path "${rawPath}" is outside allowed scopes (/workspace/**, /state/**, /chat/**, /lorebooks/**, /side/**).`,
        );
    }
    return normalizeVfsPath(rawPath);
}

/**
 * Any write to the anchored reply view (`/output.md`) must reach the host DOM **and** the
 * native `USER_MESSAGE_RENDERED` / `CHARACTER_MESSAGE_RENDERED` event, otherwise render-based
 * extensions (e.g. JS-Slash-Runner) keep showing stale HTML/iframes.
 */
async function refreshOutputViewAfterWrite(
    ctx: AssistantToolContext,
    normalizedPath: string,
    unchanged: boolean,
): Promise<void> {
    if (unchanged || normalizedPath !== OUTPUT_FILE_PATH) {
        return;
    }
    throwIfAssistantAborted(ctx.signal);
    const { messageId, swipeId } = ctx.target;
    try {
        if (ctx.bridge.refreshRenderedMessageView) {
            await ctx.bridge.refreshRenderedMessageView({ messageId, swipeId });
            return;
        }
        await ctx.bridge.refreshMessageView(
            { messageId, swipeId },
            { emitRenderEvent: true },
        );
    } catch (error) {
        // Never fail a committed chat write because a downstream renderer threw.
        console.warn('[ST-Agentic] /output.md render event dispatch failed:', error);
    }
}

function resolveDeleteMessageIds(args: {
    messageId?: number;
    messageIds?: number[];
}): number[] {
    const idSet = new Set<number>();
    if (typeof args.messageId === 'number' && Number.isInteger(args.messageId) && args.messageId >= 0) {
        idSet.add(args.messageId);
    }
    if (Array.isArray(args.messageIds)) {
        for (const id of args.messageIds) {
            if (typeof id === 'number' && Number.isInteger(id) && id >= 0) {
                idSet.add(id);
            }
        }
    }
    return Array.from(idSet).sort((a, b) => a - b);
}

/**
 * Create the 17 `adjust` current-chat scope tools (`ADJUST_WRITE_TOOLS`).
 * Every write enforces scope allowlists and captures a pre-write `UndoRecord`.
 */
export function createAdjustTools(): AssistantToolDefinition[] {
    const patchVariablesTool: AssistantToolDefinition<typeof PATCH_VARIABLES_SCHEMA> = {
        name: 'patch_variables',
        description:
            'Apply an RFC 7396 JSON Merge Patch (`json_merge`) and/or RFC 6902 JSON Patch (`json_patch`) to SillyTavern native variables (/state/variables.json for message branch, /chat/variables.json for chat, /global/variables.json for global).',
        parameters: PATCH_VARIABLES_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const scope: VariableScope = args.scope ?? 'message';
            const filePath = scopeToVariablesPath(scope);
            const beforeVars = await ctx.vfs.readVariables({
                target: ctx.target,
                staged: false,
                scope,
            });
            const beforeText = JSON.stringify(beforeVars, null, 2);
            const rawContent = JSON.stringify(args, null, 2);
            return {
                title: `Patch ${scope} variables`,
                summary: `Update ${filePath} (${scope} scope).`,
                targetLabel: `VFS: ${filePath}`,
                beforeText,
                afterText: rawContent,
                rawContent,
                diffLines: computeDiffLines(beforeText, rawContent),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            if (!args.json_merge && (!args.json_patch || args.json_patch.length === 0)) {
                return finalizeToolError(
                    'patch_variables requires at least one of "json_merge" or "json_patch".',
                    ctx.signal,
                );
            }

            const scope: VariableScope = args.scope ?? 'message';
            const filePath = scopeToVariablesPath(scope);
            const beforeVars = canonicalClone(
                await ctx.vfs.readVariables({ target: ctx.target, staged: false, scope }),
            );
            const adapter = new VfsVarsAdapter(ctx.vfs, {
                target: ctx.target,
                staged: false,
                source: 'assistant:patch_variables',
                signal: ctx.signal,
                getSchema: ctx.getVariableSchema,
            });

            let updated = beforeVars;
            if (args.json_merge) {
                updated = await adapter.patch(args.json_merge, { scope });
            }
            if (args.json_patch && args.json_patch.length > 0) {
                updated = await adapter.patch(args.json_patch, { scope });
            }

            const varUndoSnapshot = {
                previousVars: beforeVars,
                scope,
            };
            const varChatKey = resolveChatBoundKey(ctx, 'variables', varUndoSnapshot);
            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                        sessionId: ctx.sessionId,
                        toolCallId: ctx.toolCallId,
                        toolName: 'patch_variables',
                        kind: 'variables',
                        label: `Patch ${scope} variables (${filePath})`,
                        scope: `vfs:${filePath}`,
                        beforeSummary: truncateSummary(JSON.stringify(beforeVars)),
                        afterSummary: truncateSummary(JSON.stringify(updated)),
                        snapshot: varUndoSnapshot,
                        target: ctx.target,
                        ...(varChatKey ? { chatKey: varChatKey } : {}),
                    }).id;

            return finalizeMutationToolResult(
                {
                    scope,
                    path: filePath,
                    variables: updated,
                    target: ctx.target,
                },
                { undoId, fileRefs: [filePath] },
            );
        },
    };

    const writeFileTool: AssistantToolDefinition<typeof WRITE_FILE_SCHEMA> = {
        name: 'write_file',
        description:
            'Create or overwrite a VFS file under /workspace/** (/workspace/AGENTS.md asks mandatory user confirmation; /workspace/docs/** and /workspace/shared/** apply directly), /state/**, /chat/** (/chat/variables.json, /chat/authors_note.md, /chat/character/*.md), /lorebooks/** (preserves escapeAt), or /side/**. Captures pre-write UndoRecord.',
        parameters: WRITE_FILE_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const normalizedPath = assertAllowedAdjustPath(args.path);
            const snap = await captureVfsSnapshot(normalizedPath, ctx);
            const beforeText = snap.previousContent ?? '';
            return {
                title: `Write ${normalizedPath}`,
                summary: `Write ${utf8ByteLength(args.content)} bytes to ${normalizedPath}.`,
                targetLabel: `VFS: ${normalizedPath}`,
                beforeText,
                afterText: args.content,
                rawContent: args.content,
                diffLines: computeDiffLines(beforeText, args.content),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const normalizedPath = assertAllowedAdjustPath(args.path);
            const snapshot = await captureVfsSnapshot(normalizedPath, ctx);

            try {
                await ctx.vfs.writeFile(normalizedPath, args.content, {
                    target: ctx.target,
                    staged: false,
                    source: 'assistant:write_file',
                });
            } catch (error) {
                if (error instanceof VfsError) {
                    return finalizeToolError(error.message, ctx.signal, {
                        path: normalizedPath,
                        code: error.code,
                    });
                }
                throw error;
            }

            let unchanged = false;
            let overridden: boolean | undefined;
            if (normalizedPath.startsWith('/lorebooks/')) {
                const afterStat = await ctx.vfs
                    .stat(normalizedPath, { target: ctx.target, staged: false })
                    .catch(() => null);
                overridden = Boolean(afterStat?.overridden);
                if (!snapshot.hadOverride && !overridden) {
                    unchanged = true;
                } else if (snapshot.hadOverride && overridden) {
                    const afterRaw = await ctx.vfs
                        .readFile(normalizedPath, { target: ctx.target, staged: false, raw: true })
                        .catch(() => null);
                    if (
                        afterRaw !== null
                        && snapshot.previousContent !== null
                        && afterRaw.replace(/\r\n/g, '\n') === snapshot.previousContent.replace(/\r\n/g, '\n')
                    ) {
                        unchanged = true;
                    }
                }
            }

            const undoId = unchanged
                ? undefined
                : recordVfsUndo(ctx, 'write_file', snapshot, args.content);
            await refreshOutputViewAfterWrite(ctx, normalizedPath, unchanged);
            return finalizeMutationToolResult(
                {
                    path: normalizedPath,
                    bytes: utf8ByteLength(args.content),
                    totalLines: countLines(args.content),
                    target: ctx.target,
                    ...(unchanged ? { unchanged: true } : {}),
                    ...(overridden !== undefined ? { overridden } : {}),
                },
                { undoId, fileRefs: [normalizedPath] },
            );
        },
    };

    const appendFileTool: AssistantToolDefinition<typeof APPEND_FILE_SCHEMA> = {
        name: 'append_file',
        description:
            'Append content verbatim to a VFS file under /workspace/** (/workspace/AGENTS.md requires confirmation; /workspace/docs/** and /workspace/shared/** apply directly), /state/**, /chat/**, /lorebooks/**, or /side/**. Captures pre-write UndoRecord.',
        parameters: APPEND_FILE_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const normalizedPath = assertAllowedAdjustPath(args.path);
            const snap = await captureVfsSnapshot(normalizedPath, ctx);
            const beforeText = snap.previousContent ?? '';
            const afterText = `${beforeText}${args.content}`;
            return {
                title: `Append ${normalizedPath}`,
                summary: `Append ${utf8ByteLength(args.content)} bytes to ${normalizedPath}.`,
                targetLabel: `VFS: ${normalizedPath}`,
                beforeText,
                afterText,
                rawContent: args.content,
                diffLines: computeDiffLines(beforeText, afterText),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const normalizedPath = assertAllowedAdjustPath(args.path);
            const snapshot = await captureVfsSnapshot(normalizedPath, ctx);

            try {
                await ctx.vfs.appendFile(normalizedPath, args.content, {
                    target: ctx.target,
                    staged: false,
                    source: 'assistant:append_file',
                });
            } catch (error) {
                if (error instanceof VfsError) {
                    return finalizeToolError(error.message, ctx.signal, {
                        path: normalizedPath,
                        code: error.code,
                    });
                }
                throw error;
            }

            const afterContent = `${snapshot.previousContent ?? ''}${args.content}`;
            const undoId = recordVfsUndo(ctx, 'append_file', snapshot, afterContent);
            await refreshOutputViewAfterWrite(ctx, normalizedPath, false);
            return finalizeMutationToolResult(
                {
                    path: normalizedPath,
                    appendedBytes: utf8ByteLength(args.content),
                    totalLines: countLines(afterContent),
                    target: ctx.target,
                },
                { undoId, fileRefs: [normalizedPath] },
            );
        },
    };

    const editFileTool: AssistantToolDefinition<typeof EDIT_FILE_SCHEMA> = {
        name: 'edit_file',
        description:
            'Safely replace exact match(es) in a VFS file under /workspace/**, /state/**, /chat/**, /lorebooks/**, or /side/**. Rejects ambiguous multi-matches unless scoped via start_line/end_line or replace_all: true, and supports atomic batch edits[]. Do NOT copy "N| " line-number prefixes. Captures pre-write UndoRecord.',
        parameters: EDIT_FILE_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const normalizedPath = assertAllowedAdjustPath(args.path);
            const snap = await captureVfsSnapshot(normalizedPath, ctx);
            const beforeText = snap.previousContent ?? '';
            const ops = resolveAdjustEditOps(args);
            const previewApplied = ops
                ? applyTextEdits({ path: normalizedPath, content: beforeText, edits: ops })
                : null;
            const afterText =
                previewApplied?.ok && previewApplied.updatedContent !== undefined
                    ? previewApplied.updatedContent
                    : beforeText;
            return {
                title: `Edit ${normalizedPath}`,
                summary:
                    ops && ops.length > 1
                        ? `Apply ${ops.length} edits in ${normalizedPath}.`
                        : `Replace snippet in ${normalizedPath}.`,
                targetLabel: `VFS: ${normalizedPath}`,
                beforeText,
                afterText,
                rawContent: afterText,
                diffLines: computeDiffLines(beforeText, afterText),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const normalizedPath = assertAllowedAdjustPath(args.path);
            const ops = resolveAdjustEditOps(args);

            if (!ops) {
                return finalizeToolError(
                    'edit_file requires "search" (or "oldText") and "replace" (or "newText"), or a valid "edits" array.',
                    ctx.signal,
                );
            }

            const snapshot = await captureVfsSnapshot(normalizedPath, ctx);
            const first = ops[0];
            const result = await ctx.vfs.editFile(normalizedPath, first.search, first.replace, {
                ...(first.startLine !== undefined ? { startLine: first.startLine } : {}),
                ...(first.endLine !== undefined ? { endLine: first.endLine } : {}),
                ...(first.replaceAll !== undefined ? { replaceAll: first.replaceAll } : {}),
                edits: ops,
                target: ctx.target,
                staged: false,
                source: 'assistant:edit_file',
            });

            if (!result.ok) {
                return finalizeToolError(result.message, ctx.signal, {
                    path: result.path,
                    ...(result.code ? { code: result.code } : {}),
                    ...(result.matchLines ? { matchLines: result.matchLines } : {}),
                });
            }

            const afterContent = await ctx.vfs
                .readFile(normalizedPath, { target: ctx.target, staged: false, raw: true })
                .catch(() => '');
            const undoId = recordVfsUndo(ctx, 'edit_file', snapshot, afterContent);
            await refreshOutputViewAfterWrite(ctx, normalizedPath, false);
            return finalizeMutationToolResult(
                {
                    path: result.path,
                    message: result.message,
                    ...(result.replacements !== undefined ? { replacements: result.replacements } : {}),
                    ...(result.changedRanges ? { changedRanges: result.changedRanges } : {}),
                    ...(result.totalLines !== undefined ? { totalLines: result.totalLines } : {}),
                    ...(result.bytes !== undefined ? { bytes: result.bytes } : {}),
                    target: ctx.target,
                },
                { undoId, fileRefs: [normalizedPath] },
            );
        },
    };

    const chatCreateMessageTool: AssistantToolDefinition<typeof CHAT_CREATE_MESSAGE_SCHEMA> = {
        name: 'chat_create_message',
        description:
            'Create a new chat message (user, assistant, or system) via HostBridge.createChatMessage(..., { emitEvent: true }). Supports appending or inserting at insertAt. Defaults to syncTrajectory: "none". Captures pre-write UndoRecord.',
        parameters: CHAT_CREATE_MESSAGE_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const chat = ctx.bridge.getChat();
            const targetIndex = args.insertAt ?? chat.length;
            const identity = ctx.bridge.getActiveIdentity();
            const speakerName =
                args.name?.trim()
                || (args.role === 'user'
                    ? identity.userName || 'User'
                    : args.role === 'system'
                      ? 'System'
                      : identity.charName || 'Assistant');
            const actionLabel =
                args.insertAt !== undefined
                    ? `Insert at #${targetIndex}`
                    : `Append as #${targetIndex}`;
            return {
                title: `Create ${args.role} message (${actionLabel})`,
                summary: `${actionLabel} (${speakerName}, syncTrajectory=${args.syncTrajectory ?? 'none'}).`,
                targetLabel: `Chat: #${targetIndex}`,
                beforeText: '',
                afterText: args.content,
                rawContent: args.content,
                diffLines: computeDiffLines('', args.content),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            if (!ctx.bridge.createChatMessage) {
                return finalizeToolError(
                    'HostBridge.createChatMessage is not available in this environment.',
                    ctx.signal,
                );
            }

            const chat = ctx.bridge.getChat();
            if (args.insertAt !== undefined && (args.insertAt < 0 || args.insertAt > chat.length)) {
                return finalizeToolError(
                    `Invalid insertAt index ${args.insertAt} for chat length ${chat.length}.`,
                    ctx.signal,
                );
            }

            const syncTrajectory = args.syncTrajectory ?? 'none';
            const created = await ctx.bridge.createChatMessage(
                {
                    role: args.role,
                    content: args.content,
                    ...(args.name !== undefined ? { name: args.name } : {}),
                    ...(args.insertAt !== undefined ? { insertAt: args.insertAt } : {}),
                    ...(args.hidden !== undefined ? { hidden: args.hidden } : {}),
                },
                { emitEvent: true },
            );

            // Default syncTrajectory: 'none' MUST NOT touch mainline TrajectoryStore prefix cache.
            if (syncTrajectory === 'rewrite' && ctx.trajectoryStore) {
                ctx.trajectoryStore.pruneFromMessage(created.id, DEFAULT_MAIN_AGENT_ID);
            }

            const target: MessageTarget = {
                messageId: created.id,
                swipeId: created.swipeId ?? 0,
            };

            const createChatKey = resolveChatBoundKey(ctx, 'chat_message', { action: 'create' });
            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                          sessionId: ctx.sessionId,
                          toolCallId: ctx.toolCallId,
                          toolName: 'chat_create_message',
                          kind: 'chat_message',
                          label: `Create ${args.role} message #${created.id}`,
                          scope: `chat:${created.id}`,
                          beforeSummary: '(message did not exist)',
                          afterSummary: truncateSummary(created.mes),
                          snapshot: {
                              action: 'create',
                              messageId: created.id,
                              role: args.role,
                              name: created.name,
                              content: created.mes,
                              isUser: created.isUser,
                              isSystem: Boolean(created.isSystem),
                              syncTrajectory,
                          },
                          target,
                          ...(createChatKey ? { chatKey: createChatKey } : {}),
                      }).id;

            return finalizeMutationToolResult(
                {
                    messageId: created.id,
                    target,
                    role: args.role,
                    name: created.name,
                    isUser: created.isUser,
                    isSystem: Boolean(created.isSystem),
                    content: created.mes,
                    chatLength: ctx.bridge.getChat().length,
                    syncTrajectory,
                },
                { undoId },
            );
        },
    };

    const chatEditMessageTool: AssistantToolDefinition<typeof CHAT_EDIT_MESSAGE_SCHEMA> = {
        name: 'chat_edit_message',
        description:
            'Edit a chat message via HostBridge.writeChatMessage(..., { emitEvent: true }). Defaults to syncTrajectory: "none" (zero mainline KV cache invalidation). Captures pre-write UndoRecord.',
        parameters: CHAT_EDIT_MESSAGE_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const target: MessageTarget = {
                messageId: args.target.messageId,
                swipeId: args.target.swipeId ?? 0,
            };
            const current = ctx.bridge.readChatMessage(target) ?? '';
            const nextContent =
                args.oldText !== undefined && args.oldText.length > 0
                    ? current.replace(args.oldText, args.newText)
                    : args.newText;
            return {
                title: `Edit chat message #${target.messageId}#${target.swipeId}`,
                summary: `Update message #${target.messageId}#${target.swipeId} (syncTrajectory=${args.syncTrajectory}).`,
                targetLabel: `Chat: #${target.messageId}#${target.swipeId}`,
                beforeText: current,
                afterText: nextContent,
                rawContent: nextContent,
                diffLines: computeDiffLines(current, nextContent),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const target: MessageTarget = {
                messageId: args.target.messageId,
                swipeId: args.target.swipeId ?? 0,
            };
            const syncTrajectory: ChatEditSyncTrajectory = args.syncTrajectory ?? 'none';
            const current = ctx.bridge.readChatMessage(target);
            if (current === null) {
                return finalizeToolError(
                    `Chat message target #${target.messageId}#${target.swipeId} not found.`,
                    ctx.signal,
                );
            }

            let nextContent: string;
            if (args.oldText !== undefined && args.oldText.length > 0) {
                if (!current.includes(args.oldText)) {
                    return finalizeToolError(
                        `oldText snippet not found in chat message #${target.messageId}#${target.swipeId}.`,
                        ctx.signal,
                    );
                }
                nextContent = current.replace(args.oldText, args.newText);
            } else {
                nextContent = args.newText;
            }

            await ctx.bridge.writeChatMessage(target, nextContent, { emitEvent: true });

            // Default syncTrajectory: 'none' MUST NOT touch mainline TrajectoryStore prefix cache.
            if (syncTrajectory === 'rewrite' && ctx.trajectoryStore) {
                ctx.trajectoryStore.pruneFromMessage(target.messageId, DEFAULT_MAIN_AGENT_ID);
            } else if (syncTrajectory === 'fork' && ctx.trajectoryStore) {
                ctx.trajectoryStore.pruneSwipe(target, DEFAULT_MAIN_AGENT_ID);
                ctx.trajectoryStore.restoreBeforeMessage(target.messageId, DEFAULT_MAIN_AGENT_ID);
            }

            const editChatKey = resolveChatBoundKey(ctx, 'chat_message', { action: 'edit' });
            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                        sessionId: ctx.sessionId,
                        toolCallId: ctx.toolCallId,
                        toolName: 'chat_edit_message',
                        kind: 'chat_message',
                        label: `Edit chat message #${target.messageId}#${target.swipeId}`,
                        scope: `chat:${target.messageId}#${target.swipeId}`,
                        beforeSummary: truncateSummary(current),
                        afterSummary: truncateSummary(nextContent),
                        snapshot: {
                            action: 'edit',
                            target,
                            previousContent: current,
                            newContent: nextContent,
                            syncTrajectory,
                        },
                        target,
                        ...(editChatKey ? { chatKey: editChatKey } : {}),
                    }).id;

            return finalizeMutationToolResult(
                {
                    target,
                    syncTrajectory,
                    content: nextContent,
                },
                { undoId },
            );
        },
    };

    const chatDeleteMessageTool: AssistantToolDefinition<typeof CHAT_DELETE_MESSAGE_SCHEMA> = {
        name: 'chat_delete_message',
        description:
            'Physically delete one or more chat messages (`messageId` or `messageIds`) via HostBridge.deleteChatMessage(..., { emitEvent: true }). Defaults to syncTrajectory: "none". Captures pre-write UndoRecord for atomic restoration.',
        parameters: CHAT_DELETE_MESSAGE_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const ids = resolveDeleteMessageIds(args);
            const chat = ctx.bridge.getChat();
            if (ids.length === 0) {
                return {
                    title: 'Delete chat message(s)',
                    summary: 'No messageId or messageIds specified.',
                    targetLabel: 'Chat Message',
                    beforeText: '',
                    afterText: '',
                    rawContent: '',
                    diffLines: [],
                    warnings: ['Missing messageId or messageIds.'],
                };
            }

            if (ids.length === 1) {
                const id = ids[0];
                const msg = chat[id];
                const roleLabel = !msg
                    ? 'unknown'
                    : msg.isUser
                      ? 'user'
                      : msg.isSystem
                        ? 'system'
                        : 'assistant';
                const swipeCount = msg?.swipes?.length ?? 1;
                const swipeNote = swipeCount > 1 ? `, ${swipeCount} swipes` : '';
                const beforeText = msg?.mes ?? '';
                const summary = msg
                    ? `Delete #${id} (${msg.name || roleLabel}, ${roleLabel}${swipeNote}, syncTrajectory=${args.syncTrajectory ?? 'none'}).`
                    : `Target #${id} not found in current chat (length=${chat.length}).`;
                return {
                    title: `Delete chat message #${id}`,
                    summary,
                    targetLabel: `Chat: #${id}`,
                    beforeText,
                    afterText: '',
                    rawContent: beforeText,
                    diffLines: computeDiffLines(beforeText, ''),
                    ...(msg ? {} : { warnings: [`Message #${id} not found.`] }),
                };
            }

            const missingIds = ids.filter((id) => !chat[id]);
            const beforeText = ids
                .map((id) => {
                    const msg = chat[id];
                    if (!msg) {
                        return `--- #${id} (not found) ---`;
                    }
                    const speaker =
                        msg.name || (msg.isUser ? 'User' : msg.isSystem ? 'System' : 'Assistant');
                    return `--- #${id} [${speaker}] ---\n${msg.mes}`;
                })
                .join('\n\n');
            const previewLabels = ids.slice(0, 3).map((id) => `#${id}`).join(', ');
            const targetLabel =
                ids.length > 3 ? `Chat: ${previewLabels} (+${ids.length - 3})` : `Chat: ${previewLabels}`;

            return {
                title: `Delete ${ids.length} chat messages (${ids.map((id) => `#${id}`).join(', ')})`,
                summary: `Delete ${ids.length} messages in chat (syncTrajectory=${args.syncTrajectory ?? 'none'}).`,
                targetLabel,
                beforeText,
                afterText: '',
                rawContent: beforeText,
                diffLines: computeDiffLines(beforeText, ''),
                ...(missingIds.length > 0
                    ? { warnings: [`Missing message(s): ${missingIds.map((id) => `#${id}`).join(', ')}.`] }
                    : {}),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            if (!ctx.bridge.deleteChatMessage) {
                return finalizeToolError(
                    'HostBridge.deleteChatMessage is not available in this environment.',
                    ctx.signal,
                );
            }

            const ids = resolveDeleteMessageIds(args);
            if (ids.length === 0) {
                return finalizeToolError(
                    'chat_delete_message requires "messageId" or a non-empty "messageIds" array.',
                    ctx.signal,
                );
            }

            const chat = ctx.bridge.getChat();
            const missingIds = ids.filter((id) => id < 0 || id >= chat.length || !chat[id]);
            if (missingIds.length > 0) {
                return finalizeToolError(
                    `Chat message(s) not found: ${missingIds.map((id) => `#${id}`).join(', ')} (chat length: ${chat.length}).`,
                    ctx.signal,
                );
            }

            // Delete from highest index down so lower indices stay stable during batch deletion.
            const deletedAscending: DeletedChatMessageSnapshot[] = [];
            for (const id of [...ids].reverse()) {
                throwIfAssistantAborted(ctx.signal);
                const removed = await ctx.bridge.deleteChatMessage(id, { emitEvent: true });
                if (!removed) {
                    return finalizeToolError(
                        `Failed to delete chat message #${id}.`,
                        ctx.signal,
                    );
                }
                deletedAscending.unshift(removed);
            }

            const syncTrajectory = args.syncTrajectory ?? 'none';
            // Default syncTrajectory: 'none' MUST NOT touch mainline TrajectoryStore prefix cache.
            if (syncTrajectory === 'rewrite' && ctx.trajectoryStore) {
                ctx.trajectoryStore.pruneFromMessage(ids[0], DEFAULT_MAIN_AGENT_ID);
            }

            const firstRemoved = deletedAscending[0];
            const scope = ids.length === 1 ? `chat:${ids[0]}` : `chat:${ids.join(',')}`;
            const label =
                ids.length === 1
                    ? `Delete chat message #${ids[0]}`
                    : `Delete ${ids.length} chat messages (${ids.map((id) => `#${id}`).join(', ')})`;
            const beforeSummary =
                ids.length === 1
                    ? truncateSummary(firstRemoved.snapshot.mes)
                    : truncateSummary(
                          deletedAscending
                              .map((item) => `#${item.messageId}: ${item.snapshot.mes}`)
                              .join(' | '),
                      );

            const deleteChatKey = resolveChatBoundKey(ctx, 'chat_message', { action: 'delete' });
            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                          sessionId: ctx.sessionId,
                          toolCallId: ctx.toolCallId,
                          toolName: 'chat_delete_message',
                          kind: 'chat_message',
                          label,
                          scope,
                          beforeSummary,
                          afterSummary: `(deleted ${ids.length} message${ids.length === 1 ? '' : 's'})`,
                          snapshot: {
                              action: 'delete',
                              deletedMessages: deletedAscending.map((item) => ({
                                  messageId: item.messageId,
                                  snapshot: item.snapshot,
                                  ...(item.rawMessage ? { rawMessage: item.rawMessage } : {}),
                              })),
                              syncTrajectory,
                          },
                          target: {
                              messageId: firstRemoved.messageId,
                              swipeId: firstRemoved.snapshot.swipeId ?? 0,
                          },
                          ...(deleteChatKey ? { chatKey: deleteChatKey } : {}),
                      }).id;

            return finalizeMutationToolResult(
                {
                    deletedIds: ids,
                    deletedCount: ids.length,
                    remainingChatLength: ctx.bridge.getChat().length,
                    syncTrajectory,
                },
                { undoId },
            );
        },
    };

    const chatToggleHideMessageTool: AssistantToolDefinition<typeof CHAT_TOGGLE_HIDE_MESSAGE_SCHEMA> = {
        name: 'chat_toggle_hide_message',
        description:
            'Toggle SillyTavern hidden/system status (`is_system`) of a chat message and refresh its view. Captures pre-write UndoRecord.',
        parameters: CHAT_TOGGLE_HIDE_MESSAGE_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const msg = ctx.bridge.getChat()[args.messageId];
            const prevHidden = Boolean(msg?.isSystem);
            const beforeText = `hidden: ${String(prevHidden)}`;
            const afterText = `hidden: ${String(args.hidden)}`;
            return {
                title: `${args.hidden ? 'Hide' : 'Unhide'} chat message #${args.messageId}`,
                summary: `Set message #${args.messageId} is_system=${String(args.hidden)}.`,
                targetLabel: `Chat: #${args.messageId}`,
                beforeText,
                afterText,
                rawContent: afterText,
                diffLines: computeDiffLines(beforeText, afterText),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const chat = ctx.bridge.getChat();
            const msg = chat[args.messageId];
            if (!msg) {
                return finalizeToolError(`Chat message #${args.messageId} not found.`, ctx.signal);
            }
            if (!ctx.bridge.author) {
                return finalizeToolError(
                    'HostAuthorBridge is not available to toggle chat message visibility.',
                    ctx.signal,
                );
            }

            const previousHidden = Boolean(msg.isSystem);
            const target: MessageTarget = {
                messageId: args.messageId,
                swipeId: msg.swipeId ?? 0,
            };
            const toggled = await ctx.bridge.author.toggleChatMessageHidden(
                args.messageId,
                args.hidden,
            );
            if (!toggled) {
                return finalizeToolError(
                    `Failed to toggle visibility for message #${args.messageId}.`,
                    ctx.signal,
                );
            }

            const toggleChatKey = resolveChatBoundKey(ctx, 'chat_message', { action: 'toggle_hide' });
            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                        sessionId: ctx.sessionId,
                        toolCallId: ctx.toolCallId,
                        toolName: 'chat_toggle_hide_message',
                        kind: 'chat_message',
                        label: `${args.hidden ? 'Hide' : 'Show'} message #${args.messageId}`,
                        scope: `chat:${args.messageId}`,
                        beforeSummary: `hidden=${String(previousHidden)}`,
                        afterSummary: `hidden=${String(args.hidden)}`,
                        snapshot: {
                            action: 'toggle_hide',
                            messageId: args.messageId,
                            previousHidden,
                            newHidden: args.hidden,
                        },
                        target,
                        ...(toggleChatKey ? { chatKey: toggleChatKey } : {}),
                    }).id;

            return finalizeMutationToolResult(
                {
                    messageId: args.messageId,
                    hidden: args.hidden,
                },
                { undoId },
            );
        },
    };

    const messageOverrideDisplayTool: AssistantToolDefinition<typeof MESSAGE_OVERRIDE_DISPLAY_SCHEMA> = {
        name: 'message_override_display',
        description:
            'Write a display-only message override to DATA_NAMESPACES.MESSAGE (does not alter LLM context). Captures pre-write UndoRecord.',
        parameters: MESSAGE_OVERRIDE_DISPLAY_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const target: MessageTarget = {
                messageId: args.target.messageId,
                swipeId: args.target.swipeId ?? 0,
            };
            const prev = ctx.store.get(DATA_NAMESPACES.MESSAGE, MESSAGE_OVERRIDE_KEY, {
                target,
                includeStaged: false,
            });
            const beforeText = prev?.content ?? '';
            return {
                title: `Override display of message #${target.messageId}#${target.swipeId}`,
                summary: `Set display-only override on #${target.messageId}#${target.swipeId}.`,
                targetLabel: `Chat: #${target.messageId}#${target.swipeId}`,
                beforeText,
                afterText: args.content,
                rawContent: args.content,
                diffLines: computeDiffLines(beforeText, args.content),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const target: MessageTarget = {
                messageId: args.target.messageId,
                swipeId: args.target.swipeId ?? 0,
            };
            const prev = ctx.store.get(DATA_NAMESPACES.MESSAGE, MESSAGE_OVERRIDE_KEY, {
                target,
                includeStaged: false,
            });

            ctx.store.set(
                DATA_NAMESPACES.MESSAGE,
                MESSAGE_OVERRIDE_KEY,
                'assistant:message_override_display',
                args.content,
                { target, staged: false },
            );
            await ctx.bridge.refreshMessageView(target);

            const overrideChatKey = resolveChatBoundKey(ctx, 'chat_message', {
                action: 'override_display',
            });
            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                        sessionId: ctx.sessionId,
                        toolCallId: ctx.toolCallId,
                        toolName: 'message_override_display',
                        kind: 'chat_message',
                        label: `Override display #${target.messageId}#${target.swipeId}`,
                        scope: `display:${target.messageId}#${target.swipeId}`,
                        beforeSummary: prev ? truncateSummary(prev.content) : '(no display override)',
                        afterSummary: truncateSummary(args.content),
                        snapshot: {
                            action: 'override_display',
                            target,
                            hadPreviousOverride: Boolean(prev),
                            previousOverrideContent: prev?.content ?? null,
                            previousOverrideSource: prev?.source ?? null,
                        },
                        target,
                        ...(overrideChatKey ? { chatKey: overrideChatKey } : {}),
                    }).id;

            return finalizeMutationToolResult(
                {
                    target,
                    content: args.content,
                },
                { undoId },
            );
        },
    };

    const chatReadAuthorsNoteTool: AssistantToolDefinition<typeof EMPTY_ADJUST_SCHEMA> = {
        name: 'chat_read_authors_note',
        description:
            "Read the current chat-level SillyTavern Author's Note (prompt, interval, depth, position, role; also mirrored at /chat/authors_note.md). Read-only.",
        parameters: EMPTY_ADJUST_SCHEMA,
        tier: 'adjust',
        readOnly: true,
        async execute(_args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const authorsNote = readAuthorsNoteWithFallback(ctx);
            return finalizeReadToolResult(
                {
                    ok: true,
                    path: '/chat/authors_note.md',
                    authorsNote,
                },
                { fileRefs: ['/chat/authors_note.md'] },
            );
        },
    };

    const chatUpdateAuthorsNoteTool: AssistantToolDefinition<typeof CHAT_UPDATE_AUTHORS_NOTE_SCHEMA> = {
        name: 'chat_update_authors_note',
        description:
            "Update the current chat-level SillyTavern Author's Note (prompt, interval, depth, position, role; also mirrored at /chat/authors_note.md). Captures pre-write UndoRecord.",
        parameters: CHAT_UPDATE_AUTHORS_NOTE_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const before = readAuthorsNoteWithFallback(ctx);
            const after: ChatAuthorsNote = {
                prompt: args.prompt !== undefined ? args.prompt : before.prompt,
                interval: args.interval !== undefined ? args.interval : before.interval,
                depth: args.depth !== undefined ? args.depth : before.depth,
                position: args.position !== undefined ? args.position : before.position,
                role: args.role !== undefined ? args.role : before.role,
            };
            const beforeText = JSON.stringify(before, null, 2);
            const afterText = JSON.stringify(after, null, 2);
            return {
                title: '更新当前聊天作者注释',
                summary: `更新本局聊天作者注释（/chat/authors_note.md）。`,
                targetLabel: 'Chat: /chat/authors_note.md',
                beforeText,
                afterText,
                rawContent: afterText,
                diffLines: computeDiffLines(beforeText, afterText),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const patch: Partial<ChatAuthorsNote> = {
                ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
                ...(args.interval !== undefined ? { interval: args.interval } : {}),
                ...(args.depth !== undefined ? { depth: args.depth } : {}),
                ...(args.position !== undefined ? { position: args.position } : {}),
                ...(args.role !== undefined ? { role: args.role } : {}),
            };
            if (Object.keys(patch).length === 0) {
                return finalizeToolError(
                    'chat_update_authors_note requires at least one of "prompt", "interval", "depth", "position", or "role".',
                    ctx.signal,
                );
            }

            const before = readAuthorsNoteWithFallback(ctx);
            const after = await writeAuthorsNoteWithFallback(ctx, patch);

            const noteChatKey = resolveChatBoundKey(ctx, 'chat_message', {
                action: 'chat_authors_note',
            });
            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                          sessionId: ctx.sessionId,
                          toolCallId: ctx.toolCallId,
                          toolName: 'chat_update_authors_note',
                          kind: 'chat_message',
                          label: '更新聊天作者注释',
                          scope: 'chat:authors_note',
                          beforeSummary: truncateSummary(JSON.stringify(before)),
                          afterSummary: truncateSummary(JSON.stringify(after)),
                          snapshot: {
                              action: 'chat_authors_note',
                              previousNote: canonicalClone(before),
                              nextNote: canonicalClone(after),
                          },
                          target: ctx.target,
                          ...(noteChatKey ? { chatKey: noteChatKey } : {}),
                      }).id;

            return finalizeMutationToolResult(
                {
                    path: '/chat/authors_note.md',
                    authorsNote: after,
                },
                { undoId, fileRefs: ['/chat/authors_note.md'] },
            );
        },
    };

    const chatReadCharacterOverridesTool: AssistantToolDefinition<typeof EMPTY_ADJUST_SCHEMA> = {
        name: 'chat_read_character_overrides',
        description:
            'Read current chat-level character overrides (system_prompt, scenario, mes_example; mirrored under /chat/character/*.md). Read-only.',
        parameters: EMPTY_ADJUST_SCHEMA,
        tier: 'adjust',
        readOnly: true,
        async execute(_args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const overrides = readChatCharacterOverridesWithFallback(ctx);
            return finalizeReadToolResult(
                {
                    ok: true,
                    overrides,
                    paths: [
                        '/chat/character/system_prompt.md',
                        '/chat/character/scenario.md',
                        '/chat/character/example_dialogue.md',
                    ],
                },
                {
                    fileRefs: [
                        '/chat/character/system_prompt.md',
                        '/chat/character/scenario.md',
                        '/chat/character/example_dialogue.md',
                    ],
                },
            );
        },
    };

    const chatUpdateCharacterOverridesTool: AssistantToolDefinition<
        typeof CHAT_UPDATE_CHARACTER_OVERRIDES_SCHEMA
    > = {
        name: 'chat_update_character_overrides',
        description:
            'Update chat-level temporary character overrides (system_prompt, scenario, mes_example; mirrored under /chat/character/*.md). Pass "" to clear an override back to the permanent character card default. Captures pre-write UndoRecord.',
        parameters: CHAT_UPDATE_CHARACTER_OVERRIDES_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const before = readChatCharacterOverridesWithFallback(ctx);
            const after: ChatCharacterOverrides = { ...before };
            for (const key of ['system_prompt', 'scenario', 'mes_example'] as const) {
                if (args[key] !== undefined) {
                    if (args[key] === '') {
                        delete after[key];
                    } else {
                        after[key] = args[key];
                    }
                }
            }
            const beforeText = JSON.stringify(before, null, 2);
            const afterText = JSON.stringify(after, null, 2);
            const touched = (['system_prompt', 'scenario', 'mes_example'] as const).filter(
                (k) => args[k] !== undefined,
            );
            return {
                title: '更新聊天角色临时覆盖',
                summary: `更新本局角色临时覆盖字段：${touched.join(', ') || '（无）'}。`,
                targetLabel: 'Chat: /chat/character/*',
                beforeText,
                afterText,
                rawContent: afterText,
                diffLines: computeDiffLines(beforeText, afterText),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const patch: Partial<ChatCharacterOverrides> = {
                ...(args.system_prompt !== undefined ? { system_prompt: args.system_prompt } : {}),
                ...(args.scenario !== undefined ? { scenario: args.scenario } : {}),
                ...(args.mes_example !== undefined ? { mes_example: args.mes_example } : {}),
            };
            const touchedKeys = Object.keys(patch) as Array<keyof ChatCharacterOverrides>;
            if (touchedKeys.length === 0) {
                return finalizeToolError(
                    'chat_update_character_overrides requires at least one of "system_prompt", "scenario", or "mes_example".',
                    ctx.signal,
                );
            }

            const before = readChatCharacterOverridesWithFallback(ctx);
            const previousRestore: Partial<ChatCharacterOverrides> = {};
            for (const key of touchedKeys) {
                previousRestore[key] = before[key] ?? '';
            }

            const after = await writeChatCharacterOverridesWithFallback(ctx, patch);
            const fileRefs: string[] = [];
            if (args.system_prompt !== undefined) fileRefs.push('/chat/character/system_prompt.md');
            if (args.scenario !== undefined) fileRefs.push('/chat/character/scenario.md');
            if (args.mes_example !== undefined) fileRefs.push('/chat/character/example_dialogue.md');

            const charOverrideChatKey = resolveChatBoundKey(ctx, 'chat_message', {
                action: 'chat_char_override',
            });
            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                          sessionId: ctx.sessionId,
                          toolCallId: ctx.toolCallId,
                          toolName: 'chat_update_character_overrides',
                          kind: 'chat_message',
                          label: `更新聊天角色覆盖 (${touchedKeys.join(', ')})`,
                          scope: 'chat:character_overrides',
                          beforeSummary: truncateSummary(JSON.stringify(before)),
                          afterSummary: truncateSummary(JSON.stringify(after)),
                          snapshot: {
                              action: 'chat_char_override',
                              previousOverrides: previousRestore,
                              patchedKeys: touchedKeys,
                          },
                          target: ctx.target,
                          ...(charOverrideChatKey ? { chatKey: charOverrideChatKey } : {}),
                      }).id;

            return finalizeMutationToolResult(
                {
                    patchedKeys: touchedKeys,
                    overrides: after,
                },
                { undoId, fileRefs },
            );
        },
    };

    const wiBindChatBookTool: AssistantToolDefinition<typeof WI_BIND_CHAT_BOOK_SCHEMA> = {
        name: 'wi_bind_chat_book',
        description:
            'Explicitly bind or unbind the current chat World Info lorebook (chat_metadata.world_info). ALWAYS requires manual user confirmation (mandatoryConfirm). Never auto-creates unless createIfMissing: true is explicitly requested and approved. Captures pre-write UndoRecord.',
        parameters: WI_BIND_CHAT_BOOK_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const previousBook = await resolveBoundChatWorldName(ctx);
            const targetName = args.unbind ? null : args.bookName?.trim() || null;
            const beforeText = `chatWorld: ${previousBook ?? '(none)'}`;
            const afterText = `chatWorld: ${targetName ?? '(none)'}`;
            const createNote =
                !args.unbind && targetName && args.createIfMissing
                    ? '（若该世界书不存在则同时新建空世界书）'
                    : '';
            const summary = args.unbind
                ? `解绑当前聊天世界书（原绑定：${previousBook ?? '无'}）。`
                : targetName
                  ? `将当前聊天世界书绑定为「${targetName}」${createNote}（原绑定：${previousBook ?? '无'}）。`
                  : '缺少明确的 bookName（或设置 unbind: true）。';
            return {
                title: args.unbind
                    ? '解绑聊天世界书'
                    : `绑定聊天世界书「${targetName ?? '未指定'}」`,
                summary,
                targetLabel: args.unbind
                    ? 'Chat WI: unbind'
                    : `Chat WI: ${targetName ?? '(missing)'}`,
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
            const targetName = args.unbind ? null : args.bookName?.trim() || null;
            if (!args.unbind && !targetName) {
                return finalizeToolError(
                    'wi_bind_chat_book requires an explicit non-empty "bookName", or pass { unbind: true } to unbind.',
                    ctx.signal,
                );
            }

            let previousBookName: string | null;
            let boundBookName: string | null;
            let created = false;

            if (ctx.bridge.author?.bindChatLorebook) {
                const res = await ctx.bridge.author.bindChatLorebook({
                    bookName: targetName,
                    createIfMissing: args.unbind ? false : Boolean(args.createIfMissing),
                });
                previousBookName = res.previousBookName;
                boundBookName = res.bookName;
                created = res.created;
            } else if (ctx.bridge.setChatWorldName) {
                previousBookName = await resolveBoundChatWorldName(ctx);
                if (targetName && args.createIfMissing) {
                    const existingBook = await ctx.bridge.author?.readWorldInfoBook(targetName);
                    if (!existingBook && ctx.bridge.admin?.createWorldBook) {
                        await ctx.bridge.admin.createWorldBook(targetName);
                        created = true;
                    }
                }
                await ctx.bridge.setChatWorldName(targetName);
                boundBookName = targetName;
            } else {
                return finalizeToolError(
                    'HostAuthorBridge.bindChatLorebook / HostBridge.setChatWorldName is not available in this environment.',
                    ctx.signal,
                );
            }

            const bindChatKey = resolveChatBoundKey(ctx, 'worldinfo', {
                action: 'wi_bind_chat_book',
            });
            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                          sessionId: ctx.sessionId,
                          toolCallId: ctx.toolCallId,
                          toolName: 'wi_bind_chat_book',
                          kind: 'worldinfo',
                          label: boundBookName
                              ? `绑定聊天世界书「${boundBookName}」`
                              : '解绑聊天世界书',
                          scope: boundBookName ? `wi:chat:${boundBookName}` : 'wi:chat:unbind',
                          beforeSummary: previousBookName ?? '（未绑定）',
                          afterSummary: boundBookName ?? '（未绑定）',
                          snapshot: {
                              action: 'wi_bind_chat_book',
                              previousBookName,
                              bookName: boundBookName,
                              created,
                          },
                          target: ctx.target,
                          ...(bindChatKey ? { chatKey: bindChatKey } : {}),
                      }).id;

            return finalizeMutationToolResult(
                {
                    previousBookName,
                    bookName: boundBookName,
                    created,
                },
                { undoId },
            );
        },
    };

    const wiReadChatBookTool: AssistantToolDefinition<typeof WI_READ_CHAT_BOOK_SCHEMA> = {
        name: 'wi_read_chat_book',
        description:
            'Read or search raw entries from the currently bound chat World Info book (chat_metadata.world_info). Fails with a structured error if no chat lorebook is bound (call wi_bind_chat_book first). Read-only.',
        parameters: WI_READ_CHAT_BOOK_SCHEMA,
        tier: 'adjust',
        readOnly: true,
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const chatBook = await resolveBoundChatWorldName(ctx);
            if (!chatBook) {
                return buildUnboundChatLorebookError(ctx.signal);
            }

            let snapshot = ctx.bridge.author
                ? await ctx.bridge.author.readWorldInfoBook(chatBook)
                : null;
            if (!snapshot) {
                const enabled = await ctx.bridge.listEnabledLorebooks();
                const fallbackEntries = enabled.get(chatBook);
                if (fallbackEntries) {
                    snapshot = { name: chatBook, entries: fallbackEntries };
                }
            }
            if (!snapshot) {
                return finalizeToolError(
                    `Bound chat World Info book "${chatBook}" was not found.`,
                    ctx.signal,
                );
            }

            const references = await readLorebookReferencesSafe(ctx, chatBook);
            return formatWorldInfoBookReadResult(snapshot, args, {
                toolName: 'wi_read_chat_book',
                signal: ctx.signal,
                includeBookArgInHint: false,
                references,
            });
        },
    };

    const wiUpsertChatEntryTool: AssistantToolDefinition<typeof WI_UPSERT_CHAT_ENTRY_SCHEMA> = {
        name: 'wi_upsert_chat_entry',
        description:
            'Create or update an entry in the currently bound chat World Info book (chat_metadata.world_info). Fails if no chat lorebook is bound (call wi_bind_chat_book first; never silently auto-creates a book). If the bound chat lorebook is also shared with a character card or global lorebook, requires explicit user confirmation. Captures pre-write UndoRecord.',
        parameters: WI_UPSERT_CHAT_ENTRY_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const chatBook = await resolveBoundChatWorldName(ctx);
            if (!chatBook) {
                return {
                    title: '写入聊天世界书条目（未绑定）',
                    summary: '当前聊天尚未绑定世界书，请先调用 wi_bind_chat_book 绑定。',
                    targetLabel: 'Chat WI: (unbound)',
                    beforeText: '',
                    afterText: args.content,
                    rawContent: args.content,
                    diffLines: computeDiffLines('', args.content),
                    warnings: ['当前聊天尚未绑定世界书，需先调用 wi_bind_chat_book。'],
                };
            }
            const author = requireAuthorBridge(ctx);
            const book = await author.readWorldInfoBook(chatBook);
            const existing =
                args.uid !== undefined
                    ? book?.entries.find((e) => e.uid === args.uid)
                    : undefined;
            const beforeText = existing?.content ?? '';
            const warnings = lintWorldInfoContent(args.content);
            const refs = await readLorebookReferencesSafe(ctx, chatBook);
            const sharedWarning =
                refs && isSharedLorebookReferences(refs)
                    ? describeSharedLorebookWarning(chatBook, refs)
                    : undefined;
            if (sharedWarning) {
                warnings.unshift(sharedWarning);
            }
            const uidLabel = args.uid !== undefined ? `#${args.uid}` : 'new entry';
            const baseSummary = `写入聊天世界书「${chatBook}」条目 ${uidLabel}。`;
            return {
                title: `${existing ? '更新' : '新增'}聊天世界书「${chatBook}」${uidLabel}${args.comment ? ` (${args.comment})` : ''}`,
                summary: sharedWarning ? `${sharedWarning}\n${baseSummary}` : baseSummary,
                targetLabel: `Chat WI: ${chatBook} / ${uidLabel}`,
                beforeText,
                afterText: args.content,
                rawContent: args.content,
                diffLines: computeDiffLines(beforeText, args.content),
                ...(warnings.length > 0 ? { warnings } : {}),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const chatBook = await resolveBoundChatWorldName(ctx);
            if (!chatBook) {
                return buildUnboundChatLorebookError(ctx.signal);
            }

            const author = requireAuthorBridge(ctx);
            const book = await author.readWorldInfoBook(chatBook);
            if (!book) {
                return finalizeToolError(
                    `Bound chat World Info book "${chatBook}" was not found. Call wi_bind_chat_book to bind an existing book or create it explicitly.`,
                    ctx.signal,
                );
            }
            const existing =
                args.uid !== undefined
                    ? book.entries.find((e) => e.uid === args.uid)
                    : undefined;

            const warnings = lintWorldInfoContent(args.content);
            const payload = toWorldInfoUpsertPayload(args, existing);
            const saved = await author.upsertWorldInfoEntry(chatBook, payload, {
                rawDirect: true,
                undoMeta: {
                    sessionId: ctx.sessionId,
                    toolCallId: ctx.toolCallId,
                    reason: 'assistant:wi_upsert_chat_entry',
                },
            });

            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                          sessionId: ctx.sessionId,
                          toolCallId: ctx.toolCallId,
                          toolName: 'wi_upsert_chat_entry',
                          kind: 'worldinfo',
                          label: `${existing ? '更新' : '新增'}聊天世界书 ${chatBook} #${saved.uid}`,
                          scope: `wi:${chatBook}#${saved.uid}`,
                          beforeSummary: existing ? truncateSummary(existing.content) : '(new entry)',
                          afterSummary: truncateSummary(saved.content),
                          snapshot: {
                              action: existing ? 'update_entry' : 'create_entry',
                              bookName: chatBook,
                              uid: saved.uid,
                              previousEntry: existing ? canonicalClone(existing) : null,
                          },
                          target: ctx.target,
                      }).id;

            return finalizeMutationToolResult(
                {
                    bookName: chatBook,
                    entry: saved,
                },
                { undoId, warnings },
            );
        },
    };

    const wiDeleteChatEntryTool: AssistantToolDefinition<typeof WI_DELETE_CHAT_ENTRY_SCHEMA> = {
        name: 'wi_delete_chat_entry',
        description:
            'Delete an entry by UID from the currently bound chat World Info book (chat_metadata.world_info). Fails if no chat lorebook is bound (call wi_bind_chat_book first). Requires confirmation and captures pre-write UndoRecord.',
        parameters: WI_DELETE_CHAT_ENTRY_SCHEMA,
        tier: 'adjust',
        readOnly: false,
        async preview(args, ctx) {
            const chatBook = await resolveBoundChatWorldName(ctx);
            if (!chatBook) {
                return {
                    title: `删除聊天世界书条目 #${args.uid}（未绑定）`,
                    summary: '当前聊天尚未绑定世界书，请先调用 wi_bind_chat_book 绑定。',
                    targetLabel: `Chat WI: (unbound) / #${args.uid}`,
                    beforeText: '',
                    afterText: '',
                    rawContent: '',
                    diffLines: [],
                    warnings: ['当前聊天尚未绑定世界书，需先调用 wi_bind_chat_book。'],
                };
            }
            const author = requireAuthorBridge(ctx);
            const book = await author.readWorldInfoBook(chatBook);
            const existing = book?.entries.find((e) => e.uid === args.uid);
            const beforeText = existing?.content ?? `(entry #${args.uid} not found)`;
            const refs = await readLorebookReferencesSafe(ctx, chatBook);
            const sharedWarning =
                refs && isSharedLorebookReferences(refs)
                    ? describeSharedLorebookWarning(chatBook, refs)
                    : undefined;
            const baseSummary = `从聊天世界书「${chatBook}」删除条目 #${args.uid}。`;
            return {
                title: `删除聊天世界书「${chatBook}」#${args.uid}${existing?.comment ? ` (${existing.comment})` : ''}`,
                summary: sharedWarning ? `${sharedWarning}\n${baseSummary}` : baseSummary,
                targetLabel: `Chat WI: ${chatBook} / #${args.uid}`,
                beforeText,
                afterText: '',
                rawContent: '',
                diffLines: computeDiffLines(beforeText, ''),
                ...(sharedWarning ? { warnings: [sharedWarning] } : {}),
            };
        },
        async execute(args, ctx) {
            throwIfAssistantAborted(ctx.signal);
            const chatBook = await resolveBoundChatWorldName(ctx);
            if (!chatBook) {
                return buildUnboundChatLorebookError(ctx.signal);
            }

            const author = requireAuthorBridge(ctx);
            const book = await author.readWorldInfoBook(chatBook);
            const existing = book?.entries.find((e) => e.uid === args.uid);
            if (!existing) {
                return finalizeToolError(
                    `World Info entry #${args.uid} not found in chat book "${chatBook}".`,
                    ctx.signal,
                );
            }

            const deleted = await author.deleteWorldInfoEntry(chatBook, args.uid);
            if (!deleted) {
                return finalizeToolError(
                    `Failed to delete World Info entry #${args.uid} from chat book "${chatBook}".`,
                    ctx.signal,
                );
            }

            const undoId =
                ctx.captureUndo === false
                    ? undefined
                    : ctx.undoStore.push({
                          sessionId: ctx.sessionId,
                          toolCallId: ctx.toolCallId,
                          toolName: 'wi_delete_chat_entry',
                          kind: 'worldinfo',
                          label: `删除聊天世界书 ${chatBook} #${args.uid}`,
                          scope: `wi:${chatBook}#${args.uid}`,
                          beforeSummary: truncateSummary(existing.content),
                          afterSummary: '(deleted)',
                          snapshot: {
                              action: 'delete_entry',
                              bookName: chatBook,
                              uid: args.uid,
                              previousEntry: canonicalClone(existing),
                          },
                          target: ctx.target,
                      }).id;

            return finalizeMutationToolResult(
                {
                    bookName: chatBook,
                    deletedUid: args.uid,
                },
                { undoId },
            );
        },
    };

    return [
        patchVariablesTool,
        writeFileTool,
        appendFileTool,
        editFileTool,
        chatCreateMessageTool,
        chatEditMessageTool,
        chatDeleteMessageTool,
        chatToggleHideMessageTool,
        messageOverrideDisplayTool,
        chatReadAuthorsNoteTool,
        chatUpdateAuthorsNoteTool,
        chatReadCharacterOverridesTool,
        chatUpdateCharacterOverridesTool,
        wiBindChatBookTool,
        wiReadChatBookTool,
        wiUpsertChatEntryTool,
        wiDeleteChatEntryTool,
    ];
}
