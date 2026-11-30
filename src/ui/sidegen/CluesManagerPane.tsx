import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import type {
    SideClueDelivery,
    SideClueDoc,
    SideClueStatus,
} from '@/core/types';
import {
    Badge,
    Button,
    CollapsibleSearchBar,
    type ContextMenuDescriptor,
    EmptyState,
    FormField,
    MasterDetailLayout,
    SearchToggleButton,
    SelectInput,
    ShadowModal,
    TextAreaInput,
    TextInput,
    useContextMenuTrigger,
} from '@/ui/components';
import {
    IconCheck,
    IconCopy,
    IconEdit,
    IconExport,
    IconFiles,
    IconFolder,
    IconPlus,
    IconTrash,
} from '@/ui/components/Icons';
import { t, useI18n } from '@/ui/i18n';
import type { AppStore } from '@/ui/store';
import { ExportWorldInfoModal } from './ExportWorldInfoModal';
import {
    buildNewCluePath,
    copyTextSafe,
    formatAnchor,
    formatErrorMessage,
    formatShortTime,
    getDeliveryMeta,
    getDeliveryMetaList,
    getDeliverySelectOptions,
    getStatusMeta,
    getStatusMetaList,
    getStatusSelectOptions,
    parseKeywordsInput,
    useSideGenStoreSlice,
} from './sidegen-helpers';

export interface CluesManagerPaneProps {
    store: AppStore;
    isMobile: boolean;
}

interface ClueListItemProps {
    path: string;
    isSelected: boolean;
    onSelect: () => void;
    getContextMenu: () => ContextMenuDescriptor;
    children: ComponentChildren;
}

function ClueListItem({
    path,
    isSelected,
    onSelect,
    getContextMenu,
    children,
}: ClueListItemProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <button
            type="button"
            data-clue-path={path}
            class={isSelected ? 'ag-list-item ag-list-item-active' : 'ag-list-item'}
            onClick={onSelect}
            {...ctxProps}
        >
            {children}
        </button>
    );
}

export function CluesManagerPane({ store, isMobile }: CluesManagerPaneProps) {
    const { locale } = useI18n();
    const deliveryMetaList = useMemo(() => getDeliveryMetaList(), [locale]);
    const deliverySelectOptions = useMemo(() => getDeliverySelectOptions(), [locale]);
    const statusMetaList = useMemo(() => getStatusMetaList(), [locale]);
    const statusSelectOptions = useMemo(() => getStatusSelectOptions(), [locale]);
    const sideClues = useSideGenStoreSlice(store, (s) => s.sideClues);
    const selectedSideCluePath = useSideGenStoreSlice(store, (s) => s.selectedSideCluePath);
    const mobileSideGenStack = useSideGenStoreSlice(store, (s) => s.mobileSideGenStack);
    const activeTarget = useSideGenStoreSlice(store, (s) => s.activeTarget);
    const defaultDelivery = useSideGenStoreSlice(
        store,
        (s) => s.settings.offMainline?.defaultDelivery ?? 'radar_hint',
    );

    const [searchQuery, setSearchQuery] = useState<string>('');
    const [searchOpen, setSearchOpen] = useState<boolean>(false);

    // Draft editor fields for the currently selected note.
    const [draftTitle, setDraftTitle] = useState<string>('');
    const [draftKeywordsText, setDraftKeywordsText] = useState<string>('');
    const [draftSummary, setDraftSummary] = useState<string>('');
    const [draftBody, setDraftBody] = useState<string>('');
    const [saving, setSaving] = useState<boolean>(false);
    const [updatingMeta, setUpdatingMeta] = useState<boolean>(false);
    const [confirmingDelete, setConfirmingDelete] = useState<boolean>(false);
    const [deleting, setDeleting] = useState<boolean>(false);
    const [exportModalOpen, setExportModalOpen] = useState<boolean>(false);
    const [exportTargetClue, setExportTargetClue] = useState<SideClueDoc | null>(null);

    // Create new note modal state.
    const [createModalOpen, setCreateModalOpen] = useState<boolean>(false);
    const [newSlug, setNewSlug] = useState<string>('');
    const [newTitle, setNewTitle] = useState<string>('');
    const [newDelivery, setNewDelivery] = useState<SideClueDelivery>(defaultDelivery);
    const [newStatus, setNewStatus] = useState<SideClueStatus>('dormant');
    const [newKeywordsText, setNewKeywordsText] = useState<string>('');
    const [newSummary, setNewSummary] = useState<string>('');
    const [newBody, setNewBody] = useState<string>('');
    const [creating, setCreating] = useState<boolean>(false);
    const [createError, setCreateError] = useState<string | null>(null);

    const filteredClues = useMemo(() => {
        const query = searchQuery.trim().toLowerCase();
        return sideClues.filter((clue) => {
            if (!query) {
                return true;
            }
            return (
                clue.path.toLowerCase().includes(query)
                || clue.meta.title.toLowerCase().includes(query)
                || clue.meta.summary.toLowerCase().includes(query)
                || clue.body.toLowerCase().includes(query)
                || clue.meta.keywords.some((kw) => kw.toLowerCase().includes(query))
            );
        });
    }, [searchQuery, sideClues]);

    const selectedClue = useMemo<SideClueDoc | null>(() => {
        if (selectedSideCluePath) {
            const exact = sideClues.find((c) => c.path === selectedSideCluePath);
            if (exact) {
                return exact;
            }
        }
        return filteredClues[0] ?? sideClues[0] ?? null;
    }, [filteredClues, selectedSideCluePath, sideClues]);

    const selectedClueKeywordsKey = selectedClue ? selectedClue.meta.keywords.join('\0') : '';

    // Sync local draft when switching clues or when persisted title/keywords/summary/body change,
    // without wiping unsaved text edits when only delivery/status metadata toggles.
    useEffect(() => {
        if (!selectedClue) {
            setDraftTitle('');
            setDraftKeywordsText('');
            setDraftSummary('');
            setDraftBody('');
            setConfirmingDelete(false);
            return;
        }
        setDraftTitle(selectedClue.meta.title);
        setDraftKeywordsText(selectedClue.meta.keywords.join(', '));
        setDraftSummary(selectedClue.meta.summary);
        setDraftBody(selectedClue.body);
        setConfirmingDelete(false);
    }, [
        selectedClue?.path,
        selectedClue?.meta.title,
        selectedClue?.meta.summary,
        selectedClueKeywordsKey,
        selectedClue?.body,
    ]);

    const parsedDraftKeywords = useMemo(
        () => parseKeywordsInput(draftKeywordsText),
        [draftKeywordsText],
    );

    const hasUnsavedChanges = useMemo(() => {
        if (!selectedClue) {
            return false;
        }
        const origKeywords = selectedClue.meta.keywords.join(', ');
        return (
            draftTitle !== selectedClue.meta.title
            || draftSummary !== selectedClue.meta.summary
            || draftBody !== selectedClue.body
            || parsedDraftKeywords.join(', ') !== parseKeywordsInput(origKeywords).join(', ')
        );
    }, [draftBody, draftSummary, draftTitle, parsedDraftKeywords, selectedClue]);

    const handleSelectClue = (clue: SideClueDoc) => {
        setConfirmingDelete(false);
        if (isMobile) {
            store.openSideClue(clue.path);
        } else {
            store.setSelectedSideCluePath(clue.path);
        }
    };

    const updateClueDelivery = async (
        targetClue: SideClueDoc,
        nextDelivery: SideClueDelivery,
    ) => {
        if (updatingMeta || nextDelivery === targetClue.meta.delivery) {
            return;
        }
        const metaInfo = getDeliveryMeta(nextDelivery);
        const runtime = store.getSideGenRuntime();

        setUpdatingMeta(true);
        try {
            if (runtime) {
                await runtime.clues.updateDelivery(targetClue.path, nextDelivery, activeTarget);
                await store.refreshSideGenState(activeTarget);
            } else {
                const updated: SideClueDoc = {
                    ...targetClue,
                    meta: {
                        ...targetClue.meta,
                        delivery: nextDelivery,
                        updatedAt: Date.now(),
                    },
                };
                store.setSideClues(
                    sideClues.map((c) => (c.path === targetClue.path ? updated : c)),
                );
            }
            store.pushToast(t('已更新可见方式：{label}', { label: metaInfo.shortLabel }), 'success');
        } catch (err) {
            store.pushToast(
                t('更新可见方式失败：{error}', { error: formatErrorMessage(err) }),
                'error',
            );
        } finally {
            setUpdatingMeta(false);
        }
    };

    const handleDeliveryChange = async (nextDelivery: SideClueDelivery) => {
        if (!selectedClue) {
            return;
        }
        await updateClueDelivery(selectedClue, nextDelivery);
    };

    const updateClueStatus = async (
        targetClue: SideClueDoc,
        nextStatus: SideClueStatus,
    ) => {
        if (updatingMeta || nextStatus === targetClue.meta.status) {
            return;
        }
        const statusInfo = getStatusMeta(nextStatus);
        const runtime = store.getSideGenRuntime();

        setUpdatingMeta(true);
        try {
            if (runtime) {
                await runtime.clues.updateStatus(targetClue.path, nextStatus, activeTarget);
                await store.refreshSideGenState(activeTarget);
            } else {
                const updated: SideClueDoc = {
                    ...targetClue,
                    meta: {
                        ...targetClue.meta,
                        status: nextStatus,
                        updatedAt: Date.now(),
                    },
                };
                store.setSideClues(
                    sideClues.map((c) => (c.path === targetClue.path ? updated : c)),
                );
            }
            store.pushToast(t('笔记状态已更新：{label}', { label: statusInfo.shortLabel }), 'primary');
        } catch (err) {
            store.pushToast(
                t('更新笔记状态失败：{error}', { error: formatErrorMessage(err) }),
                'error',
            );
        } finally {
            setUpdatingMeta(false);
        }
    };

    const handleStatusChange = async (nextStatus: SideClueStatus) => {
        if (!selectedClue) {
            return;
        }
        await updateClueStatus(selectedClue, nextStatus);
    };

    const handleSaveDetail = async () => {
        if (!selectedClue || saving) {
            return;
        }
        const runtime = store.getSideGenRuntime();
        const cleanedTitle = draftTitle.trim() || selectedClue.meta.title || selectedClue.path;

        setSaving(true);
        try {
            if (runtime) {
                await runtime.clues.write({
                    path: selectedClue.path,
                    id: selectedClue.meta.id,
                    title: cleanedTitle,
                    delivery: selectedClue.meta.delivery,
                    status: selectedClue.meta.status,
                    keywords: parsedDraftKeywords,
                    secondaryKeys: selectedClue.meta.secondaryKeys,
                    scanDepth: selectedClue.meta.scanDepth,
                    order: selectedClue.meta.order,
                    summary: draftSummary.trim(),
                    sourceSessionId: selectedClue.meta.sourceSessionId,
                    anchor: selectedClue.meta.anchor,
                    body: draftBody,
                    target: activeTarget,
                });
                await store.refreshSideGenState(activeTarget);
            } else {
                const updated: SideClueDoc = {
                    ...selectedClue,
                    meta: {
                        ...selectedClue.meta,
                        title: cleanedTitle,
                        keywords: parsedDraftKeywords,
                        summary: draftSummary.trim(),
                        updatedAt: Date.now(),
                    },
                    body: draftBody,
                };
                store.setSideClues(
                    sideClues.map((c) => (c.path === selectedClue.path ? updated : c)),
                );
            }
            store.pushToast(t('已保存笔记：{path}', { path: selectedClue.path }), 'success');
        } catch (err) {
            store.pushToast(t('保存笔记失败：{error}', { error: formatErrorMessage(err) }), 'error');
        } finally {
            setSaving(false);
        }
    };

    const handleResetDraft = () => {
        if (!selectedClue) {
            return;
        }
        setDraftTitle(selectedClue.meta.title);
        setDraftKeywordsText(selectedClue.meta.keywords.join(', '));
        setDraftSummary(selectedClue.meta.summary);
        setDraftBody(selectedClue.body);
    };

    const deleteClueDoc = async (targetClue: SideClueDoc) => {
        if (deleting) {
            return;
        }
        const targetPath = targetClue.path;
        const runtime = store.getSideGenRuntime();

        setDeleting(true);
        try {
            if (runtime) {
                await runtime.clues.delete(targetPath, activeTarget);
                await store.refreshSideGenState(activeTarget);
            } else {
                store.setSideClues(
                    store.getSnapshot().sideClues.filter((c) => c.path !== targetPath),
                );
            }
            if (selectedClue?.path === targetPath) {
                setConfirmingDelete(false);
                if (isMobile) {
                    store.backToSideClueList();
                }
            }
            store.pushToast(t('已删除笔记：{path}', { path: targetPath }), 'warning');
        } catch (err) {
            store.pushToast(t('删除笔记失败：{error}', { error: formatErrorMessage(err) }), 'error');
        } finally {
            setDeleting(false);
        }
    };

    const handleDeleteClue = async () => {
        if (!selectedClue) {
            return;
        }
        await deleteClueDoc(selectedClue);
    };

    const openCreateModal = () => {
        setNewSlug('');
        setNewTitle('');
        setNewDelivery(defaultDelivery);
        setNewStatus('dormant');
        setNewKeywordsText('');
        setNewSummary('');
        setNewBody('');
        setCreateError(null);
        setCreateModalOpen(true);
    };

    const previewNewPath = useMemo(
        () => buildNewCluePath(newSlug || 'new-note'),
        [newSlug],
    );

    const handleCreateClue = async () => {
        if (creating) {
            return;
        }
        const trimmedTitle = newTitle.trim();
        const trimmedBody = newBody.trim();
        if (!trimmedTitle) {
            setCreateError(t('请填写笔记标题。'));
            return;
        }
        if (!trimmedBody && !newSummary.trim()) {
            setCreateError(t('请至少填写一句话摘要或笔记正文。'));
            return;
        }

        const resolvedPath = buildNewCluePath(newSlug || trimmedTitle);
        const keywords = parseKeywordsInput(newKeywordsText);
        const runtime = store.getSideGenRuntime();

        setCreating(true);
        setCreateError(null);
        try {
            if (runtime) {
                const written = await runtime.clues.write({
                    path: resolvedPath,
                    title: trimmedTitle,
                    delivery: newDelivery,
                    status: newStatus,
                    keywords,
                    summary: newSummary.trim() || trimmedBody.slice(0, 120),
                    body: trimmedBody || newSummary.trim(),
                    target: activeTarget,
                });
                await store.refreshSideGenState(activeTarget);
                if (isMobile) {
                    store.openSideClue(written.path);
                } else {
                    store.setSelectedSideCluePath(written.path);
                }
                store.pushToast(t('已新建笔记：{path}', { path: written.path }), 'success');
            } else {
                const now = Date.now();
                const localDoc: SideClueDoc = {
                    path: resolvedPath,
                    meta: {
                        id: `clue_${now.toString(36)}`,
                        title: trimmedTitle,
                        delivery: newDelivery,
                        status: newStatus,
                        keywords,
                        summary: newSummary.trim() || trimmedBody.slice(0, 120),
                        anchor: `${activeTarget.messageId}#${activeTarget.swipeId}`,
                        createdAt: now,
                        updatedAt: now,
                    },
                    body: trimmedBody || newSummary.trim(),
                    contentHash: `local_${now.toString(36)}`,
                };
                const existingIdx = sideClues.findIndex((c) => c.path === localDoc.path);
                const nextList =
                    existingIdx >= 0
                        ? sideClues.map((c, idx) => (idx === existingIdx ? localDoc : c))
                        : [...sideClues, localDoc];
                store.setSideClues(nextList);
                if (isMobile) {
                    store.openSideClue(localDoc.path);
                } else {
                    store.setSelectedSideCluePath(localDoc.path);
                }
                store.pushToast(t('已在预览态创建笔记：{path}', { path: localDoc.path }), 'primary');
            }
            setCreateModalOpen(false);
        } catch (err) {
            const msg = formatErrorMessage(err);
            setCreateError(t('创建失败：{error}', { error: msg }));
            store.pushToast(t('新建笔记失败：{error}', { error: msg }), 'error');
        } finally {
            setCreating(false);
        }
    };

    const handleToggleSearch = () => {
        if (searchOpen || searchQuery.length > 0) {
            setSearchQuery('');
            setSearchOpen(false);
        } else {
            setSearchOpen(true);
        }
    };

    const masterPane = (
        <div class="ag-stack-v" style={{ padding: '10px', gap: '10px' }}>
            <div class="ag-row-wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <Badge tone="neutral">{t('共 {count} 条笔记', { count: filteredClues.length })}</Badge>
                <div class="ag-row" style={{ gap: '6px' }}>
                    <SearchToggleButton
                        expanded={searchOpen || searchQuery.length > 0}
                        hasQuery={searchQuery.length > 0}
                        ariaLabel={t('搜索暗线笔记')}
                        onToggle={handleToggleSearch}
                    />
                    <Button
                        variant="primary"
                        size="sm"
                        icon={<IconPlus size={14} />}
                        onClick={openCreateModal}
                    >
                        {t('新建笔记')}
                    </Button>
                </div>
            </div>

            <CollapsibleSearchBar
                value={searchQuery}
                onChange={setSearchQuery}
                expanded={searchOpen}
                onExpandedChange={setSearchOpen}
                hideToggle
                ariaLabel={t('搜索暗线笔记')}
                placeholder={t('筛选标题、路径、正文或关键词…')}
            />

            {filteredClues.length === 0 ? (
                <EmptyState
                    icon={<IconFolder size={20} />}
                    title={sideClues.length === 0 ? t('暂无暗线笔记') : t('没有匹配的笔记')}
                    description={
                        sideClues.length === 0
                            ? t('点击「新建笔记」手动添加隐藏设定，或让支线对话自动保存到这里。')
                            : t('尝试更换或清空搜索关键词。')
                    }
                    action={
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<IconPlus size={14} />}
                            onClick={openCreateModal}
                        >
                            {t('新建笔记')}
                        </Button>
                    }
                />
            ) : (
                <div class="ag-list" style={{ padding: 0 }}>
                    {filteredClues.map((clue) => {
                        const isSelected = !isMobile && selectedClue?.path === clue.path;
                        const deliveryMeta = getDeliveryMeta(clue.meta.delivery);
                        const statusMeta = getStatusMeta(clue.meta.status);
                        const previewKeywords = clue.meta.keywords.slice(0, 3);
                        const extraKeywords = Math.max(0, clue.meta.keywords.length - previewKeywords.length);

                        return (
                            <ClueListItem
                                key={clue.path}
                                path={clue.path}
                                isSelected={isSelected}
                                onSelect={() => handleSelectClue(clue)}
                                getContextMenu={() => ({
                                    ariaLabel: t('暗线笔记 {name} 操作菜单', {
                                        name: clue.meta.title || clue.path,
                                    }),
                                    headerLabel: clue.meta.title || clue.path,
                                    items: [
                                        {
                                            id: 'edit',
                                            label: t('打开编辑'),
                                            icon: <IconEdit size={15} />,
                                            onSelect: () => handleSelectClue(clue),
                                        },
                                        ...statusMetaList.map((sm, idx) => ({
                                            id: `status-${sm.value}`,
                                            label: sm.shortLabel,
                                            sectionLabel: idx === 0 ? t('切换线索状态') : undefined,
                                            separatorBefore: idx === 0,
                                            checked: clue.meta.status === sm.value,
                                            disabled: updatingMeta,
                                            onSelect: () =>
                                                void updateClueStatus(clue, sm.value),
                                        })),
                                        ...deliveryMetaList.map((dm, idx) => ({
                                            id: `delivery-${dm.value}`,
                                            label: dm.shortLabel,
                                            sectionLabel: idx === 0 ? t('投递方式') : undefined,
                                            separatorBefore: idx === 0,
                                            checked: clue.meta.delivery === dm.value,
                                            disabled: updatingMeta,
                                            onSelect: () =>
                                                void updateClueDelivery(clue, dm.value),
                                        })),
                                        {
                                            id: 'copy-body',
                                            label: t('复制线索正文'),
                                            separatorBefore: true,
                                            icon: <IconCopy size={15} />,
                                            disabled: !clue.body,
                                            onSelect: () => {
                                                void copyTextSafe(clue.body).then((ok) => {
                                                    store.pushToast(
                                                        ok ? t('已复制线索正文') : t('复制失败'),
                                                        ok ? 'success' : 'warning',
                                                    );
                                                });
                                            },
                                        },
                                        {
                                            id: 'copy-path',
                                            label: t('复制文件路径'),
                                            icon: <IconCopy size={15} />,
                                            onSelect: () => {
                                                void copyTextSafe(clue.path).then((ok) => {
                                                    store.pushToast(
                                                        ok
                                                            ? t('已复制 {path}', { path: clue.path })
                                                            : t('复制失败'),
                                                        ok ? 'success' : 'warning',
                                                    );
                                                });
                                            },
                                        },
                                        {
                                            id: 'export-wi',
                                            label: t('导出到世界书...'),
                                            icon: <IconExport size={15} />,
                                            onSelect: () => {
                                                setExportTargetClue(clue);
                                                setExportModalOpen(true);
                                            },
                                        },
                                        {
                                            id: 'open-files',
                                            label: t('在「文件与变量」中查看'),
                                            icon: <IconFiles size={15} />,
                                            onSelect: () =>
                                                store.openConsole('files', {
                                                    filePath: clue.path,
                                                }),
                                        },
                                        {
                                            id: 'delete',
                                            label: t('删除暗线笔记'),
                                            separatorBefore: true,
                                            danger: true,
                                            disabled: deleting,
                                            icon: <IconTrash size={15} />,
                                            onSelect: () => {
                                                store.openModal({
                                                    kind: 'confirm',
                                                    title: t('删除暗线笔记确认'),
                                                    message: t('确定永久删除「{name}」({path}) 吗？', {
                                                        name: clue.meta.title || clue.path,
                                                        path: clue.path,
                                                    }),
                                                    confirmLabel: t('确认删除'),
                                                    tone: 'danger',
                                                    onConfirm: () => deleteClueDoc(clue),
                                                });
                                            },
                                        },
                                    ],
                                })}
                            >
                                <div
                                    class="ag-row"
                                    style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}
                                >
                                    <span class="ag-list-item-title">
                                        {clue.meta.title || clue.path}
                                    </span>
                                    <span class={deliveryMeta.pillClass} style={{ flexShrink: 0 }}>
                                        {deliveryMeta.shortLabel}
                                    </span>
                                </div>

                                <div
                                    class="ag-mono"
                                    style={{
                                        fontSize: '11px',
                                        color: 'var(--primary)',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                    }}
                                >
                                    {clue.path}
                                </div>

                                {previewKeywords.length > 0 ? (
                                    <div class="ag-side-keyword-list" style={{ gap: '4px', marginTop: '2px' }}>
                                        {previewKeywords.map((kw) => (
                                            <span key={kw} class="ag-pill ag-pill-primary">
                                                {kw}
                                            </span>
                                        ))}
                                        {extraKeywords > 0 ? (
                                            <span class="ag-pill ag-pill-muted">+{extraKeywords}</span>
                                        ) : null}
                                    </div>
                                ) : null}

                                <div class="ag-list-item-meta" style={{ marginTop: '2px' }}>
                                    <span class="ag-row" style={{ gap: '6px' }}>
                                        <span class={statusMeta.pillClass}>{statusMeta.shortLabel}</span>
                                    </span>
                                    <span class="ag-mono">
                                        {formatAnchor(clue.meta.anchor)}
                                        {clue.meta.consumedByTurn !== undefined
                                            ? t(' · 第{turn}轮已发', { turn: clue.meta.consumedByTurn })
                                            : ''}
                                    </span>
                                </div>
                            </ClueListItem>
                        );
                    })}
                </div>
            )}
        </div>
    );

    const detailPane = selectedClue ? (
        <div class="ag-stack-v" style={{ padding: '14px' }}>
            <div class="ag-side-clue-meta">
                <div class="ag-min-w-0" style={{ flex: '1 1 auto' }}>
                    <div
                        style={{
                            fontSize: '15px',
                            fontWeight: 700,
                            wordBreak: 'break-word',
                        }}
                    >
                        {selectedClue.meta.title || selectedClue.path}
                    </div>
                    <div
                        class="ag-mono"
                        style={{
                            fontSize: '11px',
                            color: 'var(--primary)',
                            wordBreak: 'break-all',
                            marginTop: '2px',
                        }}
                    >
                        {selectedClue.path}
                    </div>
                    <div class="ag-row-wrap" style={{ marginTop: '6px', gap: '6px' }}>
                        <Badge tone="neutral">
                            {t('进度 {anchor}', { anchor: formatAnchor(selectedClue.meta.anchor) })}
                        </Badge>
                        {selectedClue.meta.sourceSessionId ? (
                            <Badge tone="primary">
                                {t('来自支线 {id}', { id: selectedClue.meta.sourceSessionId })}
                            </Badge>
                        ) : null}
                        {selectedClue.meta.consumedByTurn !== undefined ? (
                            <Badge tone="warning">
                                {t('第 {turn} 轮已发给 AI', {
                                    turn: selectedClue.meta.consumedByTurn,
                                })}
                            </Badge>
                        ) : null}
                        <span
                            style={{ fontSize: '11px', color: 'var(--muted-foreground)' }}
                            title={t('内容指纹：{hash}', { hash: selectedClue.contentHash })}
                        >
                            {t('更新于 {time}', {
                                time: formatShortTime(selectedClue.meta.updatedAt),
                            })}
                        </span>
                    </div>
                </div>

                <Button
                    variant="secondary"
                    size="sm"
                    icon={<IconExport size={14} />}
                    onClick={() => setExportModalOpen(true)}
                >
                    {t('导出到世界书')}
                </Button>
            </div>

            <div class="ag-grid-2">
                <FormField
                    label={t('AI 如何看到这条笔记')}
                    hint={getDeliveryMeta(selectedClue.meta.delivery).description}
                >
                    <SelectInput<SideClueDelivery>
                        ariaLabel={t('AI 如何看到这条笔记')}
                        value={selectedClue.meta.delivery}
                        options={deliverySelectOptions}
                        disabled={updatingMeta}
                        onChange={(val) => {
                            void handleDeliveryChange(val);
                        }}
                    />
                </FormField>

                <FormField
                    label={t('状态')}
                    hint={t('切换即刻生效：未触发 / 已用过 / 已完结（停用）')}
                >
                    <SelectInput<SideClueStatus>
                        ariaLabel={t('笔记状态')}
                        value={selectedClue.meta.status}
                        options={statusSelectOptions}
                        disabled={updatingMeta}
                        onChange={(val) => {
                            void handleStatusChange(val);
                        }}
                    />
                </FormField>
            </div>

            <FormField label={t('笔记标题')}>
                <TextInput
                    ariaLabel={t('笔记标题')}
                    value={draftTitle}
                    placeholder={t('给这条暗线笔记起个名字')}
                    disabled={saving}
                    onInput={setDraftTitle}
                />
            </FormField>

            <FormField
                label={t('触发关键词')}
                hint={t('多个关键词用逗号（, 或 ，）分隔；仅在「关键词提醒」模式下生效')}
            >
                <TextInput
                    ariaLabel={t('触发关键词')}
                    value={draftKeywordsText}
                    placeholder={t('例如：老码头, 灯塔, 林晚, 门禁卡')}
                    disabled={saving}
                    onInput={setDraftKeywordsText}
                />
                {parsedDraftKeywords.length > 0 ? (
                    <div class="ag-side-keyword-list" style={{ marginTop: '6px' }}>
                        {parsedDraftKeywords.map((kw) => (
                            <span key={kw} class="ag-pill ag-pill-primary ag-mono">
                                {kw}
                            </span>
                        ))}
                    </div>
                ) : null}
            </FormField>

            <FormField
                label={t('一句话摘要')}
                hint={t('提醒或发给 AI 时展示的简短概要')}
            >
                <TextInput
                    ariaLabel={t('一句话摘要')}
                    value={draftSummary}
                    placeholder={t('一句话概括核心内容')}
                    disabled={saving}
                    onInput={setDraftSummary}
                />
            </FormField>

            <FormField
                label={t('笔记正文')}
                hint={t('支持 Markdown；AI 需要详情时会查阅这里，内容随当前对话分支保存')}
            >
                <TextAreaInput
                    ariaLabel={t('笔记正文')}
                    value={draftBody}
                    rows={7}
                    placeholder={t('输入笔记正文内容…')}
                    disabled={saving}
                    className="ag-mono"
                    onInput={setDraftBody}
                />
            </FormField>

            <div
                class="ag-row-wrap"
                style={{
                    justifyContent: 'space-between',
                    paddingTop: '8px',
                    borderTop: '1px solid var(--border)',
                }}
            >
                <div class="ag-row-wrap">
                    {confirmingDelete ? (
                        <>
                            <span style={{ fontSize: '12px', color: 'var(--error)', fontWeight: 600 }}>
                                {t('确认删除这条笔记？')}
                            </span>
                            <Button
                                variant="danger"
                                size="sm"
                                loading={deleting}
                                onClick={() => {
                                    void handleDeleteClue();
                                }}
                            >
                                {t('确认删除')}
                            </Button>
                            <Button
                                variant="ghost"
                                size="sm"
                                disabled={deleting}
                                onClick={() => setConfirmingDelete(false)}
                            >
                                {t('取消')}
                            </Button>
                        </>
                    ) : (
                        <Button
                            variant="danger"
                            size="sm"
                            icon={<IconTrash size={14} />}
                            onClick={() => setConfirmingDelete(true)}
                        >
                            {t('删除笔记')}
                        </Button>
                    )}
                </div>

                <div class="ag-row-wrap">
                    {hasUnsavedChanges ? (
                        <Button
                            variant="secondary"
                            size="sm"
                            disabled={saving}
                            onClick={handleResetDraft}
                        >
                            {t('撤销修改')}
                        </Button>
                    ) : null}
                    <Button
                        variant="primary"
                        size="sm"
                        loading={saving}
                        disabled={!hasUnsavedChanges && !saving}
                        icon={<IconCheck size={14} />}
                        onClick={() => {
                            void handleSaveDetail();
                        }}
                    >
                        {saving ? t('保存中…') : t('保存修改')}
                    </Button>
                </div>
            </div>
        </div>
    ) : null;

    return (
        <>
            <MasterDetailLayout
                master={masterPane}
                detail={detailPane}
                detailOpen={mobileSideGenStack === 'detail'}
                onDetailOpenChange={(open) => {
                    store.setMobileSideGenStack(open ? 'detail' : 'list');
                }}
                detailTitle={selectedClue?.meta.title || selectedClue?.path || t('笔记详情')}
                backLabel={t('返回')}
                isMobile={isMobile}
                emptyDetailTitle={t('请选择或新建一条暗线笔记')}
                emptyDetailDescription={t('暗线笔记保存在 /side/* 下并随当前分支隔离，可自由设置主聊天 AI 是否能看到它。')}
            />

            <ExportWorldInfoModal
                open={exportModalOpen}
                clue={exportTargetClue ?? selectedClue}
                store={store}
                hasUnsavedChanges={
                    exportTargetClue && exportTargetClue.path !== selectedClue?.path
                        ? false
                        : hasUnsavedChanges
                }
                onClose={() => {
                    setExportModalOpen(false);
                    setExportTargetClue(null);
                }}
            />

            <ShadowModal
                open={createModalOpen}
                title={t('新建暗线笔记')}
                maxWidth="580px"
                onClose={() => setCreateModalOpen(false)}
                footer={
                    <>
                        <Button
                            variant="secondary"
                            size="sm"
                            disabled={creating}
                            onClick={() => setCreateModalOpen(false)}
                        >
                            {t('取消')}
                        </Button>
                        <Button
                            variant="primary"
                            size="sm"
                            loading={creating}
                            icon={<IconPlus size={14} />}
                            onClick={() => {
                                void handleCreateClue();
                            }}
                        >
                            {creating ? t('创建中…') : t('创建笔记')}
                        </Button>
                    </>
                }
            >
                <div class="ag-stack-v">
                    {createError ? (
                        <div class="ag-banner ag-banner-error" role="alert">
                            {createError}
                        </div>
                    ) : null}

                    <FormField
                        label={t('文件名')}
                        hint={t('将保存为：{path}', { path: previewNewPath })}
                    >
                        <TextInput
                            ariaLabel={t('文件名或路径标识')}
                            value={newSlug}
                            placeholder={t('例如：linwan.md 或 dock-rumor')}
                            disabled={creating}
                            onInput={setNewSlug}
                        />
                    </FormField>

                    <FormField label={t('笔记标题')} required>
                        <TextInput
                            ariaLabel={t('新建笔记标题')}
                            value={newTitle}
                            placeholder={t('例如：林晚的私信线索')}
                            disabled={creating}
                            onInput={setNewTitle}
                        />
                    </FormField>

                    <div class="ag-grid-2">
                        <FormField label={t('AI 如何看到这条笔记')}>
                            <SelectInput<SideClueDelivery>
                                ariaLabel={t('新建笔记可见方式')}
                                value={newDelivery}
                                options={deliverySelectOptions}
                                disabled={creating}
                                onChange={setNewDelivery}
                            />
                        </FormField>

                        <FormField label={t('初始状态')}>
                            <SelectInput<SideClueStatus>
                                ariaLabel={t('新建笔记状态')}
                                value={newStatus}
                                options={statusSelectOptions}
                                disabled={creating}
                                onChange={setNewStatus}
                            />
                        </FormField>
                    </div>

                    <FormField label={t('触发关键词')} hint={t('逗号分隔，用于「关键词提醒」模式')}>
                        <TextInput
                            ariaLabel={t('新建笔记关键词')}
                            value={newKeywordsText}
                            placeholder={t('例如：老码头, 灯塔, 门禁卡')}
                            disabled={creating}
                            onInput={setNewKeywordsText}
                        />
                    </FormField>

                    <FormField label={t('一句话摘要')}>
                        <TextInput
                            ariaLabel={t('新建笔记摘要')}
                            value={newSummary}
                            placeholder={t('一句话概括这条暗线笔记的核心内容')}
                            disabled={creating}
                            onInput={setNewSummary}
                        />
                    </FormField>

                    <FormField label={t('笔记正文')} required>
                        <TextAreaInput
                            ariaLabel={t('新建笔记正文')}
                            value={newBody}
                            rows={5}
                            placeholder={t('输入详细记录、私信内容或隐藏设定正文…')}
                            disabled={creating}
                            className="ag-mono"
                            onInput={setNewBody}
                        />
                    </FormField>
                </div>
            </ShadowModal>
        </>
    );
}
