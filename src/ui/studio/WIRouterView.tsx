import type { ComponentChildren, TargetedEvent } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
    DEFAULT_FILE_MAP_SIZE_LIMIT,
    resolveActivePreset,
    validatePresetFileName,
} from '@/core/config';
import { buildLoreOverrideKey } from '@/core/lore';
import type { ClassifiedLoreEntry, WICategory } from '@/core/types';
import {
    Badge,
    Button,
    Card,
    CodeEditor,
    CollapsibleSearchBar,
    type ContextMenuDescriptor,
    EmptyState,
    FormField,
    MasterDetailLayout,
    SearchToggleButton,
    SegmentedControl,
    SelectInput,
    ShadowModal,
    TextInput,
    useContextMenuTrigger,
    useIsMobileViewport,
} from '@/ui/components';
import {
    IconBookOpen,
    IconCopy,
    IconEdit,
    IconExport,
    IconFiles,
    IconFolder,
    IconImport,
    IconPlus,
    IconRefresh,
    IconTrash,
} from '@/ui/components/Icons';
import {
    type ConsoleViewProps,
    useAppStore,
    useAppStoreInstance,
} from '@/ui/store';
import { copyTextToClipboard, downloadTextFile, useDraftString } from './studio-helpers';

type WIRouterSubTab = 'router' | 'preset_files';
type OverrideChoice = 'auto' | WICategory;
type CategoryFilter = 'all' | WICategory;
type PresetFileModalMode = 'create' | 'rename' | 'copy';

interface WIRouterEntryCardProps {
    vfsPath: string;
    getContextMenu: () => ContextMenuDescriptor;
    children: ComponentChildren;
}

function WIRouterEntryCard({
    vfsPath,
    getContextMenu,
    children,
}: WIRouterEntryCardProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <div
            data-wi-vfs-path={vfsPath}
            style={{
                border: '1px solid var(--border)',
                borderRadius: '10px',
                background: 'var(--card)',
                padding: '12px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                minWidth: 0,
            }}
            {...ctxProps}
        >
            {children}
        </div>
    );
}

interface PresetFileListItemProps {
    name: string;
    selected: boolean;
    isMobile: boolean;
    onSelect: () => void;
    getContextMenu: () => ContextMenuDescriptor;
    children: ComponentChildren;
}

function PresetFileListItem({
    name,
    selected,
    isMobile,
    onSelect,
    getContextMenu,
    children,
}: PresetFileListItemProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <button
            type="button"
            data-preset-file-name={name}
            class={
                selected && !isMobile
                    ? 'ag-list-item ag-list-item-active'
                    : 'ag-list-item'
            }
            onClick={onSelect}
            {...ctxProps}
        >
            {children}
        </button>
    );
}

const WI_CATEGORY_META: Record<
    WICategory,
    {
        label: string;
        shortLabel: string;
        tone: 'primary' | 'success' | 'neutral' | 'warning';
        desc: string;
    }
> = {
    system_rule: {
        label: '① 固定规则与文风',
        shortLabel: '① 固定规则',
        tone: 'primary',
        desc: '固定放在提示词开头，每轮稳定生效，不影响缓存',
    },
    core_manifest: {
        label: '② 核心常驻设定',
        shortLabel: '② 核心设定',
        tone: 'success',
        desc: '在目录清单置顶列出标题与字数，AI 需要时直接翻阅',
    },
    on_demand_archive: {
        label: '③ 按需查阅资料',
        shortLabel: '③ 按需资料',
        tone: 'neutral',
        desc: '聊到相关关键词时提醒 AI 翻阅，平时不占字数',
    },
    dynamic_or_trigger: {
        label: '④ 脚本 / 变量 / 自动任务',
        shortLabel: '④ 脚本触发',
        tone: 'warning',
        desc: '不放进固定设定，由自动任务或动态提醒单独处理',
    },
};

function getEntryManualOverride(
    overrides: Record<string, WICategory>,
    item: ClassifiedLoreEntry,
): OverrideChoice {
    const canonical = buildLoreOverrideKey(item.entry.world, item.entry.uid);
    return (
        overrides[canonical]
        ?? overrides[item.vfsPath]
        ?? overrides[`${item.entry.world}:${item.entry.uid}`]
        ?? overrides[`${item.entry.world}#${item.entry.uid}`]
        ?? 'auto'
    );
}

function detectLanguageHint(
    filename: string,
): 'json' | 'yaml' | 'javascript' | 'markdown' | 'text' {
    const lower = filename.toLowerCase();
    if (lower.endsWith('.json')) {
        return 'json';
    }
    if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
        return 'yaml';
    }
    if (lower.endsWith('.js') || lower.endsWith('.ts')) {
        return 'javascript';
    }
    if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
        return 'markdown';
    }
    return 'text';
}

function formatByteSize(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * View ⑧: World Info 4-Category Router & `/preset/*` Reference Files (`tabId: 'wi'`).
 * - Inspects classified World Info entries, detects hollow character cards, and persists manual overrides into `preset.wiRouterOverrides`.
 * - Provides CRUD, text file upload, and inline `CodeEditor` editing for `preset.files`.
 */
export function WIRouterView(props: Partial<ConsoleViewProps> = {}) {
    const ctxStore = useAppStoreInstance();
    const detectedMobile = useIsMobileViewport();
    const store = props.store ?? ctxStore;
    const isMobile = props.isMobile ?? detectedMobile;

    const settings = useAppStore((s) => s.settings);
    const activePreset = resolveActivePreset(settings);

    const [subTab, setSubTab] = useState<WIRouterSubTab>('router');
    const [entries, setEntries] = useState<ClassifiedLoreEntry[]>([]);
    const [isHollowCard, setIsHollowCard] = useState(false);
    const [loadingLore, setLoadingLore] = useState(false);
    const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
    const [searchQuery, setSearchQuery] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);

    // Preset file manager state
    const fileNames = useMemo(
        () => Object.keys(activePreset.files).sort((a, b) => a.localeCompare(b)),
        [activePreset.files],
    );
    const [selectedFile, setSelectedFile] = useState<string>(fileNames[0] ?? '');
    const [fileDetailOpen, setFileDetailOpen] = useState(false);
    const [newFileModalOpen, setNewFileModalOpen] = useState(false);
    const [fileModalMode, setFileModalMode] = useState<PresetFileModalMode>('create');
    const [fileModalSourceName, setFileModalSourceName] = useState<string | null>(null);
    const [newFileName, setNewFileName] = useState('');
    const [newFileError, setNewFileError] = useState<string | null>(null);
    const fileUploadRef = useRef<HTMLInputElement | null>(null);

    useEffect(() => {
        if (!fileNames.includes(selectedFile)) {
            setSelectedFile(fileNames[0] ?? '');
        }
    }, [fileNames, selectedFile]);

    const refreshClassification = useCallback(async () => {
        try {
            setLoadingLore(true);
            const res = await store.services.listClassifiedLoreEntries(
                activePreset.wiRouterOverrides,
            );
            setEntries(res.entries);
            setIsHollowCard(res.isHollowCard);
        } catch (error) {
            store.pushToast(
                `加载世界书分类失败：${error instanceof Error ? error.message : String(error)}`,
                'error',
            );
        } finally {
            setLoadingLore(false);
        }
    }, [activePreset.wiRouterOverrides, store]);

    useEffect(() => {
        void refreshClassification();
    }, [refreshClassification]);

    const mutatePreset = (updater: (preset: typeof activePreset) => typeof activePreset) => {
        void store.updateSettings((prev) => {
            const current = resolveActivePreset(prev);
            return {
                ...prev,
                presets: {
                    ...prev.presets,
                    [current.id]: updater(current),
                },
            };
        });
    };

    const handleOverrideChange = (item: ClassifiedLoreEntry, choice: OverrideChoice) => {
        const canonical = buildLoreOverrideKey(item.entry.world, item.entry.uid);
        mutatePreset((preset) => {
            const nextOverrides = { ...preset.wiRouterOverrides };
            delete nextOverrides[canonical];
            delete nextOverrides[item.vfsPath];
            delete nextOverrides[`${item.entry.world}:${item.entry.uid}`];
            delete nextOverrides[`${item.entry.world}#${item.entry.uid}`];
            if (choice !== 'auto') {
                nextOverrides[canonical] = choice;
            }
            return {
                ...preset,
                wiRouterOverrides: nextOverrides,
            };
        });
        store.pushToast(
            choice === 'auto'
                ? `已恢复条目「${item.entry.comment || item.slug}」为自动分类`
                : `已将条目「${item.entry.comment || item.slug}」设为 ${WI_CATEGORY_META[choice].shortLabel}`,
            'success',
        );
    };

    const categoryCounts = useMemo(() => {
        const counts: Record<WICategory, number> = {
            system_rule: 0,
            core_manifest: 0,
            on_demand_archive: 0,
            dynamic_or_trigger: 0,
        };
        for (const item of entries) {
            counts[item.category] += 1;
        }
        return counts;
    }, [entries]);

    const filteredEntries = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        return entries.filter((item) => {
            if (categoryFilter !== 'all' && item.category !== categoryFilter) {
                return false;
            }
            if (!q) {
                return true;
            }
            return (
                item.entry.comment.toLowerCase().includes(q)
                || item.entry.world.toLowerCase().includes(q)
                || item.vfsPath.toLowerCase().includes(q)
                || item.entry.keys.some((k) => k.toLowerCase().includes(q))
            );
        });
    }, [categoryFilter, entries, searchQuery]);

    // Preset file calculations & draft editor
    const totalFileBytes = useMemo(() => {
        return Object.entries(activePreset.files).reduce(
            (sum, [name, content]) => sum + name.length + content.length,
            0,
        );
    }, [activePreset.files]);

    const activeFileContent = selectedFile ? activePreset.files[selectedFile] : undefined;
    const fileDraft = useDraftString(
        `${activePreset.id}:file:${selectedFile}`,
        activeFileContent ?? '',
        (nextContent) => {
            if (!selectedFile) {
                return;
            }
            mutatePreset((preset) => ({
                ...preset,
                files: {
                    ...preset.files,
                    [selectedFile]: nextContent,
                },
            }));
        },
        { allowEmpty: true },
    );

    const openPresetFileModal = (mode: PresetFileModalMode, sourceName: string | null = null) => {
        setFileModalMode(mode);
        setFileModalSourceName(sourceName);
        if (mode === 'rename' && sourceName) {
            setNewFileName(sourceName);
        } else if (mode === 'copy' && sourceName) {
            const dotIdx = sourceName.lastIndexOf('.');
            const candidate =
                dotIdx > 0
                    ? `${sourceName.slice(0, dotIdx)}_copy${sourceName.slice(dotIdx)}`
                    : `${sourceName}_copy`;
            setNewFileName(candidate);
        } else {
            setNewFileName('');
        }
        setNewFileError(null);
        setNewFileModalOpen(true);
    };

    const handleCreateFile = () => {
        const trimmed = newFileName.trim();
        const validationErr = validatePresetFileName(trimmed);
        if (validationErr) {
            setNewFileError(validationErr);
            return;
        }
        if (fileModalMode === 'rename' && fileModalSourceName) {
            if (trimmed === fileModalSourceName) {
                setNewFileModalOpen(false);
                return;
            }
            if (Object.hasOwn(activePreset.files, trimmed)) {
                setNewFileError(`文件 "${trimmed}" 已存在`);
                return;
            }
            const sourceContent = activePreset.files[fileModalSourceName] ?? '';
            const projected =
                totalFileBytes - fileModalSourceName.length + trimmed.length;
            if (projected > DEFAULT_FILE_MAP_SIZE_LIMIT) {
                setNewFileError(
                    `总大小将超出 ${Math.floor(DEFAULT_FILE_MAP_SIZE_LIMIT / 1024)} KB 上限`,
                );
                return;
            }
            mutatePreset((preset) => {
                const nextFiles = { ...preset.files };
                delete nextFiles[fileModalSourceName];
                nextFiles[trimmed] = sourceContent;
                return { ...preset, files: nextFiles };
            });
            if (selectedFile === fileModalSourceName) {
                setSelectedFile(trimmed);
            }
            setNewFileModalOpen(false);
            setNewFileName('');
            setNewFileError(null);
            store.pushToast(
                `已重命名为 /preset/${trimmed}`,
                'success',
            );
            return;
        }

        if (Object.hasOwn(activePreset.files, trimmed)) {
            setNewFileError(`文件 "${trimmed}" 已存在`);
            return;
        }
        const initialContent =
            fileModalMode === 'copy' && fileModalSourceName
                ? (activePreset.files[fileModalSourceName] ?? '')
                : '';
        const projected = totalFileBytes + trimmed.length + initialContent.length;
        if (projected > DEFAULT_FILE_MAP_SIZE_LIMIT) {
            setNewFileError(
                `总大小将超出 ${Math.floor(DEFAULT_FILE_MAP_SIZE_LIMIT / 1024)} KB 上限`,
            );
            return;
        }
        mutatePreset((preset) => ({
            ...preset,
            files: {
                ...preset.files,
                [trimmed]: initialContent,
            },
        }));
        setSelectedFile(trimmed);
        setNewFileModalOpen(false);
        setNewFileName('');
        setNewFileError(null);
        if (isMobile) {
            setFileDetailOpen(true);
        }
        store.pushToast(
            fileModalMode === 'copy'
                ? `已复制为 /preset/${trimmed}`
                : `已创建预设参考文件 /preset/${trimmed}`,
            'success',
        );
    };

    const handleUploadFile = (event: TargetedEvent<HTMLInputElement, Event>) => {
        const file = event.currentTarget.files?.[0];
        if (!file) {
            return;
        }
        const rawRel =
            (file as File & { webkitRelativePath?: string }).webkitRelativePath
            || file.name;
        const safeName = rawRel
            .trim()
            .replace(/\\/g, '/')
            .replace(/^[./]+/, '')
            .replace(/[%#?\0]/g, '_');
        const err = validatePresetFileName(safeName);
        if (err) {
            store.pushToast(`文件名不合法：${err}`, 'error');
            event.currentTarget.value = '';
            return;
        }
        const reader = new FileReader();
        reader.onload = () => {
            const content = typeof reader.result === 'string' ? reader.result : '';
            const projected =
                totalFileBytes
                - (activePreset.files[safeName]?.length ?? 0)
                + safeName.length
                + content.length;
            if (projected > DEFAULT_FILE_MAP_SIZE_LIMIT) {
                store.pushToast(
                    `导入失败：预设文件总大小超出 ${Math.floor(DEFAULT_FILE_MAP_SIZE_LIMIT / 1024)} KB 上限`,
                    'error',
                );
                return;
            }
            mutatePreset((preset) => ({
                ...preset,
                files: {
                    ...preset.files,
                    [safeName]: content,
                },
            }));
            setSelectedFile(safeName);
            if (isMobile) {
                setFileDetailOpen(true);
            }
            store.pushToast(`已导入 /preset/${safeName}`, 'success');
        };
        reader.readAsText(file);
        event.currentTarget.value = '';
    };

    const handleDeleteFile = (filename: string) => {
        store.openModal({
            kind: 'confirm',
            title: '删除预设文件确认',
            message: `确定从当前预设删除参考文件「/preset/${filename}」吗？`,
            confirmLabel: '确认删除',
            tone: 'danger',
            onConfirm: () => {
                mutatePreset((preset) => {
                    const nextFiles = { ...preset.files };
                    delete nextFiles[filename];
                    return {
                        ...preset,
                        files: nextFiles,
                    };
                });
                setFileDetailOpen(false);
                store.pushToast(`已删除 /preset/${filename}`, 'warning');
            },
        });
    };

    const overrideCount = Object.keys(activePreset.wiRouterOverrides).length;

    const handleToggleSearch = () => {
        if (searchOpen || searchQuery.length > 0) {
            setSearchQuery('');
            setSearchOpen(false);
        } else {
            setSearchOpen(true);
        }
    };

    const routerViewContent = (
        <div class="ag-view-scroll ag-thin-scroll">
            <div class="ag-stack-v">
                {isHollowCard ? (
                    <div class="ag-banner ag-banner-warning">
                        <strong>检测到空壳角色卡：</strong>
                        当前角色卡自身设定不足 80 字。系统已自动开启{' '}
                        <strong>核心设定置顶补全</strong>，把第 ② 类核心常驻世界书条目优先列给 AI，避免 AI 误以为没有背景设定。
                    </div>
                ) : (
                    <div class="ag-banner ag-banner-primary">
                        当前角色卡设定完整；世界书条目已按用途自动分为四类并挂载到{' '}
                        <span class="ag-mono">/lorebooks/*</span>，由关键词提醒或 AI 按需查阅。
                    </div>
                )}

                <Card
                    title="世界书自动分类与手动调整"
                    subtitle={`已扫描 ${entries.length} 条启用条目 · 已手动指定 ${overrideCount} 条`}
                    actions={
                        <div class="ag-row-wrap">
                            <SearchToggleButton
                                expanded={searchOpen || searchQuery.length > 0}
                                hasQuery={searchQuery.length > 0}
                                ariaLabel="搜索世界书条目"
                                onToggle={handleToggleSearch}
                            />
                            {overrideCount > 0 ? (
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => {
                                        mutatePreset((preset) => ({
                                            ...preset,
                                            wiRouterOverrides: {},
                                        }));
                                        store.pushToast('已清除全部手动调整，恢复自动分类', 'warning');
                                    }}
                                >
                                    恢复全部自动分类 ({overrideCount})
                                </Button>
                            ) : null}
                            <Button
                                size="sm"
                                variant="primary"
                                loading={loadingLore}
                                icon={<IconRefresh size={14} />}
                                onClick={() => void refreshClassification()}
                            >
                                重新扫描
                            </Button>
                        </div>
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-grid-4">
                            {(['system_rule', 'core_manifest', 'on_demand_archive', 'dynamic_or_trigger'] as const).map(
                                (cat) => {
                                    const meta = WI_CATEGORY_META[cat];
                                    const active = categoryFilter === cat;
                                    return (
                                        <button
                                            key={cat}
                                            type="button"
                                            class={
                                                active
                                                    ? 'ag-list-item ag-list-item-active'
                                                    : 'ag-list-item'
                                            }
                                            onClick={() =>
                                                setCategoryFilter((prev) =>
                                                    prev === cat ? 'all' : cat,
                                                )
                                            }
                                        >
                                            <div class="ag-row-wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                                                <Badge tone={meta.tone}>{meta.shortLabel}</Badge>
                                                <span class="ag-mono" style={{ fontWeight: 700 }}>
                                                    {categoryCounts[cat]}
                                                </span>
                                            </div>
                                            <div class="ag-field-hint" style={{ marginTop: '2px' }}>
                                                {meta.desc}
                                            </div>
                                        </button>
                                    );
                                },
                            )}
                        </div>

                        {(searchOpen || searchQuery.length > 0 || categoryFilter !== 'all') ? (
                            <div class="ag-row-wrap" style={{ alignItems: 'center' }}>
                                <div style={{ flex: '1 1 220px', minWidth: 0 }}>
                                    <CollapsibleSearchBar
                                        value={searchQuery}
                                        onChange={setSearchQuery}
                                        expanded={searchOpen}
                                        onExpandedChange={setSearchOpen}
                                        hideToggle
                                        ariaLabel="搜索世界书条目"
                                        placeholder="按条目标题、世界书名、路径或关键词搜索..."
                                    />
                                </div>
                                {categoryFilter !== 'all' ? (
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        onClick={() => setCategoryFilter('all')}
                                    >
                                        显示全部分类 ({entries.length})
                                    </Button>
                                ) : null}
                            </div>
                        ) : null}

                        {filteredEntries.length === 0 ? (
                            <EmptyState
                                icon={<IconBookOpen size={22} />}
                                title="没有匹配的世界书条目"
                                description="请确认当前角色或全局已启用世界书，或清空上方筛选条件。"
                            />
                        ) : (
                            <div class="ag-stack-v">
                                {filteredEntries.map((item) => {
                                    const meta = WI_CATEGORY_META[item.category];
                                    const overrideVal = getEntryManualOverride(
                                        activePreset.wiRouterOverrides,
                                        item,
                                    );
                                    const isManual = overrideVal !== 'auto' || Boolean(item.overridden);
                                    return (
                                        <WIRouterEntryCard
                                            key={`${item.entry.world}_${item.entry.uid}_${item.vfsPath}`}
                                            vfsPath={item.vfsPath}
                                            getContextMenu={() => ({
                                                ariaLabel: `世界书条目 ${item.entry.comment || item.slug} 操作菜单`,
                                                headerLabel: item.entry.comment || item.slug,
                                                items: [
                                                    {
                                                        id: 'cat-auto',
                                                        label: '自动判断（清除手动指定）',
                                                        checked: overrideVal === 'auto',
                                                        onSelect: () => handleOverrideChange(item, 'auto'),
                                                    },
                                                    ...(Object.keys(WI_CATEGORY_META) as WICategory[]).map(
                                                        (cat, catIdx) => ({
                                                            id: `cat-${cat}`,
                                                            label: WI_CATEGORY_META[cat].label,
                                                            sectionLabel:
                                                                catIdx === 0 ? '手动指定路由类别' : undefined,
                                                            separatorBefore: catIdx === 0,
                                                            icon: <IconBookOpen size={15} />,
                                                            checked: overrideVal === cat,
                                                            onSelect: () =>
                                                                handleOverrideChange(item, cat),
                                                        }),
                                                    ),
                                                    {
                                                        id: 'copy-path',
                                                        label: '复制虚拟路径',
                                                        separatorBefore: true,
                                                        icon: <IconCopy size={15} />,
                                                        onSelect: () => {
                                                            void copyTextToClipboard(
                                                                item.vfsPath,
                                                            ).then((ok) => {
                                                                store.pushToast(
                                                                    ok
                                                                        ? `已复制 ${item.vfsPath}`
                                                                        : '复制失败',
                                                                    ok ? 'success' : 'warning',
                                                                );
                                                            });
                                                        },
                                                    },
                                                    {
                                                        id: 'copy-content',
                                                        label: '复制条目原文',
                                                        icon: <IconCopy size={15} />,
                                                        disabled: !item.entry.content,
                                                        onSelect: () => {
                                                            void copyTextToClipboard(
                                                                item.entry.content,
                                                            ).then((ok) => {
                                                                store.pushToast(
                                                                    ok ? '已复制条目原文' : '复制失败',
                                                                    ok ? 'success' : 'warning',
                                                                );
                                                            });
                                                        },
                                                    },
                                                    {
                                                        id: 'open-in-files',
                                                        label: '在「文件与变量」中打开',
                                                        icon: <IconFiles size={15} />,
                                                        onSelect: () =>
                                                            store.openConsole('files', {
                                                                filePath: item.vfsPath,
                                                                viewMode: 'edit',
                                                            }),
                                                    },
                                                ],
                                            })}
                                        >
                                            <div
                                                class="ag-row-wrap"
                                                style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}
                                            >
                                                <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                                                    <div class="ag-row-wrap">
                                                        <span style={{ fontWeight: 600, fontSize: '13px', wordBreak: 'break-word' }}>
                                                            {item.entry.comment || item.slug}
                                                        </span>
                                                        <Badge tone="neutral">
                                                            {item.entry.world} #{item.entry.uid}
                                                        </Badge>
                                                        <Badge tone="neutral">{item.charCount} 字</Badge>
                                                        <Badge tone={meta.tone}>{meta.label}</Badge>
                                                        {isManual ? (
                                                            <Badge tone="warning">手动指定</Badge>
                                                        ) : null}
                                                    </div>

                                                    <div
                                                        class="ag-mono ag-field-hint"
                                                        style={{ marginTop: '4px', overflowWrap: 'anywhere' }}
                                                    >
                                                        {item.vfsPath}
                                                    </div>

                                                    <div class="ag-row-wrap" style={{ marginTop: '4px' }}>
                                                        <span class="ag-field-hint">
                                                            {item.entry.constant ? '蓝灯常驻' : '绿灯触发'}
                                                            {item.entry.position === 4
                                                                ? ` · @D${item.entry.depth}`
                                                                : ''}
                                                            {item.entry.keys.length > 0
                                                                ? ` · 关键词: ${item.entry.keys.slice(0, 4).join(', ')}`
                                                                : ''}
                                                            {item.reason ? ` · 依据: ${item.reason}` : ''}
                                                        </span>
                                                        {item.decorators.map((dec, idx) => (
                                                            <Badge
                                                                key={`${dec.name}_${idx}`}
                                                                tone="primary"
                                                                className="ag-mono"
                                                            >
                                                                {dec.name}
                                                            </Badge>
                                                        ))}
                                                    </div>
                                                </div>

                                                <div style={{ width: isMobile ? '100%' : '230px', flexShrink: 0 }}>
                                                    <SelectInput<OverrideChoice>
                                                        ariaLabel={`调整 ${item.entry.comment || item.slug} 分类`}
                                                        value={overrideVal}
                                                        options={[
                                                            { value: 'auto', label: '自动判断（默认）' },
                                                            { value: 'system_rule', label: '固定为 ① 固定规则与文风' },
                                                            { value: 'core_manifest', label: '固定为 ② 核心常驻设定' },
                                                            { value: 'on_demand_archive', label: '固定为 ③ 按需查阅资料' },
                                                            { value: 'dynamic_or_trigger', label: '固定为 ④ 脚本 / 自动任务' },
                                                        ]}
                                                        onChange={(choice) =>
                                                            handleOverrideChange(item, choice)
                                                        }
                                                    />
                                                </div>
                                            </div>
                                        </WIRouterEntryCard>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                </Card>
            </div>
        </div>
    );

    const filesMasterPane = (
        <div class="ag-stack-v" style={{ padding: '10px' }}>
            <input
                ref={fileUploadRef}
                type="file"
                accept=".txt,.md,.json,.yaml,.yml,.csv,.xml,text/*"
                style={{ display: 'none' }}
                onChange={handleUploadFile}
            />

            <div class="ag-row-wrap" style={{ justifyContent: 'space-between' }}>
                <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--muted-foreground)' }}>
                    /preset/* ({fileNames.length})
                </span>
                <Badge tone="neutral">
                    {formatByteSize(totalFileBytes)} /{' '}
                    {Math.floor(DEFAULT_FILE_MAP_SIZE_LIMIT / 1024)} KB
                </Badge>
            </div>

            <div class="ag-row-wrap">
                <Button
                    size="sm"
                    variant="primary"
                    icon={<IconPlus size={14} />}
                    onClick={() => openPresetFileModal('create')}
                >
                    新建文件
                </Button>
                <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconImport size={14} />}
                    onClick={() => fileUploadRef.current?.click()}
                >
                    导入文本文件
                </Button>
            </div>

            {fileNames.length === 0 ? (
                <EmptyState
                    icon={<IconFolder size={22} />}
                    title="暂无预设随附文件"
                    description="可在 /preset/* 附带文风手册、规则表或初始化 JSON，供 Agent 按需 read_file。"
                />
            ) : (
                <div class="ag-list" style={{ padding: 0 }}>
                    {fileNames.map((name) => {
                        const content = activePreset.files[name] ?? '';
                        const selected = selectedFile === name;
                        const presetPath = `/preset/${name}`;
                        const selectPresetFile = () => {
                            setSelectedFile(name);
                            if (isMobile) {
                                setFileDetailOpen(true);
                            }
                        };
                        return (
                            <PresetFileListItem
                                key={name}
                                name={name}
                                selected={selected}
                                isMobile={isMobile}
                                onSelect={selectPresetFile}
                                getContextMenu={() => ({
                                    ariaLabel: `预设文件 ${presetPath} 操作菜单`,
                                    headerLabel: presetPath,
                                    items: [
                                        {
                                            id: 'edit',
                                            label: '打开编辑',
                                            icon: <IconEdit size={15} />,
                                            onSelect: selectPresetFile,
                                        },
                                        {
                                            id: 'rename',
                                            label: '重命名文件',
                                            icon: <IconEdit size={15} />,
                                            onSelect: () => openPresetFileModal('rename', name),
                                        },
                                        {
                                            id: 'copy-file',
                                            label: '复制副本',
                                            icon: <IconCopy size={15} />,
                                            onSelect: () => openPresetFileModal('copy', name),
                                        },
                                        {
                                            id: 'copy-path',
                                            label: '复制引用路径',
                                            separatorBefore: true,
                                            icon: <IconCopy size={15} />,
                                            onSelect: () => {
                                                void copyTextToClipboard(presetPath).then((ok) => {
                                                    store.pushToast(
                                                        ok ? `已复制 ${presetPath}` : '复制失败',
                                                        ok ? 'success' : 'warning',
                                                    );
                                                });
                                            },
                                        },
                                        {
                                            id: 'copy-content',
                                            label: '复制文件内容',
                                            icon: <IconCopy size={15} />,
                                            disabled: !content,
                                            onSelect: () => {
                                                void copyTextToClipboard(content).then((ok) => {
                                                    store.pushToast(
                                                        ok ? '已复制文件内容' : '复制失败',
                                                        ok ? 'success' : 'warning',
                                                    );
                                                });
                                            },
                                        },
                                        {
                                            id: 'export',
                                            label: '导出文件',
                                            icon: <IconExport size={15} />,
                                            onSelect: () => {
                                                const basename = name.split('/').pop() || name;
                                                const mime = name.toLowerCase().endsWith('.json')
                                                    ? 'application/json;charset=utf-8'
                                                    : name.toLowerCase().endsWith('.md')
                                                        ? 'text/markdown;charset=utf-8'
                                                        : 'text/plain;charset=utf-8';
                                                downloadTextFile(basename, content, mime);
                                                store.pushToast(`已导出 ${basename}`, 'success');
                                            },
                                        },
                                        {
                                            id: 'delete',
                                            label: '删除文件',
                                            separatorBefore: true,
                                            danger: true,
                                            icon: <IconTrash size={15} />,
                                            onSelect: () => handleDeleteFile(name),
                                        },
                                    ],
                                })}
                            >
                                <div class="ag-list-item-title ag-mono">/preset/{name}</div>
                                <div class="ag-list-item-meta">
                                    <span>{content.length} 字符</span>
                                    <span>{formatByteSize(content.length)}</span>
                                </div>
                            </PresetFileListItem>
                        );
                    })}
                </div>
            )}
        </div>
    );

    const filesDetailPane =
        selectedFile && activeFileContent !== undefined ? (
            <div class="ag-view-scroll ag-thin-scroll">
                <div class="ag-stack-v">
                    <Card
                        title={<span class="ag-mono">/preset/{selectedFile}</span>}
                        subtitle="随当前预设导出，供 AI 只读查阅 (/preset/*)，不占用固定开头字数"
                        actions={
                            <div class="ag-row-wrap" style={{ gap: '6px' }}>
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    icon={<IconExport size={14} />}
                                    onClick={() => {
                                        const basename = selectedFile.split('/').pop() || selectedFile;
                                        const mime = selectedFile.toLowerCase().endsWith('.json')
                                            ? 'application/json;charset=utf-8'
                                            : selectedFile.toLowerCase().endsWith('.md')
                                                ? 'text/markdown;charset=utf-8'
                                                : 'text/plain;charset=utf-8';
                                        downloadTextFile(basename, fileDraft.value, mime);
                                        store.pushToast(`已导出 ${basename}`, 'success');
                                    }}
                                >
                                    导出文件
                                </Button>
                                <Button
                                    size="sm"
                                    variant="danger"
                                    icon={<IconTrash size={14} />}
                                    onClick={() => handleDeleteFile(selectedFile)}
                                >
                                    删除文件
                                </Button>
                            </div>
                        }
                    >
                        <CodeEditor
                            label="文件内容（自动保存至当前预设）"
                            languageHint={detectLanguageHint(selectedFile)}
                            rows={16}
                            minHeight="320px"
                            value={fileDraft.value}
                            onChange={fileDraft.onInput}
                        />
                    </Card>
                </div>
            </div>
        ) : (
            <EmptyState
                icon={<IconFolder size={22} />}
                title="请选择或创建 /preset/* 文件"
            />
        );

    return (
        <div
            style={{
                display: 'flex',
                flexDirection: 'column',
                height: '100%',
                minHeight: 0,
                minWidth: 0,
            }}
        >
            <div
                style={{
                    padding: '10px 14px',
                    borderBottom: '1px solid var(--border)',
                    background: 'var(--sidebar)',
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                }}
            >
                <SegmentedControl<WIRouterSubTab>
                    ariaLabel="世界书分类子视图"
                    value={subTab}
                    options={[
                        { value: 'router', label: '世界书条目分类与调整' },
                        { value: 'preset_files', label: `预设随附文件 (/preset/* · ${fileNames.length})` },
                    ]}
                    onChange={setSubTab}
                />
                <Badge tone={isHollowCard ? 'warning' : 'success'}>
                    {isHollowCard ? '空壳角色卡补全：已开启' : '标准角色卡'}
                </Badge>
            </div>

            <div style={{ flex: '1 1 auto', minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                {subTab === 'router' ? (
                    routerViewContent
                ) : (
                    <MasterDetailLayout
                        master={filesMasterPane}
                        detail={filesDetailPane}
                        detailOpen={fileDetailOpen}
                        onDetailOpenChange={setFileDetailOpen}
                        detailTitle={selectedFile ? `/preset/${selectedFile}` : '预设文件'}
                        isMobile={isMobile}
                        emptyDetailTitle="请选择左侧预设文件"
                    />
                )}
            </div>

            <ShadowModal
                open={newFileModalOpen}
                title={
                    fileModalMode === 'rename'
                        ? `重命名预设文件 (${fileModalSourceName ?? ''})`
                        : fileModalMode === 'copy'
                            ? `复制预设文件 (${fileModalSourceName ?? ''})`
                            : '新建预设参考文件 (/preset/*)'
                }
                maxWidth="440px"
                onClose={() => setNewFileModalOpen(false)}
                footer={
                    <>
                        <Button variant="secondary" onClick={() => setNewFileModalOpen(false)}>
                            取消
                        </Button>
                        <Button variant="primary" onClick={handleCreateFile}>
                            {fileModalMode === 'rename'
                                ? '确认重命名'
                                : fileModalMode === 'copy'
                                    ? '确认复制'
                                    : '创建文件'}
                        </Button>
                    </>
                }
            >
                <FormField
                    label="相对路径（支持子目录，不可含 .. 或以 . 开头）"
                    required
                    error={newFileError ?? undefined}
                    hint="例如：AGENTS.md、docs/style_guide.md、init_vars.json"
                >
                    <TextInput
                        className="ag-mono"
                        value={newFileName}
                        placeholder="docs/style_guide.md"
                        onInput={(val) => {
                            setNewFileName(val);
                            setNewFileError(null);
                        }}
                    />
                </FormField>
            </ShadowModal>
        </div>
    );
}
