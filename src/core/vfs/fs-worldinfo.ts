import yaml from 'yaml';
import type { HostBridge, ToolEditResult } from '@/core/bridge';
import { classifyEntry } from '@/core/lore/classifier';
import {
    DecoratorParser,
    KNOWN_DECORATORS,
    composeWithDecoratorHeader,
    isEjsEntryEnabled,
    isEjsForceDisabledEntry,
    isEjsSpecialEntry,
    isReservedFileMountPath,
    parseFileDecorator,
    splitLeadingDecoratorHeader,
} from '@/core/lore/decorators';
import { ChatDataStore, DATA_NAMESPACES, worldInfoKey } from '@/core/store';
import type {
    ClassifiedLoreEntry,
    LoreFilePermission,
    LoreFileWriteMode,
    LoreReadHook,
    RawLoreEntry,
    VfsEntryStat,
    WorldInfoEntryUpsert,
} from '@/core/types';
import {
    VfsError,
    type VfsEditOptions,
    type VfsMount,
    VfsNotFoundError,
    VfsPermissionError,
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

export const LOREBOOK_MOUNT = 'lorebooks';
export const SKILLS_MOUNT = 'skills';
export const LORE_FILE_MOUNT = 'lore-file';

const FRONTMATTER_FENCE = '---';
const UNSAFE_SEGMENT = /[%#?\\]/g;

const NON_LORE_MOUNT_DECORATORS = new Set([
    '@@skill',
    '@@tool',
    '@@script',
    '@@agent',
    '@@trigger',
    '@@system',
    '@@json_schema',
    '@@zod_schema',
    '@@variables_json',
    '@@variables_json_before',
    '@@variables_yaml',
    '@@variables_yaml_before',
    '@@variables_jsonpatch',
    '@@variables_jsonpatch_before',
    '@@append_output',
    '@@append_output_before',
    '@@append_output_ejs',
    '@@append_output_ejs_before',
    '@@replace_output',
    '@@replace_output_before',
    '@@replace_output_ejs',
    '@@replace_output_ejs_before',
    '@@evaluate_ejs',
    '@@evaluate_ejs_before',
    '@@replace_ejs',
    '@@replace_ejs_before',
]);

const KNOWN_LORE_DECORATORS = new Set<string>([
    ...KNOWN_DECORATORS,
    ...NON_LORE_MOUNT_DECORATORS,
    '@@replace',
    '@@replace_before',
    '@@replace_diff',
    '@@replace_diff_before',
    '@@replace_search',
    '@@replace_search_before',
    '@@batch_order',
    '@@preset',
    '@@json_schema',
    '@@zod_schema',
    '@@group',
]);

/** Percent-encode segment characters (`%`, `#`, `?`, `\`) that confuse path parsing. */
export function encodeSegment(name: string): string {
    return name.replace(
        UNSAFE_SEGMENT,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    );
}

/** Decode percent-encoded segment characters. */
export function decodeSegment(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
}

/** Cosmetic file name part; `-<uid>.md` is the authoritative entry ID. */
export function slugify(comment: string): string {
    const slug = (comment ?? '')
        .trim()
        .replace(/[\s/\\]+/g, '-')
        .replace(/[^\p{L}\p{N}_.-]+/gu, '')
        .replace(/^[.-]+/, '')
        .replace(/-{2,}/g, '-')
        .slice(0, 60)
        .replace(/-+$/, '');

    return slug || 'entry';
}

export function entryFileName(entry: Pick<RawLoreEntry, 'comment' | 'uid'>): string {
    return `${slugify(entry.comment)}-${entry.uid}.md`;
}

/** Escape leading `@@` lines so model-written overrides cannot escalate to decorators. */
export function escapeAt(content: string): string {
    return mapLeadingRun(content, /^@@/, (line) => `@${line}`);
}

/** Undo {@link escapeAt} when reading back model-written overrides. */
export function unescapeAt(content: string): string {
    return mapLeadingRun(content, /^@@@/, (line) => line.slice(1));
}

function mapLeadingRun(content: string, test: RegExp, fn: (line: string) => string): string {
    if (!content || !test.test(content)) {
        return content;
    }
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; ++i) {
        if (!test.test(lines[i])) {
            break;
        }
        lines[i] = fn(lines[i]);
    }
    return lines.join('\n');
}

/** Strip leading `@@` decorator lines from raw lorebook content. */
export function stripLeadingDecorators(
    rawContent: string,
    preparsedDecorators?: string[],
): { decorators: string[]; cleanContent: string } {
    if (preparsedDecorators && preparsedDecorators.length > 0 && !rawContent.startsWith('@@')) {
        return { decorators: [...preparsedDecorators], cleanContent: rawContent };
    }

    if (!rawContent.startsWith('@@')) {
        return { decorators: preparsedDecorators ? [...preparsedDecorators] : [], cleanContent: rawContent };
    }

    const decorators: string[] = [];
    let lineStart = 0;
    let fallbacked = false;

    while (lineStart < rawContent.length) {
        if (!rawContent.startsWith('@@', lineStart)) {
            break;
        }

        let lineEnd = rawContent.indexOf('\n', lineStart);
        if (lineEnd === -1) {
            lineEnd = rawContent.length;
        }

        let line = rawContent.substring(lineStart, lineEnd);
        if (line.endsWith('\r')) {
            line = line.slice(0, -1);
        }

        const isEscaped = line.startsWith('@@@');
        if (isEscaped && !fallbacked) {
            break;
        }

        const candidate = isEscaped ? line.substring(1) : line;
        const spaceIdx = candidate.indexOf(' ');
        const base = spaceIdx !== -1 ? candidate.substring(0, spaceIdx) : candidate;

        if (KNOWN_LORE_DECORATORS.has(base)) {
            decorators.push(candidate);
            fallbacked = false;
        } else {
            fallbacked = true;
        }

        if (lineEnd === rawContent.length) {
            lineStart = rawContent.length;
            break;
        }
        lineStart = lineEnd + 1;
    }

    return {
        decorators: preparsedDecorators?.length ? [...preparsedDecorators] : decorators,
        cleanContent: rawContent.slice(lineStart),
    };
}

function getEntryDecorators(entry: RawLoreEntry): string[] {
    return stripLeadingDecorators(entry.content ?? '', entry.decorators).decorators;
}

function getDecoratorBase(decoratorLine: string): string {
    const trimmed = decoratorLine.trim();
    const spaceIdx = trimmed.indexOf(' ');
    return spaceIdx !== -1 ? trimmed.slice(0, spaceIdx) : trimmed;
}

export function isInitVarEntry(
    entry: RawLoreEntry,
    options?: { invertEnabled?: boolean },
): boolean {
    const parsed = DecoratorParser.parseEntry(entry);
    const hasInitialVarDecorator = parsed.decorators.some((d) => d.name === '@@initial_variables');
    const hasInitVarComment = /\[(?:initvar|initialvariables)\]/i.test(entry.comment ?? '');
    const hasInitVarBody = /^\s*\[(?:initvar|initialvariables)\]/i.test(parsed.cleanContent);

    if (!hasInitialVarDecorator && !hasInitVarComment && !hasInitVarBody) {
        return false;
    }

    return isEjsEntryEnabled(entry, parsed.decorators, options);
}

/** Parse and merge all enabled `[InitVar]` / `[InitialVariables]` / `@@initial_variables` lorebook entries in ascending `order`. */
export function parseInitVarEntries(
    books: Map<string, RawLoreEntry[]>,
    options?: { invertEnabled?: boolean },
): Record<string, unknown> {
    const candidates: RawLoreEntry[] = [];
    for (const entries of books.values()) {
        for (const entry of entries) {
            if (isInitVarEntry(entry, options)) {
                candidates.push(entry);
            }
        }
    }

    candidates.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

    const merged: Record<string, unknown> = {};
    for (const entry of candidates) {
        const { cleanContent } = stripLeadingDecorators(entry.content ?? '', entry.decorators);
        const body = stripInitVarFence(cleanContent);
        if (!body) {
            continue;
        }
        const parsed = parseObjectPayload(body);
        if (parsed) {
            Object.assign(merged, parsed);
        }
    }

    return merged;
}

function stripInitVarFence(text: string): string {
    let body = text.replace(/^\s*\[(?:initvar|initialvariables)\]\s*/i, '').trim();
    const fenceMatch = /^```(?:json|yaml|yml)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(body);
    if (fenceMatch) {
        body = fenceMatch[1].trim();
    }
    return body;
}

function parseObjectPayload(body: string): Record<string, unknown> | null {
    try {
        const jsonVal = JSON.parse(body) as unknown;
        if (jsonVal && typeof jsonVal === 'object' && !Array.isArray(jsonVal)) {
            return jsonVal as Record<string, unknown>;
        }
    } catch {
        // Fall through to YAML parser
    }

    try {
        const yamlVal = yaml.parse(body) as unknown;
        if (yamlVal && typeof yamlVal === 'object' && !Array.isArray(yamlVal)) {
            return yamlVal as Record<string, unknown>;
        }
    } catch {
        // Ignore unparseable InitVar payload
    }

    return null;
}

export function isSkillEntry(entry: RawLoreEntry): boolean {
    if (entry.disable) {
        return false;
    }
    return getEntryDecorators(entry).some((d) => getDecoratorBase(d) === '@@skill');
}

export function extractSkillInfo(
    entry: RawLoreEntry,
): { name: string; description: string; body: string } | null {
    if (!isSkillEntry(entry)) {
        return null;
    }
    const { decorators, cleanContent } = stripLeadingDecorators(entry.content ?? '', entry.decorators);
    const skillDecorator = decorators.find((d) => getDecoratorBase(d) === '@@skill') ?? '';
    const argName = skillDecorator.slice('@@skill'.length).trim();
    const name = (argName || entry.comment || `skill-${entry.uid}`).trim();
    if (!name) {
        return null;
    }

    const lines = cleanContent.trim().split('\n');
    const description = (lines[0] ?? '').trim();
    const body = lines.length > 1 ? lines.slice(1).join('\n').trim() : '';

    return { name, description, body };
}

export function isLorebookMountableEntry(entry: RawLoreEntry): boolean {
    if (entry.disable) {
        return false;
    }
    if (isInitVarEntry(entry)) {
        return false;
    }
    const parsed = DecoratorParser.parseEntry(entry);
    if (isEjsForceDisabledEntry(parsed.decorators) || isEjsSpecialEntry(entry, parsed.decorators)) {
        return false;
    }
    const decorators = getEntryDecorators(entry);
    for (const dec of decorators) {
        if (NON_LORE_MOUNT_DECORATORS.has(getDecoratorBase(dec))) {
            return false;
        }
    }
    return true;
}

/**
 * Whether a World Info entry should be visible in directory listings, globs, and searches
 * under `/lorebooks/...`.
 * Non-editable views (`editable === false`) exclude Category ④ (`dynamic_or_trigger`)
 * entries AND `@@file` custom-mounted entries (which live at their declared VFS path instead).
 */
export function isLorebookVisibleEntry(entry: RawLoreEntry, editable: boolean): boolean {
    if (!isLorebookMountableEntry(entry)) {
        return false;
    }
    if (editable) {
        return true;
    }
    if (parseFileDecorator(entry) !== null) {
        return false;
    }
    const classified = classifyEntry(entry);
    return classified.category !== 'dynamic_or_trigger';
}

/** Build YAML frontmatter + body for a World Info entry. */
export function withFrontmatter(entry: RawLoreEntry, body: string): string {
    const hasFileMount = parseFileDecorator(entry) !== null;
    const decorators = hasFileMount ? getEntryDecorators(entry) : [];
    const meta = yaml.stringify({
        world: entry.world,
        uid: entry.uid,
        comment: entry.comment ?? '',
        keys: entry.keys ?? [],
        keysecondary: entry.keysecondary ?? [],
        constant: Boolean(entry.constant),
        position: entry.position ?? 0,
        depth: entry.depth ?? 0,
        order: entry.order ?? 0,
        probability: entry.probability ?? 100,
        group: entry.group ?? '',
        role: entry.role ?? 0,
        ...(decorators.length > 0 ? { decorators } : {}),
    });

    return `${FRONTMATTER_FENCE}\n${meta}${FRONTMATTER_FENCE}\n\n${body}`;
}

/** Strip YAML frontmatter when writing an override, enforcing immutable `world` and `uid`. */
export function stripFrontmatter(content: string, entry: RawLoreEntry): string {
    if (!content.startsWith(`${FRONTMATTER_FENCE}\n`)) {
        return content;
    }

    const end = content.indexOf(`\n${FRONTMATTER_FENCE}`, FRONTMATTER_FENCE.length);
    if (end < 0) {
        return content;
    }

    const header = content.slice(FRONTMATTER_FENCE.length + 1, end + 1);
    const rest = content.slice(end + FRONTMATTER_FENCE.length + 1).replace(/^\r?\n/, '');

    let parsed: Record<string, unknown> = {};
    try {
        const result = yaml.parse(header) as unknown;
        if (result && typeof result === 'object' && !Array.isArray(result)) {
            parsed = result as Record<string, unknown>;
        }
    } catch (error) {
        throw new VfsError(
            `Invalid frontmatter: ${(error as Error).message}`,
            'EINVAL',
            `/${LOREBOOK_MOUNT}/${encodeSegment(entry.world)}/${encodeSegment(entryFileName(entry))}`,
        );
    }

    if (parsed.world != null && String(parsed.world) !== String(entry.world)) {
        throw new VfsError(
            `Frontmatter "world" (${String(parsed.world)}) does not match "${entry.world}". Metadata is read-only.`,
            'EINVAL',
            `/${LOREBOOK_MOUNT}/${encodeSegment(entry.world)}/${encodeSegment(entryFileName(entry))}`,
        );
    }

    if (parsed.uid != null && String(parsed.uid) !== String(entry.uid)) {
        throw new VfsError(
            `Frontmatter "uid" (${String(parsed.uid)}) does not match "${String(entry.uid)}". Metadata is read-only.`,
            'EINVAL',
            `/${LOREBOOK_MOUNT}/${encodeSegment(entry.world)}/${encodeSegment(entryFileName(entry))}`,
        );
    }

    return rest;
}

/** Normalize CRLF/LF line endings for World Info content comparisons. */
export function normalizeWorldInfoLineEndings(text: string): string {
    return text.replace(/\r\n/g, '\n');
}

/** Extract the clean base body (with leading decorators stripped and `@@@` unescaped) for a World Info entry. */
export function getWorldInfoBaseBody(entry: Pick<RawLoreEntry, 'content' | 'decorators'>): string {
    return unescapeAt(
        stripLeadingDecorators(entry.content ?? '', entry.decorators).cleanContent,
    );
}

/** Whether `candidateContent` matches the raw or decorator-stripped base content of a World Info entry. */
export function isSameAsWorldInfoBaseContent(
    candidateContent: string,
    entry: Pick<RawLoreEntry, 'content' | 'decorators'>,
): boolean {
    const rawEntryContent = normalizeWorldInfoLineEndings(entry.content ?? '');
    const baseBody = normalizeWorldInfoLineEndings(getWorldInfoBaseBody(entry));
    const normCandidate = normalizeWorldInfoLineEndings(candidateContent);
    const unescapedCandidate = normalizeWorldInfoLineEndings(unescapeAt(candidateContent));
    return (
        normCandidate === rawEntryContent
        || unescapedCandidate === rawEntryContent
        || normCandidate === baseBody
        || unescapedCandidate === baseBody
    );
}

/** Whether `candidateContent` matches the macro/EJS-evaluated rendering of an unmodified base entry. */
export function matchesRenderedWorldInfoBase(
    candidateContent: string,
    renderedBase: string,
    rawBaseBody: string,
): boolean {
    const normCandidate = normalizeWorldInfoLineEndings(candidateContent);
    const normRendered = normalizeWorldInfoLineEndings(renderedBase);
    if (normCandidate === normRendered) {
        return true;
    }
    const trimmedCandidate = normCandidate.trim();
    const trimmedRendered = normRendered.trim();
    if (trimmedRendered.length > 0 && trimmedCandidate === trimmedRendered) {
        return true;
    }
    if (trimmedRendered.length === 0 && trimmedCandidate.length === 0 && rawBaseBody.trim().length > 0) {
        return true;
    }
    return false;
}

interface ResolvedLorePath {
    book: string;
    entries: RawLoreEntry[];
    rest: string;
}

/**
 * `/lorebooks/<book>/<slug>-<uid>.md`
 *
 * Base lorebooks are read-only; writes create causal overrides in the `worldinfo`
 * namespace of `ChatDataStore`. Deleting a file removes/tombstones the override
 * and restores the base book text. Reading invokes an optional `LoreReadHook`.
 */
export class WorldInfoMount implements VfsMount {
    public readonly mountName = LOREBOOK_MOUNT;
    public readonly writable = true;
    private loreReadHook?: LoreReadHook;

    constructor(
        private readonly bridge: HostBridge,
        private readonly store: ChatDataStore,
        loreReadHook?: LoreReadHook,
        private readonly defaultTemplateEvaluator?: VfsTemplateEvaluator,
        private readonly onBooksLoaded?: (books: Map<string, RawLoreEntry[]>) => void,
    ) {
        this.loreReadHook = loreReadHook;
    }

    setLoreReadHook(hook?: LoreReadHook): void {
        this.loreReadHook = hook;
    }

    async stat(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat | null> {
        if (!relPath) {
            return {
                path: `/${LOREBOOK_MOUNT}`,
                name: LOREBOOK_MOUNT,
                kind: 'directory',
                size: 0,
                writable: true,
                mount: LOREBOOK_MOUNT,
            };
        }

        const resolved = await this.resolveBook(relPath);
        if (!resolved) {
            return null;
        }

        if (!resolved.rest) {
            return {
                path: `/${LOREBOOK_MOUNT}/${encodeSegment(resolved.book)}`,
                name: encodeSegment(resolved.book),
                kind: 'directory',
                size: 0,
                writable: true,
                mount: LOREBOOK_MOUNT,
            };
        }

        if (resolved.rest.includes('/')) {
            return null;
        }

        const entry = this.findEntry(resolved.entries.filter(isLorebookMountableEntry), resolved.rest);
        if (!entry) {
            return null;
        }

        const normalizedEntry: RawLoreEntry = entry.world ? entry : { ...entry, world: resolved.book };
        const canonicalPath = this.entryPath(resolved.book, normalizedEntry);
        if (parseFileDecorator(normalizedEntry) !== null && !isPathEditable(canonicalPath, opts)) {
            return null;
        }

        return this.buildEntryStat(resolved.book, normalizedEntry, opts);
    }

    async listDir(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const books = await this.loadBooks();
        if (!relPath) {
            const dirs: VfsEntryStat[] = [];
            for (const book of books.keys()) {
                if (book === '.' || book === '..') {
                    continue;
                }
                const encoded = encodeSegment(book);
                dirs.push({
                    path: `/${LOREBOOK_MOUNT}/${encoded}`,
                    name: encoded,
                    kind: 'directory',
                    size: 0,
                    writable: true,
                    mount: LOREBOOK_MOUNT,
                });
            }
            return sortStats(dirs);
        }

        const resolved = await this.resolveBook(relPath);
        if (!resolved || resolved.rest) {
            return [];
        }

        const visible = resolved.entries.filter((entry) => {
            const normalizedEntry: RawLoreEntry = entry.world ? entry : { ...entry, world: resolved.book };
            const editable = isPathEditable(this.entryPath(resolved.book, normalizedEntry), opts);
            return isLorebookVisibleEntry(normalizedEntry, editable);
        });
        return sortStats(visible.map((entry) => this.buildEntryStat(resolved.book, entry, opts)));
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        const fullPath = `/${LOREBOOK_MOUNT}/${relPath}`;
        const resolved = await this.resolveEntry(relPath, opts);
        if (!resolved) {
            throw new VfsNotFoundError(fullPath);
        }

        const { book, entry } = resolved;
        const normalizedEntry: RawLoreEntry = entry.world ? entry : { ...entry, world: book };
        const rawContent = unescapeAt(
            stripLeadingDecorators(normalizedEntry.content ?? '', normalizedEntry.decorators).cleanContent,
        );

        const override = this.readOverrideEntry(normalizedEntry, opts);
        const overriddenContent = override ? unescapeAt(override.content) : undefined;
        const canonicalPath = this.entryPath(book, normalizedEntry);
        const editable = isPathEditable(canonicalPath, opts);
        const hasEditableOption = opts.editable !== undefined || opts.canEditPath !== undefined;

        let body: string;
        if (opts.raw) {
            body = overriddenContent ?? rawContent;
        } else if (this.loreReadHook) {
            body = await this.loreReadHook({
                world: normalizedEntry.world,
                uid: normalizedEntry.uid,
                path: canonicalPath,
                comment: normalizedEntry.comment ?? '',
                target: opts.target,
                rawContent,
                overriddenContent,
                ...(hasEditableOption ? { editable } : {}),
                ...(opts.writable !== undefined ? { writable: opts.writable } : {}),
                ...(opts.transformSessionId !== undefined ? { sessionId: opts.transformSessionId } : {}),
                ...(opts.transformAgentId !== undefined ? { agentId: opts.transformAgentId } : {}),
                ...(opts.transformPhase !== undefined ? { phase: opts.transformPhase } : {}),
                ...(opts.transformSessionBag !== undefined ? { sessionBag: opts.transformSessionBag } : {}),
            });
        } else if (this.defaultTemplateEvaluator) {
            body = await this.defaultTemplateEvaluator(overriddenContent ?? rawContent, {
                ...opts,
                editable,
                path: canonicalPath,
                mount: LOREBOOK_MOUNT,
            });
        } else {
            body = overriddenContent ?? rawContent;
        }

        const includeFrontmatter = Boolean(editable || opts.raw);
        const fullDoc = includeFrontmatter ? withFrontmatter(normalizedEntry, body) : body;
        return sliceLines(fullDoc, opts.startLine, opts.endLine);
    }

    async writeFile(relPath: string, content: string, opts: VfsWriteOptions = {}): Promise<void> {
        const fullPath = `/${LOREBOOK_MOUNT}/${relPath}`;
        const resolved = await this.resolveEntry(relPath, opts);
        if (!resolved) {
            throw new VfsReadOnlyError(
                fullPath,
                `Cannot create new lorebook entry at "${fullPath}": base lorebooks are read-only; only existing entries can be overridden.`,
            );
        }

        const { book, entry } = resolved;
        const normalizedEntry: RawLoreEntry = entry.world ? entry : { ...entry, world: book };
        const rawBody = stripFrontmatter(content, normalizedEntry);
        const storedBody = escapeAt(rawBody);
        const key = worldInfoKey(normalizedEntry.world, normalizedEntry.uid);
        const canonicalPath = this.entryPath(book, normalizedEntry);
        const existingOverride = this.readOverrideEntry(normalizedEntry, opts);

        if (isSameAsWorldInfoBaseContent(rawBody, normalizedEntry)) {
            if (existingOverride) {
                this.store.erase(
                    DATA_NAMESPACES.WORLDINFO,
                    key,
                    opts.source ?? 'vfs-restore',
                    { target: opts.target, staged: opts.staged },
                );
            }
            return;
        }

        if (
            existingOverride
            && normalizeWorldInfoLineEndings(existingOverride.content) === normalizeWorldInfoLineEndings(storedBody)
        ) {
            return;
        }

        if (await this.isRenderedOnlyUnmodifiedBase(normalizedEntry, canonicalPath, rawBody, opts)) {
            throw new VfsError(
                `Refused to create World Info override for "${canonicalPath}": written content matches the macro/EJS-evaluated rendering of the unmodified base entry with no explicit edit. Read the raw template source and apply only genuine modifications (prefer edit_file).`,
                'EINVAL',
                canonicalPath,
            );
        }

        this.store.set(
            DATA_NAMESPACES.WORLDINFO,
            key,
            opts.source ?? 'vfs',
            storedBody,
            { target: opts.target, staged: opts.staged },
        );
    }

    async editFile(
        relPath: string,
        oldText: string,
        newText: string,
        opts: VfsEditOptions = {},
    ): Promise<ToolEditResult> {
        const fullPath = `/${LOREBOOK_MOUNT}/${relPath}`;
        const resolved = await this.resolveEntry(relPath, opts);
        if (!resolved) {
            return {
                ok: false,
                code: 'ENOENT',
                path: fullPath,
                message: `Lorebook entry not found: ${fullPath}`,
            };
        }

        const { book, entry } = resolved;
        const normalizedEntry: RawLoreEntry = entry.world ? entry : { ...entry, world: book };
        const canonicalPath = this.entryPath(book, normalizedEntry);
        const currentBody = this.currentStoredBody(normalizedEntry, opts);
        const frontmatter = withFrontmatter(normalizedEntry, '');
        const lineOffset = frontmatter.split('\n').length - 1;
        const ops = resolveEditOperations(oldText, newText, opts);
        const applied = applyTextEdits({
            path: canonicalPath,
            content: currentBody,
            edits: ops,
            lineOffset,
            readonlyHeaderLabel: 'YAML frontmatter',
        });

        if (!applied.ok || applied.updatedContent === undefined) {
            return applied;
        }

        const updatedBody = applied.updatedContent;
        const key = worldInfoKey(normalizedEntry.world, normalizedEntry.uid);
        const existingOverride = this.readOverrideEntry(normalizedEntry, opts);
        if (normalizeWorldInfoLineEndings(updatedBody) === normalizeWorldInfoLineEndings(currentBody)) {
            const unchangedDoc = withFrontmatter(normalizedEntry, currentBody);
            return {
                ok: true,
                path: canonicalPath,
                message: `No changes applied to ${canonicalPath}`,
                replacements: 0,
                changedRanges: [],
                totalLines: countLines(unchangedDoc),
                bytes: utf8ByteLength(unchangedDoc),
            };
        }

        if (isSameAsWorldInfoBaseContent(updatedBody, normalizedEntry)) {
            if (existingOverride) {
                this.store.erase(
                    DATA_NAMESPACES.WORLDINFO,
                    key,
                    opts.source ?? 'vfs-restore',
                    { target: opts.target, staged: opts.staged },
                );
            }
            const restoredDoc = withFrontmatter(normalizedEntry, updatedBody);
            return {
                ok: true,
                path: canonicalPath,
                message: `Restored base lorebook content for ${canonicalPath} (override cleared)`,
                replacements: applied.replacements,
                changedRanges: applied.changedRanges,
                totalLines: countLines(restoredDoc),
                bytes: utf8ByteLength(restoredDoc),
            };
        }

        this.store.set(
            DATA_NAMESPACES.WORLDINFO,
            key,
            opts.source ?? 'vfs',
            escapeAt(updatedBody),
            { target: opts.target, staged: opts.staged },
        );

        const finalDoc = withFrontmatter(normalizedEntry, updatedBody);
        return {
            ok: true,
            path: canonicalPath,
            message: `Updated override for ${canonicalPath}`,
            replacements: applied.replacements,
            changedRanges: applied.changedRanges,
            totalLines: countLines(finalDoc),
            bytes: utf8ByteLength(finalDoc),
        };
    }

    async deleteFile(relPath: string, opts: VfsWriteOptions = {}): Promise<boolean> {
        const resolved = await this.resolveEntry(relPath, opts);
        if (!resolved) {
            return false;
        }

        const { book, entry } = resolved;
        const world = entry.world || book;
        return this.store.erase(
            DATA_NAMESPACES.WORLDINFO,
            worldInfoKey(world, entry.uid),
            opts.source ?? 'vfs-delete',
            { target: opts.target, staged: opts.staged },
        );
    }

    async listFiles(opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const books = await this.loadBooks();
        const stats: VfsEntryStat[] = [];
        for (const [book, entries] of books.entries()) {
            if (book === '.' || book === '..') {
                continue;
            }
            for (const entry of entries) {
                const normalizedEntry: RawLoreEntry = entry.world ? entry : { ...entry, world: book };
                const editable = isPathEditable(this.entryPath(book, normalizedEntry), opts);
                if (!isLorebookVisibleEntry(normalizedEntry, editable)) {
                    continue;
                }
                stats.push(this.buildEntryStat(book, normalizedEntry, opts));
            }
        }
        return sortStats(stats);
    }

    async collectSearchDocs(opts?: VfsTargetOptions): Promise<VfsSearchDocument[]> {
        const books = await this.loadBooks();
        const docs: VfsSearchDocument[] = [];
        for (const [book, entries] of books.entries()) {
            if (book === '.' || book === '..') {
                continue;
            }
            for (const entry of entries) {
                const normalizedEntry: RawLoreEntry = entry.world ? entry : { ...entry, world: book };
                const path = this.entryPath(book, normalizedEntry);
                const editable = isPathEditable(path, opts);
                if (!isLorebookVisibleEntry(normalizedEntry, editable)) {
                    continue;
                }
                const body = this.currentStoredBody(normalizedEntry, opts);
                if (editable) {
                    const frontmatter = withFrontmatter(normalizedEntry, '');
                    const contentLineOffset = frontmatter.split('\n').length - 1;
                    docs.push({
                        path,
                        title: normalizedEntry.comment || entryFileName(normalizedEntry),
                        content: body,
                        frontmatter,
                        contentLineOffset,
                        keys: (normalizedEntry.keys ?? []).join(' '),
                        keysecondary: (normalizedEntry.keysecondary ?? []).join(' '),
                        world: book,
                        uid: String(normalizedEntry.uid),
                    });
                } else {
                    docs.push({
                        path,
                        title: normalizedEntry.comment || entryFileName(normalizedEntry),
                        content: body,
                        contentLineOffset: 0,
                        keys: (normalizedEntry.keys ?? []).join(' '),
                        keysecondary: (normalizedEntry.keysecondary ?? []).join(' '),
                        world: book,
                        uid: String(normalizedEntry.uid),
                    });
                }
            }
        }
        return docs;
    }

    private async loadBooks(): Promise<Map<string, RawLoreEntry[]>> {
        const books = await this.bridge.listEnabledLorebooks();
        this.onBooksLoaded?.(books);
        return books;
    }

    private async resolveBook(relPath: string): Promise<ResolvedLorePath | null> {
        const books = await this.loadBooks();
        const rawSegments = relPath.split('/').filter(Boolean);
        if (rawSegments.length === 0) {
            return null;
        }

        const decodedSegments = rawSegments.map(decodeSegment);

        for (let take = rawSegments.length; take > 0; --take) {
            const candidateRaw = rawSegments.slice(0, take).join('/');
            const candidateDecoded = decodedSegments.slice(0, take).join('/');
            const entries = books.get(candidateDecoded) ?? books.get(candidateRaw);
            if (entries) {
                const bookName = books.has(candidateDecoded) ? candidateDecoded : candidateRaw;
                return {
                    book: bookName,
                    entries,
                    rest: rawSegments.slice(take).join('/'),
                };
            }
        }

        return null;
    }

    private findEntry(entries: RawLoreEntry[], fileName: string): RawLoreEntry | null {
        const decoded = decodeSegment(fileName);
        const name = decoded.replace(/\.md$/i, '');
        const uidMatch = /-(\d+)$/.exec(name);

        if (uidMatch) {
            const uid = Number(uidMatch[1]);
            const byUid = entries.find((entry) => entry.uid === uid);
            if (byUid) {
                return byUid;
            }
        }

        return entries.find((entry) => entry.comment === name || slugify(entry.comment) === name) ?? null;
    }

    private async resolveEntry(
        relPath: string,
        opts?: VfsTargetOptions,
    ): Promise<{ book: string; entry: RawLoreEntry } | null> {
        const resolved = await this.resolveBook(relPath);
        if (!resolved || !resolved.rest || resolved.rest.includes('/')) {
            return null;
        }

        const entry = this.findEntry(resolved.entries.filter(isLorebookMountableEntry), resolved.rest);
        if (!entry) {
            return null;
        }

        const normalizedEntry: RawLoreEntry = entry.world ? entry : { ...entry, world: resolved.book };
        const canonicalPath = this.entryPath(resolved.book, normalizedEntry);
        if (parseFileDecorator(normalizedEntry) !== null && !isPathEditable(canonicalPath, opts)) {
            return null;
        }

        return { book: resolved.book, entry: normalizedEntry };
    }

    private readOverrideEntry(entry: RawLoreEntry, opts?: VfsTargetOptions) {
        const key = worldInfoKey(entry.world, entry.uid);
        if (opts?.staged === false) {
            return this.store.get(DATA_NAMESPACES.WORLDINFO, key, { target: opts.target });
        }
        return this.store.getPending(DATA_NAMESPACES.WORLDINFO, key, { target: opts?.target });
    }

    private async isRenderedOnlyUnmodifiedBase(
        normalizedEntry: RawLoreEntry,
        canonicalPath: string,
        candidateBody: string,
        opts: VfsWriteOptions,
    ): Promise<boolean> {
        if (opts.source === 'assistant:undo') {
            return false;
        }
        const baseBody = getWorldInfoBaseBody(normalizedEntry);
        if (!baseBody.includes('{{') && !baseBody.includes('<%')) {
            return false;
        }

        if (baseBody.includes('{{')) {
            try {
                const macroOnly = this.bridge.substituteMacros(baseBody);
                if (matchesRenderedWorldInfoBase(candidateBody, macroOnly, baseBody)) {
                    return true;
                }
            } catch {
                // Ignore macro evaluation errors during write guard.
            }
        }

        if (this.loreReadHook) {
            try {
                const rendered = await this.loreReadHook({
                    world: normalizedEntry.world,
                    uid: normalizedEntry.uid,
                    path: canonicalPath,
                    comment: normalizedEntry.comment ?? '',
                    target: opts.target,
                    rawContent: baseBody,
                    overriddenContent: undefined,
                    editable: false,
                    writable: false,
                    dryRun: true,
                });
                if (matchesRenderedWorldInfoBase(candidateBody, rendered, baseBody)) {
                    return true;
                }
            } catch {
                // Ignore hook evaluation errors during write guard.
            }
        }

        if (this.defaultTemplateEvaluator) {
            try {
                const rendered = await this.defaultTemplateEvaluator(baseBody, {
                    target: opts.target,
                    staged: opts.staged,
                    path: canonicalPath,
                    mount: LOREBOOK_MOUNT,
                    editable: false,
                    writable: false,
                });
                if (matchesRenderedWorldInfoBase(candidateBody, rendered, baseBody)) {
                    return true;
                }
            } catch {
                // Ignore template evaluation errors during write guard.
            }
        }

        return false;
    }

    private currentStoredBody(entry: RawLoreEntry, opts?: VfsTargetOptions): string {
        const raw = unescapeAt(
            stripLeadingDecorators(entry.content ?? '', entry.decorators).cleanContent,
        );
        const override = this.readOverrideEntry(entry, opts);
        return override ? unescapeAt(override.content) : raw;
    }

    private entryPath(book: string, entry: RawLoreEntry): string {
        return `/${LOREBOOK_MOUNT}/${encodeSegment(book)}/${encodeSegment(entryFileName(entry))}`;
    }

    private buildEntryStat(book: string, entry: RawLoreEntry, opts?: VfsTargetOptions): VfsEntryStat {
        const normalizedEntry: RawLoreEntry = entry.world ? entry : { ...entry, world: book };
        const entryPath = this.entryPath(book, normalizedEntry);
        const override = this.readOverrideEntry(normalizedEntry, opts);
        const body = override
            ? unescapeAt(override.content)
            : unescapeAt(stripLeadingDecorators(normalizedEntry.content ?? '', normalizedEntry.decorators).cleanContent);
        const editable = isPathEditable(entryPath, opts);
        const doc = editable ? withFrontmatter(normalizedEntry, body) : body;
        const fileName = encodeSegment(entryFileName(normalizedEntry));
        const title = (normalizedEntry.comment ?? '').trim();
        const keys = (normalizedEntry.keys ?? []).map((k) => k.trim()).filter(Boolean);
        const keysecondary = (normalizedEntry.keysecondary ?? []).map((k) => k.trim()).filter(Boolean);

        return {
            path: entryPath,
            name: fileName,
            kind: 'file',
            size: utf8ByteLength(doc),
            writable: true,
            mount: LOREBOOK_MOUNT,
            source: override ? override.source : `lorebook:${book}`,
            overridden: Boolean(override),
            ...(title ? { title } : {}),
            ...(keys.length > 0 ? { keys } : {}),
            ...(keysecondary.length > 0 ? { keysecondary } : {}),
        };
    }
}

/**
 * `/skills/<name>.md` — read-only view of enabled `@@skill` World Info entries.
 */
export class SkillsMount implements VfsMount {
    public readonly mountName = SKILLS_MOUNT;
    public readonly writable = false;

    constructor(
        private readonly bridge: HostBridge,
        private readonly templateEvaluator?: VfsTemplateEvaluator,
    ) {}

    async stat(relPath: string): Promise<VfsEntryStat | null> {
        if (!relPath) {
            return {
                path: `/${SKILLS_MOUNT}`,
                name: SKILLS_MOUNT,
                kind: 'directory',
                size: 0,
                writable: false,
                mount: SKILLS_MOUNT,
            };
        }

        const snapshot = await this.snapshot();
        const content = snapshot.get(relPath);
        if (content === undefined) {
            return null;
        }

        return {
            path: `/${SKILLS_MOUNT}/${relPath}`,
            name: relPath,
            kind: 'file',
            size: utf8ByteLength(content),
            writable: false,
            mount: SKILLS_MOUNT,
            source: 'worldinfo:skill',
        };
    }

    async listDir(relPath: string): Promise<VfsEntryStat[]> {
        if (relPath) {
            return [];
        }
        return await this.listFiles();
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        const entries = await this.snapshotEntries();
        const entry = entries.get(relPath);
        if (!entry) {
            throw new VfsNotFoundError(`/${SKILLS_MOUNT}/${relPath}`);
        }
        let body = entry.body;
        if (!opts.raw && this.templateEvaluator) {
            body = await this.templateEvaluator(body, {
                ...opts,
                path: `/${SKILLS_MOUNT}/${relPath}`,
                mount: SKILLS_MOUNT,
                editable: false,
                writable: false,
            });
        }
        return sliceLines(`${entry.frontmatter}\n\n${body}`, opts.startLine, opts.endLine);
    }

    async writeFile(relPath: string): Promise<void> {
        throw new VfsReadOnlyError(`/${SKILLS_MOUNT}/${relPath}`);
    }

    async editFile(relPath: string): Promise<ToolEditResult> {
        throw new VfsReadOnlyError(`/${SKILLS_MOUNT}/${relPath}`);
    }

    async deleteFile(relPath: string): Promise<boolean> {
        throw new VfsReadOnlyError(`/${SKILLS_MOUNT}/${relPath}`);
    }

    async listFiles(): Promise<VfsEntryStat[]> {
        const snapshot = await this.snapshot();
        const stats: VfsEntryStat[] = [];
        for (const [name, content] of snapshot.entries()) {
            stats.push({
                path: `/${SKILLS_MOUNT}/${name}`,
                name,
                kind: 'file',
                size: utf8ByteLength(content),
                writable: false,
                mount: SKILLS_MOUNT,
                source: 'worldinfo:skill',
            });
        }
        return sortStats(stats);
    }

    async collectSearchDocs(): Promise<VfsSearchDocument[]> {
        const snapshot = await this.snapshot();
        const docs: VfsSearchDocument[] = [];
        for (const [name, content] of snapshot.entries()) {
            docs.push({
                path: `/${SKILLS_MOUNT}/${name}`,
                title: name.replace(/\.md$/i, ''),
                content,
            });
        }
        return docs;
    }

    private async snapshotEntries(): Promise<Map<string, { frontmatter: string; body: string }>> {
        const books = await this.bridge.listEnabledLorebooks();
        const files = new Map<string, { frontmatter: string; body: string }>();

        for (const entries of books.values()) {
            for (const entry of entries) {
                const info = extractSkillInfo(entry);
                if (!info) {
                    continue;
                }
                const fileName = `${sanitizeFileName(info.name)}.md`;
                const frontmatter = [
                    '---',
                    `skill: ${info.name}`,
                    `activation: call add_skill("${info.name}") to keep this skill in context`,
                    '---',
                ].join('\n');
                const body = info.body
                    ? `${info.description}\n\n${info.body}`
                    : info.description;
                files.set(fileName, { frontmatter, body });
            }
        }

        return files;
    }

    private async snapshot(): Promise<Map<string, string>> {
        const entries = await this.snapshotEntries();
        const files = new Map<string, string>();
        for (const [fileName, entry] of entries.entries()) {
            files.set(fileName, `${entry.frontmatter}\n\n${entry.body}`);
        }
        return files;
    }
}

export interface ResolvedLoreFileMount {
    path: string;
    perm: LoreFilePermission;
    writeMode: LoreFileWriteMode;
    book: string;
    entry: RawLoreEntry;
}

export type LoreBookEntriesInput =
    | Map<string, RawLoreEntry[]>
    | Record<string, RawLoreEntry[]>
    | readonly (RawLoreEntry | ClassifiedLoreEntry)[];

function flattenLoreEntries(input: LoreBookEntriesInput): Array<{ book: string; entry: RawLoreEntry }> {
    const out: Array<{ book: string; entry: RawLoreEntry }> = [];
    if (input instanceof Map) {
        for (const [book, entries] of input.entries()) {
            for (const entry of entries) {
                const normalized = entry.world ? entry : { ...entry, world: book };
                out.push({ book: normalized.world || book, entry: normalized });
            }
        }
        return out;
    }
    if (Array.isArray(input)) {
        for (const item of input) {
            const raw: RawLoreEntry = 'entry' in item ? item.entry : item;
            out.push({ book: raw.world || 'default', entry: raw });
        }
        return out;
    }
    for (const [book, entries] of Object.entries(input)) {
        for (const entry of entries) {
            const normalized = entry.world ? entry : { ...entry, world: book };
            out.push({ book: normalized.world || book, entry: normalized });
        }
    }
    return out;
}

/**
 * Extract all active, valid `@@file` custom VFS mounts from enabled lorebooks or entries,
 * keyed by normalized custom VFS path. Resolves duplicate path declarations deterministically
 * by descending `order`, then lexicographic `world`, then ascending `uid`.
 */
export function extractLoreFileMounts(
    input: LoreBookEntriesInput,
): Map<string, ResolvedLoreFileMount> {
    const candidates: ResolvedLoreFileMount[] = [];

    for (const { book, entry } of flattenLoreEntries(input)) {
        if (entry.disable) {
            continue;
        }
        const parsed = DecoratorParser.parseEntry(entry);
        if (isEjsForceDisabledEntry(parsed.decorators)) {
            continue;
        }
        const spec = parseFileDecorator(parsed.decorators);
        if (!spec) {
            continue;
        }
        candidates.push({
            path: spec.path,
            perm: spec.perm,
            writeMode: spec.writeMode,
            book,
            entry,
        });
    }

    candidates.sort(
        (a, b) =>
            (b.entry.order ?? 0) - (a.entry.order ?? 0)
            || (a.book < b.book ? -1 : a.book > b.book ? 1 : 0)
            || a.entry.uid - b.entry.uid,
    );

    const mounts = new Map<string, ResolvedLoreFileMount>();
    for (const candidate of candidates) {
        if (!mounts.has(candidate.path)) {
            mounts.set(candidate.path, candidate);
        }
    }
    return mounts;
}

/** Collect all writable (`perm` in `['rw', 'w']`) `@@file` paths in canonical UTF-16 sorted order. */
export function collectWritableLoreFilePaths(input: LoreBookEntriesInput): string[] {
    const mounts = extractLoreFileMounts(input);
    const writablePaths: string[] = [];
    for (const mount of mounts.values()) {
        if (mount.perm === 'rw' || mount.perm === 'w') {
            writablePaths.push(mount.path);
        }
    }
    writablePaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return writablePaths;
}

function buildPermanentUpsertPayload(
    entry: RawLoreEntry,
    fullContent: string,
): WorldInfoEntryUpsert {
    return {
        uid: entry.uid,
        comment: entry.comment,
        content: fullContent,
        keys: [...(entry.keys ?? [])],
        ...(entry.keysecondary ? { keysecondary: [...entry.keysecondary] } : {}),
        constant: entry.constant,
        selective: entry.selective,
        ...(entry.selectiveLogic !== undefined ? { selectiveLogic: entry.selectiveLogic } : {}),
        disable: entry.disable,
        position: entry.position,
        depth: entry.depth,
        order: entry.order,
        role: entry.role,
        ...(entry.caseSensitive !== undefined ? { caseSensitive: entry.caseSensitive } : {}),
        ...(entry.matchWholeWords !== undefined ? { matchWholeWords: entry.matchWholeWords } : {}),
        ...(entry.probability !== undefined ? { probability: entry.probability } : {}),
        ...(entry.useProbability !== undefined ? { useProbability: entry.useProbability } : {}),
        ...(entry.group !== undefined ? { group: entry.group } : {}),
        ...(entry.groupOverride !== undefined ? { groupOverride: entry.groupOverride } : {}),
        ...(entry.groupWeight !== undefined ? { groupWeight: entry.groupWeight } : {}),
        ...(entry.useGroupScoring !== undefined ? { useGroupScoring: entry.useGroupScoring } : {}),
        ...(entry.scanDepth !== undefined ? { scanDepth: entry.scanDepth } : {}),
        ...(entry.excludeRecursion !== undefined ? { excludeRecursion: entry.excludeRecursion } : {}),
        ...(entry.preventRecursion !== undefined ? { preventRecursion: entry.preventRecursion } : {}),
        ...(entry.delayUntilRecursion !== undefined
            ? { delayUntilRecursion: entry.delayUntilRecursion }
            : {}),
        ...(entry.sticky !== undefined ? { sticky: entry.sticky } : {}),
        ...(entry.cooldown !== undefined ? { cooldown: entry.cooldown } : {}),
        ...(entry.delay !== undefined ? { delay: entry.delay } : {}),
        ...(entry.matchPersonaDescription !== undefined
            ? { matchPersonaDescription: entry.matchPersonaDescription }
            : {}),
        ...(entry.matchCharacterDescription !== undefined
            ? { matchCharacterDescription: entry.matchCharacterDescription }
            : {}),
        ...(entry.matchCharacterPersonality !== undefined
            ? { matchCharacterPersonality: entry.matchCharacterPersonality }
            : {}),
        ...(entry.matchCharacterDepthPrompt !== undefined
            ? { matchCharacterDepthPrompt: entry.matchCharacterDepthPrompt }
            : {}),
        ...(entry.matchScenario !== undefined ? { matchScenario: entry.matchScenario } : {}),
        ...(entry.matchCreatorNotes !== undefined ? { matchCreatorNotes: entry.matchCreatorNotes } : {}),
        ...(entry.ignoreBudget !== undefined ? { ignoreBudget: entry.ignoreBudget } : {}),
        ...(entry.triggers ? { triggers: [...entry.triggers] } : {}),
        ...(entry.outletName !== undefined ? { outletName: entry.outletName } : {}),
        ...(entry.extensions ? { extensions: structuredClone(entry.extensions) } : {}),
    };
}

function toNormalizedAbsolutePath(relPath: string): string {
    const trimmed = relPath.replace(/^\/+|\/+$/g, '');
    return trimmed ? `/${trimmed}` : '/';
}

/**
 * Custom VFS mount layer for World Info entries carrying `@@file <path> [perm=r|rw|w] [write=overlay|permanent]`.
 *
 * Mounts each active `@@file` entry at its declared custom VFS path across all VFS
 * operations while enforcing `r`/`rw`/`w` permissions and `overlay`/`permanent` persistence.
 */
export class LoreFileMount implements VfsMount {
    public readonly mountName = LORE_FILE_MOUNT;
    public readonly writable = true;
    private loreReadHook?: LoreReadHook;

    constructor(
        private readonly bridge: HostBridge,
        private readonly store: ChatDataStore,
        loreReadHook?: LoreReadHook,
        private readonly defaultTemplateEvaluator?: VfsTemplateEvaluator,
        private readonly onBooksLoaded?: (books: Map<string, RawLoreEntry[]>) => void,
    ) {
        this.loreReadHook = loreReadHook;
    }

    setLoreReadHook(hook?: LoreReadHook): void {
        this.loreReadHook = hook;
    }

    async loadMounts(): Promise<Map<string, ResolvedLoreFileMount>> {
        const books = await this.bridge.listEnabledLorebooks();
        this.onBooksLoaded?.(books);
        return extractLoreFileMounts(books);
    }

    async findMount(normalizedPath: string): Promise<ResolvedLoreFileMount | null> {
        if (isReservedFileMountPath(normalizedPath)) {
            return null;
        }
        const mounts = await this.loadMounts();
        return mounts.get(normalizedPath) ?? null;
    }

    async resolvePath(
        normalizedPath: string,
    ): Promise<{ mount: ResolvedLoreFileMount | null; isDirectory: boolean; dirWritable: boolean }> {
        if (isReservedFileMountPath(normalizedPath)) {
            return { mount: null, isDirectory: false, dirWritable: false };
        }
        const mounts = await this.loadMounts();
        const mount = mounts.get(normalizedPath) ?? null;
        if (mount) {
            return { mount, isDirectory: false, dirWritable: false };
        }
        if (normalizedPath !== '/') {
            const prefix = `${normalizedPath}/`;
            let isDirectory = false;
            let dirWritable = false;
            for (const candidate of mounts.values()) {
                if (candidate.path.startsWith(prefix)) {
                    isDirectory = true;
                    if (candidate.perm === 'rw' || candidate.perm === 'w') {
                        dirWritable = true;
                        break;
                    }
                }
            }
            if (isDirectory) {
                return { mount: null, isDirectory: true, dirWritable };
            }
        }
        return { mount: null, isDirectory: false, dirWritable: false };
    }

    async hasDirectory(normalizedDir: string): Promise<boolean> {
        const mounts = await this.loadMounts();
        return this.hasDirectoryInMap(mounts, normalizedDir);
    }

    statMount(mount: ResolvedLoreFileMount, opts?: VfsTargetOptions): VfsEntryStat {
        return this.buildMountStat(mount, opts);
    }

    buildSyntheticDirStat(normalizedDir: string, writable: boolean): VfsEntryStat {
        return {
            path: normalizedDir,
            name: basenameOf(normalizedDir),
            kind: 'directory',
            size: 0,
            writable,
            mount: LORE_FILE_MOUNT,
        };
    }

    async stat(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat | null> {
        const normalizedPath = toNormalizedAbsolutePath(relPath);
        const resolved = await this.resolvePath(normalizedPath);
        if (resolved.mount) {
            return this.buildMountStat(resolved.mount, opts);
        }
        if (resolved.isDirectory) {
            return this.buildSyntheticDirStat(normalizedPath, resolved.dirWritable);
        }
        return null;
    }

    async listDir(relPath: string, opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const normalizedDir = toNormalizedAbsolutePath(relPath);
        const mounts = await this.loadMounts();
        const dirPrefix = normalizedDir === '/' ? '/' : `${normalizedDir}/`;
        const dirs = new Map<string, boolean>();
        const files: VfsEntryStat[] = [];

        for (const mount of mounts.values()) {
            if (!mount.path.startsWith(dirPrefix)) {
                continue;
            }
            const remainder = mount.path.slice(dirPrefix.length);
            if (!remainder) {
                continue;
            }
            const slashIdx = remainder.indexOf('/');
            if (slashIdx < 0) {
                files.push(this.buildMountStat(mount, opts));
            } else {
                const subDirName = remainder.slice(0, slashIdx);
                const isChildWritable = mount.perm === 'rw' || mount.perm === 'w';
                dirs.set(subDirName, (dirs.get(subDirName) ?? false) || isChildWritable);
            }
        }

        const stats: VfsEntryStat[] = [...files];
        for (const [subDirName, dirWritable] of dirs.entries()) {
            stats.push({
                path: normalizedDir === '/' ? `/${subDirName}` : `${normalizedDir}/${subDirName}`,
                name: subDirName,
                kind: 'directory',
                size: 0,
                writable: dirWritable,
                mount: LORE_FILE_MOUNT,
            });
        }

        return sortStats(stats);
    }

    async readFile(relPath: string, opts: VfsReadOptions = {}): Promise<string> {
        const normalizedPath = toNormalizedAbsolutePath(relPath);
        const mount = await this.findMount(normalizedPath);
        if (!mount) {
            throw new VfsNotFoundError(normalizedPath);
        }
        return await this.readMount(mount, opts);
    }

    async readMount(mount: ResolvedLoreFileMount, opts: VfsReadOptions = {}): Promise<string> {
        if (mount.perm === 'w') {
            throw new VfsPermissionError(
                mount.path,
                `Write-only @@file mount "${mount.path}" cannot be read (perm=w).`,
            );
        }

        const normalizedEntry = mount.entry;
        const rawContent = getWorldInfoBaseBody(normalizedEntry);
        const override = this.readOverrideEntry(normalizedEntry, opts);
        const overriddenContent = override ? unescapeAt(override.content) : undefined;
        const editable = isPathEditable(mount.path, opts);
        const hasEditableOption = opts.editable !== undefined || opts.canEditPath !== undefined;

        let body: string;
        if (opts.raw) {
            body = overriddenContent ?? rawContent;
        } else if (this.loreReadHook) {
            body = await this.loreReadHook({
                world: normalizedEntry.world,
                uid: normalizedEntry.uid,
                path: mount.path,
                comment: normalizedEntry.comment ?? '',
                target: opts.target,
                rawContent,
                overriddenContent,
                ...(hasEditableOption ? { editable } : {}),
                ...(opts.writable !== undefined ? { writable: opts.writable } : {}),
                ...(opts.transformSessionId !== undefined ? { sessionId: opts.transformSessionId } : {}),
                ...(opts.transformAgentId !== undefined ? { agentId: opts.transformAgentId } : {}),
                ...(opts.transformPhase !== undefined ? { phase: opts.transformPhase } : {}),
                ...(opts.transformSessionBag !== undefined ? { sessionBag: opts.transformSessionBag } : {}),
            });
        } else if (this.defaultTemplateEvaluator) {
            body = await this.defaultTemplateEvaluator(overriddenContent ?? rawContent, {
                ...opts,
                editable,
                path: mount.path,
                mount: LORE_FILE_MOUNT,
            });
        } else {
            body = overriddenContent ?? rawContent;
        }

        return sliceLines(body, opts.startLine, opts.endLine);
    }

    async writeFile(relPath: string, content: string, opts: VfsWriteOptions = {}): Promise<void> {
        const normalizedPath = toNormalizedAbsolutePath(relPath);
        const mount = await this.findMount(normalizedPath);
        if (!mount) {
            throw new VfsNotFoundError(normalizedPath);
        }
        await this.writeMount(mount, content, opts);
    }

    async writeMount(
        mount: ResolvedLoreFileMount,
        content: string,
        opts: VfsWriteOptions = {},
    ): Promise<void> {
        if (mount.perm === 'r') {
            throw new VfsReadOnlyError(
                mount.path,
                `Read-only @@file mount "${mount.path}" cannot be modified (perm=r).`,
            );
        }

        const normalizedEntry = mount.entry;
        const key = worldInfoKey(normalizedEntry.world, normalizedEntry.uid);

        if (mount.writeMode === 'permanent') {
            const author = this.bridge.author;
            if (!author || typeof author.upsertWorldInfoEntry !== 'function') {
                throw new VfsReadOnlyError(
                    mount.path,
                    `Permanent @@file write to "${mount.path}" requires HostBridge.author.upsertWorldInfoEntry.`,
                );
            }

            const { header } = splitLeadingDecoratorHeader(
                normalizedEntry.content ?? '',
                normalizedEntry.decorators,
            );
            const safeBody = escapeAt(content);
            const fullPermanentContent = composeWithDecoratorHeader(header, safeBody);
            await author.upsertWorldInfoEntry(
                mount.book,
                buildPermanentUpsertPayload(normalizedEntry, fullPermanentContent),
            );

            // Clear any stale branch/staged worldinfo overlay now that native WI is authoritative.
            this.store.removeBase(DATA_NAMESPACES.WORLDINFO, key);
            this.bridge.clearLorebookCache?.();
            return;
        }

        const storedBody = escapeAt(content);
        const existingOverride = this.readOverrideEntry(normalizedEntry, opts);

        if (isSameAsWorldInfoBaseContent(content, normalizedEntry)) {
            if (existingOverride) {
                this.store.erase(
                    DATA_NAMESPACES.WORLDINFO,
                    key,
                    opts.source ?? 'vfs-restore',
                    { target: opts.target, staged: opts.staged },
                );
            }
            return;
        }

        if (
            existingOverride
            && normalizeWorldInfoLineEndings(existingOverride.content) === normalizeWorldInfoLineEndings(storedBody)
        ) {
            return;
        }

        this.store.set(
            DATA_NAMESPACES.WORLDINFO,
            key,
            opts.source ?? 'vfs',
            storedBody,
            { target: opts.target, staged: opts.staged },
        );
    }

    async appendFile(relPath: string, content: string, opts: VfsWriteOptions = {}): Promise<void> {
        const normalizedPath = toNormalizedAbsolutePath(relPath);
        const mount = await this.findMount(normalizedPath);
        if (!mount) {
            throw new VfsNotFoundError(normalizedPath);
        }
        await this.appendMount(mount, content, opts);
    }

    async appendMount(
        mount: ResolvedLoreFileMount,
        content: string,
        opts: VfsWriteOptions = {},
    ): Promise<void> {
        if (mount.perm === 'r') {
            throw new VfsReadOnlyError(
                mount.path,
                `Read-only @@file mount "${mount.path}" cannot be appended (perm=r).`,
            );
        }
        const current = this.currentStoredBody(mount.entry, opts);
        await this.writeMount(mount, `${current}${content}`, opts);
    }

    async editFile(
        relPath: string,
        oldText: string,
        newText: string,
        opts: VfsEditOptions = {},
    ): Promise<ToolEditResult> {
        const normalizedPath = toNormalizedAbsolutePath(relPath);
        const mount = await this.findMount(normalizedPath);
        if (!mount) {
            return {
                ok: false,
                code: 'ENOENT',
                path: normalizedPath,
                message: `@@file mount not found: ${normalizedPath}`,
            };
        }
        return await this.editMount(mount, oldText, newText, opts);
    }

    async editMount(
        mount: ResolvedLoreFileMount,
        oldText: string,
        newText: string,
        opts: VfsEditOptions = {},
    ): Promise<ToolEditResult> {
        if (mount.perm === 'r') {
            throw new VfsReadOnlyError(
                mount.path,
                `Read-only @@file mount "${mount.path}" cannot be edited (perm=r).`,
            );
        }

        const currentBody = this.currentStoredBody(mount.entry, opts);
        const ops = resolveEditOperations(oldText, newText, opts);
        const applied = applyTextEdits({
            path: mount.path,
            content: currentBody,
            edits: ops,
            lineOffset: 0,
        });

        if (!applied.ok || applied.updatedContent === undefined) {
            return applied;
        }

        const updatedBody = applied.updatedContent;
        if (normalizeWorldInfoLineEndings(updatedBody) === normalizeWorldInfoLineEndings(currentBody)) {
            return {
                ok: true,
                path: mount.path,
                message: `No changes applied to ${mount.path}`,
                replacements: 0,
                changedRanges: [],
                totalLines: countLines(currentBody),
                bytes: utf8ByteLength(currentBody),
            };
        }

        await this.writeMount(mount, updatedBody, opts);
        return {
            ok: true,
            path: mount.path,
            message:
                mount.writeMode === 'permanent'
                    ? `Permanently updated ${mount.path}`
                    : `Updated override for ${mount.path}`,
            replacements: applied.replacements,
            changedRanges: applied.changedRanges,
            totalLines: countLines(updatedBody),
            bytes: utf8ByteLength(updatedBody),
        };
    }

    async deleteFile(relPath: string, opts: VfsWriteOptions = {}): Promise<boolean> {
        const normalizedPath = toNormalizedAbsolutePath(relPath);
        const mount = await this.findMount(normalizedPath);
        if (!mount) {
            return false;
        }
        return await this.deleteMount(mount, opts);
    }

    async deleteMount(
        mount: ResolvedLoreFileMount,
        opts: VfsWriteOptions = {},
    ): Promise<boolean> {
        if (mount.perm === 'r') {
            throw new VfsReadOnlyError(
                mount.path,
                `Read-only @@file mount "${mount.path}" cannot be deleted (perm=r).`,
            );
        }
        if (mount.writeMode === 'permanent') {
            throw new VfsReadOnlyError(
                mount.path,
                `Permanent @@file mount "${mount.path}" cannot be deleted via VFS to protect the native World Info entry.`,
            );
        }

        return this.store.erase(
            DATA_NAMESPACES.WORLDINFO,
            worldInfoKey(mount.entry.world, mount.entry.uid),
            opts.source ?? 'vfs-delete',
            { target: opts.target, staged: opts.staged },
        );
    }

    async listFiles(opts?: VfsTargetOptions): Promise<VfsEntryStat[]> {
        const mounts = await this.loadMounts();
        const stats: VfsEntryStat[] = [];
        for (const mount of mounts.values()) {
            stats.push(this.buildMountStat(mount, opts));
        }
        return sortStats(stats);
    }

    async collectSearchDocs(opts?: VfsTargetOptions): Promise<VfsSearchDocument[]> {
        const mounts = await this.loadMounts();
        const docs: VfsSearchDocument[] = [];
        for (const mount of mounts.values()) {
            if (mount.perm === 'w') {
                // Write-only @@file entries must never leak content via search/grep.
                continue;
            }
            const normalizedEntry = mount.entry;
            const body = this.currentStoredBody(normalizedEntry, opts);
            docs.push({
                path: mount.path,
                title: normalizedEntry.comment || basenameOf(mount.path),
                content: body,
                contentLineOffset: 0,
                keys: (normalizedEntry.keys ?? []).join(' '),
                keysecondary: (normalizedEntry.keysecondary ?? []).join(' '),
                world: mount.book,
                uid: String(normalizedEntry.uid),
            });
        }
        return docs;
    }

    private hasDirectoryInMap(
        mounts: Map<string, ResolvedLoreFileMount>,
        normalizedDir: string,
    ): boolean {
        const prefix = normalizedDir === '/' ? '/' : `${normalizedDir}/`;
        for (const path of mounts.keys()) {
            if (path.startsWith(prefix)) {
                return true;
            }
        }
        return false;
    }

    private readOverrideEntry(entry: RawLoreEntry, opts?: VfsTargetOptions) {
        const key = worldInfoKey(entry.world, entry.uid);
        if (opts?.staged === false) {
            return this.store.get(DATA_NAMESPACES.WORLDINFO, key, { target: opts.target });
        }
        return this.store.getPending(DATA_NAMESPACES.WORLDINFO, key, { target: opts?.target });
    }

    private currentStoredBody(entry: RawLoreEntry, opts?: VfsTargetOptions): string {
        const raw = getWorldInfoBaseBody(entry);
        const override = this.readOverrideEntry(entry, opts);
        return override ? unescapeAt(override.content) : raw;
    }

    private buildMountStat(mount: ResolvedLoreFileMount, opts?: VfsTargetOptions): VfsEntryStat {
        const normalizedEntry = mount.entry;
        const override = this.readOverrideEntry(normalizedEntry, opts);
        const isReadable = mount.perm !== 'w';
        const body = isReadable ? this.currentStoredBody(normalizedEntry, opts) : '';
        const title = (normalizedEntry.comment ?? '').trim();
        const keys = (normalizedEntry.keys ?? []).map((k) => k.trim()).filter(Boolean);
        const keysecondary = (normalizedEntry.keysecondary ?? []).map((k) => k.trim()).filter(Boolean);

        return {
            path: mount.path,
            name: basenameOf(mount.path),
            kind: 'file',
            size: isReadable ? utf8ByteLength(body) : 0,
            writable: mount.perm === 'rw' || mount.perm === 'w',
            mount: LORE_FILE_MOUNT,
            source: override ? override.source : `lorebook:${mount.book}`,
            overridden: Boolean(override),
            ...(title ? { title } : {}),
            ...(keys.length > 0 ? { keys } : {}),
            ...(keysecondary.length > 0 ? { keysecondary } : {}),
        };
    }
}
