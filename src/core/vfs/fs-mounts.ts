import yaml from 'yaml';
import type { HostBridge, ToolEditResult } from '@/core/bridge';
import {
    CHAT_VARIABLES_DOC_KEY,
    ChatDataStore,
    DATA_NAMESPACES,
    GLOBAL_VARIABLES_DOC_KEY,
    VARIABLES_DOC_KEY,
} from '@/core/store';
import {
    type BranchKey,
    type ChatAuthorsNote,
    type ChatCharacterOverrides,
    type ChatMessageSnapshot,
    type MessageTarget,
    type VariableScope,
    type VfsEntryStat,
    parseBranchKey,
    toBranchKey,
} from '@/core/types';
import { canonicalClone } from '@/core/utils';
import {
    VfsError,
    type VfsEditOptions,
    type VfsMount,
    VfsNotFoundError,
    type VfsReadOptions,
    VfsReadOnlyError,
    type VfsSearchDocument,
    type VfsTargetOptions,
    type VfsTemplateEvaluator,
    type VfsWriteOptions,
    basenameOf,
    isPathEditable,
    sanitizeFileName,
    sliceLines,
    sortStats,
    utf8ByteLength,
} from './fs-base';
import { applyTextEdits, countLines, resolveEditOperations } from './text-ops';
import { parseInitVarEntries } from './fs-worldinfo';
import { isChatBaseWorkspacePath, isInternalTriggerOrScriptFile } from './workspace-policy';

export const GLOBAL_MOUNT = 'global';
export const PERSONA_MOUNT = 'persona';
export const CHARACTER_MOUNT = 'character';
export const PRESET_MOUNT = 'preset';
export const HISTORY_MOUNT = 'history';
export const STATE_MOUNT = 'state';
export const CHAT_MOUNT = 'chat';
export const VARIABLES_FILE_NAME = 'variables.json';
export const CHAT_VARIABLES_FILE_NAME = 'chat_variables.json';
export const GLOBAL_VARIABLES_FILE_NAME = 'global_variables.json';
export const VARIABLES_FILE_NAMES = [
    VARIABLES_FILE_NAME,
    CHAT_VARIABLES_FILE_NAME,
    GLOBAL_VARIABLES_FILE_NAME,
] as const;
export const LAST_USER_FILE_NAME = 'last_user.md';
export const LAST_ASSISTANT_FILE_NAME = 'last_assistant.md';
export const STATE_PROJECTION_FILE_NAMES = [
    LAST_USER_FILE_NAME,
    LAST_ASSISTANT_FILE_NAME,
] as const;
export const AUTHORS_NOTE_FILE_NAME = 'authors_note.md';
export const CHAT_CHARACTER_DIR = 'character';
export const OUTPUT_FILE_NAME = 'output.md';
export const OUTPUT_FILE_PATH = '/output.md';

export function scopeToVariablesFileName(scope: VariableScope = 'message'): string {
    switch (scope) {
        case 'chat':
            return CHAT_VARIABLES_FILE_NAME;
        case 'global':
            return GLOBAL_VARIABLES_FILE_NAME;
        case 'message':
        default:
            return VARIABLES_FILE_NAME;
    }
}

export function scopeToVariablesPath(scope: VariableScope = 'message'): string {
    switch (scope) {
        case 'chat':
            return `/${CHAT_MOUNT}/${VARIABLES_FILE_NAME}`;
        case 'global':
            return `/${GLOBAL_MOUNT}/${VARIABLES_FILE_NAME}`;
        case 'message':
        default:
            return `/${STATE_MOUNT}/${VARIABLES_FILE_NAME}`;
    }
}

export function variablesFileNameToScope(fileName: string): VariableScope | null {
    switch (fileName) {
        case VARIABLES_FILE_NAME:
            return 'message';
        case CHAT_VARIABLES_FILE_NAME:
            return 'chat';
        case GLOBAL_VARIABLES_FILE_NAME:
            return 'global';
        default:
            return null;
    }
}

export const GLOBAL_VFS_EXTENSION_KEY = 'agentic_global_files';
export const AGENTIC_HISTORY_KEY = 'agentic_history';

/** Overlay allowlist for `/character/*` and `/persona/*`. */
export const OVERLAY_WRITES = new Set(['CONSTRAINTS.md', 'LESSONS.md']);

const CHARACTER_FIELD_FILE_MAP: Record<string, string> = {
    description: 'description.md',
    personality: 'personality.md',
    scenario: 'scenario.md',
    mes_example: 'example_dialogue.md',
    example_dialogue: 'example_dialogue.md',
    creator_notes: 'creator_notes.md',
    creatorcomment: 'creator_notes.md',
    system_prompt: 'system_prompt.md',
    post_history_instructions: 'post_history_instructions.md',
    depth_prompt: 'depth_prompt.md',
    sd_character_prompt: 'sd_character_prompt.md',
};

const SKIPPED_CHARACTER_FIELDS = new Set(['first_mes', 'firstMes']);

/** Read chat-level character overrides via `HostBridge.readChatCharacterOverrides` with metadata fallback. */
export function readChatCharacterOverridesFromBridge(bridge: HostBridge): ChatCharacterOverrides {
    if (typeof bridge.readChatCharacterOverrides === 'function') {
        const raw = bridge.readChatCharacterOverrides();
        const result: ChatCharacterOverrides = {};
        if (typeof raw?.system_prompt === 'string' && raw.system_prompt.length > 0) {
            result.system_prompt = raw.system_prompt;
        }
        if (typeof raw?.scenario === 'string' && raw.scenario.length > 0) {
            result.scenario = raw.scenario;
        }
        if (typeof raw?.mes_example === 'string' && raw.mes_example.length > 0) {
            result.mes_example = raw.mes_example;
        }
        return result;
    }
    const meta = bridge.getMetadata();
    const result: ChatCharacterOverrides = {};
    if (typeof meta?.system_prompt === 'string' && meta.system_prompt.length > 0) {
        result.system_prompt = meta.system_prompt;
    }
    if (typeof meta?.scenario === 'string' && meta.scenario.length > 0) {
        result.scenario = meta.scenario;
    }
    if (typeof meta?.mes_example === 'string' && meta.mes_example.length > 0) {
        result.mes_example = meta.mes_example;
    }
    return result;
}

/** Write chat-level character overrides via `HostBridge.writeChatCharacterOverrides` with metadata fallback. */
export async function writeChatCharacterOverridesToBridge(
    bridge: HostBridge,
    patch: Partial<ChatCharacterOverrides>,
): Promise<void> {
    if (typeof bridge.writeChatCharacterOverrides === 'function') {
        await bridge.writeChatCharacterOverrides(patch);
        return;
    }
    const meta = bridge.getMetadata();
    if (meta && typeof meta === 'object') {
        if (patch.system_prompt !== undefined) {
            if (patch.system_prompt) {
                meta.system_prompt = patch.system_prompt;
            } else {
                delete meta.system_prompt;
            }
        }
        if (patch.scenario !== undefined) {
            if (patch.scenario) {
                meta.scenario = patch.scenario;
            } else {
                delete meta.scenario;
            }
        }
        if (patch.mes_example !== undefined) {
            if (patch.mes_example) {
                meta.mes_example = patch.mes_example;
            } else {
                delete meta.mes_example;
            }
        }
    }
    bridge.saveChatDebounced();
}

function readIntOrFallback(raw: unknown, fallback: number): number {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        return Math.trunc(raw);
    }
    if (typeof raw === 'string' && raw.trim() !== '') {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
            return Math.trunc(parsed);
        }
    }
    return fallback;
}

/** Read chat-level Author's Note via `HostBridge.readAuthorsNote` with metadata fallback. */
export function readAuthorsNoteFromBridge(bridge: HostBridge): ChatAuthorsNote {
    if (typeof bridge.readAuthorsNote === 'function') {
        const raw = bridge.readAuthorsNote();
        return {
            prompt: typeof raw?.prompt === 'string' ? raw.prompt : '',
            interval: Math.max(0, readIntOrFallback(raw?.interval, 1)),
            depth: Math.max(0, readIntOrFallback(raw?.depth, 4)),
            position: readIntOrFallback(raw?.position, 1),
            role: readIntOrFallback(raw?.role, 0),
        };
    }
    const meta = bridge.getMetadata();
    return {
        prompt: typeof meta?.note_prompt === 'string' ? meta.note_prompt : '',
        interval: Math.max(0, readIntOrFallback(meta?.note_interval, 1)),
        depth: Math.max(0, readIntOrFallback(meta?.note_depth, 4)),
        position: readIntOrFallback(meta?.note_position, 1),
        role: readIntOrFallback(meta?.note_role, 0),
    };
}

/** Write chat-level Author's Note via `HostBridge.writeAuthorsNote` with metadata fallback. */
export async function writeAuthorsNoteToBridge(
    bridge: HostBridge,
    patch: Partial<ChatAuthorsNote>,
): Promise<void> {
    if (typeof bridge.writeAuthorsNote === 'function') {
        await bridge.writeAuthorsNote(patch);
        return;
    }
    const meta = bridge.getMetadata();
    if (meta && typeof meta === 'object') {
        if (patch.prompt !== undefined) {
            meta.note_prompt = String(patch.prompt);
        }
        if (patch.interval !== undefined && Number.isFinite(Number(patch.interval))) {
            meta.note_interval = Math.max(0, Math.trunc(Number(patch.interval)));
        }
        if (patch.depth !== undefined && Number.isFinite(Number(patch.depth))) {
            meta.note_depth = Math.max(0, Math.trunc(Number(patch.depth)));
        }
        if (patch.position !== undefined && Number.isFinite(Number(patch.position))) {
            meta.note_position = Math.trunc(Number(patch.position));
        }
        if (patch.role !== undefined && Number.isFinite(Number(patch.role))) {
            meta.note_role = Math.trunc(Number(patch.role));
        }
    }
    bridge.saveChatDebounced();
}

/** Build read-only `/character/*` snapshot from `HostBridge.getCharacterFields()` plus non-empty chat overrides. */
export async function characterSnapshot(bridge: HostBridge): Promise<Map<string, string>> {
    const fields = bridge.getCharacterFields();
    const files = new Map<string, string>();

    for (const [key, rawValue] of Object.entries(fields)) {
        if (SKIPPED_CHARACTER_FIELDS.has(key)) {
            continue;
        }
        const value = typeof rawValue === 'string' ? rawValue : String(rawValue ?? '');
        if (!value.trim()) {
            continue;
        }

        const mapped = CHARACTER_FIELD_FILE_MAP[key];
        const fileName = mapped ?? (key.endsWith('.md') ? sanitizeFileName(key) : `${sanitizeFileName(key)}.md`);
        if (!files.has(fileName)) {
            files.set(fileName, value);
        }
    }

    const overrides = readChatCharacterOverridesFromBridge(bridge);
    if (overrides.system_prompt?.trim()) {
        files.set('system_prompt.md', overrides.system_prompt);
    }
    if (overrides.scenario?.trim()) {
        files.set('scenario.md', overrides.scenario);
    }
    if (overrides.mes_example?.trim()) {
        files.set('example_dialogue.md', overrides.mes_example);
    }

    return files;
}

/** Build read-only `/persona/*` snapshot from `HostBridge.getPersonaDescription()`. */
export async function personaSnapshot(bridge: HostBridge): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const description = String(bridge.getPersonaDescription() ?? '');
    if (description.trim()) {
        files.set('description.md', description);
    }
    return files;
}

function getImmediateChild(prefix: string, fullRelPath: string): { name: string; isDir: boolean } | null {
    const cleanRel = fullRelPath.replace(/^\/+/, '');
    if (!cleanRel) {
        return null;
    }

    if (prefix) {
        const prefixWithSlash = `${prefix}/`;
        if (!cleanRel.startsWith(prefixWithSlash)) {
            return null;
        }
        const remainder = cleanRel.slice(prefixWithSlash.length);
        const slashIdx = remainder.indexOf('/');
        if (slashIdx < 0) {
            return { name: remainder, isDir: false };
        }
        return { name: remainder.slice(0, slashIdx), isDir: true };
    }

    const slashIdx = cleanRel.indexOf('/');
    if (slashIdx < 0) {
        return { name: cleanRel, isDir: false };
    }
    return { name: cleanRel.slice(0, slashIdx), isDir: true };
}

function listDirFromFlatMap(
    entries: Iterable<[string, { content: string; source?: string }]>,
    relDir: string,
    mountPrefix: string,
    mountName: string,
    writable: boolean,
): VfsEntryStat[] {
    const cleanDir = relDir.replace(/^\/+|\/+$/g, '');
    const dirs = new Set<string>();
    const files = new Map<string, { content: string; source?: string }>();

    for (const [rawKey, info] of entries) {
        const key = rawKey.replace(/^\/+/, '');
        const child = getImmediateChild(cleanDir, key);
        if (!child) {
            continue;
        }
        if (child.isDir) {
            dirs.add(child.name);
        } else {
            files.set(child.name, info);
        }
    }

    const stats: VfsEntryStat[] = [];
    const basePrefix = mountPrefix ? `${mountPrefix}${cleanDir ? `/${cleanDir}` : ''}` : (cleanDir ? `/${cleanDir}` : '');

    for (const dirName of dirs) {
        stats.push({
            path: `${basePrefix}/${dirName}`,
            name: dirName,
            kind: 'directory',
            size: 0,
            writable,
            mount: mountName,
        });
    }

    for (const [fileName, info] of files.entries()) {
        stats.push({
            path: `${basePrefix}/${fileName}`,
            name: fileName,
            kind: 'file',
            size: utf8ByteLength(info.content),
            writable,
            mount: mountName,
            source: info.source,
        });
    }

    return sortStats(stats);
}

function hasDirectoryPrefix(keys: Iterable<string>, relDir: string): boolean {
    if (!relDir) {
        return true;
    }
    const prefix = `${relDir.replace(/^\/+|\/+$/g, '')}/`;
    for (const k of keys) {
        if (k.replace(/^\/+/, '').startsWith(prefix)) {
            return true;
        }
    }
    return false;
}

/**
 * `/` workspace root backed by `ChatDataStore` (`files` namespace).
 */
export class WorkspaceMount implements VfsMount {
    public readonly mountName = 'workspace';
    public readonly writable = true;

    constructor(private readonly store: ChatDataStore) {}

    async stat(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat | null> {
        const clean = relPath.replace(/^\/+/, '');
        if (!clean) {
            return {
                path: '/',
                name: '/',
                kind: 'directory',
                size: 0,
                writable: true,
                mount: this.mountName,
            };
        }

        const entry = this.readStored(clean, opts);
        if (entry) {
            return {
                path: `/${clean}`,
                name: basenameOf(`/${clean}`),
                kind: 'file',
                size: utf8ByteLength(entry.content),
                writable: true,
                mount: this.mountName,
                source: entry.source,
            };
        }

        const snapshot = this.snapshotMap(opts);
        if (hasDirectoryPrefix(snapshot.keys(), clean)) {
            return {
                path: `/${clean}`,
                name: basenameOf(`/${clean}`),
                kind: 'directory',
                size: 0,
                writable: true,
                mount: this.mountName,
            };
        }

        return null;
    }

    async listDir(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const snapshot = this.visibleSnapshotMap(opts);
        return listDirFromFlatMap(snapshot.entries(), relPath, '', this.mountName, true);
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        const clean = relPath.replace(/^\/+/, '');
        const entry = this.readStored(clean, opts);
        if (!entry) {
            throw new VfsNotFoundError(`/${clean}`);
        }
        return sliceLines(entry.content, opts.startLine, opts.endLine);
    }

    async writeFile(relPath: string, content: string, opts: VfsWriteOptions = {}): Promise<void> {
        const clean = relPath.replace(/^\/+/, '');
        if (!clean) {
            throw new VfsError('Cannot overwrite root directory "/"', 'EISDIR', '/');
        }
        const useBase = this.shouldUseBaseLayer(clean, opts);
        if (useBase) {
            this.store.setBase(
                DATA_NAMESPACES.FILES,
                clean,
                opts.source ?? 'vfs',
                content,
            );
            return;
        }
        const existing = this.readStored(clean, opts);
        if (existing && existing.content === content) {
            return;
        }
        this.store.set(
            DATA_NAMESPACES.FILES,
            clean,
            opts.source ?? 'vfs',
            content,
            { target: opts.target, staged: opts.staged },
        );
    }

    async appendFile(relPath: string, content: string, opts: VfsWriteOptions = {}): Promise<void> {
        const clean = relPath.replace(/^\/+/, '');
        if (!clean) {
            throw new VfsError('Cannot append to root directory "/"', 'EISDIR', '/');
        }
        const existing = this.readStored(clean, opts);
        const nextContent = `${existing?.content ?? ''}${content}`;
        await this.writeFile(clean, nextContent, opts);
    }

    async editFile(
        relPath: string,
        oldText: string,
        newText: string,
        opts: VfsEditOptions = {},
    ): Promise<ToolEditResult> {
        const clean = relPath.replace(/^\/+/, '');
        const fullPath = `/${clean}`;
        const existing = this.readStored(clean, opts);
        if (!existing) {
            return { ok: false, code: 'ENOENT', path: fullPath, message: `File not found: ${fullPath}` };
        }
        const ops = resolveEditOperations(oldText, newText, opts);
        const applied = applyTextEdits({ path: fullPath, content: existing.content, edits: ops });
        if (!applied.ok || applied.updatedContent === undefined) {
            return applied;
        }

        const updated = applied.updatedContent;
        if (updated !== existing.content) {
            if (this.shouldUseBaseLayer(clean, opts)) {
                this.store.setBase(
                    DATA_NAMESPACES.FILES,
                    clean,
                    opts.source ?? 'vfs',
                    updated,
                );
            } else {
                this.store.set(
                    DATA_NAMESPACES.FILES,
                    clean,
                    opts.source ?? 'vfs',
                    updated,
                    { target: opts.target, staged: opts.staged },
                );
            }
        }
        return {
            ok: true,
            path: fullPath,
            message: `Edited ${fullPath}`,
            replacements: applied.replacements,
            changedRanges: applied.changedRanges,
            totalLines: applied.totalLines,
            bytes: applied.bytes,
        };
    }

    async deleteFile(relPath: string, opts: VfsWriteOptions = {}): Promise<boolean> {
        const clean = relPath.replace(/^\/+/, '');
        if (!clean) {
            return false;
        }
        if (this.shouldUseBaseLayer(clean, opts)) {
            return this.store.removeBase(DATA_NAMESPACES.FILES, clean);
        }
        return this.store.erase(
            DATA_NAMESPACES.FILES,
            clean,
            opts.source ?? 'vfs-delete',
            { target: opts.target, staged: opts.staged },
        );
    }

    private shouldUseBaseLayer(cleanKey: string, opts?: VfsWriteOptions): boolean {
        if (opts?.layerMode === 'base') {
            return true;
        }
        if (opts?.layerMode === 'branch') {
            return false;
        }
        return isChatBaseWorkspacePath(`/${cleanKey}`);
    }

    async listFiles(opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const snapshot = this.visibleSnapshotMap(opts);
        const stats: VfsEntryStat[] = [];
        for (const [key, info] of snapshot.entries()) {
            const fullPath = `/${key}`;
            stats.push({
                path: fullPath,
                name: basenameOf(fullPath),
                kind: 'file',
                size: utf8ByteLength(info.content),
                writable: true,
                mount: this.mountName,
                source: info.source,
            });
        }
        return sortStats(stats);
    }

    async collectSearchDocs(opts?: VfsTargetOptions): Promise<VfsSearchDocument[]> {
        const snapshot = this.visibleSnapshotMap(opts);
        const docs: VfsSearchDocument[] = [];
        for (const [key, info] of snapshot.entries()) {
            const fullPath = `/${key}`;
            docs.push({
                path: fullPath,
                title: basenameOf(fullPath),
                content: info.content,
            });
        }
        return docs;
    }

    private visibleSnapshotMap(
        opts?: VfsTargetOptions,
    ): Map<string, { content: string; source: string }> {
        const snapshot = this.snapshotMap(opts);
        const visible = new Map<string, { content: string; source: string }>();
        for (const [key, info] of snapshot.entries()) {
            const fullPath = `/${key}`;
            if (!isPathEditable(fullPath, opts) && isInternalTriggerOrScriptFile(fullPath, info.content)) {
                continue;
            }
            visible.set(key, info);
        }
        return visible;
    }

    private readStored(key: string, opts?: VfsTargetOptions) {
        if (opts?.staged === false) {
            return this.store.get(DATA_NAMESPACES.FILES, key, { target: opts.target });
        }
        return this.store.getPending(DATA_NAMESPACES.FILES, key, { target: opts?.target });
    }

    private snapshotMap(opts?: VfsTargetOptions): Map<string, { content: string; source: string }> {
        const map = new Map<string, { content: string; source: string }>();
        const rows = this.store.lookup(DATA_NAMESPACES.FILES, {
            target: opts?.target,
            includeStaged: opts?.staged !== false,
        });
        for (const row of rows) {
            const clean = row.key.replace(/^\/+/, '');
            if (!clean) {
                continue;
            }
            map.set(clean, { content: row.entry.content, source: row.entry.source });
        }
        return map;
    }
}

/**
 * `/state/{variables,chat_variables,global_variables}.json` (`rw`, `variables` namespace,
 * unified with SillyTavern native message/chat/global variables and `[InitVar]`).
 */
export class VariablesMount implements VfsMount {
    public readonly mountName = STATE_MOUNT;
    public readonly writable = true;
    public readonly canonicalPath = `/${STATE_MOUNT}/${VARIABLES_FILE_NAME}`;

    constructor(
        private readonly bridge: HostBridge,
        private readonly store: ChatDataStore,
    ) {}

    async readVariables(opts?: VfsTargetOptions): Promise<Record<string, unknown>> {
        const scope = opts?.scope ?? 'message';
        const raw = await this.readSerializedForScope(scope, opts);
        try {
            const parsed = JSON.parse(raw) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
            }
        } catch {
            // Fall through to empty object
        }
        return {};
    }

    async writeVariables(
        vars: Record<string, unknown>,
        opts: VfsWriteOptions = {},
    ): Promise<void> {
        const scope = opts.scope ?? 'message';
        const docKey = scopeToVariablesFileName(scope);
        const canonical = canonicalClone(vars);
        const serialized = JSON.stringify(canonical, null, 2);

        if (opts.staged) {
            this.store.set(
                DATA_NAMESPACES.VARIABLES,
                docKey,
                opts.source ?? 'vfs-vars',
                serialized,
                { target: opts.target, staged: true },
            );
            return;
        }

        if (scope === 'chat' && this.bridge.writeChatVariables) {
            this.bridge.writeChatVariables(canonical);
            return;
        }
        if (scope === 'global' && this.bridge.writeGlobalVariables) {
            this.bridge.writeGlobalVariables(canonical);
            return;
        }

        this.store.set(
            DATA_NAMESPACES.VARIABLES,
            docKey,
            opts.source ?? 'vfs-vars',
            serialized,
            { target: opts.target, staged: false },
        );
    }

    async statForScope(
        scope: VariableScope,
        canonicalPath: string,
        opts?: VfsTargetOptions,
        mountNameOverride?: string,
    ): Promise<VfsEntryStat> {
        const content = await this.readSerializedForScope(scope, opts);
        let source: string;
        if (scope === 'message') {
            const stored = this.readLayerEntry(opts);
            source = stored?.source ?? 'initvar';
        } else {
            const docKey = scopeToVariablesFileName(scope);
            const staged = opts?.staged !== false
                ? this.readStagedDocEntry(docKey, opts?.target)
                : null;
            source = staged?.source ?? (scope === 'chat' ? 'st-chat' : 'st-global');
        }
        const mount =
            mountNameOverride
            ?? (scope === 'chat' ? CHAT_MOUNT : scope === 'global' ? GLOBAL_MOUNT : STATE_MOUNT);
        return {
            path: canonicalPath,
            name: basenameOf(canonicalPath),
            kind: 'file',
            size: utf8ByteLength(content),
            writable: true,
            mount,
            source,
        };
    }

    async readFileForScope(scope: VariableScope, opts: VfsReadOptions = {}): Promise<string> {
        const content = await this.readSerializedForScope(scope, opts);
        return sliceLines(content, opts.startLine, opts.endLine);
    }

    async writeFileForScope(
        scope: VariableScope,
        fullPath: string,
        content: string,
        opts: VfsWriteOptions = {},
    ): Promise<void> {
        let parsed: unknown;
        try {
            parsed = JSON.parse(content);
        } catch (error) {
            throw new VfsError(
                `Invalid JSON for ${fullPath}: ${(error as Error).message}`,
                'EINVAL',
                fullPath,
            );
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new VfsError(
                `${fullPath} must contain a JSON object`,
                'EINVAL',
                fullPath,
            );
        }

        await this.writeVariables(parsed as Record<string, unknown>, { ...opts, scope });
    }

    async editFileForScope(
        scope: VariableScope,
        fullPath: string,
        oldText: string,
        newText: string,
        opts: VfsEditOptions = {},
    ): Promise<ToolEditResult> {
        const current = await this.readSerializedForScope(scope, opts);
        const ops = resolveEditOperations(oldText, newText, opts);
        const applied = applyTextEdits({ path: fullPath, content: current, edits: ops });
        if (!applied.ok || applied.updatedContent === undefined) {
            return applied;
        }

        const candidate = applied.updatedContent;
        let parsed: unknown;
        try {
            parsed = JSON.parse(candidate);
        } catch (error) {
            return {
                ok: false,
                code: 'INVALID_JSON',
                path: fullPath,
                message: `Edit produced invalid JSON: ${(error as Error).message}`,
            };
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return {
                ok: false,
                code: 'INVALID_JSON',
                path: fullPath,
                message: `${fullPath} must remain a JSON object`,
            };
        }

        await this.writeVariables(parsed as Record<string, unknown>, { ...opts, scope });
        const finalSerialized = await this.readSerializedForScope(scope, opts);
        return {
            ok: true,
            path: fullPath,
            message: `Updated ${fullPath}`,
            replacements: applied.replacements,
            changedRanges: applied.changedRanges,
            totalLines: countLines(finalSerialized),
            bytes: utf8ByteLength(finalSerialized),
        };
    }

    async deleteFileForScope(scope: VariableScope, opts: VfsWriteOptions = {}): Promise<boolean> {
        const docKey = scopeToVariablesFileName(scope);
        if (opts.staged) {
            this.store.setDeleted(
                DATA_NAMESPACES.VARIABLES,
                docKey,
                opts.source ?? 'vfs-delete',
                { target: opts.target, staged: true },
            );
            return true;
        }

        if (scope === 'message') {
            this.store.remove(DATA_NAMESPACES.VARIABLES, VARIABLES_DOC_KEY, opts.target);
            return true;
        }
        await this.writeVariables({}, { ...opts, scope, staged: false });
        return true;
    }

    async searchDocForScope(
        scope: VariableScope,
        canonicalPath: string,
        opts?: VfsTargetOptions,
    ): Promise<VfsSearchDocument> {
        const content = await this.readSerializedForScope(scope, opts);
        return {
            path: canonicalPath,
            title: basenameOf(canonicalPath),
            content,
        };
    }

    async stat(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat | null> {
        if (!relPath) {
            return {
                path: `/${STATE_MOUNT}`,
                name: STATE_MOUNT,
                kind: 'directory',
                size: 0,
                writable: true,
                mount: STATE_MOUNT,
            };
        }
        const scope = variablesFileNameToScope(relPath);
        if (!scope) {
            return null;
        }
        return await this.statForScope(scope, `/${STATE_MOUNT}/${relPath}`, opts, STATE_MOUNT);
    }

    async listDir(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        if (relPath) {
            return [];
        }
        const messageStat = await this.statForScope(
            'message',
            `/${STATE_MOUNT}/${VARIABLES_FILE_NAME}`,
            opts,
            STATE_MOUNT,
        );
        return [messageStat];
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        const scope = variablesFileNameToScope(relPath);
        if (!scope) {
            throw new VfsNotFoundError(`/${STATE_MOUNT}/${relPath}`);
        }
        return await this.readFileForScope(scope, opts);
    }

    async writeFile(relPath: string, content: string, opts: VfsWriteOptions = {}): Promise<void> {
        const scope = variablesFileNameToScope(relPath);
        const fullPath = `/${STATE_MOUNT}/${relPath}`;
        if (!scope) {
            throw new VfsNotFoundError(fullPath);
        }
        await this.writeFileForScope(scope, fullPath, content, opts);
    }

    async editFile(
        relPath: string,
        oldText: string,
        newText: string,
        opts: VfsEditOptions = {},
    ): Promise<ToolEditResult> {
        const scope = variablesFileNameToScope(relPath);
        const fullPath = `/${STATE_MOUNT}/${relPath}`;
        if (!scope) {
            return {
                ok: false,
                code: 'ENOENT',
                path: fullPath,
                message: `File not found: ${fullPath}`,
            };
        }
        return await this.editFileForScope(scope, fullPath, oldText, newText, opts);
    }

    async deleteFile(relPath: string, opts: VfsWriteOptions = {}): Promise<boolean> {
        const scope = variablesFileNameToScope(relPath);
        if (!scope) {
            return false;
        }
        return await this.deleteFileForScope(scope, opts);
    }

    async listFiles(opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        return await this.listDir('', opts);
    }

    async collectSearchDocs(opts?: VfsTargetOptions): Promise<VfsSearchDocument[]> {
        return [
            await this.searchDocForScope(
                'message',
                `/${STATE_MOUNT}/${VARIABLES_FILE_NAME}`,
                opts,
            ),
        ];
    }

    private readLayerEntry(opts?: VfsTargetOptions) {
        const readOpts = {
            target: opts?.target,
            includeDeleted: true,
            excludeLegacyMetadataVariables: true,
        };
        if (opts?.staged === false) {
            return this.store.get(DATA_NAMESPACES.VARIABLES, VARIABLES_DOC_KEY, readOpts);
        }
        return this.store.getPending(DATA_NAMESPACES.VARIABLES, VARIABLES_DOC_KEY, readOpts);
    }

    private readStagedDocEntry(docKey: string, target?: MessageTarget) {
        const pending = this.store.listPending(target);
        const match = pending.find(
            (item) => item.ns === DATA_NAMESPACES.VARIABLES && item.key === docKey,
        );
        return match?.entry ?? null;
    }

    private canonicalizeSerialized(raw: string): string {
        try {
            const parsed = JSON.parse(raw) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return JSON.stringify(canonicalClone(parsed), null, 2);
            }
        } catch {
            // Fall through to raw content
        }
        return raw;
    }

    private async readSerializedForScope(
        scope: VariableScope,
        opts?: VfsTargetOptions,
    ): Promise<string> {
        if (scope === 'chat') {
            if (opts?.staged !== false) {
                const staged = this.readStagedDocEntry(CHAT_VARIABLES_DOC_KEY, opts?.target);
                if (staged) {
                    return staged.deleted ? '{}' : this.canonicalizeSerialized(staged.content);
                }
            }
            const chatVars =
                this.bridge.readChatVariables?.()
                ?? this.store.getLegacyMetadataVariables()
                ?? {};
            return JSON.stringify(canonicalClone(chatVars), null, 2);
        }

        if (scope === 'global') {
            if (opts?.staged !== false) {
                const staged = this.readStagedDocEntry(GLOBAL_VARIABLES_DOC_KEY, opts?.target);
                if (staged) {
                    return staged.deleted ? '{}' : this.canonicalizeSerialized(staged.content);
                }
            }
            const globalVars = this.bridge.readGlobalVariables?.() ?? {};
            return JSON.stringify(canonicalClone(globalVars), null, 2);
        }

        const stored = this.readLayerEntry(opts);
        if (stored) {
            if (stored.deleted) {
                return '{}';
            }
            return this.canonicalizeSerialized(stored.content);
        }

        const books = await this.bridge.listEnabledLorebooks();
        const invertEnabled = Boolean(this.bridge.getEjsFeatures?.()?.invertEnabled);
        const initVars = parseInitVarEntries(books, { invertEnabled });
        const chatVars =
            this.bridge.readChatVariables?.()
            ?? this.store.getLegacyMetadataVariables()
            ?? {};
        const merged = { ...initVars, ...chatVars };
        return JSON.stringify(canonicalClone(merged), null, 2);
    }
}

/**
 * Read-only base snapshot with scoped writable overlay allowlist (`CONSTRAINTS.md`, `LESSONS.md`).
 * Used for `/character/*` and `/persona/*`.
 */
export class HybridMount implements VfsMount {
    public readonly writable = true;

    constructor(
        public readonly mountName: string,
        private readonly baseProvider: () => Promise<Map<string, string>>,
        private readonly store: ChatDataStore,
        private readonly namespace: string,
        private readonly scopeProvider: () => string,
        private readonly allowlist: ReadonlySet<string> = OVERLAY_WRITES,
    ) {}

    async stat(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat | null> {
        if (!relPath) {
            return {
                path: `/${this.mountName}`,
                name: this.mountName,
                kind: 'directory',
                size: 0,
                writable: true,
                mount: this.mountName,
            };
        }

        const files = await this.snapshot(opts);
        const info = files.get(relPath);
        if (!info) {
            return null;
        }

        return {
            path: `/${this.mountName}/${relPath}`,
            name: relPath,
            kind: 'file',
            size: utf8ByteLength(info.content),
            writable: info.writable,
            mount: this.mountName,
            source: info.source,
        };
    }

    async listDir(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        if (relPath) {
            return [];
        }
        return await this.listFiles(opts);
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        const files = await this.snapshot(opts);
        const info = files.get(relPath);
        if (!info) {
            throw new VfsNotFoundError(`/${this.mountName}/${relPath}`);
        }
        return sliceLines(info.content, opts.startLine, opts.endLine);
    }

    async writeFile(relPath: string, content: string, opts: VfsWriteOptions = {}): Promise<void> {
        const fullPath = `/${this.mountName}/${relPath}`;
        if (!(await this.canWrite(relPath))) {
            throw new VfsReadOnlyError(fullPath, this.rejectionMessage(relPath));
        }
        this.store.set(
            this.namespace,
            this.scopedKey(relPath),
            opts.source ?? 'vfs',
            content,
            { target: opts.target, staged: opts.staged },
        );
    }

    async editFile(
        relPath: string,
        oldText: string,
        newText: string,
        opts: VfsEditOptions = {},
    ): Promise<ToolEditResult> {
        const fullPath = `/${this.mountName}/${relPath}`;
        if (!(await this.canWrite(relPath))) {
            throw new VfsReadOnlyError(fullPath, this.rejectionMessage(relPath));
        }

        const current = this.readOverlayEntry(relPath, opts)?.content;
        if (current === undefined) {
            return { ok: false, code: 'ENOENT', path: fullPath, message: `File not found: ${fullPath}` };
        }
        const ops = resolveEditOperations(oldText, newText, opts);
        const applied = applyTextEdits({ path: fullPath, content: current, edits: ops });
        if (!applied.ok || applied.updatedContent === undefined) {
            return applied;
        }

        this.store.set(
            this.namespace,
            this.scopedKey(relPath),
            opts.source ?? 'vfs',
            applied.updatedContent,
            { target: opts.target, staged: opts.staged },
        );
        return {
            ok: true,
            path: fullPath,
            message: `Edited ${fullPath}`,
            replacements: applied.replacements,
            changedRanges: applied.changedRanges,
            totalLines: applied.totalLines,
            bytes: applied.bytes,
        };
    }

    async deleteFile(relPath: string, opts: VfsWriteOptions = {}): Promise<boolean> {
        const fullPath = `/${this.mountName}/${relPath}`;
        if (!(await this.canWrite(relPath))) {
            throw new VfsReadOnlyError(fullPath, this.rejectionMessage(relPath));
        }
        return this.store.erase(
            this.namespace,
            this.scopedKey(relPath),
            opts.source ?? 'vfs-delete',
            { target: opts.target, staged: opts.staged },
        );
    }

    async listFiles(opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const files = await this.snapshot(opts);
        const stats: VfsEntryStat[] = [];
        for (const [name, info] of files.entries()) {
            stats.push({
                path: `/${this.mountName}/${name}`,
                name,
                kind: 'file',
                size: utf8ByteLength(info.content),
                writable: info.writable,
                mount: this.mountName,
                source: info.source,
            });
        }
        return sortStats(stats);
    }

    async collectSearchDocs(opts?: VfsTargetOptions): Promise<VfsSearchDocument[]> {
        const files = await this.snapshot(opts);
        const docs: VfsSearchDocument[] = [];
        for (const [name, info] of files.entries()) {
            docs.push({
                path: `/${this.mountName}/${name}`,
                title: name,
                content: info.content,
            });
        }
        return docs;
    }

    private scopePrefix(): string {
        const raw = (this.scopeProvider() || 'default').replace(/\//g, '_');
        return `${raw}/`;
    }

    private scopedKey(relPath: string): string {
        return `${this.scopePrefix()}${relPath}`;
    }

    private async canWrite(relPath: string): Promise<boolean> {
        if (!this.allowlist.has(relPath)) {
            return false;
        }
        const base = await this.baseProvider();
        return !base.has(relPath);
    }

    private rejectionMessage(relPath: string): string {
        const allowed = Array.from(this.allowlist).join(', ');
        return `Cannot modify "/${this.mountName}/${relPath}". Only [${allowed}] are writable in /${this.mountName}; snapshot fields are read-only.`;
    }

    private readOverlayEntry(relPath: string, opts?: VfsTargetOptions) {
        const key = this.scopedKey(relPath);
        if (opts?.staged === false) {
            return this.store.get(this.namespace, key, { target: opts.target });
        }
        return this.store.getPending(this.namespace, key, { target: opts?.target });
    }

    private async snapshot(
        opts?: VfsTargetOptions,
    ): Promise<Map<string, { content: string; writable: boolean; source: string }>> {
        const base = await this.baseProvider();
        const result = new Map<string, { content: string; writable: boolean; source: string }>();

        for (const [name, content] of base.entries()) {
            result.set(name, {
                content,
                writable: false,
                source: `${this.mountName}-snapshot`,
            });
        }

        const prefix = this.scopePrefix();
        const rows = this.store.lookup(this.namespace, {
            target: opts?.target,
            includeStaged: opts?.staged !== false,
        });

        for (const row of rows) {
            if (!row.key.startsWith(prefix)) {
                continue;
            }
            const rel = row.key.slice(prefix.length);
            // Snapshot always wins; overlays never shadow card/persona fields.
            if (!result.has(rel)) {
                result.set(rel, {
                    content: row.entry.content,
                    writable: this.allowlist.has(rel),
                    source: row.entry.source,
                });
            }
        }

        return result;
    }
}

/**
 * `/preset/*` — read-only files bundled with the active preset.
 */
export class PresetMount implements VfsMount {
    public readonly mountName = PRESET_MOUNT;
    public readonly writable = false;

    constructor(private filesProvider: () => Record<string, string>) {}

    setFilesProvider(provider: () => Record<string, string>): void {
        this.filesProvider = provider;
    }

    async stat(relPath: string): Promise<VfsEntryStat | null> {
        if (!relPath) {
            return {
                path: `/${PRESET_MOUNT}`,
                name: PRESET_MOUNT,
                kind: 'directory',
                size: 0,
                writable: false,
                mount: PRESET_MOUNT,
            };
        }

        const map = this.normalizedFiles();
        const content = map.get(relPath);
        if (content !== undefined) {
            return {
                path: `/${PRESET_MOUNT}/${relPath}`,
                name: basenameOf(`/${relPath}`),
                kind: 'file',
                size: utf8ByteLength(content),
                writable: false,
                mount: PRESET_MOUNT,
                source: 'preset',
            };
        }

        if (hasDirectoryPrefix(map.keys(), relPath)) {
            return {
                path: `/${PRESET_MOUNT}/${relPath}`,
                name: basenameOf(`/${relPath}`),
                kind: 'directory',
                size: 0,
                writable: false,
                mount: PRESET_MOUNT,
            };
        }

        return null;
    }

    async listDir(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const entries = Array.from(this.visibleFiles(opts).entries()).map(
            ([k, content]): [string, { content: string; source: string }] => [
                k,
                { content, source: 'preset' },
            ],
        );
        return listDirFromFlatMap(entries, relPath, `/${PRESET_MOUNT}`, PRESET_MOUNT, false);
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        const content = this.normalizedFiles().get(relPath);
        if (content === undefined) {
            throw new VfsNotFoundError(`/${PRESET_MOUNT}/${relPath}`);
        }
        return sliceLines(content, opts.startLine, opts.endLine);
    }

    async writeFile(relPath: string): Promise<void> {
        throw new VfsReadOnlyError(`/${PRESET_MOUNT}/${relPath}`);
    }

    async editFile(relPath: string): Promise<ToolEditResult> {
        throw new VfsReadOnlyError(`/${PRESET_MOUNT}/${relPath}`);
    }

    async deleteFile(relPath: string): Promise<boolean> {
        throw new VfsReadOnlyError(`/${PRESET_MOUNT}/${relPath}`);
    }

    async listFiles(opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const stats: VfsEntryStat[] = [];
        for (const [relPath, content] of this.visibleFiles(opts).entries()) {
            const fullPath = `/${PRESET_MOUNT}/${relPath}`;
            stats.push({
                path: fullPath,
                name: basenameOf(fullPath),
                kind: 'file',
                size: utf8ByteLength(content),
                writable: false,
                mount: PRESET_MOUNT,
                source: 'preset',
            });
        }
        return sortStats(stats);
    }

    async collectSearchDocs(opts?: VfsTargetOptions): Promise<VfsSearchDocument[]> {
        const docs: VfsSearchDocument[] = [];
        for (const [relPath, content] of this.visibleFiles(opts).entries()) {
            const fullPath = `/${PRESET_MOUNT}/${relPath}`;
            docs.push({
                path: fullPath,
                title: basenameOf(fullPath),
                content,
            });
        }
        return docs;
    }

    private visibleFiles(opts?: VfsTargetOptions): Map<string, string> {
        const raw = this.normalizedFiles();
        const visible = new Map<string, string>();
        for (const [relPath, content] of raw.entries()) {
            const fullPath = `/${PRESET_MOUNT}/${relPath}`;
            if (!isPathEditable(fullPath, opts) && isInternalTriggerOrScriptFile(fullPath, content)) {
                continue;
            }
            visible.set(relPath, content);
        }
        return visible;
    }

    private normalizedFiles(): Map<string, string> {
        const raw = this.filesProvider() ?? {};
        const map = new Map<string, string>();
        for (const [key, value] of Object.entries(raw)) {
            const clean = key.replace(/^\/+/, '');
            if (clean && typeof value === 'string') {
                map.set(clean, value);
            }
        }
        return map;
    }
}

/**
 * `/global/*` — cross-chat persistent writable storage backed by `HostBridge` extension data.
 */
export class GlobalMount implements VfsMount {
    public readonly mountName = GLOBAL_MOUNT;
    public readonly writable = true;
    private writeQueue: Promise<void> = Promise.resolve();

    constructor(
        private readonly bridge: HostBridge,
        private readonly storageKey: string = GLOBAL_VFS_EXTENSION_KEY,
    ) {}

    async stat(relPath: string): Promise<VfsEntryStat | null> {
        if (!relPath) {
            return {
                path: `/${GLOBAL_MOUNT}`,
                name: GLOBAL_MOUNT,
                kind: 'directory',
                size: 0,
                writable: true,
                mount: GLOBAL_MOUNT,
            };
        }

        const data = await this.loadAll();
        if (Object.hasOwn(data, relPath)) {
            const content = data[relPath];
            return {
                path: `/${GLOBAL_MOUNT}/${relPath}`,
                name: basenameOf(`/${relPath}`),
                kind: 'file',
                size: utf8ByteLength(content),
                writable: true,
                mount: GLOBAL_MOUNT,
                source: 'global',
            };
        }

        if (hasDirectoryPrefix(Object.keys(data), relPath)) {
            return {
                path: `/${GLOBAL_MOUNT}/${relPath}`,
                name: basenameOf(`/${relPath}`),
                kind: 'directory',
                size: 0,
                writable: true,
                mount: GLOBAL_MOUNT,
            };
        }

        return null;
    }

    async listDir(relPath: string, _opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const data = await this.loadAll();
        const entries = Object.entries(data).map(
            ([k, content]): [string, { content: string; source: string }] => [
                k,
                { content, source: 'global' },
            ],
        );
        return listDirFromFlatMap(entries, relPath, `/${GLOBAL_MOUNT}`, GLOBAL_MOUNT, true);
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        const data = await this.loadAll();
        if (!Object.hasOwn(data, relPath)) {
            throw new VfsNotFoundError(`/${GLOBAL_MOUNT}/${relPath}`);
        }
        return sliceLines(data[relPath], opts.startLine, opts.endLine);
    }

    async writeFile(relPath: string, content: string): Promise<void> {
        if (!relPath) {
            throw new VfsError('Cannot write to /global directory', 'EISDIR', `/${GLOBAL_MOUNT}`);
        }
        await this.enqueueMutation(async () => {
            const data = await this.loadAll();
            data[relPath] = content;
            await this.bridge.saveExtensionData(this.storageKey, data);
        });
    }

    async editFile(
        relPath: string,
        oldText: string,
        newText: string,
        opts: VfsEditOptions = {},
    ): Promise<ToolEditResult> {
        const fullPath = `/${GLOBAL_MOUNT}/${relPath}`;
        return await this.enqueueMutation(async () => {
            const data = await this.loadAll();
            if (!Object.hasOwn(data, relPath)) {
                return { ok: false, code: 'ENOENT', path: fullPath, message: `File not found: ${fullPath}` };
            }
            const current = data[relPath];
            const ops = resolveEditOperations(oldText, newText, opts);
            const applied = applyTextEdits({ path: fullPath, content: current, edits: ops });
            if (!applied.ok || applied.updatedContent === undefined) {
                return applied;
            }
            data[relPath] = applied.updatedContent;
            await this.bridge.saveExtensionData(this.storageKey, data);
            return {
                ok: true,
                path: fullPath,
                message: `Edited ${fullPath}`,
                replacements: applied.replacements,
                changedRanges: applied.changedRanges,
                totalLines: applied.totalLines,
                bytes: applied.bytes,
            };
        });
    }

    async deleteFile(relPath: string): Promise<boolean> {
        return await this.enqueueMutation(async () => {
            const data = await this.loadAll();
            if (!Object.hasOwn(data, relPath)) {
                return false;
            }
            delete data[relPath];
            await this.bridge.saveExtensionData(this.storageKey, data);
            return true;
        });
    }

    async listFiles(): Promise<VfsEntryStat[]> {
        const data = await this.loadAll();
        const stats: VfsEntryStat[] = [];
        for (const [relPath, content] of Object.entries(data)) {
            const fullPath = `/${GLOBAL_MOUNT}/${relPath}`;
            stats.push({
                path: fullPath,
                name: basenameOf(fullPath),
                kind: 'file',
                size: utf8ByteLength(content),
                writable: true,
                mount: GLOBAL_MOUNT,
                source: 'global',
            });
        }
        return sortStats(stats);
    }

    async collectSearchDocs(): Promise<VfsSearchDocument[]> {
        const data = await this.loadAll();
        const docs: VfsSearchDocument[] = [];
        for (const [relPath, content] of Object.entries(data)) {
            const fullPath = `/${GLOBAL_MOUNT}/${relPath}`;
            docs.push({
                path: fullPath,
                title: basenameOf(fullPath),
                content,
            });
        }
        return docs;
    }

    private async loadAll(): Promise<Record<string, string>> {
        const raw = await this.bridge.loadExtensionData<Record<string, unknown>>(this.storageKey, {});
        const result: Record<string, string> = {};
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const [k, v] of Object.entries(raw)) {
                const clean = k.replace(/^\/+/, '');
                if (clean && typeof v === 'string') {
                    result[clean] = v;
                }
            }
        }
        return result;
    }

    private enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.writeQueue.then(fn, fn);
        this.writeQueue = next.then(
            () => undefined,
            () => undefined,
        );
        return next;
    }
}

/**
 * `/history/*` — compacted conversation chunks (`/history/chunk-*.md`) and `/history/summary.md`.
 * Strictly read-only for normal agents; updated internally by watermark compaction.
 */
export class HistoryMount implements VfsMount {
    public readonly mountName = HISTORY_MOUNT;
    public readonly writable = false;

    constructor(private readonly bridge: HostBridge) {}

    /** Internal write entry point reserved for context watermark compaction. */
    async writeInternal(relPath: string, content: string): Promise<void> {
        const clean = relPath.replace(/^\/+/, '');
        if (!clean) {
            throw new VfsError('Invalid /history target path', 'EINVAL', `/${HISTORY_MOUNT}`);
        }
        const map = this.getHistoryRecord(true);
        map[clean] = content;
        this.bridge.saveChatDebounced();
    }

    /** Internal delete entry point reserved for compaction/reset. */
    async deleteInternal(relPath: string): Promise<boolean> {
        const clean = relPath.replace(/^\/+/, '');
        const map = this.getHistoryRecord(false);
        if (!map || !Object.hasOwn(map, clean)) {
            return false;
        }
        delete map[clean];
        this.bridge.saveChatDebounced();
        return true;
    }

    async stat(relPath: string): Promise<VfsEntryStat | null> {
        if (!relPath) {
            return {
                path: `/${HISTORY_MOUNT}`,
                name: HISTORY_MOUNT,
                kind: 'directory',
                size: 0,
                writable: false,
                mount: HISTORY_MOUNT,
            };
        }

        const map = this.getHistoryRecord(false) ?? {};
        if (Object.hasOwn(map, relPath)) {
            return {
                path: `/${HISTORY_MOUNT}/${relPath}`,
                name: basenameOf(`/${relPath}`),
                kind: 'file',
                size: utf8ByteLength(map[relPath]),
                writable: false,
                mount: HISTORY_MOUNT,
                source: 'compaction',
            };
        }

        if (hasDirectoryPrefix(Object.keys(map), relPath)) {
            return {
                path: `/${HISTORY_MOUNT}/${relPath}`,
                name: basenameOf(`/${relPath}`),
                kind: 'directory',
                size: 0,
                writable: false,
                mount: HISTORY_MOUNT,
            };
        }

        return null;
    }

    async listDir(relPath: string): Promise<VfsEntryStat[]> {
        const map = this.getHistoryRecord(false) ?? {};
        const entries = Object.entries(map).map(
            ([k, content]): [string, { content: string; source: string }] => [
                k,
                { content, source: 'compaction' },
            ],
        );
        return listDirFromFlatMap(entries, relPath, `/${HISTORY_MOUNT}`, HISTORY_MOUNT, false);
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        const map = this.getHistoryRecord(false);
        if (!map || !Object.hasOwn(map, relPath)) {
            throw new VfsNotFoundError(`/${HISTORY_MOUNT}/${relPath}`);
        }
        return sliceLines(map[relPath], opts.startLine, opts.endLine);
    }

    async writeFile(relPath: string): Promise<void> {
        throw new VfsReadOnlyError(
            `/${HISTORY_MOUNT}/${relPath}`,
            `/${HISTORY_MOUNT} is read-only for agents; only internal watermark compaction may write archived history.`,
        );
    }

    async editFile(relPath: string): Promise<ToolEditResult> {
        throw new VfsReadOnlyError(
            `/${HISTORY_MOUNT}/${relPath}`,
            `/${HISTORY_MOUNT} is read-only for agents.`,
        );
    }

    async deleteFile(relPath: string): Promise<boolean> {
        throw new VfsReadOnlyError(
            `/${HISTORY_MOUNT}/${relPath}`,
            `/${HISTORY_MOUNT} is read-only for agents.`,
        );
    }

    async listFiles(): Promise<VfsEntryStat[]> {
        const map = this.getHistoryRecord(false) ?? {};
        const stats: VfsEntryStat[] = [];
        for (const [relPath, content] of Object.entries(map)) {
            const fullPath = `/${HISTORY_MOUNT}/${relPath}`;
            stats.push({
                path: fullPath,
                name: basenameOf(fullPath),
                kind: 'file',
                size: utf8ByteLength(content),
                writable: false,
                mount: HISTORY_MOUNT,
                source: 'compaction',
            });
        }
        return sortStats(stats);
    }

    async collectSearchDocs(): Promise<VfsSearchDocument[]> {
        const map = this.getHistoryRecord(false) ?? {};
        const docs: VfsSearchDocument[] = [];
        for (const [relPath, content] of Object.entries(map)) {
            const fullPath = `/${HISTORY_MOUNT}/${relPath}`;
            docs.push({
                path: fullPath,
                title: basenameOf(fullPath),
                content,
            });
        }
        return docs;
    }

    private getHistoryRecord(create: true): Record<string, string>;
    private getHistoryRecord(create: false): Record<string, string> | null;
    private getHistoryRecord(create: boolean): Record<string, string> | null {
        const metadata = this.bridge.getMetadata();
        const raw = metadata[AGENTIC_HISTORY_KEY];
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            return raw as Record<string, string>;
        }
        if (!create) {
            return null;
        }
        const created: Record<string, string> = {};
        metadata[AGENTIC_HISTORY_KEY] = created;
        return created;
    }
}

/**
 * `/output.md` — non-layered per-`(messageId, swipeId)` output mount backed directly
 * by `HostBridge.readChatMessage` / `writeChatMessage`, with a `preCreateBuffers`
 * map for companion-mode `before_turn` writes before the host creates the AI bubble.
 */
export class OutputMount implements VfsMount {
    public readonly mountName = 'output';
    public readonly writable = true;
    private readonly preCreateBuffers = new Map<BranchKey, string>();

    constructor(private readonly bridge: HostBridge) {}

    async stat(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat | null> {
        if (relPath !== '' && relPath !== OUTPUT_FILE_NAME) {
            return null;
        }
        const target = this.resolveTarget(opts);
        if (!target) {
            return null;
        }
        const hostContent = this.bridge.readChatMessage(target);
        const current = hostContent ?? this.preCreateBuffers.get(toBranchKey(target)) ?? '';
        return {
            path: OUTPUT_FILE_PATH,
            name: OUTPUT_FILE_NAME,
            kind: 'file',
            size: utf8ByteLength(current),
            writable: true,
            mount: this.mountName,
        };
    }

    async listDir(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        if (relPath !== '') {
            return [];
        }
        const entry = await this.stat(OUTPUT_FILE_NAME, opts);
        return entry ? [entry] : [];
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        if (relPath !== '' && relPath !== OUTPUT_FILE_NAME) {
            throw new VfsNotFoundError(`/${relPath}`);
        }
        const target = this.resolveTarget(opts);
        if (!target) {
            return sliceLines('', opts.startLine, opts.endLine);
        }

        const branchKey = toBranchKey(target);
        const raw = this.bridge.readChatMessage(target);
        if (raw !== null) {
            this.preCreateBuffers.delete(branchKey);
            return sliceLines(raw, opts.startLine, opts.endLine);
        }

        const buffered = this.preCreateBuffers.get(branchKey) ?? '';
        return sliceLines(buffered, opts.startLine, opts.endLine);
    }

    async writeFile(relPath: string, content: string, opts: VfsWriteOptions = {}): Promise<void> {
        if (relPath !== '' && relPath !== OUTPUT_FILE_NAME) {
            throw new VfsNotFoundError(`/${relPath}`);
        }
        const target = this.resolveTarget(opts);
        if (!target) {
            throw new VfsError(
                'No target message available for /output.md',
                'EINVAL',
                OUTPUT_FILE_PATH,
            );
        }

        const branchKey = toBranchKey(target);
        if (this.bridge.readChatMessage(target) !== null) {
            this.preCreateBuffers.delete(branchKey);
            await this.bridge.writeChatMessage(target, content, {
                emitEvent: true,
                emitRenderEvent: opts.emitRenderEvent ?? true,
            });
        } else {
            this.preCreateBuffers.set(branchKey, content);
        }
    }

    async appendFile(relPath: string, content: string, opts: VfsWriteOptions = {}): Promise<void> {
        if (relPath !== '' && relPath !== OUTPUT_FILE_NAME) {
            throw new VfsNotFoundError(`/${relPath}`);
        }
        const current = await this.readFile(relPath, {
            target: opts.target,
            staged: opts.staged,
            scope: opts.scope,
        });
        await this.writeFile(relPath, `${current}${content}`, opts);
    }

    async editFile(
        relPath: string,
        oldText: string,
        newText: string,
        opts: VfsEditOptions = {},
    ): Promise<ToolEditResult> {
        if (relPath !== '' && relPath !== OUTPUT_FILE_NAME) {
            return { ok: false, code: 'ENOENT', path: `/${relPath}`, message: `File not found: /${relPath}` };
        }
        const current = await this.readFile(relPath, {
            target: opts.target,
            staged: opts.staged,
            scope: opts.scope,
        });
        const ops = resolveEditOperations(oldText, newText, opts);
        const applied = applyTextEdits({ path: OUTPUT_FILE_PATH, content: current, edits: ops });
        if (!applied.ok || applied.updatedContent === undefined) {
            return applied;
        }
        if (applied.updatedContent !== current) {
            await this.writeFile(relPath, applied.updatedContent, opts);
        }
        return {
            ok: true,
            path: OUTPUT_FILE_PATH,
            message: `Edited ${OUTPUT_FILE_PATH}`,
            replacements: applied.replacements,
            changedRanges: applied.changedRanges,
            totalLines: applied.totalLines,
            bytes: applied.bytes,
        };
    }

    async deleteFile(relPath: string, opts: VfsWriteOptions = {}): Promise<boolean> {
        if (relPath !== '' && relPath !== OUTPUT_FILE_NAME) {
            return false;
        }
        const target = this.resolveTarget(opts);
        if (!target) {
            return false;
        }
        this.preCreateBuffers.delete(toBranchKey(target));
        if (this.bridge.readChatMessage(target) !== null) {
            await this.bridge.writeChatMessage(target, '', {
                emitEvent: true,
                emitRenderEvent: opts.emitRenderEvent ?? true,
            });
        }
        return true;
    }

    async listFiles(opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const entry = await this.stat(OUTPUT_FILE_NAME, opts);
        return entry ? [entry] : [];
    }

    async collectSearchDocs(opts?: VfsTargetOptions): Promise<VfsSearchDocument[]> {
        const target = this.resolveTarget(opts);
        if (!target) {
            return [];
        }
        const hostContent = this.bridge.readChatMessage(target);
        const current = hostContent ?? this.preCreateBuffers.get(toBranchKey(target)) ?? '';
        if (!current) {
            return [];
        }
        return [
            {
                path: OUTPUT_FILE_PATH,
                title: OUTPUT_FILE_NAME,
                content: current,
            },
        ];
    }

    /** Retrieve and clear any buffered `before_turn` output for `target`. */
    flushPreCreateBuffer(target: MessageTarget): string | undefined {
        const key = toBranchKey(target);
        const buffered = this.preCreateBuffers.get(key);
        if (buffered !== undefined) {
            this.preCreateBuffers.delete(key);
        }
        return buffered;
    }

    /** Inspect any buffered `before_turn` output for `target` without clearing it. */
    peekPreCreateBuffer(target: MessageTarget): string | undefined {
        return this.preCreateBuffers.get(toBranchKey(target));
    }

    /** Discard all pre-create buffers belonging to messages `>= messageId`. */
    clearPreCreateBuffersFrom(messageId: number): void {
        if (!Number.isInteger(messageId) || messageId < 0) {
            return;
        }
        for (const key of Array.from(this.preCreateBuffers.keys())) {
            const parsed = parseBranchKey(key);
            if (parsed && parsed.messageId >= messageId) {
                this.preCreateBuffers.delete(key);
            }
        }
    }

    private resolveTarget(opts?: VfsTargetOptions): MessageTarget | null {
        if (
            opts?.target
            && Number.isInteger(opts.target.messageId)
            && opts.target.messageId >= 0
            && Number.isInteger(opts.target.swipeId)
            && opts.target.swipeId >= 0
        ) {
            return {
                messageId: opts.target.messageId,
                swipeId: opts.target.swipeId,
            };
        }

        const chat = this.bridge.getChat();
        if (!Array.isArray(chat) || chat.length === 0) {
            return null;
        }
        const messageId = chat.length - 1;
        const swipeId = chat[messageId]?.swipeId ?? 0;
        if (!Number.isInteger(swipeId) || swipeId < 0) {
            return null;
        }
        return { messageId, swipeId };
    }
}

const REASONING_BLOCK_RE = /<(?:think|thinking|thought)\b[^>]*>[\s\S]*?<\/(?:think|thinking|thought)>/gi;

function stripReasoningBlocks(text: string): string {
    if (!text) {
        return '';
    }
    return text.replace(REASONING_BLOCK_RE, '').trim();
}

function readSnapshotText(
    bridge: HostBridge,
    msg: ChatMessageSnapshot,
    index: number,
    target?: MessageTarget,
): string {
    const swipeId =
        target && target.messageId === index && Number.isInteger(target.swipeId) && target.swipeId >= 0
            ? target.swipeId
            : (msg.swipeId ?? 0);
    const viaBridge = bridge.readChatMessage({ messageId: index, swipeId });
    if (viaBridge !== null) {
        return viaBridge;
    }
    if (Array.isArray(msg.swipes) && swipeId >= 0 && swipeId < msg.swipes.length) {
        return typeof msg.swipes[swipeId] === 'string' ? msg.swipes[swipeId] : '';
    }
    return typeof msg.mes === 'string' ? msg.mes : '';
}

function resolveProjectionMaxIndex(
    chat: readonly ChatMessageSnapshot[],
    target?: MessageTarget,
): number {
    if (chat.length === 0) {
        return -1;
    }
    if (target && Number.isInteger(target.messageId) && target.messageId >= 0) {
        return Math.min(chat.length - 1, target.messageId);
    }
    return chat.length - 1;
}

/**
 * Read-only virtual projections under `/state/`:
 * - `/state/last_user.md`: latest user message plain text up to the active target.
 * - `/state/last_assistant.md`: latest completed assistant message plain text before/at target
 *   (excluding reasoning blocks and empty/stub messages).
 */
export class StateProjectionMount implements VfsMount {
    public readonly mountName = STATE_MOUNT;
    public readonly writable = false;

    constructor(private readonly bridge: HostBridge) {}

    async stat(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat | null> {
        if (!relPath) {
            return {
                path: `/${STATE_MOUNT}`,
                name: STATE_MOUNT,
                kind: 'directory',
                size: 0,
                writable: false,
                mount: STATE_MOUNT,
            };
        }
        if (relPath !== LAST_USER_FILE_NAME && relPath !== LAST_ASSISTANT_FILE_NAME) {
            return null;
        }
        const content = this.resolveProjectionContent(relPath, opts);
        return {
            path: `/${STATE_MOUNT}/${relPath}`,
            name: relPath,
            kind: 'file',
            size: utf8ByteLength(content),
            writable: false,
            mount: STATE_MOUNT,
            source: 'host-chat',
        };
    }

    async listDir(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        if (relPath) {
            return [];
        }
        const entries = await Promise.all(
            STATE_PROJECTION_FILE_NAMES.map((name) => this.stat(name, opts)),
        );
        return sortStats(entries.filter((entry): entry is VfsEntryStat => entry !== null));
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        if (relPath !== LAST_USER_FILE_NAME && relPath !== LAST_ASSISTANT_FILE_NAME) {
            throw new VfsNotFoundError(`/${STATE_MOUNT}/${relPath}`);
        }
        const content = this.resolveProjectionContent(relPath, opts);
        return sliceLines(content, opts.startLine, opts.endLine);
    }

    async writeFile(relPath: string): Promise<void> {
        throw new VfsReadOnlyError(
            `/${STATE_MOUNT}/${relPath}`,
            `/${STATE_MOUNT}/${relPath} is a read-only virtual projection of host chat messages.`,
        );
    }

    async editFile(relPath: string): Promise<ToolEditResult> {
        throw new VfsReadOnlyError(
            `/${STATE_MOUNT}/${relPath}`,
            `/${STATE_MOUNT}/${relPath} is a read-only virtual projection of host chat messages.`,
        );
    }

    async deleteFile(relPath: string): Promise<boolean> {
        throw new VfsReadOnlyError(
            `/${STATE_MOUNT}/${relPath}`,
            `/${STATE_MOUNT}/${relPath} is a read-only virtual projection of host chat messages.`,
        );
    }

    async listFiles(opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        return await this.listDir('', opts);
    }

    async collectSearchDocs(opts?: VfsTargetOptions): Promise<VfsSearchDocument[]> {
        const docs: VfsSearchDocument[] = [];
        for (const name of STATE_PROJECTION_FILE_NAMES) {
            const content = this.resolveProjectionContent(name, opts);
            if (!content) {
                continue;
            }
            docs.push({
                path: `/${STATE_MOUNT}/${name}`,
                title: name,
                content,
            });
        }
        return docs;
    }

    private resolveProjectionContent(
        relPath: typeof LAST_USER_FILE_NAME | typeof LAST_ASSISTANT_FILE_NAME,
        opts?: VfsTargetOptions,
    ): string {
        const chat = this.bridge.getChat();
        if (!Array.isArray(chat) || chat.length === 0) {
            return '';
        }
        const maxIdx = resolveProjectionMaxIndex(chat, opts?.target);
        if (maxIdx < 0) {
            return '';
        }

        if (relPath === LAST_USER_FILE_NAME) {
            for (let i = maxIdx; i >= 0; i -= 1) {
                const msg = chat[i];
                if (!msg || msg.isSystem || !msg.isUser) {
                    continue;
                }
                const text = readSnapshotText(this.bridge, msg, i, opts?.target);
                return text;
            }
            return '';
        }

        for (let i = maxIdx; i >= 0; i -= 1) {
            const msg = chat[i];
            if (!msg || msg.isSystem || msg.isUser) {
                continue;
            }
            const raw = readSnapshotText(this.bridge, msg, i, opts?.target);
            const cleaned = stripReasoningBlocks(raw);
            if (cleaned.length > 0) {
                return cleaned;
            }
        }
        return '';
    }
}

const AUTHORS_NOTE_FENCE = '---';

/** Format a `ChatAuthorsNote` with editable YAML frontmatter (`interval`, `depth`, `position`, `role`). */
export function withAuthorsNoteFrontmatter(note: ChatAuthorsNote): string {
    const meta = yaml.stringify({
        interval: note.interval,
        depth: note.depth,
        position: note.position,
        role: note.role,
    });
    return `${AUTHORS_NOTE_FENCE}\n${meta}${AUTHORS_NOTE_FENCE}\n\n${note.prompt}`;
}

/**
 * Parse written content for `/chat/authors_note.md`.
 * Supports either YAML frontmatter + body (updating metadata fields while preserving omitted ones)
 * or plain text (updating `prompt` only while preserving existing `interval`, `depth`, `position`, `role`).
 */
export function parseAuthorsNoteWriteContent(
    content: string,
    current: ChatAuthorsNote,
): ChatAuthorsNote {
    const normalized = content.replace(/\r\n/g, '\n');
    if (!normalized.startsWith(`${AUTHORS_NOTE_FENCE}\n`)) {
        return {
            ...current,
            prompt: content,
        };
    }

    const end = normalized.indexOf(`\n${AUTHORS_NOTE_FENCE}`, AUTHORS_NOTE_FENCE.length);
    if (end < 0) {
        return {
            ...current,
            prompt: content,
        };
    }

    const afterClose = normalized.slice(end + AUTHORS_NOTE_FENCE.length + 1);
    if (afterClose.length > 0 && !afterClose.startsWith('\n')) {
        return {
            ...current,
            prompt: content,
        };
    }

    const header = normalized.slice(AUTHORS_NOTE_FENCE.length + 1, end + 1);
    const body = afterClose.replace(/^\n\n?/, '');

    let parsed: Record<string, unknown> = {};
    try {
        const result = yaml.parse(header) as unknown;
        if (result && typeof result === 'object' && !Array.isArray(result)) {
            parsed = result as Record<string, unknown>;
        }
    } catch (error) {
        throw new VfsError(
            `Invalid Author's Note frontmatter: ${(error as Error).message}`,
            'EINVAL',
            `/${CHAT_MOUNT}/${AUTHORS_NOTE_FILE_NAME}`,
        );
    }

    const parseOptionalInt = (field: string, fallback: number, min?: number): number => {
        if (parsed[field] === undefined || parsed[field] === null) {
            return fallback;
        }
        const num = Number(parsed[field]);
        if (!Number.isFinite(num)) {
            throw new VfsError(
                `Invalid Author's Note frontmatter "${field}": expected integer`,
                'EINVAL',
                `/${CHAT_MOUNT}/${AUTHORS_NOTE_FILE_NAME}`,
            );
        }
        const truncated = Math.trunc(num);
        return min !== undefined ? Math.max(min, truncated) : truncated;
    };

    return {
        prompt: body,
        interval: parseOptionalInt('interval', current.interval, 0),
        depth: parseOptionalInt('depth', current.depth, 0),
        position: parseOptionalInt('position', current.position),
        role: parseOptionalInt('role', current.role),
    };
}

type ChatCharacterOverrideField = keyof ChatCharacterOverrides;

const CHAT_CHAR_OVERRIDE_FILES: ReadonlyArray<{
    fileName: string;
    relPath: string;
    field: ChatCharacterOverrideField;
}> = [
    {
        fileName: 'example_dialogue.md',
        relPath: `${CHAT_CHARACTER_DIR}/example_dialogue.md`,
        field: 'mes_example',
    },
    {
        fileName: 'scenario.md',
        relPath: `${CHAT_CHARACTER_DIR}/scenario.md`,
        field: 'scenario',
    },
    {
        fileName: 'system_prompt.md',
        relPath: `${CHAT_CHARACTER_DIR}/system_prompt.md`,
        field: 'system_prompt',
    },
];

const CHAT_CHAR_OVERRIDE_BY_REL = new Map<string, ChatCharacterOverrideField>(
    CHAT_CHAR_OVERRIDE_FILES.map((item) => [item.relPath, item.field]),
);

/**
 * `/chat/*` mount for chat-scoped `chat_metadata` state:
 * - `/chat/variables.json` (`rw`: chat-scope variables)
 * - `/chat/authors_note.md` (`rw`: chat-level Author's Note; frontmatter exposed when editable/raw)
 * - `/chat/character/{system_prompt,scenario,example_dialogue}.md` (`rw`: chat character overrides)
 */
export class ChatMount implements VfsMount {
    public readonly mountName = CHAT_MOUNT;
    public readonly writable = true;

    constructor(
        private readonly bridge: HostBridge,
        private readonly variablesMount: VariablesMount,
        private readonly templateEvaluator?: VfsTemplateEvaluator,
    ) {}

    async stat(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat | null> {
        const clean = relPath.replace(/^\/+|\/+$/g, '');
        if (!clean) {
            return {
                path: `/${CHAT_MOUNT}`,
                name: CHAT_MOUNT,
                kind: 'directory',
                size: 0,
                writable: true,
                mount: CHAT_MOUNT,
            };
        }

        if (clean === VARIABLES_FILE_NAME) {
            return await this.variablesMount.statForScope(
                'chat',
                `/${CHAT_MOUNT}/${VARIABLES_FILE_NAME}`,
                opts,
                CHAT_MOUNT,
            );
        }

        if (clean === AUTHORS_NOTE_FILE_NAME) {
            const fullPath = `/${CHAT_MOUNT}/${AUTHORS_NOTE_FILE_NAME}`;
            const note = readAuthorsNoteFromBridge(this.bridge);
            const editable = isPathEditable(fullPath, opts);
            const content = editable ? withAuthorsNoteFrontmatter(note) : note.prompt;
            return {
                path: fullPath,
                name: AUTHORS_NOTE_FILE_NAME,
                kind: 'file',
                size: utf8ByteLength(content),
                writable: true,
                mount: CHAT_MOUNT,
                source: 'chat-authors-note',
            };
        }

        if (clean === CHAT_CHARACTER_DIR) {
            return {
                path: `/${CHAT_MOUNT}/${CHAT_CHARACTER_DIR}`,
                name: CHAT_CHARACTER_DIR,
                kind: 'directory',
                size: 0,
                writable: true,
                mount: CHAT_MOUNT,
            };
        }

        const overrideField = CHAT_CHAR_OVERRIDE_BY_REL.get(clean);
        if (overrideField) {
            const overrides = readChatCharacterOverridesFromBridge(this.bridge);
            const value = overrides[overrideField] ?? '';
            const fullPath = `/${CHAT_MOUNT}/${clean}`;
            return {
                path: fullPath,
                name: basenameOf(fullPath),
                kind: 'file',
                size: utf8ByteLength(value),
                writable: true,
                mount: CHAT_MOUNT,
                source: 'chat-character-override',
                overridden: value.length > 0,
            };
        }

        return null;
    }

    async listDir(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const clean = relPath.replace(/^\/+|\/+$/g, '');
        if (!clean) {
            const [varsStat, noteStat, charDirStat] = await Promise.all([
                this.stat(VARIABLES_FILE_NAME, opts),
                this.stat(AUTHORS_NOTE_FILE_NAME, opts),
                this.stat(CHAT_CHARACTER_DIR, opts),
            ]);
            return sortStats(
                [varsStat, noteStat, charDirStat].filter(
                    (entry): entry is VfsEntryStat => entry !== null,
                ),
            );
        }

        if (clean === CHAT_CHARACTER_DIR) {
            const stats = await Promise.all(
                CHAT_CHAR_OVERRIDE_FILES.map((item) => this.stat(item.relPath, opts)),
            );
            return sortStats(stats.filter((entry): entry is VfsEntryStat => entry !== null));
        }

        return [];
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        const clean = relPath.replace(/^\/+|\/+$/g, '');
        const fullPath = `/${CHAT_MOUNT}/${clean}`;

        if (clean === VARIABLES_FILE_NAME) {
            return await this.variablesMount.readFileForScope('chat', opts);
        }

        if (clean === AUTHORS_NOTE_FILE_NAME) {
            const note = readAuthorsNoteFromBridge(this.bridge);
            const editable = isPathEditable(fullPath, opts);
            if (editable || opts.raw) {
                return sliceLines(withAuthorsNoteFrontmatter(note), opts.startLine, opts.endLine);
            }
            let prompt = note.prompt;
            if (prompt && this.templateEvaluator) {
                prompt = await this.templateEvaluator(prompt, {
                    ...opts,
                    editable: false,
                    path: fullPath,
                    mount: CHAT_MOUNT,
                });
            }
            return sliceLines(prompt, opts.startLine, opts.endLine);
        }

        const overrideField = CHAT_CHAR_OVERRIDE_BY_REL.get(clean);
        if (overrideField) {
            const overrides = readChatCharacterOverridesFromBridge(this.bridge);
            let value = overrides[overrideField] ?? '';
            const editable = isPathEditable(fullPath, opts);
            if (value && !editable && !opts.raw && this.templateEvaluator) {
                value = await this.templateEvaluator(value, {
                    ...opts,
                    editable: false,
                    path: fullPath,
                    mount: CHAT_MOUNT,
                });
            }
            return sliceLines(value, opts.startLine, opts.endLine);
        }

        if (clean === CHAT_CHARACTER_DIR) {
            throw new VfsError(`Path is a directory: ${fullPath}`, 'EISDIR', fullPath);
        }
        throw new VfsNotFoundError(fullPath);
    }

    async writeFile(relPath: string, content: string, opts: VfsWriteOptions = {}): Promise<void> {
        const clean = relPath.replace(/^\/+|\/+$/g, '');
        const fullPath = `/${CHAT_MOUNT}/${clean}`;

        if (clean === VARIABLES_FILE_NAME) {
            await this.variablesMount.writeFileForScope('chat', fullPath, content, opts);
            return;
        }

        if (clean === AUTHORS_NOTE_FILE_NAME) {
            const current = readAuthorsNoteFromBridge(this.bridge);
            const next = parseAuthorsNoteWriteContent(content, current);
            await writeAuthorsNoteToBridge(this.bridge, next);
            return;
        }

        const overrideField = CHAT_CHAR_OVERRIDE_BY_REL.get(clean);
        if (overrideField) {
            const normalized = content.trim().length === 0 ? '' : content;
            await writeChatCharacterOverridesToBridge(this.bridge, {
                [overrideField]: normalized,
            });
            return;
        }

        if (clean === CHAT_CHARACTER_DIR || !clean) {
            throw new VfsError(`Cannot write to directory: ${fullPath}`, 'EISDIR', fullPath);
        }

        throw new VfsReadOnlyError(
            fullPath,
            `Unsupported /${CHAT_MOUNT} path "${fullPath}". Valid paths: /chat/variables.json, /chat/authors_note.md, /chat/character/{system_prompt,scenario,example_dialogue}.md.`,
        );
    }

    async editFile(
        relPath: string,
        oldText: string,
        newText: string,
        opts: VfsEditOptions = {},
    ): Promise<ToolEditResult> {
        const clean = relPath.replace(/^\/+|\/+$/g, '');
        const fullPath = `/${CHAT_MOUNT}/${clean}`;

        if (clean === VARIABLES_FILE_NAME) {
            return await this.variablesMount.editFileForScope('chat', fullPath, oldText, newText, opts);
        }

        if (clean === AUTHORS_NOTE_FILE_NAME) {
            const current = readAuthorsNoteFromBridge(this.bridge);
            const serialized = withAuthorsNoteFrontmatter(current);
            const ops = resolveEditOperations(oldText, newText, opts);
            const applied = applyTextEdits({ path: fullPath, content: serialized, edits: ops });
            if (!applied.ok || applied.updatedContent === undefined) {
                return applied;
            }
            const next = parseAuthorsNoteWriteContent(applied.updatedContent, current);
            await writeAuthorsNoteToBridge(this.bridge, next);
            const finalSerialized = withAuthorsNoteFrontmatter(next);
            return {
                ok: true,
                path: fullPath,
                message: `Updated ${fullPath}`,
                replacements: applied.replacements,
                changedRanges: applied.changedRanges,
                totalLines: countLines(finalSerialized),
                bytes: utf8ByteLength(finalSerialized),
            };
        }

        const overrideField = CHAT_CHAR_OVERRIDE_BY_REL.get(clean);
        if (overrideField) {
            const overrides = readChatCharacterOverridesFromBridge(this.bridge);
            const current = overrides[overrideField] ?? '';
            const ops = resolveEditOperations(oldText, newText, opts);
            const applied = applyTextEdits({ path: fullPath, content: current, edits: ops });
            if (!applied.ok || applied.updatedContent === undefined) {
                return applied;
            }
            const normalized = applied.updatedContent.trim().length === 0 ? '' : applied.updatedContent;
            await writeChatCharacterOverridesToBridge(this.bridge, {
                [overrideField]: normalized,
            });
            return {
                ok: true,
                path: fullPath,
                message: `Updated ${fullPath}`,
                replacements: applied.replacements,
                changedRanges: applied.changedRanges,
                totalLines: countLines(normalized),
                bytes: utf8ByteLength(normalized),
            };
        }

        return {
            ok: false,
            code: 'ENOENT',
            path: fullPath,
            message: `File not found: ${fullPath}`,
        };
    }

    async deleteFile(relPath: string, opts: VfsWriteOptions = {}): Promise<boolean> {
        const clean = relPath.replace(/^\/+|\/+$/g, '');
        if (clean === VARIABLES_FILE_NAME) {
            return await this.variablesMount.deleteFileForScope('chat', opts);
        }
        if (clean === AUTHORS_NOTE_FILE_NAME) {
            await writeAuthorsNoteToBridge(this.bridge, { prompt: '' });
            return true;
        }
        const overrideField = CHAT_CHAR_OVERRIDE_BY_REL.get(clean);
        if (overrideField) {
            await writeChatCharacterOverridesToBridge(this.bridge, {
                [overrideField]: '',
            });
            return true;
        }
        return false;
    }

    async listFiles(opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const paths = [
            VARIABLES_FILE_NAME,
            AUTHORS_NOTE_FILE_NAME,
            ...CHAT_CHAR_OVERRIDE_FILES.map((item) => item.relPath),
        ];
        const stats = await Promise.all(paths.map((p) => this.stat(p, opts)));
        return sortStats(stats.filter((entry): entry is VfsEntryStat => entry !== null));
    }

    async collectSearchDocs(opts?: VfsTargetOptions): Promise<VfsSearchDocument[]> {
        const docs: VfsSearchDocument[] = [];
        docs.push(
            await this.variablesMount.searchDocForScope(
                'chat',
                `/${CHAT_MOUNT}/${VARIABLES_FILE_NAME}`,
                opts,
            ),
        );

        const notePath = `/${CHAT_MOUNT}/${AUTHORS_NOTE_FILE_NAME}`;
        const note = readAuthorsNoteFromBridge(this.bridge);
        const noteEditable = isPathEditable(notePath, opts);
        if (note.prompt || noteEditable) {
            if (noteEditable) {
                const frontmatter = withAuthorsNoteFrontmatter({ ...note, prompt: '' });
                docs.push({
                    path: notePath,
                    title: AUTHORS_NOTE_FILE_NAME,
                    content: note.prompt,
                    frontmatter,
                    contentLineOffset: frontmatter.split('\n').length - 1,
                });
            } else if (note.prompt) {
                docs.push({
                    path: notePath,
                    title: AUTHORS_NOTE_FILE_NAME,
                    content: note.prompt,
                    contentLineOffset: 0,
                });
            }
        }

        const overrides = readChatCharacterOverridesFromBridge(this.bridge);
        for (const item of CHAT_CHAR_OVERRIDE_FILES) {
            const value = overrides[item.field];
            if (value) {
                docs.push({
                    path: `/${CHAT_MOUNT}/${item.relPath}`,
                    title: item.fileName,
                    content: value,
                });
            }
        }

        return docs;
    }
}
