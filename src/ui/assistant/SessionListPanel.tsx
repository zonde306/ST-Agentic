import type { ComponentChildren, TargetedKeyboardEvent, TargetedMouseEvent } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AssistantMode, AssistantSession, PendingApproval } from '@/core/types';
import { type ContextMenuDescriptor, useContextMenuTrigger } from '@/ui/components';
import {
    IconCheck,
    IconClose,
    IconEdit,
    IconExport,
    IconLayers,
    IconMessage,
    IconSearch,
    IconTrash,
} from '@/ui/components/Icons';
import { useI18n } from '@/ui/i18n';
import {
    ASSISTANT_MODE_META,
    ASSISTANT_MODE_ORDER,
    countSessionPendingApprovals,
    formatAssistantTime,
    formatFullTimestamp,
    getLastDialogueTimestamp,
} from './assistant-helpers';

export interface SessionListPanelProps {
    sessions: readonly AssistantSession[];
    selectedSessionId: string | null;
    streamingSessionId?: string | null;
    approvalsById: ReadonlyMap<string, PendingApproval>;
    activeUndoCount: number;
    isMobile: boolean;
    onSelectSession: (sessionId: string) => void;
    onCreateSession: () => void;
    onRenameSession: (sessionId: string, nextTitle: string) => void | Promise<boolean | void>;
    onDeleteSession: (sessionId: string) => void;
    onChangeSessionMode?: (sessionId: string, mode: AssistantMode) => void;
    onCompactSession?: (sessionId: string) => void;
    onExportSessionMarkdown?: (session: AssistantSession) => void;
    onOpenUndoModal: () => void;
    onCloseDrawer?: () => void;
}

interface SessionListRowProps {
    sessionId: string;
    isSelected: boolean;
    isEditing: boolean;
    getContextMenu: () => ContextMenuDescriptor;
    children: ComponentChildren;
}

function SessionListRow({
    sessionId,
    isSelected,
    isEditing,
    getContextMenu,
    children,
}: SessionListRowProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu, {
        disabled: isEditing,
        allowNestedControls: true,
    });
    return (
        <div
            role="listitem"
            data-assistant-session-item={sessionId}
            class={
                isSelected
                    ? 'ag-ast-session-item ag-ast-session-item-active'
                    : 'ag-ast-session-item'
            }
            style={{
                display: 'flex',
                flexDirection: 'row',
                alignItems: 'center',
                gap: '4px',
                padding: '4px 10px',
            }}
            {...ctxProps}
        >
            {children}
        </div>
    );
}

/**
 * Assistant Session List Panel.
 * - Mobile (`< 768px` in `'list'` stack): fills the viewport; selecting a session pushes `'detail'`.
 * - Desktop (`>= 768px`): rendered inside the slide-out left drawer toggled by `☰ 会话 (N)`.
 */
export function SessionListPanel({
    sessions,
    selectedSessionId,
    streamingSessionId,
    approvalsById,
    activeUndoCount,
    isMobile,
    onSelectSession,
    onCreateSession,
    onRenameSession,
    onDeleteSession,
    onChangeSessionMode,
    onCompactSession,
    onExportSessionMarkdown,
    onOpenUndoModal,
    onCloseDrawer,
}: SessionListPanelProps) {
    const { locale, t } = useI18n();
    const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
    const [titleDraft, setTitleDraft] = useState<string>('');
    const [nowMs, setNowMs] = useState<number>(() => Date.now());
    const [searchOpen, setSearchOpen] = useState<boolean>(false);
    const [searchQuery, setSearchQuery] = useState<string>('');
    const renameInputRef = useRef<HTMLInputElement | null>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);

    const isSearchVisible = searchOpen || searchQuery.length > 0;

    useEffect(() => {
        const timer = setInterval(() => {
            setNowMs(Date.now());
        }, 30_000);
        return () => clearInterval(timer);
    }, []);

    useEffect(() => {
        if (!searchOpen) {
            return;
        }
        const input = searchInputRef.current;
        if (input) {
            input.focus();
        }
    }, [searchOpen]);

    const sortedSessions = useMemo(
        () =>
            [...sessions].sort((a, b) => {
                const diff = getLastDialogueTimestamp(b) - getLastDialogueTimestamp(a);
                if (diff !== 0) {
                    return diff;
                }
                return b.updatedAt - a.updatedAt;
            }),
        [sessions],
    );

    const filteredSessions = useMemo(() => {
        const normalized = searchQuery.trim().toLowerCase();
        if (!normalized) {
            return sortedSessions;
        }
        return sortedSessions.filter((session) => {
            if (session.title.toLowerCase().includes(normalized)) {
                return true;
            }
            const modeMeta = ASSISTANT_MODE_META[session.mode];
            const modeText = [
                modeMeta.label,
                modeMeta.fullLabel,
                session.mode,
                session.mode === 'full' && session.stAdminEnabled ? t('管家') : '',
            ]
                .join(' ')
                .toLowerCase();
            if (modeText.includes(normalized)) {
                return true;
            }
            return session.messages.some((msg) =>
                msg.content.toLowerCase().includes(normalized),
            );
        });
    }, [locale, searchQuery, sortedSessions, t]);

    const handleToggleSearch = () => {
        if (isSearchVisible) {
            setSearchQuery('');
            setSearchOpen(false);
            return;
        }
        setSearchOpen(true);
    };

    const handleCloseSearch = () => {
        setSearchQuery('');
        setSearchOpen(false);
    };

    const handleSearchKeyDown = (event: TargetedKeyboardEvent<HTMLInputElement>) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
            event.preventDefault();
            if (searchQuery.length > 0) {
                setSearchQuery('');
            } else {
                setSearchOpen(false);
            }
        }
    };

    useEffect(() => {
        if (editingSessionId && !sessions.some((s) => s.id === editingSessionId)) {
            setEditingSessionId(null);
            setTitleDraft('');
        }
    }, [editingSessionId, sessions]);

    useEffect(() => {
        if (!editingSessionId) {
            return;
        }
        const input = renameInputRef.current;
        if (input) {
            input.focus();
            try {
                input.select();
            } catch {
                // Ignore selection errors in restricted environments.
            }
        }
    }, [editingSessionId]);

    const handleCancelRename = (event?: TargetedMouseEvent<HTMLButtonElement>) => {
        event?.stopPropagation();
        setEditingSessionId(null);
        setTitleDraft('');
    };

    const handleCommitRename = async (session: AssistantSession) => {
        const trimmed = titleDraft.trim();
        if (!trimmed) {
            return;
        }
        setEditingSessionId(null);
        setTitleDraft('');
        if (trimmed === session.title) {
            return;
        }
        await onRenameSession(session.id, trimmed);
    };

    const handleRenameKeyDown = (
        event: TargetedKeyboardEvent<HTMLInputElement>,
        session: AssistantSession,
    ) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
            event.preventDefault();
            handleCancelRename();
            return;
        }
        if (event.key === 'Enter' && !event.isComposing && titleDraft.trim()) {
            event.preventDefault();
            void handleCommitRename(session);
        }
    };

    return (
        <div
            class="ag-ast-session-panel"
            data-assistant-session-panel="true"
            data-assistant-panel-mode={isMobile ? 'mobile-list' : 'desktop-drawer'}
        >
            <div class="ag-ast-session-header">
                <button
                    type="button"
                    data-assistant-create-session="true"
                    class="ag-btn ag-btn-primary ag-btn-sm"
                    style={{ flex: '1 1 auto', minWidth: 0, borderRadius: '12px', fontWeight: 600 }}
                    onClick={onCreateSession}
                >
                    <span>{t('＋ 新建会话')}</span>
                </button>
                <button
                    type="button"
                    data-assistant-session-search-toggle="true"
                    aria-label={isSearchVisible ? t('收起会话搜索') : t('搜索会话')}
                    aria-expanded={isSearchVisible}
                    title={isSearchVisible ? t('收起会话搜索') : t('搜索会话')}
                    class="ag-ast-topbar-btn"
                    style={{
                        width: '40px',
                        height: '40px',
                        padding: 0,
                        ...(isSearchVisible ? { color: 'var(--primary)' } : {}),
                    }}
                    onClick={handleToggleSearch}
                >
                    <IconSearch size={16} />
                </button>
                {!isMobile && onCloseDrawer ? (
                    <button
                        type="button"
                        data-assistant-close-drawer="true"
                        aria-label={t('关闭会话抽屉')}
                        title={t('关闭会话抽屉')}
                        class="ag-ast-topbar-btn"
                        onClick={onCloseDrawer}
                    >
                        ✕
                    </button>
                ) : null}
            </div>

            {isSearchVisible ? (
                <div
                    data-assistant-session-search-bar="true"
                    style={{
                        flexShrink: 0,
                        padding: '8px 10px',
                        borderBottom: '1px solid var(--border)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        minWidth: 0,
                    }}
                >
                    <input
                        ref={searchInputRef}
                        type="text"
                        class="ag-input"
                        data-assistant-session-search-input="true"
                        aria-label={t('搜索助手会话')}
                        placeholder={t('搜索标题、模式或消息内容...')}
                        value={searchQuery}
                        style={{
                            flex: '1 1 auto',
                            minWidth: 0,
                            fontSize: '16px',
                        }}
                        onInput={(e) => setSearchQuery(e.currentTarget.value)}
                        onKeyDown={handleSearchKeyDown}
                        onKeyUp={(e) => e.stopPropagation()}
                    />
                    <button
                        type="button"
                        data-assistant-session-search-clear="true"
                        aria-label={t('清除并关闭搜索')}
                        title={t('关闭搜索 (Esc)')}
                        class="ag-ast-topbar-btn"
                        style={{ width: '40px', height: '40px', padding: 0 }}
                        onClick={handleCloseSearch}
                    >
                        <IconClose size={15} />
                    </button>
                </div>
            ) : null}

            <div class="ag-ast-session-list ag-thin-scroll" role="list" aria-label={t('助手会话列表')}>
                {sessions.length === 0 ? (
                    <div
                        class="ag-empty"
                        style={{ minHeight: '160px', padding: '24px 12px' }}
                    >
                        <div class="ag-empty-title">{t('暂无助手会话')}</div>
                        <div class="ag-empty-desc">
                            {t('点击上方「＋ 新建会话」，在独立上下文中开始对话与写卡协助。')}
                        </div>
                    </div>
                ) : filteredSessions.length === 0 ? (
                    <div
                        class="ag-empty"
                        data-assistant-session-search-empty="true"
                        style={{ minHeight: '140px', padding: '24px 12px' }}
                    >
                        <div class="ag-empty-title">{t('未找到匹配的会话')}</div>
                        <div class="ag-empty-desc">
                            {t('尝试更换关键词，或清除搜索以查看全部 {count} 个会话。', {
                                count: sessions.length,
                            })}
                        </div>
                    </div>
                ) : (
                    filteredSessions.map((session) => {
                        const modeMeta = ASSISTANT_MODE_META[session.mode];
                        const pendingCount = countSessionPendingApprovals(session, approvalsById);
                        const isSelected = session.id === selectedSessionId;
                        const isEditing = editingSessionId === session.id;
                        const lastDialogueTs = getLastDialogueTimestamp(session);
                        const modeLabel =
                            session.mode === 'full' && session.stAdminEnabled
                                ? `${modeMeta.icon} ${modeMeta.label} · ${t('管家')}`
                                : `${modeMeta.icon} ${modeMeta.label}`;

                        return (
                            <SessionListRow
                                key={session.id}
                                sessionId={session.id}
                                isSelected={isSelected}
                                isEditing={isEditing}
                                getContextMenu={() => ({
                                    ariaLabel: t('会话 {title} 操作菜单', { title: session.title }),
                                    headerLabel: session.title,
                                    items: [
                                        {
                                            id: 'open',
                                            label: t('打开会话'),
                                            icon: <IconMessage size={15} />,
                                            onSelect: () => {
                                                if (editingSessionId !== null) {
                                                    setEditingSessionId(null);
                                                    setTitleDraft('');
                                                }
                                                onSelectSession(session.id);
                                            },
                                        },
                                        {
                                            id: 'rename',
                                            label: t('重命名会话'),
                                            icon: <IconEdit size={15} />,
                                            onSelect: () => {
                                                setEditingSessionId(session.id);
                                                setTitleDraft(session.title);
                                            },
                                        },
                                        ...(onChangeSessionMode
                                            ? ASSISTANT_MODE_ORDER.map((m, mIdx) => ({
                                                  id: `mode-${m}`,
                                                  label: ASSISTANT_MODE_META[m].fullLabel,
                                                  sectionLabel:
                                                      mIdx === 0 ? t('切换工作模式') : undefined,
                                                  separatorBefore: mIdx === 0,
                                                  checked: session.mode === m,
                                                  onSelect: () =>
                                                      onChangeSessionMode(session.id, m),
                                              }))
                                            : []),
                                        ...(onCompactSession
                                            ? [
                                                  {
                                                      id: 'compact',
                                                      label: t('压缩会话上下文'),
                                                      separatorBefore: true,
                                                      icon: <IconLayers size={15} />,
                                                      disabled:
                                                          streamingSessionId === session.id,
                                                      onSelect: () =>
                                                          onCompactSession(session.id),
                                                  },
                                              ]
                                            : []),
                                        ...(onExportSessionMarkdown
                                            ? [
                                                  {
                                                      id: 'export-md',
                                                      label: t('导出对话 Markdown'),
                                                      separatorBefore: !onCompactSession,
                                                      icon: <IconExport size={15} />,
                                                      onSelect: () =>
                                                          onExportSessionMarkdown(session),
                                                  },
                                              ]
                                            : []),
                                        {
                                            id: 'delete',
                                            label: t('删除会话'),
                                            separatorBefore: true,
                                            danger: true,
                                            icon: <IconTrash size={15} />,
                                            onSelect: () => onDeleteSession(session.id),
                                        },
                                    ],
                                })}
                            >
                                {isEditing ? (
                                    <div
                                        class="ag-ast-session-rename-row"
                                        data-assistant-session-rename-form={session.id}
                                        onClick={(e) => e.stopPropagation()}
                                    >
                                        <input
                                            ref={renameInputRef}
                                            type="text"
                                            class="ag-ast-session-rename-input"
                                            data-assistant-session-rename-input={session.id}
                                            aria-label={t('编辑会话标题：{title}', {
                                                title: session.title,
                                            })}
                                            placeholder={t('输入会话标题...')}
                                            maxLength={80}
                                            value={titleDraft}
                                            onInput={(e) => setTitleDraft(e.currentTarget.value)}
                                            onKeyDown={(e) => handleRenameKeyDown(e, session)}
                                            onKeyUp={(e) => e.stopPropagation()}
                                        />
                                        <button
                                            type="button"
                                            data-assistant-session-rename-save={session.id}
                                            aria-label={t('保存会话标题')}
                                            title={t('保存 (Enter)')}
                                            class="ag-ast-title-edit-btn ag-ast-title-edit-save"
                                            disabled={!titleDraft.trim()}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                void handleCommitRename(session);
                                            }}
                                        >
                                            <IconCheck size={14} />
                                        </button>
                                        <button
                                            type="button"
                                            data-assistant-session-rename-cancel={session.id}
                                            aria-label={t('取消重命名')}
                                            title={t('取消 (Esc)')}
                                            class="ag-ast-title-edit-btn"
                                            onClick={handleCancelRename}
                                        >
                                            <IconClose size={14} />
                                        </button>
                                    </div>
                                ) : (
                                        <button
                                            type="button"
                                            data-assistant-session-select={session.id}
                                            aria-current={isSelected ? 'true' : undefined}
                                            onClick={() => {
                                                if (editingSessionId !== null) {
                                                    setEditingSessionId(null);
                                                    setTitleDraft('');
                                                }
                                                onSelectSession(session.id);
                                            }}
                                            style={{
                                                flex: '1 1 auto',
                                                minWidth: 0,
                                                minHeight: '44px',
                                                padding: '6px 4px',
                                                border: 'none',
                                                background: 'transparent',
                                                color: 'inherit',
                                                textAlign: 'left',
                                                cursor: 'pointer',
                                                display: 'flex',
                                                flexDirection: 'column',
                                                gap: '6px',
                                            }}
                                        >
                                            <div class="ag-ast-session-item-top">
                                                <span
                                                    class="ag-ast-session-item-title"
                                                    title={session.title}
                                                >
                                                    {session.title}
                                                </span>
                                                {pendingCount > 0 ? (
                                                    <span
                                                        class="ag-pill ag-pill-warning"
                                                        style={{ borderRadius: '9999px', flexShrink: 0 }}
                                                    >
                                                        {t('待审 {count}', { count: pendingCount })}
                                                    </span>
                                                ) : null}
                                            </div>
                                            <div class="ag-ast-session-item-meta">
                                                <span class={`ag-pill ${modeMeta.pillClass}`}>
                                                    {modeLabel}
                                                </span>
                                                <span
                                                    style={{ whiteSpace: 'nowrap' }}
                                                    data-assistant-session-time={session.id}
                                                    title={t('最后对话：{time}', {
                                                        time: formatFullTimestamp(lastDialogueTs),
                                                    })}
                                                >
                                                    {t('{count} 条', { count: session.messages.length })} ·{' '}
                                                    {formatAssistantTime(lastDialogueTs, nowMs)}
                                                </span>
                                            </div>
                                        </button>
                                )}
                            </SessionListRow>
                        );
                    })
                )}
            </div>

            <div class="ag-ast-session-footer">
                <button
                    type="button"
                    data-assistant-session-undo-btn="true"
                    class="ag-ast-topbar-btn"
                    style={{
                        width: '100%',
                        justifyContent: 'space-between',
                        padding: '0 12px',
                    }}
                    onClick={onOpenUndoModal}
                >
                    <span>{t('↩ 写前快照撤销历史')}</span>
                    <span
                        class={
                            activeUndoCount > 0
                                ? 'ag-pill ag-pill-warning'
                                : 'ag-pill ag-pill-muted'
                        }
                        style={{ borderRadius: '9999px' }}
                    >
                        {activeUndoCount}
                    </span>
                </button>
            </div>
        </div>
    );
}
