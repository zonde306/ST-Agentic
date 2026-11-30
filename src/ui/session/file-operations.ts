import { validatePresetFileName } from '@/core/config';
import type { MessageTarget } from '@/core/types';
import { isChatBaseWorkspacePath } from '@/core/vfs';
import { t } from '@/ui/i18n';
import type {
    AgenticUIServices,
    FileOverrideItem,
    FileStorageScope,
} from '@/ui/store';

export type FileDestinationScope =
    | 'workspace_docs'
    | 'workspace_shared'
    | 'preset'
    | 'global'
    | 'workspace_custom';

export type FileTransferMode = 'rename' | 'move' | 'copy';

export interface ResolvedFileTarget {
    fullPath: string;
    key: string;
    storageScope: FileStorageScope;
}

export type ResolveTargetResult =
    | { ok: true; value: ResolvedFileTarget }
    | { ok: false; error: string };

export function getFileDestinationScopeOptions(): readonly {
    value: FileDestinationScope;
    label: string;
}[] {
    return [
        { value: 'workspace_docs', label: t('会话规范 (/workspace/docs/ · 整局聊天保留)') },
        { value: 'workspace_shared', label: t('共享协作区 (/workspace/shared/ · 随重生成回退)') },
        { value: 'preset', label: t('预设参考 (/preset/ · 随预设导出)') },
        { value: 'global', label: t('全局规范 (/global/ · 跨聊天通用)') },
        { value: 'workspace_custom', label: t('自定义工作区路径 (/... · 如 memory/、scratch/)') },
    ];
}

export const RESERVED_BUILTIN_ROOTS = new Set([
    'state',
    'chat',
    'character',
    'persona',
    'lorebooks',
    'skills',
    'history',
    'side',
    'docs',
]);

export const RESERVED_EXACT_PATHS = new Set([
    '/output.md',
    '/global/variables.json',
    '/state/variables.json',
    '/chat/variables.json',
]);

function normalizePathWithLeadingSlash(rawPath: string): string {
    const trimmed = rawPath.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
    if (!trimmed) {
        return '/';
    }
    return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export function isBuiltinFileItem(item: FileOverrideItem): boolean {
    if (item.namespace !== 'files') {
        return true;
    }
    if (item.category !== 'instructions' && item.category !== 'workspace') {
        return true;
    }
    const normalized = normalizePathWithLeadingSlash(item.path).toLowerCase();
    if (RESERVED_EXACT_PATHS.has(normalized)) {
        return true;
    }
    const firstSegment = normalized.slice(1).split('/')[0] ?? '';
    if (RESERVED_BUILTIN_ROOTS.has(firstSegment)) {
        return true;
    }
    return false;
}

export function canManageFileItem(item: FileOverrideItem | null | undefined): boolean {
    if (!item || item.writable !== true) {
        return false;
    }
    return !isBuiltinFileItem(item);
}

export function resolveBasename(filePath: string): string {
    const clean = filePath.replace(/^\/+/, '');
    const idx = clean.lastIndexOf('/');
    return idx >= 0 ? clean.slice(idx + 1) || 'file.txt' : clean || 'file.txt';
}

export function resolveParentDir(filePath: string): string {
    const normalized = normalizePathWithLeadingSlash(filePath);
    const idx = normalized.lastIndexOf('/');
    if (idx <= 0) {
        return '/';
    }
    return normalized.slice(0, idx + 1);
}

export function sanitizeUploadedRelativePath(rawPath: string): string | null {
    const posix = rawPath.trim().replace(/\\/g, '/').replace(/[\0%#?]/g, '_');
    const rawSegs = posix.split('/');
    const safeSegs: string[] = [];
    for (const seg of rawSegs) {
        const cleaned = seg.trim();
        if (!cleaned || cleaned === '.' || cleaned === '..') {
            continue;
        }
        const noLeadingDots = cleaned.replace(/^\.+/, '');
        if (noLeadingDots) {
            safeSegs.push(noLeadingDots);
        }
    }
    return safeSegs.length > 0 ? safeSegs.join('/') : null;
}

export function validateUserRelativePath(
    rawPath: string,
): { ok: true; value: string } | { ok: false; error: string } {
    const trimmed = rawPath.trim();
    if (!trimmed) {
        return { ok: false, error: t('请输入合法的文件相对路径（不可为空）') };
    }
    if (trimmed.includes('\0') || /[%#?\\]/.test(trimmed)) {
        return { ok: false, error: t('路径不能包含 \\、%、#、? 或空字符') };
    }
    const normalized = trimmed.replace(/^\/+/, '');
    if (!normalized) {
        return { ok: false, error: t('请输入合法的文件相对路径（不可为空）') };
    }
    if (normalized.endsWith('/')) {
        return { ok: false, error: t('路径不能以 "/" 结尾') };
    }
    const segs = normalized.split('/');
    for (const seg of segs) {
        const cleanSeg = seg.trim();
        if (!cleanSeg) {
            return { ok: false, error: t('路径不能包含空的 "/" 分段') };
        }
        if (cleanSeg === '.' || cleanSeg === '..') {
            return { ok: false, error: t('路径不能包含 "." 或 ".."') };
        }
        if (cleanSeg.startsWith('.')) {
            return { ok: false, error: t('文件或目录名不能以 "." 开头') };
        }
    }
    return { ok: true, value: segs.map((s) => s.trim()).join('/') };
}

function formatPresetValidationError(err: string): string {
    if (err.includes('120')) {
        return t('预设文件路径长度不能超过 120 个字符');
    }
    if (err.includes('start with "."')) {
        return t('预设文件或目录名不能以 "." 开头');
    }
    if (err.includes('traversal')) {
        return t('预设路径不能包含 "." 或 ".."');
    }
    if (err.includes('empty')) {
        return t('预设路径不能包含空的 "/" 分段');
    }
    if (err.includes('start or end')) {
        return t('预设路径不能以 "/" 开头或结尾');
    }
    if (err.includes('cannot contain')) {
        return t('预设路径不能包含 \\、%、#、? 或空字符');
    }
    return t('请输入合法的预设文件路径');
}

export function resolveTargetPathAndScope(
    scope: FileDestinationScope,
    rawRelPath: string,
    branchWideOverride: boolean,
    options?: { sanitizeForUpload?: boolean },
): ResolveTargetResult {
    let safeRel: string;
    if (options?.sanitizeForUpload) {
        const sanitized = sanitizeUploadedRelativePath(rawRelPath);
        if (!sanitized) {
            return { ok: false, error: t('文件路径不合法') };
        }
        safeRel = sanitized;
    } else {
        const validated = validateUserRelativePath(rawRelPath);
        if (!validated.ok) {
            return validated;
        }
        safeRel = validated.value;
    }

    const lowerRel = safeRel.toLowerCase();

    if (scope === 'preset') {
        const rel = lowerRel.startsWith('preset/') ? safeRel.slice('preset/'.length) : safeRel;
        if (!rel) {
            return { ok: false, error: t('请输入预设文件路径') };
        }
        const presetErr = validatePresetFileName(rel);
        if (presetErr) {
            return { ok: false, error: formatPresetValidationError(presetErr) };
        }
        return {
            ok: true,
            value: { fullPath: `/preset/${rel}`, key: rel, storageScope: 'preset' },
        };
    }

    if (scope === 'global') {
        const rel = lowerRel.startsWith('global/') ? safeRel.slice('global/'.length) : safeRel;
        if (!rel) {
            return { ok: false, error: t('请输入全局文件路径') };
        }
        if (rel.toLowerCase() === 'variables.json') {
            return { ok: false, error: t('不能覆盖内置全局变量路径 /global/variables.json') };
        }
        return {
            ok: true,
            value: { fullPath: `/global/${rel}`, key: rel, storageScope: 'global' },
        };
    }

    if (scope === 'workspace_shared') {
        const rel = lowerRel.startsWith('workspace/shared/')
            ? safeRel.slice('workspace/shared/'.length)
            : lowerRel.startsWith('shared/')
                ? safeRel.slice('shared/'.length)
                : safeRel;
        if (!rel) {
            return { ok: false, error: t('请输入共享协作区文件路径') };
        }
        const key = `workspace/shared/${rel}`;
        return {
            ok: true,
            value: {
                fullPath: `/${key}`,
                key,
                storageScope: branchWideOverride ? 'chat_base' : 'chat_branch',
            },
        };
    }

    if (scope === 'workspace_docs') {
        const stripped = lowerRel.startsWith('workspace/') ? safeRel.slice('workspace/'.length) : safeRel;
        if (!stripped) {
            return { ok: false, error: t('请输入规范文档路径') };
        }
        const strippedLower = stripped.toLowerCase();
        if (strippedLower === 'agents.md') {
            return {
                ok: true,
                value: {
                    fullPath: '/workspace/AGENTS.md',
                    key: 'workspace/AGENTS.md',
                    storageScope: 'chat_base',
                },
            };
        }
        const rel = strippedLower.startsWith('docs/') ? stripped.slice('docs/'.length) : stripped;
        if (!rel) {
            return { ok: false, error: t('请输入规范文档路径') };
        }
        const key = `workspace/docs/${rel}`;
        return {
            ok: true,
            value: {
                fullPath: `/${key}`,
                key,
                storageScope: 'chat_base',
            },
        };
    }

    // workspace_custom
    const firstSeg = (safeRel.split('/')[0] ?? '').toLowerCase();
    if (firstSeg === 'preset') {
        return { ok: false, error: t('预设文件请将目标保存位置切换为“预设参考 (/preset/)”') };
    }
    if (firstSeg === 'global') {
        return { ok: false, error: t('全局文件请将目标保存位置切换为“全局规范 (/global/)”') };
    }
    if (RESERVED_BUILTIN_ROOTS.has(firstSeg)) {
        return { ok: false, error: t('目标路径属于系统内置挂载目录，禁止写入') };
    }
    if (lowerRel === 'output.md') {
        return { ok: false, error: t('不能覆盖内置输出路径 /output.md') };
    }

    const fullPath = `/${safeRel}`;
    return {
        ok: true,
        value: {
            fullPath,
            key: safeRel,
            storageScope:
                isChatBaseWorkspacePath(fullPath) || branchWideOverride ? 'chat_base' : 'chat_branch',
        },
    };
}

export function inferScopeAndRelPath(item: FileOverrideItem): {
    scope: FileDestinationScope;
    relPath: string;
    branchWide: boolean;
} {
    const normalized = normalizePathWithLeadingSlash(item.path);
    const lower = normalized.toLowerCase();

    if (item.storageScope === 'preset' || lower.startsWith('/preset/')) {
        return {
            scope: 'preset',
            relPath: lower.startsWith('/preset/') ? normalized.slice('/preset/'.length) : normalized.slice(1),
            branchWide: true,
        };
    }

    if (item.storageScope === 'global' || lower.startsWith('/global/')) {
        return {
            scope: 'global',
            relPath: lower.startsWith('/global/') ? normalized.slice('/global/'.length) : normalized.slice(1),
            branchWide: true,
        };
    }

    if (lower === '/workspace/agents.md') {
        return {
            scope: 'workspace_docs',
            relPath: 'AGENTS.md',
            branchWide: true,
        };
    }

    if (lower.startsWith('/workspace/docs/')) {
        return {
            scope: 'workspace_docs',
            relPath: normalized.slice('/workspace/docs/'.length),
            branchWide: true,
        };
    }

    if (lower.startsWith('/workspace/shared/')) {
        return {
            scope: 'workspace_shared',
            relPath: normalized.slice('/workspace/shared/'.length),
            branchWide: item.storageScope === 'chat_base',
        };
    }

    return {
        scope: 'workspace_custom',
        relPath: normalized.slice(1),
        branchWide: item.storageScope === 'chat_base',
    };
}

export function buildUploadTargetForFile(input: {
    scope: FileDestinationScope;
    subdir: string;
    rawFileName: string;
    branchWide: boolean;
    singleFileNameOverride?: string;
}): ResolveTargetResult {
    let cleanSubdir = '';
    const trimmedSubdir = input.subdir.trim();
    if (trimmedSubdir) {
        const strippedSubdir = trimmedSubdir.replace(/^\/+|\/+$/g, '');
        if (strippedSubdir) {
            const subdirRes = validateUserRelativePath(strippedSubdir);
            if (!subdirRes.ok) {
                return { ok: false, error: t('子目录路径不合法：{error}', { error: subdirRes.error }) };
            }
            cleanSubdir = subdirRes.value;
        }
    }

    let fileRelPath: string;
    if (input.singleFileNameOverride !== undefined && input.singleFileNameOverride.trim() !== '') {
        const overrideRes = validateUserRelativePath(input.singleFileNameOverride);
        if (!overrideRes.ok) {
            return overrideRes;
        }
        fileRelPath = overrideRes.value;
    } else {
        const sanitized = sanitizeUploadedRelativePath(input.rawFileName);
        if (!sanitized) {
            return { ok: false, error: t('文件名不合法') };
        }
        fileRelPath = sanitized;
    }

    const joined = cleanSubdir ? `${cleanSubdir}/${fileRelPath}` : fileRelPath;
    return resolveTargetPathAndScope(input.scope, joined, input.branchWide);
}

export function buildRenamedPath(
    item: FileOverrideItem,
    newFileName: string,
): ResolveTargetResult {
    if (!canManageFileItem(item)) {
        return { ok: false, error: t('内置或只读文件不支持重命名') };
    }
    const trimmed = newFileName.trim();
    if (!trimmed) {
        return { ok: false, error: t('请输入新的文件名') };
    }
    if (trimmed.includes('/') || trimmed.includes('\\')) {
        return { ok: false, error: t('重命名仅支持修改文件名；如需变更目录或保存位置，请使用“移动”') };
    }
    if (trimmed === '.' || trimmed === '..') {
        return { ok: false, error: t('文件名不能为 "." 或 ".."') };
    }
    if (trimmed.startsWith('.')) {
        return { ok: false, error: t('文件名不能以 "." 开头') };
    }
    if (trimmed.includes('\0') || /[%#?]/.test(trimmed)) {
        return { ok: false, error: t('文件名不能包含 %、#、? 或空字符') };
    }

    const parentDir = resolveParentDir(item.path);
    const fullNewPath = `${parentDir}${trimmed}`;
    const lowerFull = fullNewPath.toLowerCase();

    if (item.storageScope === 'preset' || item.path.toLowerCase().startsWith('/preset/')) {
        const rel = lowerFull.startsWith('/preset/') ? fullNewPath.slice('/preset/'.length) : fullNewPath.slice(1);
        return resolveTargetPathAndScope('preset', rel, true);
    }

    if (item.storageScope === 'global' || item.path.toLowerCase().startsWith('/global/')) {
        const rel = lowerFull.startsWith('/global/') ? fullNewPath.slice('/global/'.length) : fullNewPath.slice(1);
        return resolveTargetPathAndScope('global', rel, true);
    }

    const rel = fullNewPath.replace(/^\/+/, '');
    return resolveTargetPathAndScope('workspace_custom', rel, item.storageScope === 'chat_base');
}

export function suggestCopyRelPath(relPath: string): string {
    const clean = relPath.replace(/^\/+/, '');
    if (!clean) {
        return 'file-copy';
    }
    const slashIdx = clean.lastIndexOf('/');
    const dir = slashIdx >= 0 ? clean.slice(0, slashIdx + 1) : '';
    const base = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
    const dotIdx = base.lastIndexOf('.');
    if (dotIdx > 0) {
        const stem = base.slice(0, dotIdx);
        const ext = base.slice(dotIdx);
        return `${dir}${stem}-copy${ext}`;
    }
    return `${dir}${base}-copy`;
}

export function replaceDirectoryKeepingBasename(relPath: string, nextDir: string): string {
    const cleanNext = nextDir.trim().replace(/^\/+|\/+$/g, '');
    const base = resolveBasename(relPath);
    return cleanNext ? `${cleanNext}/${base}` : base;
}

export function collectExistingDirectories(
    items: readonly FileOverrideItem[],
    scope: FileDestinationScope,
): string[] {
    const dirs = new Set<string>();
    if (scope === 'workspace_custom') {
        dirs.add('memory');
        dirs.add('scratch');
    }

    for (const item of items) {
        if (!canManageFileItem(item)) {
            continue;
        }
        const inferred = inferScopeAndRelPath(item);
        if (inferred.scope !== scope) {
            continue;
        }
        const cleanRel = inferred.relPath.replace(/^\/+/, '');
        const slashIdx = cleanRel.lastIndexOf('/');
        if (slashIdx > 0) {
            dirs.add(cleanRel.slice(0, slashIdx));
        }
    }

    return Array.from(dirs).sort((a, b) => a.localeCompare(b));
}

export async function executeFileTransfer(
    services: Pick<AgenticUIServices, 'saveFileOrOverride' | 'deleteFileOrOverride'>,
    input: {
        mode: FileTransferMode;
        source: FileOverrideItem;
        destination: ResolvedFileTarget;
        content: string;
        target: MessageTarget;
    },
): Promise<FileOverrideItem> {
    if (!canManageFileItem(input.source)) {
        throw new Error(t('内置或只读文件不支持重命名、移动或复制'));
    }

    const sourcePath = normalizePathWithLeadingSlash(input.source.path);
    const destPath = normalizePathWithLeadingSlash(input.destination.fullPath);
    const sourceScope = input.source.storageScope;
    const destScope = input.destination.storageScope;

    if (destPath === sourcePath && destScope === sourceScope) {
        throw new Error(t('目标路径与当前文件相同，请修改目标位置或路径'));
    }

    if (input.mode === 'copy') {
        return await services.saveFileOrOverride({
            path: input.destination.fullPath,
            namespace: 'files',
            key: input.destination.key,
            content: input.content,
            target: input.target,
            storageScope: input.destination.storageScope,
        });
    }

    // move or rename
    if (destPath === sourcePath) {
        if (sourceScope === 'chat_base' && destScope === 'chat_branch') {
            await services.deleteFileOrOverride({
                path: input.source.path,
                namespace: input.source.namespace,
                key: input.source.key,
                target: input.source.target,
                storageScope: input.source.storageScope,
            });
            return await services.saveFileOrOverride({
                path: input.destination.fullPath,
                namespace: 'files',
                key: input.destination.key,
                content: input.content,
                target: input.target,
                storageScope: 'chat_branch',
            });
        }
        // chat_branch -> chat_base: saveFileOrOverride (store.setBase) sweeps branch layers automatically.
        return await services.saveFileOrOverride({
            path: input.destination.fullPath,
            namespace: 'files',
            key: input.destination.key,
            content: input.content,
            target: input.target,
            storageScope: input.destination.storageScope,
        });
    }

    // Different path: save destination first so failure preserves source, then remove source.
    const saved = await services.saveFileOrOverride({
        path: input.destination.fullPath,
        namespace: 'files',
        key: input.destination.key,
        content: input.content,
        target: input.target,
        storageScope: input.destination.storageScope,
    });

    await services.deleteFileOrOverride({
        path: input.source.path,
        namespace: input.source.namespace,
        key: input.source.key,
        target: input.source.target,
        storageScope: input.source.storageScope,
    });

    return saved;
}
