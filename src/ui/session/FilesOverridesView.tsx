import { diffLines } from 'diff';
import type { TargetedEvent } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { MessageTarget } from '@/core/types';
import {
    Badge,
    Button,
    CodeEditor,
    type ContextMenuDescriptor,
    DiffViewer,
    type DiffViewerLine,
    EmptyState,
    FormField,
    MasterDetailLayout,
    SegmentedControl,
    SelectInput,
    ShadowModal,
    TextInput,
    ToggleSwitch,
    useContextMenuTrigger,
} from '@/ui/components';
import {
    IconCheck,
    IconClose,
    IconCopy,
    IconEdit,
    IconExport,
    IconEye,
    IconFiles,
    IconFolder,
    IconImport,
    IconPlus,
    IconRefresh,
    IconTrash,
} from '@/ui/components/Icons';
import type {
    ConsoleViewProps,
    FileOverrideCategory,
    FileOverrideItem,
} from '@/ui/store';
import { isChatBaseWorkspacePath, isInstructionIndexPath } from '@/core/vfs';
import { t, useI18n } from '@/ui/i18n';
import {
    type FileDestinationScope,
    type FileTransferMode,
    type ResolveTargetResult,
    buildRenamedPath,
    buildUploadTargetForFile,
    canManageFileItem,
    collectExistingDirectories,
    executeFileTransfer,
    getFileDestinationScopeOptions,
    inferScopeAndRelPath,
    replaceDirectoryKeepingBasename,
    resolveBasename,
    resolveParentDir,
    resolveTargetPathAndScope,
    suggestCopyRelPath,
} from './file-operations';
import {
    copyTextToClipboard,
    downloadTextFile,
    formatBytes,
    getCategoryLabel,
    getCategoryTone,
    useStoreSlice,
} from './shared';

type CategoryFilter = 'all' | FileOverrideCategory;
type EditorViewMode = 'edit' | 'diff';

function getCategoryFilters(): readonly { id: CategoryFilter; label: string }[] {
    return [
        { id: 'all', label: t('全部') },
        { id: 'instructions', label: t('规范与文档') },
        { id: 'workspace', label: t('工作区') },
        { id: 'variables', label: t('变量') },
        { id: 'worldinfo', label: t('世界书临时改动') },
        { id: 'message', label: t('输出 (/output.md)') },
    ];
}

function getDefaultAgentsMdTemplate(): string {
    return [
        t('# Agent 工作规范索引 (AGENTS.md)'),
        '',
        t('## 核心硬性规范（始终生效）'),
        t('- 严格遵守世界观与角色设定，禁止抢写 {{user}} 的发言与内心想法。'),
        t('- 输出前必须核对 `/state/variables.json` 中的最新状态并在 `/output.md` 保持格式一致。'),
        '',
        t('## 按需参考文档（仅在涉及对应场景时调用 read_file 读取）'),
        t('- 文风与禁用词规范：`docs/writing-style.md`（若在本目录则对应 `/workspace/docs/writing-style.md`）'),
        t('- 特殊战斗或数值判定：`docs/combat-rules.md`'),
        '',
    ].join('\n');
}

function resolveMimeType(filePath: string): string {
    const lower = filePath.toLowerCase();
    if (lower.endsWith('.json')) {
        return 'application/json;charset=utf-8';
    }
    if (lower.endsWith('.md')) {
        return 'text/markdown;charset=utf-8';
    }
    return 'text/plain;charset=utf-8';
}

function inferLanguageHint(
    item: FileOverrideItem,
): 'json' | 'javascript' | 'markdown' | 'yaml' | 'regex' | 'text' {
    if (item.category === 'variables' || item.path.endsWith('.json')) {
        return 'json';
    }
    if (
        item.category === 'message'
        || item.path === '/output.md'
        || item.path.endsWith('/output.md')
        || item.path.endsWith('.md')
    ) {
        return 'markdown';
    }
    if (item.path.endsWith('.js') || item.path.endsWith('.ts')) {
        return 'javascript';
    }
    if (item.path.endsWith('.yaml') || item.path.endsWith('.yml')) {
        return 'yaml';
    }
    return 'text';
}

function splitDiffChunkLines(value: string): string[] {
    if (!value) {
        return [];
    }
    const parts = value.split('\n');
    if (parts.length > 0 && parts[parts.length - 1] === '') {
        parts.pop();
    }
    return parts;
}

function buildDiffRows(baseContent: string, currentContent: string): {
    rows: DiffViewerLine[];
    addedCount: number;
    removedCount: number;
} {
    const changes = diffLines(baseContent, currentContent, { stripTrailingCr: true });
    const rows: DiffViewerLine[] = [];
    let addedCount = 0;
    let removedCount = 0;

    for (const part of changes) {
        const lines = splitDiffChunkLines(part.value);
        if (part.added) {
            addedCount += lines.length;
            for (const text of lines) {
                rows.push({ type: 'add', text });
            }
        } else if (part.removed) {
            removedCount += lines.length;
            for (const text of lines) {
                rows.push({ type: 'del', text });
            }
        } else {
            for (const text of lines) {
                rows.push({ type: 'ctx', text });
            }
        }
    }

    return { rows, addedCount, removedCount };
}

function matchDeepLinkItem(item: FileOverrideItem, filePath: string): boolean {
    return item.path === filePath || item.id === filePath || item.key === filePath;
}

function canDeleteFileItem(item: FileOverrideItem | null | undefined): boolean {
    return Boolean(
        item
        && item.writable
        && (item.overridden
            || item.storageScope === 'chat_base'
            || item.storageScope === 'preset'
            || item.storageScope === 'global'
            || item.category === 'workspace'
            || item.category === 'instructions'),
    );
}

interface FileOverrideRowProps {
    item: FileOverrideItem;
    isActive: boolean;
    isMobile: boolean;
    isTargetMatch: boolean;
    onSelect: (item: FileOverrideItem) => void;
    getContextMenu: (item: FileOverrideItem) => ContextMenuDescriptor;
}

function FileOverrideRow({
    item,
    isActive,
    isMobile,
    isTargetMatch,
    onSelect,
    getContextMenu,
}: FileOverrideRowProps) {
    const ctxProps = useContextMenuTrigger(() => getContextMenu(item));

    return (
        <button
            type="button"
            class={
                isActive && !isMobile
                    ? 'ag-list-item ag-list-item-active'
                    : 'ag-list-item'
            }
            data-file-item-id={item.id}
            data-file-path={item.path}
            onClick={() => onSelect(item)}
            {...ctxProps}
        >
            <div class="ag-row" style={{ justifyContent: 'space-between', minWidth: 0, width: '100%' }}>
                <span
                    class="ag-list-item-title ag-mono"
                    style={{
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                    }}
                    title={item.path}
                >
                    {item.path}
                </span>
                <span style={{ flexShrink: 0 }}>
                    <Badge tone={getCategoryTone(item.category)}>
                        {getCategoryLabel(item.category)}
                    </Badge>
                </span>
            </div>
            <div class="ag-list-item-meta">
                <span
                    style={{
                        minWidth: 0,
                        flexShrink: 0,
                        maxWidth: '42%',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                    }}
                    title={item.source}
                >
                    {item.source}
                </span>
                <span
                    class="ag-row"
                    style={{
                        gap: '4px',
                        minWidth: 0,
                        flex: '0 1 auto',
                        overflow: 'hidden',
                    }}
                >
                    {isInstructionIndexPath(item.path) ? (
                        <span style={{ flexShrink: 0 }}>
                            <Badge tone="primary">{t('索引')}</Badge>
                        </span>
                    ) : null}
                    {isTargetMatch ? (
                        <span style={{ flexShrink: 0 }}>
                            <Badge tone="primary">{t('定位')}</Badge>
                        </span>
                    ) : null}
                    {item.renderedOnlyOverride ? (
                        <span style={{ flexShrink: 0 }}>
                            <Badge tone="warning">{t('仅模板展开')}</Badge>
                        </span>
                    ) : null}
                    <Badge tone={item.overridden ? 'success' : 'neutral'} title={item.layerLabel}>
                        {item.layerLabel}
                    </Badge>
                </span>
            </div>
        </button>
    );
}

export function isUnmodifiedWorldInfoItem(item: FileOverrideItem): boolean {
    if (item.category !== 'worldinfo') {
        return false;
    }
    if (!item.overridden) {
        return true;
    }
    if (item.baseContent !== undefined) {
        return item.content.replace(/\r\n/g, '\n') === item.baseContent.replace(/\r\n/g, '\n');
    }
    return false;
}

export function filterVisibleFileOverrideItems(
    items: readonly FileOverrideItem[],
    scopedTarget?: MessageTarget,
): FileOverrideItem[] {
    const baseFiltered = items.filter((item) => !isUnmodifiedWorldInfoItem(item));
    const messageItems = baseFiltered.filter((item) => item.category === 'message');
    if (messageItems.length <= 1) {
        return baseFiltered;
    }

    let keptMessageItem: FileOverrideItem | undefined;
    if (scopedTarget) {
        keptMessageItem =
            messageItems.find(
                (item) =>
                    item.target.messageId === scopedTarget.messageId
                    && item.target.swipeId === scopedTarget.swipeId,
            )
            ?? messageItems.find((item) => item.target.messageId === scopedTarget.messageId);
    }
    if (!keptMessageItem) {
        keptMessageItem = messageItems.reduce((latest, candidate) => {
            if (candidate.target.messageId !== latest.target.messageId) {
                return candidate.target.messageId > latest.target.messageId ? candidate : latest;
            }
            return candidate.target.swipeId > latest.target.swipeId ? candidate : latest;
        });
    }

    return baseFiltered.filter(
        (item) => item.category !== 'message' || item === keptMessageItem,
    );
}

export function FilesOverridesView({ store, isMobile }: ConsoleViewProps) {
    const { locale } = useI18n();
    const categoryFilters = useMemo(() => getCategoryFilters(), [locale]);
    const destinationScopeOptions = useMemo(() => getFileDestinationScopeOptions(), [locale]);
    const deepLink = useStoreSlice(store, (s) => s.deepLink);
    const activeTarget = useStoreSlice(store, (s) => s.activeTarget);

    const [items, setItems] = useState<FileOverrideItem[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [errorText, setErrorText] = useState<string | null>(null);

    const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
    const [searchQuery, setSearchQuery] = useState('');
    const [scopeByTarget, setScopeByTarget] = useState<boolean>(
        () => deepLink.messageId !== undefined,
    );
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [detailOpen, setDetailOpen] = useState(false);
    const [viewMode, setViewMode] = useState<EditorViewMode>(
        () => deepLink.viewMode ?? 'edit',
    );
    const [draftContent, setDraftContent] = useState('');

    const [createModalOpen, setCreateModalOpen] = useState(false);
    const [createScope, setCreateScope] = useState<FileDestinationScope>('workspace_docs');
    const [newRelPath, setNewRelPath] = useState('');
    const [newBranchWide, setNewBranchWide] = useState(true);
    const [createError, setCreateError] = useState<string | null>(null);
    const [dragActive, setDragActive] = useState(false);

    const [uploadModalOpen, setUploadModalOpen] = useState(false);
    const [uploadScope, setUploadScope] = useState<FileDestinationScope>('workspace_docs');
    const [uploadSubdir, setUploadSubdir] = useState('');
    const [uploadBranchWide, setUploadBranchWide] = useState(true);
    const [pendingUploadFiles, setPendingUploadFiles] = useState<File[]>([]);
    const [uploadSingleName, setUploadSingleName] = useState('');
    const [uploadError, setUploadError] = useState<string | null>(null);
    const [uploadDropActive, setUploadDropActive] = useState(false);

    const [transferModalMode, setTransferModalMode] = useState<FileTransferMode | null>(null);
    const [transferTargetItem, setTransferTargetItem] = useState<FileOverrideItem | null>(null);
    const [transferSourceScope, setTransferSourceScope] = useState<FileDestinationScope>('workspace_docs');
    const [transferSourceRelPath, setTransferSourceRelPath] = useState('');
    const [transferScope, setTransferScope] = useState<FileDestinationScope>('workspace_docs');
    const [transferRelPath, setTransferRelPath] = useState('');
    const [transferRenameInput, setTransferRenameInput] = useState('');
    const [transferBranchWide, setTransferBranchWide] = useState(true);
    const [transferPathTouched, setTransferPathTouched] = useState(false);
    const [transferError, setTransferError] = useState<string | null>(null);

    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const lastDeepLinkSigRef = useRef<string>('');
    const consumedDeepLinkFileRef = useRef<string | null>(null);
    const selectedIdRef = useRef<string | null>(selectedId);
    selectedIdRef.current = selectedId;

    const effectiveTarget: MessageTarget = useMemo(
        () => ({
            messageId: deepLink.messageId ?? activeTarget.messageId,
            swipeId: deepLink.swipeId ?? activeTarget.swipeId,
        }),
        [activeTarget.messageId, activeTarget.swipeId, deepLink.messageId, deepLink.swipeId],
    );

    const loadFiles = useCallback(
        async (targetArg?: MessageTarget) => {
            setLoading(true);
            setErrorText(null);
            try {
                const fetched = filterVisibleFileOverrideItems(
                    await store.services.listFilesAndOverrides(targetArg),
                    targetArg,
                );
                setItems(fetched);
                setSelectedId((prev) => {
                    if (prev && fetched.some((item) => item.id === prev)) {
                        return prev;
                    }
                    return fetched[0]?.id ?? null;
                });
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                setErrorText(t('加载文件与改动列表失败：{error}', { error: msg }));
            } finally {
                setLoading(false);
            }
        },
        [store],
    );

    useEffect(() => {
        void loadFiles(scopeByTarget ? effectiveTarget : undefined);
    }, [effectiveTarget, loadFiles, scopeByTarget]);

    // Sync viewMode, scope, and selected item when deepLink updates.
    useEffect(() => {
        const sig = JSON.stringify({
            messageId: deepLink.messageId,
            swipeId: deepLink.swipeId,
            filePath: deepLink.filePath,
            viewMode: deepLink.viewMode,
        });
        if (sig === lastDeepLinkSigRef.current) {
            return;
        }
        lastDeepLinkSigRef.current = sig;

        if (deepLink.viewMode) {
            setViewMode(deepLink.viewMode);
        }
        if (deepLink.messageId !== undefined) {
            setScopeByTarget(true);
        }
        if (deepLink.filePath) {
            setCategoryFilter('all');
            consumedDeepLinkFileRef.current = null;
            const matched =
                items.find(
                    (item) =>
                        matchDeepLinkItem(item, deepLink.filePath!)
                        && (deepLink.messageId === undefined || item.target.messageId === deepLink.messageId)
                        && (deepLink.swipeId === undefined || item.target.swipeId === deepLink.swipeId),
                )
                ?? items.find((item) => matchDeepLinkItem(item, deepLink.filePath!));
            if (matched) {
                consumedDeepLinkFileRef.current = deepLink.filePath;
                setSelectedId(matched.id);
                setDetailOpen(true);
            }
        } else {
            consumedDeepLinkFileRef.current = null;
            if (deepLink.messageId !== undefined && items.length > 0) {
                const byMessage = items.find((item) => item.target.messageId === deepLink.messageId);
                if (byMessage) {
                    setSelectedId(byMessage.id);
                }
            }
        }
    }, [deepLink, items]);

    // If deepLink.filePath arrived before `items` finished loading, select once items arrive.
    useEffect(() => {
        if (
            !deepLink.filePath
            || items.length === 0
            || consumedDeepLinkFileRef.current === deepLink.filePath
        ) {
            return;
        }
        const matched =
            items.find(
                (item) =>
                    matchDeepLinkItem(item, deepLink.filePath!)
                    && (deepLink.messageId === undefined || item.target.messageId === deepLink.messageId)
                    && (deepLink.swipeId === undefined || item.target.swipeId === deepLink.swipeId),
            )
            ?? items.find((item) => matchDeepLinkItem(item, deepLink.filePath!));
        if (matched) {
            consumedDeepLinkFileRef.current = deepLink.filePath;
            if (selectedIdRef.current !== matched.id) {
                setCategoryFilter('all');
                setSelectedId(matched.id);
            }
            setDetailOpen(true);
        }
    }, [deepLink.filePath, deepLink.messageId, deepLink.swipeId, items]);

    const filteredItems = useMemo(() => {
        const query = searchQuery.trim().toLowerCase();
        return items.filter((item) => {
            if (isUnmodifiedWorldInfoItem(item)) {
                return false;
            }
            if (categoryFilter !== 'all' && item.category !== categoryFilter) {
                return false;
            }
            if (!query) {
                return true;
            }
            return (
                item.path.toLowerCase().includes(query)
                || item.source.toLowerCase().includes(query)
                || item.layerLabel.toLowerCase().includes(query)
            );
        });
    }, [categoryFilter, items, searchQuery]);

    const selectedItem = useMemo(
        () => filteredItems.find((item) => item.id === selectedId)
            ?? items.find((item) => item.id === selectedId)
            ?? filteredItems[0]
            ?? null,
        [filteredItems, items, selectedId],
    );

    useEffect(() => {
        setDraftContent(selectedItem?.content ?? '');
    }, [selectedItem?.id, selectedItem?.content]);

    const hasUnsavedChanges = Boolean(
        selectedItem && draftContent !== selectedItem.content,
    );

    const diffSummary = useMemo(() => {
        if (!selectedItem || viewMode !== 'diff') {
            return null;
        }
        return buildDiffRows(selectedItem.baseContent ?? '', draftContent);
    }, [draftContent, selectedItem, viewMode]);

    const handleSelectItem = (item: FileOverrideItem) => {
        setSelectedId(item.id);
        setDetailOpen(true);
    };

    const handleSave = async () => {
        if (!selectedItem || !selectedItem.writable || saving) {
            return;
        }
        setSaving(true);
        try {
            const saved = await store.services.saveFileOrOverride({
                path: selectedItem.path,
                namespace: selectedItem.namespace,
                key: selectedItem.key,
                content: draftContent,
                target: selectedItem.target,
                storageScope: selectedItem.storageScope,
            });
            if (isUnmodifiedWorldInfoItem(saved)) {
                const nextItems = items.filter((item) => item.id !== selectedItem.id);
                setItems(nextItems);
                setDetailOpen(false);
                setSelectedId((prev) => (prev === selectedItem.id ? (nextItems[0]?.id ?? null) : prev));
                store.pushToast(
                    t('内容与世界书原文一致，已移出改动列表：{path}', { path: saved.path }),
                    'primary',
                );
                return;
            }
            setItems((prev) =>
                prev.map((item) => (item.id === selectedItem.id ? { ...item, ...saved } : item)),
            );
            setDraftContent(saved.content);
            store.pushToast(
                t('已保存至 {layer}：{path}', { layer: saved.layerLabel, path: saved.path }),
                'success',
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(t('保存失败：{error}', { error: msg }), 'error');
        } finally {
            setSaving(false);
        }
    };

    const handleCopy = async (targetItem: FileOverrideItem | null = selectedItem) => {
        if (!targetItem) {
            return;
        }
        const text = targetItem.id === selectedItem?.id ? draftContent : targetItem.content;
        const ok = await copyTextToClipboard(text);
        store.pushToast(
            ok
                ? t('已复制 {path} 内容到剪贴板', { path: targetItem.path })
                : t('剪贴板不可用，复制失败'),
            ok ? 'success' : 'warning',
        );
    };

    const handleCopyPath = async (targetItem: FileOverrideItem) => {
        const ok = await copyTextToClipboard(targetItem.path);
        store.pushToast(
            ok ? t('已复制路径：{path}', { path: targetItem.path }) : t('剪贴板不可用，复制失败'),
            ok ? 'success' : 'warning',
        );
    };

    const handleDownloadSelected = (targetItem: FileOverrideItem | null = selectedItem) => {
        if (!targetItem) {
            return;
        }
        const text = targetItem.id === selectedItem?.id ? draftContent : targetItem.content;
        const filename = resolveBasename(targetItem.path);
        const ok = downloadTextFile(filename, text, resolveMimeType(targetItem.path));
        store.pushToast(
            ok ? t('已导出 {filename}', { filename }) : t('当前环境不支持文件导出'),
            ok ? 'success' : 'warning',
        );
    };

    const handleExportBundle = () => {
        if (filteredItems.length === 0) {
            store.pushToast(t('当前筛选结果为空，暂无可导出文件'), 'warning');
            return;
        }
        const bundle = {
            version: 1,
            exportedAt: new Date().toISOString(),
            files: filteredItems.map((item) => ({
                path: item.path,
                category: item.category,
                storageScope: item.storageScope,
                source: item.source,
                content: item.id === selectedItem?.id ? draftContent : item.content,
            })),
        };
        const ok = downloadTextFile(
            'agentic-files-bundle.json',
            JSON.stringify(bundle, null, 2),
            'application/json;charset=utf-8',
        );
        store.pushToast(
            ok
                ? t('已导出 {count} 个文件打包 JSON', { count: filteredItems.length })
                : t('当前环境不支持文件导出'),
            ok ? 'success' : 'warning',
        );
    };

    const resolveDefaultScopeFromFilter = useCallback((): FileDestinationScope => {
        if (categoryFilter === 'workspace') {
            return 'workspace_shared';
        }
        return 'workspace_docs';
    }, [categoryFilter]);

    const handleOpenCreateModal = () => {
        const defaultScope = resolveDefaultScopeFromFilter();
        setCreateScope(defaultScope);
        setNewRelPath('');
        setNewBranchWide(defaultScope !== 'workspace_shared');
        setCreateError(null);
        setCreateModalOpen(true);
    };

    const handleCreateFile = async () => {
        const resolved = resolveTargetPathAndScope(createScope, newRelPath, newBranchWide);
        if (!resolved.ok) {
            setCreateError(resolved.error);
            return;
        }
        const target = resolved.value;
        try {
            setSaving(true);
            setCreateError(null);
            const initialContent = isInstructionIndexPath(target.fullPath)
                ? getDefaultAgentsMdTemplate()
                : '';
            const saved = await store.services.saveFileOrOverride({
                path: target.fullPath,
                namespace: 'files',
                key: target.key,
                content: initialContent,
                target: effectiveTarget,
                storageScope: target.storageScope,
            });
            await loadFiles(scopeByTarget ? effectiveTarget : undefined);
            if (categoryFilter !== 'all' && saved.category !== categoryFilter) {
                setCategoryFilter('all');
            }
            setSelectedId(saved.id);
            setDetailOpen(true);
            setViewMode('edit');
            setCreateModalOpen(false);
            store.pushToast(t('已创建 {path}', { path: saved.path }), 'success');
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            setCreateError(msg);
        } finally {
            setSaving(false);
        }
    };

    const handleQuickCreateAgentsMd = async () => {
        try {
            setSaving(true);
            setCreateError(null);
            const existing = items.find((item) => item.path.toLowerCase() === '/workspace/agents.md');
            if (existing) {
                setSelectedId(existing.id);
                setDetailOpen(true);
                setCreateModalOpen(false);
                store.pushToast(t('已定位到现有的 /workspace/AGENTS.md'), 'primary');
                return;
            }
            const saved = await store.services.saveFileOrOverride({
                path: '/workspace/AGENTS.md',
                namespace: 'files',
                key: 'workspace/AGENTS.md',
                content: getDefaultAgentsMdTemplate(),
                target: effectiveTarget,
                storageScope: 'chat_base',
            });
            await loadFiles(scopeByTarget ? effectiveTarget : undefined);
            setCategoryFilter('all');
            setSelectedId(saved.id);
            setDetailOpen(true);
            setViewMode('edit');
            setCreateModalOpen(false);
            store.pushToast(t('已创建规范索引模板 /workspace/AGENTS.md'), 'success');
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            setCreateError(msg);
        } finally {
            setSaving(false);
        }
    };

    const appendUploadFiles = useCallback((incoming: FileList | File[]) => {
        const list = Array.from(incoming);
        if (list.length === 0) {
            return;
        }
        setPendingUploadFiles((prev) => {
            const seen = new Set(prev.map((f) => `${f.name}::${f.size}::${f.lastModified}`));
            const next = [...prev];
            for (const file of list) {
                const sig = `${file.name}::${file.size}::${file.lastModified}`;
                if (!seen.has(sig)) {
                    seen.add(sig);
                    next.push(file);
                }
            }
            if (next.length === 1) {
                const relRaw =
                    (next[0] as File & { webkitRelativePath?: string }).webkitRelativePath
                    || next[0].name;
                if (prev.length === 0) {
                    setUploadSingleName(relRaw);
                }
            } else {
                setUploadSingleName('');
            }
            return next;
        });
        setUploadError(null);
    }, []);

    const handleOpenUploadModal = useCallback(
        (options?: {
            scope?: FileDestinationScope;
            branchWide?: boolean;
            initialFiles?: FileList | File[];
        }) => {
            const defaultScope = options?.scope ?? resolveDefaultScopeFromFilter();
            const initialList = options?.initialFiles ? Array.from(options.initialFiles) : [];
            setUploadScope(defaultScope);
            setUploadSubdir('');
            setUploadBranchWide(options?.branchWide ?? defaultScope !== 'workspace_shared');
            setPendingUploadFiles(initialList);
            if (initialList.length === 1) {
                const relRaw =
                    (initialList[0] as File & { webkitRelativePath?: string }).webkitRelativePath
                    || initialList[0].name;
                setUploadSingleName(relRaw);
            } else {
                setUploadSingleName('');
            }
            setUploadError(null);
            setUploadDropActive(false);
            setUploadModalOpen(true);
        },
        [resolveDefaultScopeFromFilter],
    );

    const handleRemovePendingUploadFile = (index: number) => {
        setPendingUploadFiles((prev) => {
            const next = prev.filter((_, idx) => idx !== index);
            if (next.length === 1) {
                const relRaw =
                    (next[0] as File & { webkitRelativePath?: string }).webkitRelativePath
                    || next[0].name;
                setUploadSingleName(relRaw);
            } else {
                setUploadSingleName('');
            }
            return next;
        });
        setUploadError(null);
    };

    const handleFileInputChange = (event: TargetedEvent<HTMLInputElement, Event>) => {
        const list = event.currentTarget.files;
        if (list && list.length > 0) {
            appendUploadFiles(list);
            setUploadModalOpen(true);
        }
        event.currentTarget.value = '';
    };

    const existingPathSet = useMemo(
        () => new Set(items.map((item) => item.path.toLowerCase())),
        [items],
    );

    const uploadEntries = useMemo(() => {
        const singleOverride = pendingUploadFiles.length === 1 ? uploadSingleName : undefined;
        const resolvedList = pendingUploadFiles.map((file) => {
            const rawFileName =
                (file as File & { webkitRelativePath?: string }).webkitRelativePath
                || file.name;
            const resolved = buildUploadTargetForFile({
                scope: uploadScope,
                subdir: uploadSubdir,
                rawFileName,
                branchWide: uploadBranchWide,
                singleFileNameOverride: singleOverride,
            });
            return { file, rawFileName, resolved };
        });

        const pathCounts = new Map<string, number>();
        for (const entry of resolvedList) {
            if (entry.resolved.ok) {
                const key = entry.resolved.value.fullPath.toLowerCase();
                pathCounts.set(key, (pathCounts.get(key) ?? 0) + 1);
            }
        }

        return resolvedList.map((entry) => {
            if (!entry.resolved.ok) {
                return {
                    ...entry,
                    duplicateError: null as string | null,
                    willOverwrite: false,
                };
            }
            const lowerPath = entry.resolved.value.fullPath.toLowerCase();
            const isDuplicate = (pathCounts.get(lowerPath) ?? 0) > 1;
            return {
                ...entry,
                duplicateError: isDuplicate ? t('本次上传列表中存在重复的目标路径') : null,
                willOverwrite: existingPathSet.has(lowerPath),
            };
        });
    }, [
        existingPathSet,
        locale,
        pendingUploadFiles,
        uploadBranchWide,
        uploadScope,
        uploadSingleName,
        uploadSubdir,
    ]);

    const uploadHasBlockingError = useMemo(
        () => uploadEntries.some((entry) => !entry.resolved.ok || Boolean(entry.duplicateError)),
        [uploadEntries],
    );

    const uploadExistingDirs = useMemo(
        () => collectExistingDirectories(items, uploadScope),
        [items, uploadScope],
    );

    const handleConfirmUpload = async () => {
        if (pendingUploadFiles.length === 0) {
            setUploadError(t('请先选择或拖拽至少一个本地文件'));
            return;
        }
        if (uploadHasBlockingError) {
            setUploadError(t('请先修正标红的无效或重复目标路径后再上传'));
            return;
        }

        let lastSaved: FileOverrideItem | null = null;
        let successCount = 0;
        const failures: string[] = [];

        setSaving(true);
        setUploadError(null);
        try {
            for (const entry of uploadEntries) {
                if (!entry.resolved.ok) {
                    failures.push(`${entry.file.name}: ${entry.resolved.error}`);
                    continue;
                }
                try {
                    const content = await entry.file.text();
                    const saved = await store.services.saveFileOrOverride({
                        path: entry.resolved.value.fullPath,
                        namespace: 'files',
                        key: entry.resolved.value.key,
                        content,
                        target: effectiveTarget,
                        storageScope: entry.resolved.value.storageScope,
                    });
                    lastSaved = saved;
                    successCount += 1;
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    failures.push(`${entry.file.name}: ${msg}`);
                }
            }

            await loadFiles(scopeByTarget ? effectiveTarget : undefined);
            if (lastSaved) {
                if (categoryFilter !== 'all' && lastSaved.category !== categoryFilter) {
                    setCategoryFilter('all');
                }
                setSelectedId(lastSaved.id);
                setDetailOpen(true);
                setViewMode('edit');
            }
            if (successCount > 0) {
                store.pushToast(
                    successCount === 1 && lastSaved
                        ? t('已上传 {path}', { path: lastSaved.path })
                        : t('已成功上传 {count} 个文件', { count: successCount }),
                    'success',
                );
            }
            if (failures.length > 0) {
                const errMsg = t('部分文件上传失败：{error}', { error: failures[0] });
                setUploadError(errMsg);
                store.pushToast(errMsg, 'error');
            } else {
                setUploadModalOpen(false);
                setPendingUploadFiles([]);
                setUploadSingleName('');
            }
        } finally {
            setSaving(false);
        }
    };

    const canManageSelected = canManageFileItem(selectedItem);
    const activeTransferItem = transferTargetItem ?? selectedItem;

    const handleOpenTransferModal = (
        mode: FileTransferMode,
        targetItem: FileOverrideItem | null = selectedItem,
    ) => {
        if (!targetItem || !canManageFileItem(targetItem)) {
            return;
        }
        const inferred = inferScopeAndRelPath(targetItem);
        setTransferTargetItem(targetItem);
        setTransferSourceScope(inferred.scope);
        setTransferSourceRelPath(inferred.relPath);
        setTransferScope(inferred.scope);
        setTransferBranchWide(inferred.branchWide);
        setTransferRenameInput(resolveBasename(targetItem.path));
        setTransferRelPath(mode === 'copy' ? suggestCopyRelPath(inferred.relPath) : inferred.relPath);
        setTransferPathTouched(false);
        setTransferError(null);
        setTransferModalMode(mode);
    };

    const transferPreview: ResolveTargetResult | null = useMemo(() => {
        if (!activeTransferItem || !transferModalMode) {
            return null;
        }
        if (transferModalMode === 'rename') {
            return buildRenamedPath(activeTransferItem, transferRenameInput);
        }
        return resolveTargetPathAndScope(transferScope, transferRelPath, transferBranchWide);
    }, [
        activeTransferItem,
        locale,
        transferBranchWide,
        transferModalMode,
        transferRelPath,
        transferRenameInput,
        transferScope,
    ]);

    const transferIsSameTarget = Boolean(
        activeTransferItem
        && transferPreview?.ok
        && transferPreview.value.fullPath === activeTransferItem.path
        && transferPreview.value.storageScope === activeTransferItem.storageScope,
    );

    const transferWillOverwrite = Boolean(
        activeTransferItem
        && transferPreview?.ok
        && !transferIsSameTarget
        && items.some(
            (item) =>
                item.path.toLowerCase() === transferPreview.value.fullPath.toLowerCase()
                && item.id !== activeTransferItem.id,
        ),
    );

    const transferExistingDirs = useMemo(
        () => collectExistingDirectories(items, transferScope),
        [items, transferScope],
    );

    const handleConfirmTransfer = async () => {
        if (!activeTransferItem || !transferModalMode || !transferPreview || saving) {
            return;
        }
        if (!transferPreview.ok) {
            setTransferError(transferPreview.error);
            return;
        }
        if (transferIsSameTarget) {
            setTransferError(t('目标路径与当前文件相同，请修改目标位置或路径'));
            return;
        }

        const isOperatingOnSelected = activeTransferItem.id === selectedItem?.id;
        const contentToTransfer = isOperatingOnSelected
            ? draftContent
            : activeTransferItem.content;

        setSaving(true);
        setTransferError(null);
        try {
            const sourcePath = activeTransferItem.path;
            const saved = await executeFileTransfer(store.services, {
                mode: transferModalMode,
                source: activeTransferItem,
                destination: transferPreview.value,
                content: contentToTransfer,
                target: effectiveTarget,
            });
            await loadFiles(scopeByTarget ? effectiveTarget : undefined);
            if (isOperatingOnSelected || !hasUnsavedChanges) {
                if (categoryFilter !== 'all' && saved.category !== categoryFilter) {
                    setCategoryFilter('all');
                }
                setSelectedId(saved.id);
                if (isOperatingOnSelected) {
                    setDetailOpen(true);
                    setViewMode('edit');
                    setDraftContent(saved.content);
                }
            }
            setTransferModalMode(null);
            setTransferTargetItem(null);
            store.pushToast(
                transferModalMode === 'rename'
                    ? t('已重命名：{from} → {to}', { from: sourcePath, to: saved.path })
                    : transferModalMode === 'move'
                        ? t('已移动：{from} → {to}', { from: sourcePath, to: saved.path })
                        : t('已复制文件：{from} → {to}', { from: sourcePath, to: saved.path }),
                'success',
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            setTransferError(msg);
        } finally {
            setSaving(false);
        }
    };

    const canDeleteSelected = canDeleteFileItem(selectedItem);

    const handleRequestRestoreOrDelete = (targetItem: FileOverrideItem | null = selectedItem) => {
        if (!targetItem || !canDeleteFileItem(targetItem)) {
            return;
        }
        const isWorldInfo = targetItem.category === 'worldinfo';
        const isVariables = targetItem.category === 'variables';
        const isOperatingOnSelected = targetItem.id === selectedItem?.id;
        store.openModal({
            kind: 'confirm',
            title: isWorldInfo
                ? t('确认恢复世界书原文')
                : isVariables
                    ? t('确认清除当前分支的变量改动')
                    : t('确认删除文件'),
            message: isWorldInfo
                ? t('确定清除 {path} 在 {layer} 的临时改动并恢复世界书原文吗？', {
                      path: targetItem.path,
                      layer: targetItem.layerLabel,
                  })
                : isVariables
                    ? t('确定清除 {path} 在 {layer} 的变量改动吗？', {
                          path: targetItem.path,
                          layer: targetItem.layerLabel,
                      })
                    : t('确定永久删除 {path}（{layer}）吗？', {
                          path: targetItem.path,
                          layer: targetItem.layerLabel,
                      }),
            confirmLabel: isWorldInfo ? t('恢复原文') : t('确认删除'),
            cancelLabel: t('取消'),
            tone: 'danger',
            onConfirm: async () => {
                await store.services.deleteFileOrOverride({
                    path: targetItem.path,
                    namespace: targetItem.namespace,
                    key: targetItem.key,
                    target: targetItem.target,
                    storageScope: targetItem.storageScope,
                });
                await loadFiles(scopeByTarget ? effectiveTarget : undefined);
                if (isOperatingOnSelected) {
                    setDetailOpen(false);
                }
                store.pushToast(
                    isWorldInfo
                        ? t('已清除临时改动并恢复世界书原文：{path}', { path: targetItem.path })
                        : t('已移除：{path}', { path: targetItem.path }),
                    'warning',
                );
            },
        });
    };

    const worldinfoOverrideItems = useMemo(
        () => filteredItems.filter((item) => item.category === 'worldinfo' && item.overridden && item.writable),
        [filteredItems],
    );

    const handleBatchRestoreWorldInfo = () => {
        if (worldinfoOverrideItems.length === 0 || saving) {
            return;
        }
        const targets = [...worldinfoOverrideItems];
        const renderedOnlyCount = targets.filter((item) => item.renderedOnlyOverride).length;
        store.openModal({
            kind: 'confirm',
            title: t('确认批量恢复世界书原文'),
            message:
                renderedOnlyCount > 0
                    ? t(
                          '确定清除当前列表中 {count} 条世界书临时改动（其中 {renderedOnly} 条仅包含宏/模板展开结果）并恢复原文内容吗？',
                          { count: targets.length, renderedOnly: renderedOnlyCount },
                      )
                    : t('确定清除当前列表中 {count} 条世界书临时改动并恢复原文内容吗？', {
                          count: targets.length,
                      }),
            confirmLabel: t('批量恢复原文'),
            cancelLabel: t('取消'),
            tone: 'danger',
            onConfirm: async () => {
                setSaving(true);
                try {
                    let cleared = 0;
                    for (const targetItem of targets) {
                        await store.services.deleteFileOrOverride({
                            path: targetItem.path,
                            namespace: targetItem.namespace,
                            key: targetItem.key,
                            target: targetItem.target,
                            storageScope: targetItem.storageScope,
                        });
                        cleared += 1;
                    }
                    await loadFiles(scopeByTarget ? effectiveTarget : undefined);
                    setDetailOpen(false);
                    store.pushToast(
                        t('已批量清除 {count} 条世界书临时改动并恢复原文', { count: cleared }),
                        'warning',
                    );
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    store.pushToast(t('批量恢复失败：{error}', { error: msg }), 'error');
                } finally {
                    setSaving(false);
                }
            },
        });
    };

    const previewResolvedCreate = useMemo(
        () => resolveTargetPathAndScope(createScope, newRelPath, newBranchWide),
        [createScope, locale, newBranchWide, newRelPath],
    );

    const masterPane = (
        <div
            class="ag-stack-v"
            style={{
                padding: '10px',
                gap: '10px',
                outline: dragActive ? '2px dashed var(--primary)' : undefined,
                outlineOffset: '-4px',
                borderRadius: '8px',
            }}
            onDragOver={(e) => {
                e.preventDefault();
                if (!dragActive) {
                    setDragActive(true);
                }
            }}
            onDragLeave={() => {
                setDragActive(false);
            }}
            onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
                    handleOpenUploadModal({ initialFiles: e.dataTransfer.files });
                }
            }}
        >
            <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".md,.txt,.json,.yaml,.yml,.csv,.xml,text/*"
                style={{ display: 'none' }}
                onChange={handleFileInputChange}
            />

            <div class="ag-row-wrap" style={{ justifyContent: 'space-between' }}>
                <div class="ag-row-wrap" style={{ gap: '6px' }}>
                    {categoryFilters.map((cat) => (
                        <Button
                            key={cat.id}
                            size="sm"
                            variant={categoryFilter === cat.id ? 'primary' : 'secondary'}
                            active={categoryFilter === cat.id}
                            onClick={() => setCategoryFilter(cat.id)}
                        >
                            {cat.label}
                        </Button>
                    ))}
                </div>
                <Button
                    size="sm"
                    variant="ghost"
                    icon={<IconRefresh size={14} />}
                    ariaLabel={t('刷新文件列表')}
                    title={t('刷新文件列表')}
                    loading={loading}
                    onClick={() => void loadFiles(scopeByTarget ? effectiveTarget : undefined)}
                />
            </div>

            <div class="ag-row-wrap" style={{ gap: '6px' }}>
                <div style={{ flex: '1 1 160px', minWidth: 0 }}>
                    <TextInput
                        type="search"
                        value={searchQuery}
                        placeholder={t('搜索路径 / 来源 / 保存位置...')}
                        ariaLabel={t('搜索文件或改动')}
                        onInput={setSearchQuery}
                    />
                </div>
                <Button
                    size="sm"
                    variant={scopeByTarget ? 'primary' : 'secondary'}
                    active={scopeByTarget}
                    title={t('切换仅看当前回复进度，或查看全部保存位置')}
                    onClick={() => setScopeByTarget((prev) => !prev)}
                >
                    {scopeByTarget
                        ? t('当前进度 #{messageId}#{swipeId}', {
                              messageId: effectiveTarget.messageId,
                              swipeId: effectiveTarget.swipeId,
                          })
                        : t('全部文件')}
                </Button>
            </div>

            <div class="ag-row-wrap" style={{ gap: '6px' }}>
                <Button
                    size="sm"
                    variant="primary"
                    icon={<IconPlus size={14} />}
                    onClick={handleOpenCreateModal}
                >
                    {t('新建')}
                </Button>
                <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconImport size={14} />}
                    loading={saving}
                    title={t('上传本地文件并指定保存位置（或直接拖拽文件到列表）')}
                    onClick={() => handleOpenUploadModal()}
                >
                    {t('导入')}
                </Button>
                <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconExport size={14} />}
                    disabled={filteredItems.length === 0}
                    title={t('将当前筛选结果导出为 JSON 打包文件')}
                    onClick={handleExportBundle}
                >
                    {t('导出包')}
                </Button>
                {worldinfoOverrideItems.length > 0 ? (
                    <Button
                        size="sm"
                        variant="danger"
                        icon={<IconTrash size={14} />}
                        loading={saving}
                        title={t('批量清除当前列表中的世界书临时改动并恢复原文')}
                        onClick={handleBatchRestoreWorldInfo}
                    >
                        {t('批量恢复世界书原文 ({count})', {
                            count: worldinfoOverrideItems.length,
                        })}
                    </Button>
                ) : null}
            </div>

            {dragActive ? (
                <div class="ag-banner ag-banner-primary">
                    {t('松开鼠标即可选择上传目标位置并导入文件')}
                </div>
            ) : null}

            {errorText ? <div class="ag-banner ag-banner-error">{errorText}</div> : null}

            {loading && items.length === 0 ? (
                <EmptyState
                    icon={<IconFolder size={20} />}
                    title={t('正在加载文件与临时改动...')}
                />
            ) : filteredItems.length === 0 ? (
                <EmptyState
                    icon={<IconFolder size={20} />}
                    title={t('暂无匹配的文件或改动')}
                    description={t('可切换分类筛选、取消当前进度限定，或在聊天中产生变量或世界书改动后再查看。')}
                />
            ) : (
                <div class="ag-list" style={{ padding: 0 }}>
                    {filteredItems.map((item) => {
                        const isActive = selectedItem?.id === item.id;
                        const isTargetMatch =
                            deepLink.messageId !== undefined
                            && item.target.messageId === deepLink.messageId;
                        return (
                            <FileOverrideRow
                                key={item.id}
                                item={item}
                                isActive={isActive}
                                isMobile={isMobile}
                                isTargetMatch={isTargetMatch}
                                onSelect={handleSelectItem}
                                getContextMenu={(targetItem) => {
                                    const manageable = canManageFileItem(targetItem);
                                    const deletable = canDeleteFileItem(targetItem);
                                    const deleteLabel =
                                        targetItem.category === 'worldinfo'
                                            ? t('恢复世界书原文')
                                            : targetItem.category === 'variables'
                                                ? t('清除变量改动')
                                                : t('删除文件');
                                    return {
                                        ariaLabel: t('文件 {path} 操作菜单', {
                                            path: targetItem.path,
                                        }),
                                        headerLabel: targetItem.path,
                                        items: [
                                            {
                                                id: 'open_edit',
                                                label: t('打开编辑'),
                                                icon: <IconEdit size={14} />,
                                                onSelect: () => {
                                                    setSelectedId(targetItem.id);
                                                    setViewMode('edit');
                                                    setDetailOpen(true);
                                                },
                                            },
                                            {
                                                id: 'open_diff',
                                                label: t('查看改动对比 (Diff)'),
                                                icon: <IconEye size={14} />,
                                                onSelect: () => {
                                                    setSelectedId(targetItem.id);
                                                    setViewMode('diff');
                                                    setDetailOpen(true);
                                                },
                                            },
                                            ...(manageable
                                                ? [
                                                      {
                                                          id: 'rename',
                                                          label: t('重命名'),
                                                          icon: <IconEdit size={14} />,
                                                          disabled: saving,
                                                          separatorBefore: true,
                                                          onSelect: () =>
                                                              handleOpenTransferModal('rename', targetItem),
                                                      },
                                                      {
                                                          id: 'move',
                                                          label: t('移动位置'),
                                                          icon: <IconFolder size={14} />,
                                                          disabled: saving,
                                                          onSelect: () =>
                                                              handleOpenTransferModal('move', targetItem),
                                                      },
                                                      {
                                                          id: 'copy_file',
                                                          label: t('复制文件（创建副本）'),
                                                          icon: <IconFiles size={14} />,
                                                          disabled: saving,
                                                          onSelect: () =>
                                                              handleOpenTransferModal('copy', targetItem),
                                                      },
                                                  ]
                                                : []),
                                            {
                                                id: 'copy_path',
                                                label: t('复制文件路径'),
                                                icon: <IconCopy size={14} />,
                                                separatorBefore: true,
                                                onSelect: () => void handleCopyPath(targetItem),
                                            },
                                            {
                                                id: 'copy_content',
                                                label: t('复制文件内容'),
                                                icon: <IconCopy size={14} />,
                                                onSelect: () => void handleCopy(targetItem),
                                            },
                                            {
                                                id: 'export_file',
                                                label: t('导出单文件'),
                                                icon: <IconExport size={14} />,
                                                onSelect: () => handleDownloadSelected(targetItem),
                                            },
                                            {
                                                id: 'delete_restore',
                                                label: deleteLabel,
                                                icon: <IconTrash size={14} />,
                                                danger: true,
                                                separatorBefore: true,
                                                disabled: !deletable || saving,
                                                onSelect: () =>
                                                    handleRequestRestoreOrDelete(targetItem),
                                            },
                                        ],
                                    };
                                }}
                            />
                        );
                    })}
                </div>
            )}
        </div>
    );

    const detailPane = selectedItem ? (
        <div
            class="ag-stack-v"
            style={{
                padding: isMobile ? '12px' : '14px',
                height: '100%',
                minHeight: 0,
            }}
        >
            <div
                class="ag-card"
                style={{ flexShrink: 0 }}
            >
                <div class="ag-card-header">
                    <div class="ag-card-headings" style={{ minWidth: 0, flex: '1 1 220px' }}>
                        <div
                            class="ag-card-title ag-mono"
                            style={{ wordBreak: 'break-all' }}
                        >
                            {selectedItem.path}
                        </div>
                        <div class="ag-card-subtitle ag-row-wrap" style={{ marginTop: '4px' }}>
                            <Badge tone={getCategoryTone(selectedItem.category)}>
                                {getCategoryLabel(selectedItem.category)}
                            </Badge>
                            <span>{t('归属位置：{layer}', { layer: selectedItem.layerLabel })}</span>
                            <span>{t('来源：{source}', { source: selectedItem.source })}</span>
                            <Badge tone={selectedItem.overridden ? 'success' : 'neutral'}>
                                {selectedItem.overridden ? t('已修改') : t('原始内容')}
                            </Badge>
                            {selectedItem.renderedOnlyOverride ? (
                                <Badge tone="warning">{t('仅模板展开')}</Badge>
                            ) : null}
                            {hasUnsavedChanges ? (
                                <Badge tone="warning">{t('未保存修改')}</Badge>
                            ) : null}
                        </div>
                    </div>

                    <div class="ag-card-actions">
                        <SegmentedControl<EditorViewMode>
                            ariaLabel={t('视图模式')}
                            value={viewMode}
                            options={[
                                { value: 'edit', label: t('编辑') },
                                { value: 'diff', label: t('改动对比') },
                            ]}
                            onChange={setViewMode}
                        />
                    </div>
                </div>

                <div
                    class="ag-card-body ag-row-wrap"
                    style={{
                        padding: '10px 14px',
                        justifyContent: 'space-between',
                    }}
                >
                    <div class="ag-row-wrap">
                        <Button
                            variant="primary"
                            size="sm"
                            icon={<IconCheck size={14} />}
                            disabled={!selectedItem.writable || saving || !hasUnsavedChanges}
                            loading={saving}
                            onClick={() => void handleSave()}
                        >
                            {t('保存')}
                        </Button>
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<IconCopy size={14} />}
                            title={t('复制当前文件内容到剪贴板')}
                            onClick={() => void handleCopy()}
                        >
                            {t('复制内容')}
                        </Button>
                        {canManageSelected ? (
                            <>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    icon={<IconEdit size={14} />}
                                    disabled={saving}
                                    onClick={() => handleOpenTransferModal('rename')}
                                >
                                    {t('重命名')}
                                </Button>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    icon={<IconFolder size={14} />}
                                    disabled={saving}
                                    onClick={() => handleOpenTransferModal('move')}
                                >
                                    {t('移动')}
                                </Button>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    icon={<IconFiles size={14} />}
                                    disabled={saving}
                                    onClick={() => handleOpenTransferModal('copy')}
                                >
                                    {t('复制文件')}
                                </Button>
                            </>
                        ) : null}
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<IconExport size={14} />}
                            onClick={() => handleDownloadSelected()}
                        >
                            {t('导出')}
                        </Button>
                        <Button
                            variant="danger"
                            size="sm"
                            icon={<IconTrash size={14} />}
                            disabled={!canDeleteSelected}
                            onClick={() => handleRequestRestoreOrDelete()}
                        >
                            {selectedItem.category === 'worldinfo'
                                ? t('恢复原文')
                                : selectedItem.category === 'variables'
                                    ? t('清除改动')
                                    : t('删除')}
                        </Button>
                    </div>
                    {!selectedItem.writable ? (
                        <Badge tone="neutral">{t('只读文件')}</Badge>
                    ) : null}
                </div>
                {selectedItem.renderedOnlyOverride ? (
                    <div
                        class="ag-banner ag-banner-warning"
                        style={{ margin: '0 14px 12px 14px', fontSize: '12px' }}
                    >
                        {t('这条临时改动的内容只是世界书原文经过宏/模板展开后的静态文本，并没有实质修改；继续保留会冻结原书中的动态模板效果，建议点击“恢复原文”。')}
                    </div>
                ) : null}
            </div>

            {viewMode === 'edit' ? (
                <div style={{ flex: '1 1 auto', minHeight: 0 }}>
                    <CodeEditor
                        key={selectedItem.id}
                        value={draftContent}
                        onChange={setDraftContent}
                        label={t('正在编辑：{path}', { path: selectedItem.path })}
                        languageHint={inferLanguageHint(selectedItem)}
                        readOnly={!selectedItem.writable}
                        rows={14}
                        minHeight={isMobile ? '240px' : '340px'}
                    />
                </div>
            ) : (
                <div
                    class="ag-card"
                    style={{
                        flex: '1 1 auto',
                        minHeight: '220px',
                        display: 'flex',
                        flexDirection: 'column',
                    }}
                >
                    <div class="ag-card-header">
                        <div class="ag-card-headings">
                            <span class="ag-card-title">{t('原始内容 vs 当前改动')}</span>
                            <span class="ag-card-subtitle">
                                {selectedItem.baseContent
                                    ? t('原文对照 ({layer})', { layer: selectedItem.layerLabel })
                                    : t('无原文对照（展示新增或修改内容）')}
                            </span>
                        </div>
                    </div>
                    <div class="ag-card-body ag-diffv-host" data-files-diff="true">
                        <DiffViewer
                            key={selectedItem.id}
                            class="ag-diffv-fill"
                            lines={diffSummary?.rows ?? []}
                            emptyText={
                                <div class="ag-banner ag-banner-neutral">
                                    {t('当前内容与原文完全一致，暂无改动。')}
                                </div>
                            }
                        />
                    </div>
                </div>
            )}
        </div>
    ) : null;

    return (
        <>
            <MasterDetailLayout
                isMobile={isMobile}
                detailOpen={detailOpen}
                onDetailOpenChange={setDetailOpen}
                detailTitle={selectedItem?.path ?? t('文件详情')}
                emptyDetailTitle={t('选择左侧文件或改动条目')}
                emptyDetailDescription={t('可在这里查看、编辑、对比与导入导出工作区文档、AGENTS.md 规范、状态变量 (/state/variables.json)、世界书临时改动及当前回复正文 (/output.md)。')}
                master={masterPane}
                detail={detailPane}
            />

            <ShadowModal
                open={createModalOpen}
                title={t('新建或导入规范与工作区文件')}
                maxWidth="480px"
                onClose={() => setCreateModalOpen(false)}
                footer={
                    <>
                        <Button variant="secondary" onClick={() => setCreateModalOpen(false)}>
                            {t('取消')}
                        </Button>
                        <Button
                            variant="secondary"
                            icon={<IconImport size={14} />}
                            loading={saving}
                            onClick={() => {
                                setCreateModalOpen(false);
                                handleOpenUploadModal({
                                    scope: createScope,
                                    branchWide: newBranchWide,
                                });
                                fileInputRef.current?.click();
                            }}
                        >
                            {t('导入本地文件到这里')}
                        </Button>
                        <Button
                            variant="primary"
                            icon={<IconPlus size={14} />}
                            loading={saving}
                            onClick={() => void handleCreateFile()}
                        >
                            {t('创建文件')}
                        </Button>
                    </>
                }
            >
                <div class="ag-stack-v">
                    <div class="ag-banner ag-banner-neutral">
                        <div class="ag-row-wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                            <span style={{ fontSize: '12px' }}>
                                {t('推荐结构：薄索引')}{' '}
                                <span class="ag-mono">/workspace/AGENTS.md</span>{' '}
                                {t('+ 按需子文档')}{' '}
                                <span class="ag-mono">/workspace/docs/*.md</span>
                            </span>
                            <Button
                                size="sm"
                                variant="secondary"
                                loading={saving}
                                onClick={() => void handleQuickCreateAgentsMd()}
                            >
                                {t('一键创建 AGENTS.md 模板')}
                            </Button>
                        </div>
                    </div>

                    <FormField label={t('目标保存位置')}>
                        <SelectInput<FileDestinationScope>
                            value={createScope}
                            options={destinationScopeOptions}
                            ariaLabel={t('目标保存位置')}
                            onChange={(val) => {
                                setCreateScope(val);
                                setNewBranchWide(val !== 'workspace_shared');
                                setCreateError(null);
                            }}
                        />
                    </FormField>

                    <FormField
                        label={t('相对路径')}
                        required
                        error={createError ?? undefined}
                        hint={
                            previewResolvedCreate.ok
                                ? t('最终文件路径：{path}', {
                                      path: previewResolvedCreate.value.fullPath,
                                  })
                                : newRelPath.trim()
                                    ? previewResolvedCreate.error
                                    : createScope === 'workspace_custom'
                                        ? t('例如：memory/outline.md、scratch/notes.md')
                                        : t('例如：AGENTS.md、writing-style.md、combat/rules.md')
                        }
                    >
                        <TextInput
                            className="ag-mono"
                            value={newRelPath}
                            placeholder={
                                createScope === 'workspace_shared'
                                    ? 'handoff.md'
                                    : createScope === 'workspace_custom'
                                        ? 'memory/outline.md'
                                        : t('AGENTS.md 或 writing-style.md')
                            }
                            onInput={(val) => {
                                setNewRelPath(val);
                                setCreateError(null);
                            }}
                        />
                    </FormField>

                    {createScope === 'workspace_shared'
                    || (createScope === 'workspace_custom'
                        && !(previewResolvedCreate.ok && isChatBaseWorkspacePath(previewResolvedCreate.value.fullPath))) ? (
                        <ToggleSwitch
                            checked={newBranchWide}
                            label={t('整局聊天保留（切换回复版本 / 重生成时保留）')}
                            description={t('关闭时会跟随当前消息分支回退；规范索引与 docs/** 始终整局保留。')}
                            onChange={setNewBranchWide}
                        />
                    ) : null}
                </div>
            </ShadowModal>

            <ShadowModal
                open={uploadModalOpen}
                title={t('上传 / 导入本地文件')}
                maxWidth="520px"
                onClose={() => {
                    if (!saving) {
                        setUploadModalOpen(false);
                    }
                }}
                footer={
                    <>
                        <Button
                            variant="secondary"
                            disabled={saving}
                            onClick={() => setUploadModalOpen(false)}
                        >
                            {t('取消')}
                        </Button>
                        <Button
                            variant="primary"
                            icon={<IconImport size={14} />}
                            disabled={pendingUploadFiles.length === 0 || uploadHasBlockingError}
                            loading={saving}
                            onClick={() => void handleConfirmUpload()}
                        >
                            {t('开始上传 ({count})', { count: pendingUploadFiles.length })}
                        </Button>
                    </>
                }
            >
                <div class="ag-stack-v">
                    <FormField label={t('目标保存位置')}>
                        <SelectInput<FileDestinationScope>
                            value={uploadScope}
                            options={destinationScopeOptions}
                            ariaLabel={t('上传目标保存位置')}
                            onChange={(val) => {
                                setUploadScope(val);
                                setUploadBranchWide(val !== 'workspace_shared');
                                setUploadError(null);
                            }}
                        />
                    </FormField>

                    <FormField
                        label={t('目标子目录（可选）')}
                        hint={t('留空则直接放入所选位置的根目录；支持多级子目录如 lore/faction')}
                    >
                        <TextInput
                            className="ag-mono"
                            value={uploadSubdir}
                            ariaLabel={t('目标子目录')}
                            placeholder={
                                uploadScope === 'workspace_custom'
                                    ? t('例如：memory 或 scratch/drafts')
                                    : t('例如：guides 或 characters')
                            }
                            onInput={(val) => {
                                setUploadSubdir(val);
                                setUploadError(null);
                            }}
                        />
                    </FormField>

                    {uploadExistingDirs.length > 0 ? (
                        <div class="ag-row-wrap" style={{ gap: '6px', alignItems: 'center' }}>
                            <span style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
                                {t('快捷目录：')}
                            </span>
                            <Button
                                size="sm"
                                variant={uploadSubdir.trim() === '' ? 'primary' : 'secondary'}
                                active={uploadSubdir.trim() === ''}
                                onClick={() => {
                                    setUploadSubdir('');
                                    setUploadError(null);
                                }}
                            >
                                {t('根目录')}
                            </Button>
                            {uploadExistingDirs.map((dir) => {
                                const active = uploadSubdir.trim().replace(/^\/+|\/+$/g, '') === dir;
                                return (
                                    <Button
                                        key={dir}
                                        size="sm"
                                        variant={active ? 'primary' : 'secondary'}
                                        active={active}
                                        onClick={() => {
                                            setUploadSubdir(dir);
                                            setUploadError(null);
                                        }}
                                    >
                                        {dir}
                                    </Button>
                                );
                            })}
                        </div>
                    ) : null}

                    {uploadScope === 'workspace_shared' || uploadScope === 'workspace_custom' ? (
                        <ToggleSwitch
                            checked={uploadBranchWide}
                            label={t('整局聊天保留（切换回复版本 / 重生成时保留）')}
                            description={t('关闭时会跟随当前消息分支回退；规范索引与 docs/** 始终整局保留。')}
                            onChange={setUploadBranchWide}
                        />
                    ) : null}

                    <div
                        class="ag-card"
                        style={{
                            padding: '12px',
                            borderStyle: 'dashed',
                            borderColor: uploadDropActive ? 'var(--primary)' : undefined,
                        }}
                        onDragOver={(e) => {
                            e.preventDefault();
                            if (!uploadDropActive) {
                                setUploadDropActive(true);
                            }
                        }}
                        onDragLeave={() => {
                            setUploadDropActive(false);
                        }}
                        onDrop={(e) => {
                            e.preventDefault();
                            setUploadDropActive(false);
                            if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
                                appendUploadFiles(e.dataTransfer.files);
                            }
                        }}
                    >
                        <div class="ag-row-wrap" style={{ justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                            <span style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
                                {t('支持拖拽文件到此区域，或点击选择本地文本文件（可多选）')}
                            </span>
                            <div class="ag-row-wrap" style={{ gap: '6px' }}>
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    icon={<IconImport size={14} />}
                                    disabled={saving}
                                    onClick={() => fileInputRef.current?.click()}
                                >
                                    {t('选择本地文件')}
                                </Button>
                                {pendingUploadFiles.length > 0 ? (
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        disabled={saving}
                                        onClick={() => {
                                            setPendingUploadFiles([]);
                                            setUploadSingleName('');
                                            setUploadError(null);
                                        }}
                                    >
                                        {t('清空列表')}
                                    </Button>
                                ) : null}
                            </div>
                        </div>
                    </div>

                    {pendingUploadFiles.length === 1 ? (
                        <FormField
                            label={t('保存文件名（可重命名）')}
                            hint={t('留空则使用原始文件名')}
                        >
                            <TextInput
                                className="ag-mono"
                                value={uploadSingleName}
                                ariaLabel={t('保存文件名')}
                                placeholder={pendingUploadFiles[0].name}
                                onInput={(val) => {
                                    setUploadSingleName(val);
                                    setUploadError(null);
                                }}
                            />
                        </FormField>
                    ) : null}

                    {uploadEntries.length > 0 ? (
                        <div
                            class="ag-stack-v"
                            style={{
                                maxHeight: '180px',
                                overflowY: 'auto',
                                gap: '6px',
                            }}
                        >
                            {uploadEntries.map((entry, idx) => {
                                const entryError = !entry.resolved.ok
                                    ? entry.resolved.error
                                    : entry.duplicateError;
                                return (
                                    <div
                                        key={`${entry.file.name}-${entry.file.size}-${entry.file.lastModified}-${idx}`}
                                        class="ag-card"
                                        style={{ padding: '8px 10px' }}
                                    >
                                        <div
                                            class="ag-row"
                                            style={{
                                                justifyContent: 'space-between',
                                                alignItems: 'center',
                                                gap: '8px',
                                                minWidth: 0,
                                            }}
                                        >
                                            <div class="ag-stack-v" style={{ minWidth: 0, flex: '1 1 auto', gap: '2px' }}>
                                                <div class="ag-row-wrap" style={{ gap: '6px', alignItems: 'center' }}>
                                                    <span class="ag-mono" style={{ fontSize: '12px', wordBreak: 'break-all' }}>
                                                        {entry.file.name}
                                                    </span>
                                                    <span style={{ fontSize: '11px', color: 'var(--muted-foreground)' }}>
                                                        {formatBytes(entry.file.size)}
                                                    </span>
                                                    {entryError ? (
                                                        <Badge tone="error">{t('路径无效')}</Badge>
                                                    ) : entry.willOverwrite ? (
                                                        <Badge tone="warning">{t('将覆盖')}</Badge>
                                                    ) : null}
                                                </div>
                                                <div
                                                    class="ag-mono"
                                                    style={{
                                                        fontSize: '12px',
                                                        color: entryError ? 'var(--error)' : 'var(--muted-foreground)',
                                                        wordBreak: 'break-all',
                                                    }}
                                                >
                                                    {entry.resolved.ok
                                                        ? `→ ${entry.resolved.value.fullPath}`
                                                        : entry.resolved.error}
                                                    {entry.resolved.ok && entry.duplicateError
                                                        ? `（${entry.duplicateError}）`
                                                        : ''}
                                                </div>
                                            </div>
                                            <Button
                                                size="sm"
                                                variant="ghost"
                                                icon={<IconClose size={14} />}
                                                ariaLabel={t('移除 {name}', { name: entry.file.name })}
                                                title={t('从上传列表移除')}
                                                disabled={saving}
                                                onClick={() => handleRemovePendingUploadFile(idx)}
                                            />
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    ) : null}

                    {uploadError ? (
                        <div class="ag-banner ag-banner-error">{uploadError}</div>
                    ) : null}
                </div>
            </ShadowModal>

            <ShadowModal
                open={transferModalMode !== null && Boolean(activeTransferItem)}
                title={
                    transferModalMode === 'rename'
                        ? t('重命名文件')
                        : transferModalMode === 'move'
                            ? t('移动文件')
                            : t('复制文件')
                }
                maxWidth="500px"
                onClose={() => {
                    if (!saving) {
                        setTransferModalMode(null);
                        setTransferTargetItem(null);
                    }
                }}
                footer={
                    <>
                        <Button
                            variant="secondary"
                            disabled={saving}
                            onClick={() => {
                                setTransferModalMode(null);
                                setTransferTargetItem(null);
                            }}
                        >
                            {t('取消')}
                        </Button>
                        <Button
                            variant="primary"
                            disabled={
                                !transferPreview
                                || !transferPreview.ok
                                || transferIsSameTarget
                            }
                            loading={saving}
                            onClick={() => void handleConfirmTransfer()}
                        >
                            {transferModalMode === 'rename'
                                ? t('确认重命名')
                                : transferModalMode === 'move'
                                    ? t('确认移动')
                                    : t('确认复制')}
                        </Button>
                    </>
                }
            >
                {activeTransferItem && transferModalMode ? (
                    <div class="ag-stack-v">
                        <div class="ag-banner ag-banner-neutral">
                            <div class="ag-row-wrap" style={{ gap: '6px', alignItems: 'center' }}>
                                <span style={{ fontSize: '12px' }}>{t('当前文件：')}</span>
                                <span class="ag-mono" style={{ fontSize: '12px', wordBreak: 'break-all' }}>
                                    {activeTransferItem.path}
                                </span>
                                <Badge tone={activeTransferItem.overridden ? 'success' : 'neutral'}>
                                    {activeTransferItem.layerLabel}
                                </Badge>
                            </div>
                        </div>

                        {hasUnsavedChanges && activeTransferItem.id === selectedItem?.id ? (
                            <div class="ag-banner ag-banner-warning" style={{ fontSize: '12px' }}>
                                {t('检测到编辑器中有未保存改动，本次操作将一并使用当前编辑内容写入目标文件。')}
                            </div>
                        ) : null}

                        {transferModalMode === 'rename' ? (
                            <>
                                <div style={{ fontSize: '12px', color: 'var(--muted-foreground)', wordBreak: 'break-all' }}>
                                    {t('所在目录：')}
                                    <span class="ag-mono">{resolveParentDir(activeTransferItem.path)}</span>
                                </div>
                                <FormField
                                    label={t('新文件名')}
                                    required
                                    error={transferError ?? undefined}
                                    hint={
                                        transferPreview?.ok
                                            ? t('重命名后路径：{path}', {
                                                  path: transferPreview.value.fullPath,
                                              })
                                            : transferPreview && !transferPreview.ok
                                                ? transferPreview.error
                                                : undefined
                                    }
                                >
                                    <TextInput
                                        className="ag-mono"
                                        value={transferRenameInput}
                                        ariaLabel={t('新文件名')}
                                        placeholder={t('输入新的文件名（不含 /）')}
                                        onInput={(val) => {
                                            setTransferRenameInput(val);
                                            setTransferError(null);
                                        }}
                                    />
                                </FormField>
                            </>
                        ) : (
                            <>
                                <FormField label={t('目标保存位置')}>
                                    <SelectInput<FileDestinationScope>
                                        value={transferScope}
                                        options={destinationScopeOptions}
                                        ariaLabel={t('目标保存位置')}
                                        onChange={(val) => {
                                            setTransferScope(val);
                                            setTransferBranchWide(val !== 'workspace_shared');
                                            if (transferModalMode === 'copy' && !transferPathTouched) {
                                                setTransferRelPath(
                                                    val === transferSourceScope
                                                        ? suggestCopyRelPath(transferSourceRelPath)
                                                        : transferSourceRelPath,
                                                );
                                            }
                                            setTransferError(null);
                                        }}
                                    />
                                </FormField>

                                <FormField
                                    label={t('目标相对路径')}
                                    required
                                    error={transferError ?? undefined}
                                    hint={
                                        transferPreview?.ok
                                            ? t('最终文件路径：{path}', {
                                                  path: transferPreview.value.fullPath,
                                              })
                                            : transferPreview && !transferPreview.ok
                                                ? transferPreview.error
                                                : undefined
                                    }
                                >
                                    <TextInput
                                        className="ag-mono"
                                        value={transferRelPath}
                                        ariaLabel={t('目标相对路径')}
                                        placeholder={t('例如：notes/style.md')}
                                        onInput={(val) => {
                                            setTransferRelPath(val);
                                            setTransferPathTouched(true);
                                            setTransferError(null);
                                        }}
                                    />
                                </FormField>

                                {transferExistingDirs.length > 0 ? (
                                    <div class="ag-row-wrap" style={{ gap: '6px', alignItems: 'center' }}>
                                        <span style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
                                            {t('快捷目录：')}
                                        </span>
                                        <Button
                                            size="sm"
                                            variant="secondary"
                                            onClick={() => {
                                                setTransferRelPath((prev) => replaceDirectoryKeepingBasename(prev, ''));
                                                setTransferPathTouched(true);
                                                setTransferError(null);
                                            }}
                                        >
                                            {t('根目录')}
                                        </Button>
                                        {transferExistingDirs.map((dir) => (
                                            <Button
                                                key={dir}
                                                size="sm"
                                                variant="secondary"
                                                onClick={() => {
                                                    setTransferRelPath((prev) => replaceDirectoryKeepingBasename(prev, dir));
                                                    setTransferPathTouched(true);
                                                    setTransferError(null);
                                                }}
                                            >
                                                {dir}
                                            </Button>
                                        ))}
                                    </div>
                                ) : null}

                                {transferScope === 'workspace_shared'
                                || (transferScope === 'workspace_custom'
                                    && !(transferPreview?.ok && isChatBaseWorkspacePath(transferPreview.value.fullPath))) ? (
                                    <ToggleSwitch
                                        checked={transferBranchWide}
                                        label={t('整局聊天保留（切换回复版本 / 重生成时保留）')}
                                        description={t('关闭时会跟随当前消息分支回退；规范索引与 docs/** 始终整局保留。')}
                                        onChange={setTransferBranchWide}
                                    />
                                ) : null}
                            </>
                        )}

                        {transferIsSameTarget ? (
                            <div class="ag-banner ag-banner-warning" style={{ fontSize: '12px' }}>
                                {t('目标路径与当前文件位置完全相同，请修改目标位置或路径后再确认。')}
                            </div>
                        ) : transferWillOverwrite ? (
                            <div class="ag-banner ag-banner-warning" style={{ fontSize: '12px' }}>
                                {t('目标位置已存在同名文件，继续操作将覆盖该文件内容。')}
                            </div>
                        ) : null}
                    </div>
                ) : null}
            </ShadowModal>
        </>
    );
}
