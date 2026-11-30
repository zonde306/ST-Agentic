import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { resolveActivePreset } from '@/core/config';
import { applyRegexRules } from '@/core/regex';
import type {
    SideClueDelivery,
    SideSessionInfo,
    SideSessionScope,
    SideSessionTranscriptEntry,
} from '@/core/types';
import {
    Badge,
    Button,
    CollapsibleSearchBar,
    type ContextMenuDescriptor,
    EmptyState,
    FormField,
    MediaAttachmentGallery,
    SearchToggleButton,
    SegmentedControl,
    SelectInput,
    ShadowModal,
    TextAreaInput,
    TextInput,
    ToggleSwitch,
    useContextMenuTrigger,
} from '@/ui/components';
import {
    IconCopy,
    IconDatabase,
    IconEye,
    IconFileText,
    IconPlay,
    IconPlus,
    IconRefresh,
    IconTrash,
} from '@/ui/components/Icons';
import { t, useI18n } from '@/ui/i18n';
import type { AppStore } from '@/ui/store';
import {
    copyTextSafe,
    formatAnchor,
    formatErrorMessage,
    formatShortTime,
    formatTokenCount,
    getDeliveryMeta,
    getDeliverySelectOptions,
    parseKeywordsInput,
    useSideGenStoreSlice,
} from './sidegen-helpers';

export interface SideSessionsPaneProps {
    store: AppStore;
    isMobile: boolean;
}

interface SideSessionCardProps {
    sessionId: string;
    getContextMenu: () => ContextMenuDescriptor;
    children: ComponentChildren;
}

function SideSessionCard({
    sessionId,
    getContextMenu,
    children,
}: SideSessionCardProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <article
            class="ag-side-session-card"
            data-side-session-id={sessionId}
            {...ctxProps}
        >
            {children}
        </article>
    );
}

type ScopeFilter = 'all' | SideSessionScope;

function getScopeFilterOptions(): readonly { value: ScopeFilter; label: string }[] {
    return [
        { value: 'all', label: t('全部范围') },
        { value: 'branch', label: t('随重生成回退') },
        { value: 'chat', label: t('整局聊天保留') },
    ];
}

function getSessionScopeOptions(): readonly { value: SideSessionScope; label: string }[] {
    return [
        { value: 'branch', label: t('随重生成回退（切换版本或重生成时回滚）') },
        { value: 'chat', label: t('整局聊天保留（跨分支持续保留）') },
    ];
}

function getAutoBridgeModeOptions(): readonly { value: 'append' | 'replace'; label: string }[] {
    return [
        { value: 'append', label: t('追加记录（保留历史内容）') },
        { value: 'replace', label: t('覆盖旧内容（只留最新结果）') },
    ];
}

function roleLabel(role: SideSessionTranscriptEntry['role']): string {
    if (role === 'system') {
        return t('系统提示 / 压缩摘要');
    }
    if (role === 'user') {
        return t('输入内容');
    }
    return t('AI 回复');
}

export function SideSessionsPane({ store }: SideSessionsPaneProps) {
    const { locale } = useI18n();
    const scopeFilterOptions = useMemo(() => getScopeFilterOptions(), [locale]);
    const sessionScopeOptions = useMemo(() => getSessionScopeOptions(), [locale]);
    const autoBridgeModeOptions = useMemo(() => getAutoBridgeModeOptions(), [locale]);
    const deliverySelectOptions = useMemo(() => getDeliverySelectOptions(), [locale]);
    const sideSessions = useSideGenStoreSlice(store, (s) => s.sideSessions);
    const settings = useSideGenStoreSlice(store, (s) => s.settings);
    const activeTarget = useSideGenStoreSlice(store, (s) => s.activeTarget);
    const defaultDelivery = settings.offMainline?.defaultDelivery ?? 'radar_hint';
    const sidegenDisplayRegexRules = useMemo(
        () =>
            resolveActivePreset(settings).regexRules.filter(
                (rule) => rule.scope === 'sidegen',
            ),
        [settings],
    );
    const formatTranscriptContent = (entry: SideSessionTranscriptEntry): string =>
        entry.role === 'user' || entry.role === 'assistant'
            ? applyRegexRules(entry.content, sidegenDisplayRegexRules, {
                  stage: 'display',
                  sender: entry.role,
                  scope: 'sidegen',
              })
            : entry.content;

    const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
    const [searchQuery, setSearchQuery] = useState<string>('');
    const [searchOpen, setSearchOpen] = useState<boolean>(false);
    const [transcriptCache, setTranscriptCache] = useState<
        Record<string, readonly SideSessionTranscriptEntry[]>
    >({});
    const fetchedTranscriptIdsRef = useRef<Set<string>>(new Set());
    const [compactingId, setCompactingId] = useState<string | null>(null);
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
    const [deletingId, setDeletingId] = useState<string | null>(null);

    // Read-only transcript modal state.
    const [transcriptSession, setTranscriptSession] = useState<SideSessionInfo | null>(null);
    const [transcriptEntries, setTranscriptEntries] = useState<SideSessionTranscriptEntry[]>([]);
    const [loadingTranscript, setLoadingTranscript] = useState<boolean>(false);
    const [transcriptError, setTranscriptError] = useState<string | null>(null);

    // Create new SideSession modal state.
    const [createModalOpen, setCreateModalOpen] = useState<boolean>(false);
    const [newId, setNewId] = useState<string>('');
    const [newTitle, setNewTitle] = useState<string>('');
    const [newScope, setNewScope] = useState<SideSessionScope>('branch');
    const [newConnectionId, setNewConnectionId] = useState<string>('inherit');
    const [newSystemPrompt, setNewSystemPrompt] = useState<string>('');
    const [newWatermarkHigh, setNewWatermarkHigh] = useState<string>('24000');
    const [newWatermarkLow, setNewWatermarkLow] = useState<string>('12000');
    const [enableAutoBridge, setEnableAutoBridge] = useState<boolean>(false);
    const [bridgePath, setBridgePath] = useState<string>('/side/npc.md');
    const [bridgeTitle, setBridgeTitle] = useState<string>('');
    const [bridgeDelivery, setBridgeDelivery] = useState<SideClueDelivery>(defaultDelivery);
    const [bridgeMode, setBridgeMode] = useState<'append' | 'replace'>('append');
    const [bridgeKeywordsText, setBridgeKeywordsText] = useState<string>('');
    const [creating, setCreating] = useState<boolean>(false);
    const [createError, setCreateError] = useState<string | null>(null);

    const connectionOptions = useMemo(
        () => [
            { value: 'inherit', label: t('跟随主连接') },
            ...Object.values(settings.connections).map((conn) => ({
                value: conn.id,
                label: `${conn.name}${conn.model ? ` (${conn.model})` : ''}`,
            })),
        ],
        [locale, settings.connections],
    );

    // Lazily populate transcripts when search is active so users can search across session messages too.
    useEffect(() => {
        if (!searchOpen && !searchQuery.trim()) {
            return;
        }
        const runtime = store.getSideGenRuntime();
        if (!runtime) {
            return;
        }
        let cancelled = false;
        const missing = sideSessions.filter(
            (s) => !fetchedTranscriptIdsRef.current.has(s.id),
        );
        if (missing.length === 0) {
            return;
        }
        for (const s of missing) {
            fetchedTranscriptIdsRef.current.add(s.id);
        }
        void Promise.all(
            missing.map(async (session) => {
                try {
                    const entries = await runtime.getTranscript(session.id);
                    return [session.id, entries] as const;
                } catch {
                    return [session.id, [] as SideSessionTranscriptEntry[]] as const;
                }
            }),
        ).then((pairs) => {
            if (cancelled) {
                return;
            }
            setTranscriptCache((prev) => {
                const next = { ...prev };
                for (const [id, entries] of pairs) {
                    next[id] = entries;
                }
                return next;
            });
        });
        return () => {
            cancelled = true;
        };
    }, [searchOpen, searchQuery, sideSessions, store]);

    const filteredSessions = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        return sideSessions.filter((session) => {
            if (scopeFilter !== 'all' && session.scope !== scopeFilter) {
                return false;
            }
            if (!q) {
                return true;
            }
            if (
                session.title.toLowerCase().includes(q)
                || session.id.toLowerCase().includes(q)
                || session.systemPrompt.toLowerCase().includes(q)
                || (session.autoBridge?.path.toLowerCase().includes(q) ?? false)
                || (session.autoBridge?.title.toLowerCase().includes(q) ?? false)
                || (session.autoBridge?.keywords.some((kw) => kw.toLowerCase().includes(q)) ?? false)
            ) {
                return true;
            }
            const cachedEntries = transcriptCache[session.id];
            if (cachedEntries?.some((entry) => entry.content.toLowerCase().includes(q))) {
                return true;
            }
            return false;
        });
    }, [scopeFilter, searchQuery, sideSessions, transcriptCache]);

    const handleToggleSearch = () => {
        if (searchOpen || searchQuery.length > 0) {
            setSearchQuery('');
            setSearchOpen(false);
        } else {
            setSearchOpen(true);
        }
    };

    const handleViewTranscript = async (session: SideSessionInfo) => {
        setTranscriptSession(session);
        setTranscriptEntries([]);
        setTranscriptError(null);

        const runtime = store.getSideGenRuntime();
        if (!runtime) {
            setTranscriptError(t('支线运行时未连接，无法拉取实时对话记录。'));
            return;
        }

        setLoadingTranscript(true);
        try {
            const entries = await runtime.getTranscript(session.id);
            setTranscriptEntries(entries);
        } catch (err) {
            setTranscriptError(t('加载对话记录失败：{error}', { error: formatErrorMessage(err) }));
        } finally {
            setLoadingTranscript(false);
        }
    };

    const handleCopyTranscript = async () => {
        if (!transcriptSession || transcriptEntries.length === 0) {
            return;
        }
        const text = transcriptEntries
            .map((entry) => {
                const body = formatTranscriptContent(entry);
                const mediaNote =
                    entry.media && entry.media.length > 0
                        ? entry.media
                              .map((m, idx) =>
                                  t('[媒体: {name}]', {
                                      name: m.name ?? `${m.type}-${idx + 1}`,
                                  }),
                              )
                              .join('\n')
                        : '';
                const combined = [body, mediaNote].filter(Boolean).join('\n');
                return `[${entry.role}]\n${combined}`;
            })
            .join('\n\n---\n\n');
        const ok = await copyTextSafe(text);
        store.pushToast(
            ok ? t('已复制对话记录') : t('复制失败，请手动选中复制'),
            ok ? 'success' : 'warning',
        );
    };

    const handleCompact = async (session: SideSessionInfo) => {
        if (compactingId) {
            return;
        }
        const runtime = store.getSideGenRuntime();
        if (!runtime) {
            store.pushToast(t('支线运行时未连接，无法执行压缩'), 'warning');
            return;
        }

        setCompactingId(session.id);
        try {
            const result = await runtime.compactSession(session.id);
            await store.refreshSideGenState(activeTarget);
            if (result.compacted) {
                store.pushToast(
                    t('已压缩 {id}，当前长度约 {tokens} tokens', {
                        id: session.id,
                        tokens: formatTokenCount(result.estimatedTokens),
                    }),
                    'success',
                );
            } else {
                store.pushToast(
                    t('{id} 当前历史较短，暂无需压缩（约 {tokens} tokens）', {
                        id: session.id,
                        tokens: formatTokenCount(result.estimatedTokens),
                    }),
                    'primary',
                );
            }
        } catch (err) {
            store.pushToast(t('压缩对话失败：{error}', { error: formatErrorMessage(err) }), 'error');
        } finally {
            setCompactingId(null);
        }
    };

    const handleDelete = async (session: SideSessionInfo) => {
        if (deletingId) {
            return;
        }
        const runtime = store.getSideGenRuntime();
        setDeletingId(session.id);
        try {
            if (runtime) {
                await runtime.deleteSession(session.id);
                await store.refreshSideGenState(activeTarget);
            } else {
                store.setSideSessions(sideSessions.filter((s) => s.id !== session.id));
            }
            setConfirmDeleteId(null);
            store.pushToast(t('已删除支线对话：{id}', { id: session.id }), 'warning');
        } catch (err) {
            store.pushToast(t('删除对话失败：{error}', { error: formatErrorMessage(err) }), 'error');
        } finally {
            setDeletingId(null);
        }
    };

    const openCreateModal = () => {
        setNewId('');
        setNewTitle('');
        setNewScope('branch');
        setNewConnectionId('inherit');
        setNewSystemPrompt('');
        setNewWatermarkHigh('24000');
        setNewWatermarkLow('12000');
        setEnableAutoBridge(false);
        setBridgePath('/side/npc.md');
        setBridgeTitle('');
        setBridgeDelivery(defaultDelivery);
        setBridgeMode('append');
        setBridgeKeywordsText('');
        setCreateError(null);
        setCreateModalOpen(true);
    };

    const handleCreateSession = async () => {
        if (creating) {
            return;
        }
        const runtime = store.getSideGenRuntime();
        if (!runtime) {
            setCreateError(t('支线运行时未连接，无法新建支线对话。'));
            return;
        }
        const title = newTitle.trim();
        if (!title) {
            setCreateError(t('请填写对话名称。'));
            return;
        }
        if (enableAutoBridge && !bridgePath.trim().startsWith('/side/')) {
            setCreateError(t('暗线笔记路径必须以 /side/ 开头。'));
            return;
        }

        const high = Math.max(1000, Math.floor(Number(newWatermarkHigh) || 24000));
        const low = Math.max(500, Math.min(high - 1, Math.floor(Number(newWatermarkLow) || 12000)));

        setCreating(true);
        setCreateError(null);
        try {
            const created = await runtime.createSession({
                ...(newId.trim() ? { id: newId.trim() } : {}),
                title,
                scope: newScope,
                systemPrompt: newSystemPrompt.trim(),
                connectionId: newConnectionId,
                watermark: { high, low },
                ...(enableAutoBridge
                    ? {
                        autoBridge: {
                            path: bridgePath.trim(),
                            delivery: bridgeDelivery,
                            keywords: parseKeywordsInput(bridgeKeywordsText),
                            title: bridgeTitle.trim() || title,
                            mode: bridgeMode,
                        },
                    }
                    : {}),
            });
            await store.refreshSideGenState(activeTarget);
            setCreateModalOpen(false);
            store.pushToast(t('已创建支线对话：{id}', { id: created.id }), 'success');
        } catch (err) {
            setCreateError(t('创建失败：{error}', { error: formatErrorMessage(err) }));
        } finally {
            setCreating(false);
        }
    };

    return (
        <div class="ag-view-scroll ag-thin-scroll">
            <div class="ag-stack-v">
                <div
                    class="ag-row-wrap"
                    style={{ justifyContent: 'space-between', alignItems: 'center' }}
                >
                    <div class="ag-row-wrap">
                        <SegmentedControl<ScopeFilter>
                            ariaLabel={t('支线对话保存范围筛选')}
                            value={scopeFilter}
                            options={scopeFilterOptions}
                            onChange={setScopeFilter}
                        />
                        <Badge tone="neutral">
                            {t('共 {count} 个对话', { count: filteredSessions.length })}
                        </Badge>
                    </div>

                    <div class="ag-row" style={{ gap: '6px' }}>
                        <SearchToggleButton
                            expanded={searchOpen || searchQuery.length > 0}
                            hasQuery={searchQuery.length > 0}
                            ariaLabel={t('搜索支线对话')}
                            onToggle={handleToggleSearch}
                        />
                        <Button
                            variant="primary"
                            size="sm"
                            icon={<IconPlus size={14} />}
                            onClick={openCreateModal}
                        >
                            {t('新建支线对话')}
                        </Button>
                    </div>
                </div>

                <CollapsibleSearchBar
                    value={searchQuery}
                    onChange={setSearchQuery}
                    expanded={searchOpen}
                    onExpandedChange={setSearchOpen}
                    hideToggle
                    ariaLabel={t('搜索支线对话')}
                    placeholder={t('搜索对话标题、ID、关键词或消息内容...')}
                />

                {filteredSessions.length === 0 ? (
                    <EmptyState
                        icon={<IconDatabase size={22} />}
                        title={
                            sideSessions.length === 0 ? t('暂无支线对话') : t('当前筛选下无对话')
                        }
                        description={t('支线对话拥有独立的历史记录，不占用主聊天上下文，还可自动把结果存为 /side/* 暗线笔记。')}
                        action={
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<IconPlus size={14} />}
                                onClick={openCreateModal}
                            >
                                {t('新建支线对话')}
                            </Button>
                        }
                    />
                ) : (
                    <div class="ag-stack-v">
                        {filteredSessions.map((session) => {
                            const high = Math.max(1, session.watermark.high);
                            const low = Math.max(0, Math.min(high, session.watermark.low));
                            const fillPct = Math.max(
                                0,
                                Math.min(100, (session.estimatedTokens / high) * 100),
                            );
                            const lowMarkerPct = Math.max(0, Math.min(100, (low / high) * 100));
                            const overHigh = session.estimatedTokens >= high;
                            const isConfirming = confirmDeleteId === session.id;
                            const isCompacting = compactingId === session.id;
                            const isDeleting = deletingId === session.id;
                            const connLabel =
                                session.connectionId === 'inherit'
                                    ? t('跟随主连接')
                                    : (settings.connections[session.connectionId]?.name
                                        ?? session.connectionId);

                            return (
                                <SideSessionCard
                                    key={session.id}
                                    sessionId={session.id}
                                    getContextMenu={() => ({
                                        ariaLabel: t('支线对话 {title} 操作菜单', {
                                            title: session.title,
                                        }),
                                        headerLabel: `${session.title} (${session.id})`,
                                        items: [
                                            {
                                                id: 'view-transcript',
                                                label: t('查看对话记录 ({turns} 轮)', {
                                                    turns: session.turns,
                                                }),
                                                icon: <IconEye size={15} />,
                                                onSelect: () => void handleViewTranscript(session),
                                            },
                                            {
                                                id: 'open-sdk',
                                                label: t('在「接口调试」中发消息'),
                                                icon: <IconPlay size={15} />,
                                                onSelect: () =>
                                                    store.openConsole('sidegen', {
                                                        sideGenSubTab: 'sdk',
                                                        sideSessionId: session.id,
                                                    }),
                                            },
                                            {
                                                id: 'compact',
                                                label: t('立即压缩历史'),
                                                icon: <IconRefresh size={15} />,
                                                disabled: Boolean(compactingId),
                                                onSelect: () => void handleCompact(session),
                                            },
                                            ...(session.autoBridge?.path
                                                ? [
                                                      {
                                                          id: 'open-clue',
                                                          label: t('打开关联暗线笔记'),
                                                          icon: <IconFileText size={15} />,
                                                          onSelect: () =>
                                                              store.openSideClue(
                                                                  session.autoBridge!.path,
                                                              ),
                                                      },
                                                  ]
                                                : []),
                                            {
                                                id: 'copy-id',
                                                label: t('复制对话 ID'),
                                                separatorBefore: true,
                                                icon: <IconCopy size={15} />,
                                                onSelect: () => {
                                                    void copyTextSafe(session.id).then((ok) => {
                                                        store.pushToast(
                                                            ok
                                                                ? t('已复制对话 ID：{id}', {
                                                                      id: session.id,
                                                                  })
                                                                : t('复制失败'),
                                                            ok ? 'success' : 'warning',
                                                        );
                                                    });
                                                },
                                            },
                                            {
                                                id: 'delete',
                                                label: t('删除支线对话'),
                                                separatorBefore: true,
                                                danger: true,
                                                disabled: Boolean(deletingId),
                                                icon: <IconTrash size={15} />,
                                                onSelect: () => {
                                                    store.openModal({
                                                        kind: 'confirm',
                                                        title: t('删除支线对话确认'),
                                                        message: t(
                                                            '确定删除支线对话「{title}」({id}) 吗？',
                                                            {
                                                                title: session.title,
                                                                id: session.id,
                                                            },
                                                        ),
                                                        confirmLabel: t('确认删除'),
                                                        tone: 'danger',
                                                        onConfirm: () => handleDelete(session),
                                                    });
                                                },
                                            },
                                        ],
                                    })}
                                >
                                    <div class="ag-side-session-header">
                                        <div class="ag-min-w-0" style={{ flex: '1 1 240px' }}>
                                            <div class="ag-row-wrap" style={{ gap: '6px' }}>
                                                <span style={{ fontWeight: 700, fontSize: '14px' }}>
                                                    {session.title}
                                                </span>
                                                <span class="ag-pill ag-pill-primary ag-mono">
                                                    {session.id}
                                                </span>
                                                <span
                                                    class={
                                                        session.scope === 'branch'
                                                            ? 'ag-pill ag-pill-success'
                                                            : 'ag-pill ag-pill-warning'
                                                    }
                                                    title={`scope: ${session.scope}`}
                                                >
                                                    {session.scope === 'branch'
                                                        ? t('随重生成回退')
                                                        : t('整局聊天保留')}
                                                </span>
                                                <span class="ag-pill ag-pill-muted">
                                                    {connLabel}
                                                </span>
                                            </div>

                                            <div
                                                class="ag-row-wrap"
                                                style={{
                                                    marginTop: '6px',
                                                    fontSize: '12px',
                                                    color: 'var(--muted-foreground)',
                                                    gap: '6px 12px',
                                                }}
                                            >
                                                <span>
                                                    {t('进度：')}
                                                    <code class="ag-mono">
                                                        {formatAnchor(session.anchor)}
                                                    </code>
                                                    {session.scope === 'chat' ? t('（整局保留）') : ''}
                                                </span>
                                                <span>
                                                    {t('自动存为暗线笔记：')}
                                                    {session.autoBridge ? (
                                                        <>
                                                            <code
                                                                class="ag-mono"
                                                                style={{ color: 'var(--primary)' }}
                                                            >
                                                                {session.autoBridge.path}
                                                            </code>{' '}
                                                            <span
                                                                class={
                                                                    getDeliveryMeta(
                                                                        session.autoBridge.delivery,
                                                                    ).pillClass
                                                                }
                                                            >
                                                                {
                                                                    getDeliveryMeta(
                                                                        session.autoBridge.delivery,
                                                                    ).shortLabel
                                                                }
                                                            </span>
                                                        </>
                                                    ) : (
                                                        t('未开启')
                                                    )}
                                                </span>
                                                <span>
                                                    {t('轮次：')}
                                                    <strong>
                                                        {t('{turns} 轮', { turns: session.turns })}
                                                    </strong>
                                                </span>
                                                <span>
                                                    {t('更新：{time}', {
                                                        time: formatShortTime(session.updatedAt),
                                                    })}
                                                </span>
                                            </div>
                                        </div>

                                        <div class="ag-row-wrap" style={{ flexShrink: 0 }}>
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                onClick={() => {
                                                    void handleViewTranscript(session);
                                                }}
                                            >
                                                {t('查看记录 ({turns} 轮)', {
                                                    turns: session.turns,
                                                })}
                                            </Button>
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                loading={isCompacting}
                                                icon={<IconRefresh size={13} />}
                                                onClick={() => {
                                                    void handleCompact(session);
                                                }}
                                            >
                                                {isCompacting ? t('压缩中…') : t('压缩')}
                                            </Button>

                                            {isConfirming ? (
                                                <>
                                                    <Button
                                                        variant="danger"
                                                        size="sm"
                                                        loading={isDeleting}
                                                        onClick={() => {
                                                            void handleDelete(session);
                                                        }}
                                                    >
                                                        {t('确认删除')}
                                                    </Button>
                                                    <Button
                                                        variant="ghost"
                                                        size="sm"
                                                        disabled={isDeleting}
                                                        onClick={() => setConfirmDeleteId(null)}
                                                    >
                                                        {t('取消')}
                                                    </Button>
                                                </>
                                            ) : (
                                                <Button
                                                    variant="danger"
                                                    size="sm"
                                                    icon={<IconTrash size={13} />}
                                                    onClick={() => setConfirmDeleteId(session.id)}
                                                >
                                                    {t('删除')}
                                                </Button>
                                            )}
                                        </div>
                                    </div>

                                    <div class="ag-progress-track" aria-label={t('上下文长度进度')}>
                                        <div
                                            class="ag-progress-fill"
                                            style={{
                                                width: `${fillPct}%`,
                                                background: overHigh
                                                    ? 'var(--warning)'
                                                    : 'var(--primary)',
                                            }}
                                        />
                                        <div
                                            class="ag-progress-marker"
                                            style={{ left: `${lowMarkerPct}%` }}
                                            title={t('压缩后保留字数：{tokens} tokens', {
                                                tokens: formatTokenCount(low),
                                            })}
                                        />
                                    </div>

                                    <div class="ag-side-session-stats">
                                        <span>
                                            {t('长度 {current} / {high} tok（压缩后保留 {low}）', {
                                                current: formatTokenCount(session.estimatedTokens),
                                                high: formatTokenCount(high),
                                                low: formatTokenCount(low),
                                            })}
                                        </span>
                                        <span style={{ color: 'var(--success)', fontWeight: 600 }}>
                                            {t('缓存命中 {rate}', {
                                                rate: session.lastCacheHitRate ?? '—',
                                            })}
                                        </span>
                                    </div>
                                </SideSessionCard>
                            );
                        })}
                    </div>
                )}
            </div>

            {/* Read-only Transcript Modal */}
            <ShadowModal
                open={Boolean(transcriptSession)}
                title={
                    transcriptSession
                        ? t('只读对话记录 · {id}', { id: transcriptSession.id })
                        : t('只读对话记录')
                }
                maxWidth="680px"
                onClose={() => setTranscriptSession(null)}
                footer={
                    <>
                        {transcriptEntries.length > 0 ? (
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<IconCopy size={14} />}
                                onClick={() => {
                                    void handleCopyTranscript();
                                }}
                            >
                                {t('复制记录')}
                            </Button>
                        ) : null}
                        <Button
                            variant="primary"
                            size="sm"
                            onClick={() => setTranscriptSession(null)}
                        >
                            {t('关闭窗口')}
                        </Button>
                    </>
                }
            >
                {transcriptSession ? (
                    <div class="ag-stack-v">
                        <div class="ag-banner ag-banner-primary">
                            <div
                                class="ag-row-wrap"
                                style={{ justifyContent: 'space-between', gap: '8px' }}
                            >
                                <span>
                                    {t('保存范围：')}
                                    <strong>
                                        {transcriptSession.scope === 'branch'
                                            ? t('随重生成回退')
                                            : t('整局聊天保留')}
                                    </strong>{' '}
                                    {t('· 进度：')}
                                    <code class="ag-mono">
                                        {formatAnchor(transcriptSession.anchor)}
                                    </code>
                                </span>
                                <span>
                                    {t('缓存命中：')}
                                    <strong style={{ color: 'var(--success)' }}>
                                        {transcriptSession.lastCacheHitRate ?? '—'}
                                    </strong>
                                </span>
                            </div>
                        </div>

                        {loadingTranscript ? (
                            <div
                                style={{
                                    padding: '24px',
                                    textAlign: 'center',
                                    color: 'var(--muted-foreground)',
                                    fontSize: '12px',
                                }}
                            >
                                {t('正在加载对话记录…')}
                            </div>
                        ) : transcriptError ? (
                            <div class="ag-banner ag-banner-warning">{transcriptError}</div>
                        ) : transcriptEntries.length === 0 ? (
                            <EmptyState
                                title={t('暂无对话记录')}
                                description={t('该支线对话还没有发过消息，可以去「接口调试」页签发第一条消息。')}
                            />
                        ) : (
                            <div class="ag-side-transcript-list">
                                {transcriptEntries.map((entry, idx) => (
                                    <div
                                        key={`${entry.role}_${idx}`}
                                        class={
                                            entry.role === 'user'
                                                ? 'ag-side-transcript-item ag-side-transcript-user'
                                                : 'ag-side-transcript-item'
                                        }
                                    >
                                        <div
                                            class="ag-row"
                                            style={{
                                                justifyContent: 'space-between',
                                                marginBottom: '4px',
                                            }}
                                        >
                                            <span
                                                style={{
                                                    fontSize: '11px',
                                                    fontWeight: 600,
                                                    color: 'var(--muted-foreground)',
                                                }}
                                            >
                                                {roleLabel(entry.role)}
                                            </span>
                                            {entry.timestamp ? (
                                                <span
                                                    class="ag-mono"
                                                    style={{
                                                        fontSize: '10px',
                                                        color: 'var(--muted-foreground)',
                                                    }}
                                                >
                                                    {formatShortTime(entry.timestamp)}
                                                </span>
                                            ) : null}
                                        </div>
                                        {entry.content ? (
                                            <div style={{ whiteSpace: 'pre-wrap' }}>
                                                {formatTranscriptContent(entry)}
                                            </div>
                                        ) : null}
                                        {entry.media && entry.media.length > 0 ? (
                                            <MediaAttachmentGallery
                                                media={entry.media}
                                                compact
                                                contextId={`${transcriptSession.id}:${idx}`}
                                            />
                                        ) : null}
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                ) : null}
            </ShadowModal>

            {/* Create SideSession Modal */}
            <ShadowModal
                open={createModalOpen}
                title={t('新建支线对话')}
                maxWidth="600px"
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
                                void handleCreateSession();
                            }}
                        >
                            {creating ? t('创建中…') : t('创建对话')}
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

                    <div class="ag-grid-2">
                        <FormField label={t('对话名称')} required>
                            <TextInput
                                ariaLabel={t('对话名称')}
                                value={newTitle}
                                placeholder={t('例如：林晚（加密通讯）')}
                                disabled={creating}
                                onInput={setNewTitle}
                            />
                        </FormField>

                        <FormField
                            label={t('对话 ID（可选）')}
                            hint={t('留空将自动生成；角色卡脚本按此 ID 发消息')}
                        >
                            <TextInput
                                ariaLabel={t('对话 ID')}
                                value={newId}
                                placeholder={t('例如：phone:linwan')}
                                disabled={creating}
                                onInput={setNewId}
                            />
                        </FormField>
                    </div>

                    <div class="ag-grid-2">
                        <FormField label={t('保存范围')}>
                            <SelectInput<SideSessionScope>
                                ariaLabel={t('对话保存范围')}
                                value={newScope}
                                options={sessionScopeOptions}
                                disabled={creating}
                                onChange={setNewScope}
                            />
                        </FormField>

                        <FormField label={t('API 连接', undefined, 'field')}>
                            <SelectInput
                                ariaLabel={t('对话 API 连接')}
                                value={newConnectionId}
                                options={connectionOptions}
                                disabled={creating}
                                onChange={setNewConnectionId}
                            />
                        </FormField>
                    </div>

                    <FormField
                        label={t('系统设定（固定开头）')}
                        hint={t('创建后固定不变，可享受提示词缓存加速')}
                    >
                        <TextAreaInput
                            ariaLabel={t('系统设定')}
                            value={newSystemPrompt}
                            rows={4}
                            placeholder={t('描述支线角色身份、信息隔离要求与回复风格…')}
                            disabled={creating}
                            onInput={setNewSystemPrompt}
                        />
                    </FormField>

                    <div class="ag-grid-2">
                        <FormField
                            label={t('自动压缩字数上限')}
                            hint={t('Tokens · 超过此长度自动压缩旧消息')}
                        >
                            <TextInput
                                ariaLabel={t('自动压缩字数上限')}
                                type="number"
                                min={1000}
                                value={newWatermarkHigh}
                                disabled={creating}
                                onInput={setNewWatermarkHigh}
                            />
                        </FormField>
                        <FormField
                            label={t('压缩后保留字数')}
                            hint={t('Tokens · 压缩后保留的最近对话长度')}
                        >
                            <TextInput
                                ariaLabel={t('压缩后保留字数')}
                                type="number"
                                min={500}
                                value={newWatermarkLow}
                                disabled={creating}
                                onInput={setNewWatermarkLow}
                            />
                        </FormField>
                    </div>

                    <ToggleSwitch
                        checked={enableAutoBridge}
                        disabled={creating}
                        label={t('自动存为暗线笔记')}
                        description={t('每轮支线对话结束后，自动把结果写入指定的 /side/* 笔记')}
                        onChange={setEnableAutoBridge}
                    />

                    {enableAutoBridge ? (
                        <div class="ag-stack-v">
                            <div class="ag-grid-2">
                                <FormField label={t('暗线笔记路径 (/side/*)')} required>
                                    <TextInput
                                        ariaLabel={t('暗线笔记路径')}
                                        value={bridgePath}
                                        placeholder="/side/linwan.md"
                                        disabled={creating}
                                        onInput={setBridgePath}
                                    />
                                </FormField>
                                <FormField label={t('笔记标题')}>
                                    <TextInput
                                        ariaLabel={t('暗线笔记标题')}
                                        value={bridgeTitle}
                                        placeholder={t('留空则使用对话名称')}
                                        disabled={creating}
                                        onInput={setBridgeTitle}
                                    />
                                </FormField>
                            </div>
                            <div class="ag-grid-2">
                                <FormField label={t('AI 如何看到这条笔记')}>
                                    <SelectInput<SideClueDelivery>
                                        ariaLabel={t('笔记可见方式')}
                                        value={bridgeDelivery}
                                        options={deliverySelectOptions}
                                        disabled={creating}
                                        onChange={setBridgeDelivery}
                                    />
                                </FormField>
                                <FormField label={t('写入方式')}>
                                    <SelectInput<'append' | 'replace'>
                                        ariaLabel={t('笔记写入方式')}
                                        value={bridgeMode}
                                        options={autoBridgeModeOptions}
                                        disabled={creating}
                                        onChange={setBridgeMode}
                                    />
                                </FormField>
                            </div>
                            <FormField label={t('触发关键词')} hint={t('逗号分隔')}>
                                <TextInput
                                    ariaLabel={t('笔记触发关键词')}
                                    value={bridgeKeywordsText}
                                    placeholder={t('例如：林晚, 老码头, 门禁卡')}
                                    disabled={creating}
                                    onInput={setBridgeKeywordsText}
                                />
                            </FormField>
                        </div>
                    ) : null}
                </div>
            </ShadowModal>
        </div>
    );
}
