import {
    Fragment,
    type TargetedKeyboardEvent,
    type TargetedMouseEvent,
    type TargetedPointerEvent,
} from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { applyWorkbenchRegex } from '@/core/assistant';
import type {
    AssistantAttachment,
    AssistantCompactionNotice,
    AssistantMessage,
    PendingApproval,
    RegexRule,
    UndoRecord,
} from '@/core/types';
import {
    type ContextMenuDescriptor,
    MarkdownContent,
    MediaAttachmentGallery,
    useContextMenuTrigger,
} from '@/ui/components';
import {
    IconAlertTriangle,
    IconChevronDown,
    IconChevronRight,
    IconCopy,
    IconEdit,
    IconExport,
    IconFileText,
    IconFiles,
    IconFolder,
    IconGitBranch,
    IconInfo,
    IconPlay,
    IconRefresh,
    IconTrash,
} from '@/ui/components/Icons';
import { t, useI18n } from '@/ui/i18n';
import { useAppStoreInstance } from '@/ui/store';
import { copyTextToClipboard } from '@/ui/studio/studio-helpers';
import { ActivityTimeline } from './ActivityTimeline';
import { buildActivityTimeline } from './activity-timeline-model';
import { AttachedApprovalCard } from './AttachedApprovalCard';
import {
    formatAssistantTime,
    formatFileSize,
    renderSimpleMarkdown,
} from './assistant-helpers';

export interface MessageBubbleProps {
    message: AssistantMessage;
    /** Preset regex rules (filtered to `scope === 'workbench'` and applied transiently at `'display'` stage). */
    regexRules?: readonly RegexRule[];
    isMobile?: boolean;
    isStreaming?: boolean;
    isLastMessage?: boolean;
    canRegenerate?: boolean;
    isSessionStreaming?: boolean;
    isCompacting?: boolean;
    isEditing?: boolean;
    isSyntheticStreaming?: boolean;
    actionsOpen?: boolean;
    approvalsById: ReadonlyMap<string, PendingApproval>;
    undoById: ReadonlyMap<string, UndoRecord>;
    busyApprovalId?: string | null;
    busyUndoId?: string | null;
    onDecideApproval: (
        approvalId: string,
        decision: 'approve' | 'reject',
        feedback?: string,
    ) => void | Promise<void>;
    onRetryApproval: (approvalId: string, feedback?: string) => void | Promise<void>;
    onApplyUndo: (undoId: string) => void | Promise<void>;
    onPreviewFile: (path: string) => void;
    onPreviewImage?: (attachment: AssistantAttachment) => void;
    onToggleActions?: (messageId: string) => void;
    onCloseActions?: () => void;
    onStartEdit?: (messageId: string) => void;
    onCancelEdit?: () => void;
    onSaveEdit?: (messageId: string, newContent: string) => void | Promise<void>;
    onSaveAndResendEdit?: (messageId: string, newContent: string) => void | Promise<void>;
    onRetract?: (messageId: string) => void | Promise<void>;
    onRegenerate?: () => void | Promise<void>;
    canContinue?: boolean;
    onContinue?: () => void | Promise<void>;
    onCompactAndRetryOverflow?: () => void | Promise<void>;
    onCopy?: (content: string) => void | Promise<void>;
    onSaveToWorkspaceFile?: (
        message: AssistantMessage,
        content: string,
    ) => void | Promise<void>;
}

function getContinueHint(message: AssistantMessage): string {
    switch (message.errorCode) {
        case 'network':
            return t('网络波动或连接中断，已保留已完成进度，可接着继续生成。');
        case 'empty_response':
            return t('模型返回了空响应，可继续生成或重新生成。');
        case 'max_tool_rounds':
            return t('已达到单轮最大工具调用次数，已完成的工具结果已保留。');
        case 'length':
            return t('输出达到长度上限已截断，可从断点位置接着输出。');
        case 'user_stop':
            return t('生成已手动中止，可从当前进度继续或重新生成。');
        case 'generic':
            return t('生成在完成前发生异常中断，可尝试接着继续或重新生成。');
        default:
            return t('上一轮工具执行后未输出最终回复，可继续生成。');
    }
}

/**
 * Visual tone of the continue/recovery card (design spec §3.11):
 * failures use `warning`, deliberate pauses / limits use a neutral tone.
 */
function getContinueTone(message: AssistantMessage): 'warning' | 'neutral' {
    switch (message.errorCode) {
        case 'network':
        case 'empty_response':
        case 'generic':
            return 'warning';
        default:
            return 'neutral';
    }
}

function getInterruptedStatusLabel(errorCode?: AssistantMessage['errorCode']): string {
    switch (errorCode) {
        case 'context_overflow':
            return t('上下文超限已中止');
        case 'network':
            return t('网络中断');
        case 'empty_response':
            return t('空响应中断');
        case 'max_tool_rounds':
            return t('达到轮次上限');
        case 'length':
            return t('输出截断');
        case 'user_stop':
            return t('已手动中止');
        case 'generic':
            return t('异常中断');
        default:
            return t('已手动中止');
    }
}

function splitFilePath(filePath: string): { dir: string; name: string } {
    const idx = filePath.lastIndexOf('/');
    if (idx < 0) {
        return { dir: '', name: filePath };
    }
    return { dir: filePath.slice(0, idx + 1), name: filePath.slice(idx + 1) || filePath };
}

/** Files referenced up to this count render inline; beyond it they collapse into one summary row. */
const FILE_REFS_INLINE_LIMIT = 2;

function FileRefChip({
    filePath,
    showDir,
    onPreviewFile,
}: {
    filePath: string;
    showDir: boolean;
    onPreviewFile: (path: string) => void;
}) {
    useI18n();
    const store = useAppStoreInstance();
    const { dir, name } = splitFilePath(filePath);
    const isSideClue = filePath.startsWith('/side/');
    const ctxProps = useContextMenuTrigger((): ContextMenuDescriptor => ({
        ariaLabel: t('文件 {path} 操作菜单', { path: filePath }),
        headerLabel: filePath,
        items: [
            {
                id: 'preview',
                label: t('快速预览'),
                icon: <IconFileText size={15} />,
                onSelect: () => onPreviewFile(filePath),
            },
            isSideClue
                ? {
                      id: 'open-sidegen',
                      label: t('在「注释与支线」中打开'),
                      icon: <IconFolder size={15} />,
                      onSelect: () => store.openSideClue(filePath),
                  }
                : {
                      id: 'open-files',
                      label: t('在「文件与变量」中打开'),
                      icon: <IconFiles size={15} />,
                      onSelect: () =>
                          store.openConsole('files', {
                              filePath,
                              viewMode: 'edit',
                          }),
                  },
            ...(!isSideClue
                ? [
                      {
                          id: 'open-diff',
                          label: t('查看修改对比 (Diff)'),
                          icon: <IconGitBranch size={15} />,
                          onSelect: () =>
                              store.openConsole('files', {
                                  filePath,
                                  viewMode: 'diff',
                              }),
                      },
                  ]
                : []),
            {
                id: 'copy-path',
                label: t('复制文件路径'),
                separatorBefore: true,
                icon: <IconCopy size={15} />,
                onSelect: () => {
                    void copyTextToClipboard(filePath).then((ok) => {
                        store.pushToast(
                            ok ? t('已复制路径：{path}', { path: filePath }) : t('复制失败'),
                            ok ? 'success' : 'warning',
                        );
                    });
                },
            },
        ],
    }));

    return (
        <button
            type="button"
            class="ag-ast-file-chip"
            data-file-path={filePath}
            title={t('预览只读文件：{path}', { path: filePath })}
            onClick={() => onPreviewFile(filePath)}
            {...ctxProps}
        >
            <span class="ag-ast-file-chip-icon" aria-hidden="true">
                <IconFileText size={13} />
            </span>
            {showDir && dir ? <span class="ag-ast-file-chip-dir">{dir}</span> : null}
            <span class="ag-ast-file-chip-name">{name}</span>
        </button>
    );
}

/**
 * Compact file-reference strip under an assistant reply (design spec §3.15):
 * <= 2 files render inline; more collapse into a single summary row that expands
 * into a scroll-capped, directory-grouped grid.
 */
function FileRefsStrip({
    messageId,
    fileRefs,
    onPreviewFile,
}: {
    messageId: string;
    fileRefs: readonly string[];
    onPreviewFile: (path: string) => void;
}) {
    useI18n();
    const [expanded, setExpanded] = useState(false);

    if (fileRefs.length <= FILE_REFS_INLINE_LIMIT) {
        return (
            <div class="ag-ast-file-refs" data-assistant-file-refs={messageId}>
                {fileRefs.map((filePath) => (
                    <FileRefChip
                        key={filePath}
                        filePath={filePath}
                        showDir
                        onPreviewFile={onPreviewFile}
                    />
                ))}
            </div>
        );
    }

    const groups = new Map<string, string[]>();
    for (const filePath of fileRefs) {
        const { dir } = splitFilePath(filePath);
        const list = groups.get(dir);
        if (list) {
            list.push(filePath);
        } else {
            groups.set(dir, [filePath]);
        }
    }
    const previewNames = fileRefs
        .slice(0, 2)
        .map((p) => splitFilePath(p).name)
        .join(t('、'));

    return (
        <div
            class="ag-ast-file-refs ag-ast-file-refs-collapsible"
            data-assistant-file-refs={messageId}
            data-expanded={expanded ? 'true' : 'false'}
        >
            <button
                type="button"
                class="ag-ast-file-refs-toggle"
                aria-expanded={expanded}
                data-assistant-file-refs-toggle={messageId}
                onClick={() => setExpanded((prev) => !prev)}
            >
                <span class="ag-ast-file-refs-toggle-icon" aria-hidden="true">
                    <IconFiles size={14} />
                </span>
                <span class="ag-ast-file-refs-count">
                    {t('引用 {count} 个文件', { count: fileRefs.length })}
                </span>
                {!expanded ? (
                    <span class="ag-ast-file-refs-preview">
                        {fileRefs.length > 2
                            ? t('{names} 等', { names: previewNames })
                            : previewNames}
                    </span>
                ) : (
                    <span class="ag-ast-file-refs-preview" />
                )}
                <span class="ag-ast-file-refs-chevron" aria-hidden="true">
                    {expanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                </span>
            </button>
            {expanded ? (
                <div class="ag-ast-file-refs-panel ag-thin-scroll">
                    {Array.from(groups.entries()).map(([dir, paths]) => (
                        <div key={dir || '/'} class="ag-ast-file-group">
                            {groups.size > 1 || dir ? (
                                <div class="ag-ast-file-group-label" title={dir}>
                                    {dir || '/'}
                                    <span class="ag-ast-file-group-count">{paths.length}</span>
                                </div>
                            ) : null}
                            <div class="ag-ast-file-group-grid">
                                {paths.map((filePath) => (
                                    <FileRefChip
                                        key={filePath}
                                        filePath={filePath}
                                        showDir={false}
                                        onPreviewFile={onPreviewFile}
                                    />
                                ))}
                            </div>
                        </div>
                    ))}
                </div>
            ) : null}
        </div>
    );
}

function formatTokenCountShort(tokens: number): string {
    const safe = Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0;
    if (safe < 1_000) {
        return String(safe);
    }
    if (safe < 100_000) {
        return `${(safe / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
    }
    if (safe < 1_000_000) {
        return `${Math.round(safe / 1_000)}k`;
    }
    return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

function CompactionNoticePill({
    messageId,
    notice,
}: {
    messageId: string;
    notice: AssistantCompactionNotice;
}) {
    useI18n();
    const [expanded, setExpanded] = useState<boolean>(false);
    const hasDetails = Boolean(
        notice.summaryText?.trim()
        || notice.focusInstruction?.trim()
        || notice.archivedChunkPath?.trim(),
    );
    const beforeLabel = formatTokenCountShort(notice.tokensBefore);
    const afterLabel = formatTokenCountShort(notice.tokensAfter);
    const coreLabel = t(
        '已压缩上下文：{before} → {after} tok（压缩 {turns} 轮 · 折叠 {folded} 条工具输出）',
        {
            before: beforeLabel,
            after: afterLabel,
            turns: notice.archivedTurns,
            folded: notice.foldedToolResults,
        },
    );

    return (
        <div
            class="ag-ast-compaction-sep"
            data-assistant-compaction-notice={messageId}
        >
            <div class="ag-ast-compaction-line-row">
                <span class="ag-ast-compaction-rule" aria-hidden="true" />
                {hasDetails ? (
                    <button
                        type="button"
                        class="ag-ast-compaction-pill"
                        data-assistant-compaction-toggle={messageId}
                        aria-expanded={expanded}
                        onClick={() => setExpanded((prev) => !prev)}
                    >
                        <span class="ag-ast-compaction-pill-text">
                            {coreLabel} · {expanded ? t('收起交接摘要 ▴') : t('查看交接摘要 ▾')}
                        </span>
                    </button>
                ) : (
                    <span class="ag-ast-compaction-pill ag-ast-compaction-pill-static">
                        {coreLabel}
                    </span>
                )}
                <span class="ag-ast-compaction-rule" aria-hidden="true" />
            </div>

            {expanded && hasDetails ? (
                <div
                    class="ag-ast-compaction-summary"
                    data-assistant-compaction-summary={messageId}
                >
                    {notice.focusInstruction?.trim() ? (
                        <div class="ag-ast-compaction-meta">
                            <strong>{t('保留重点：')}</strong>
                            <span>{notice.focusInstruction.trim()}</span>
                        </div>
                    ) : null}
                    {notice.archivedChunkPath?.trim() ? (
                        <div class="ag-ast-compaction-meta ag-mono">
                            {t('压缩路径：{path}', { path: notice.archivedChunkPath.trim() })}
                        </div>
                    ) : null}
                    {notice.summaryText?.trim() ? (
                        <pre class="ag-ast-compaction-pre ag-thin-scroll">
                            {notice.summaryText.trim()}
                        </pre>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}

/**
 * Assistant or User chat bubble, featuring:
 * - Collapsible thinking + tool-call activity strip with redaction badge & quick undo
 * - Full safe GFM Markdown rendering (AST -> VNodes) for assistant replies & streaming cursor
 * - Clickable read-only file reference chips
 * - Inline attached approval cards directly inside the AI bubble
 */
export function MessageBubble({
    message,
    regexRules,
    isMobile = false,
    isStreaming = false,
    isLastMessage: _isLastMessage = false,
    canRegenerate = false,
    isSessionStreaming = false,
    isCompacting = false,
    isEditing = false,
    isSyntheticStreaming = false,
    actionsOpen = false,
    approvalsById,
    undoById,
    busyApprovalId = null,
    busyUndoId = null,
    onDecideApproval,
    onRetryApproval,
    onApplyUndo,
    onPreviewFile,
    onPreviewImage,
    onToggleActions,
    onCloseActions,
    onStartEdit,
    onCancelEdit,
    onSaveEdit,
    onSaveAndResendEdit,
    onRetract,
    onRegenerate,
    canContinue = false,
    onContinue,
    onCompactAndRetryOverflow,
    onCopy,
    onSaveToWorkspaceFile,
}: MessageBubbleProps) {
    useI18n();
    const [editDraft, setEditDraft] = useState<string>(message.content);
    const [copied, setCopied] = useState<boolean>(false);
    const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const latestContentRef = useRef<string>(message.content);
    const lastPointerTypeRef = useRef<string>('mouse');
    latestContentRef.current = message.content;

    const attachments = Array.isArray(message.attachments) ? message.attachments : [];
    const hasAttachments = attachments.length > 0;
    const media = Array.isArray(message.media) ? message.media : [];
    const hasMedia = media.length > 0;
    const isAssistantRole = message.role !== 'user';
    const timelineForMenu = isAssistantRole
        ? buildActivityTimeline(message, { isStreaming })
        : null;
    const displayContentForMenu = timelineForMenu?.finalContent ?? message.content;
    const approvalsForMenu: PendingApproval[] = isAssistantRole && Array.isArray(message.approvalIds)
        ? message.approvalIds
            .map((id) => approvalsById.get(id))
            .filter((item): item is PendingApproval => Boolean(item))
        : [];
    const hasPendingApprovalsForMenu = approvalsForMenu.some((a) => a.status === 'pending');
    const toolCallsForMenu = Array.isArray(message.toolCalls) ? message.toolCalls : [];
    const showContinueForMenu = Boolean(
        isAssistantRole
        && !isEditing
        && !isStreaming
        && _isLastMessage
        && !hasPendingApprovalsForMenu
        && message.errorCode !== 'context_overflow'
        && (canContinue
            || message.canContinue
            || message.interrupted
            || (!displayContentForMenu.trim() && !hasMedia && toolCallsForMenu.length > 0 && approvalsForMenu.length === 0)),
    );

    const bubbleCtxProps = useContextMenuTrigger((): ContextMenuDescriptor => {
        if (message.role === 'user') {
            return {
                ariaLabel: t('用户消息操作菜单'),
                headerLabel: t('用户消息'),
                items: [
                    {
                        id: 'copy',
                        label: t('复制消息文本'),
                        icon: <IconCopy size={15} />,
                        onSelect: () => {
                            onCloseActions?.();
                            void handleCopyClick();
                        },
                    },
                    ...(onStartEdit
                        ? [
                              {
                                  id: 'edit',
                                  label: t('编辑消息'),
                                  icon: <IconEdit size={15} />,
                                  disabled: isSessionStreaming,
                                  onSelect: () => {
                                      onCloseActions?.();
                                      onStartEdit(message.id);
                                  },
                              },
                          ]
                        : []),
                    ...(onRetract
                        ? [
                              {
                                  id: 'retract',
                                  label: t('撤回此条及后续消息'),
                                  separatorBefore: true,
                                  danger: true,
                                  icon: <IconTrash size={15} />,
                                  disabled: isSessionStreaming,
                                  onSelect: () => {
                                      onCloseActions?.();
                                      void onRetract(message.id);
                                  },
                              },
                          ]
                        : []),
                ],
            };
        }

        return {
            ariaLabel: t('助手回复操作菜单'),
            headerLabel: t('Agentic 助手'),
            items: [
                {
                    id: 'copy',
                    label: t('复制回复 Markdown'),
                    icon: <IconCopy size={15} />,
                    onSelect: () => {
                        onCloseActions?.();
                        void handleCopyClick();
                    },
                },
                ...(showContinueForMenu && onContinue
                    ? [
                          {
                              id: 'continue',
                              label: message.errorCode === 'max_tool_rounds' ? t('继续执行') : t('继续生成'),
                              icon: <IconPlay size={15} />,
                              disabled: isSessionStreaming || isCompacting,
                              onSelect: () => {
                                  onCloseActions?.();
                                  void onContinue();
                              },
                          },
                      ]
                    : []),
                ...(canRegenerate && onRegenerate
                    ? [
                          {
                              id: 'regenerate',
                              label: t('重新生成末尾回复'),
                              icon: <IconRefresh size={15} />,
                              disabled: isSessionStreaming || isCompacting,
                              onSelect: () => {
                                  onCloseActions?.();
                                  void onRegenerate();
                              },
                          },
                      ]
                    : []),
                ...(onStartEdit
                    ? [
                          {
                              id: 'edit',
                              label: t('改写消息'),
                              icon: <IconEdit size={15} />,
                              disabled: isSessionStreaming,
                              onSelect: () => {
                                  onCloseActions?.();
                                  onStartEdit(message.id);
                              },
                          },
                      ]
                    : []),
                ...(onSaveToWorkspaceFile && displayContentForMenu.trim().length > 0
                    ? [
                          {
                              id: 'save-workspace',
                              label: t('保存回复到工作区文件'),
                              separatorBefore: true,
                              icon: <IconExport size={15} />,
                              onSelect: () => {
                                  onCloseActions?.();
                                  void onSaveToWorkspaceFile(message, displayContentForMenu);
                              },
                          },
                      ]
                    : []),
                ...(onRetract
                    ? [
                          {
                              id: 'retract',
                              label: t('撤回消息'),
                              separatorBefore: true,
                              danger: true,
                              icon: <IconTrash size={15} />,
                              disabled: isSessionStreaming,
                              onSelect: () => {
                                  onCloseActions?.();
                                  void onRetract(message.id);
                              },
                          },
                      ]
                    : []),
            ],
        };
    }, {
        disabled: isEditing || isStreaming || isSyntheticStreaming,
    });

    useEffect(() => {
        return () => {
            if (copyTimerRef.current) {
                clearTimeout(copyTimerRef.current);
            }
        };
    }, []);

    useEffect(() => {
        if (!isEditing) {
            return;
        }
        setEditDraft(latestContentRef.current);
        const ta = editTextareaRef.current;
        if (ta) {
            ta.focus();
            const len = ta.value.length;
            try {
                ta.setSelectionRange(len, len);
            } catch {
                // Ignore selection errors in restricted environments.
            }
        }
    }, [isEditing, message.id]);

    const handlePointerDown = (event: TargetedPointerEvent<HTMLDivElement>) => {
        if (event.pointerType) {
            lastPointerTypeRef.current = event.pointerType;
        }
    };

    const handleBubbleTap = (event: TargetedMouseEvent<HTMLDivElement>) => {
        const selected = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
        if (selected && selected.length > 0) {
            return;
        }
        const target = event.target as HTMLElement | null;
        if (
            target
            && typeof target.closest === 'function'
            && target.closest('button, a, input, textarea, select, audio, video, [data-approval-id], [data-media-lightbox]')
        ) {
            return;
        }
        if (
            isMobile
            || lastPointerTypeRef.current === 'touch'
            || lastPointerTypeRef.current === 'pen'
        ) {
            onToggleActions?.(message.id);
        }
    };

    const handleCopyClick = async () => {
        onCloseActions?.();
        const textPayload =
            message.role === 'assistant'
                ? buildActivityTimeline(message).finalContent || message.content
                : message.content;
        const copyPayload =
            textPayload
            || (hasAttachments
                ? attachments.map((att) => t('[附件: {name}]', { name: att.name })).join('\n')
                : '')
            || (hasMedia
                ? media
                    .map((m, idx) =>
                        t('[媒体: {name}]', { name: m.name ?? `${m.type}-${idx + 1}` }),
                    )
                    .join('\n')
                : '');
        await onCopy?.(copyPayload);
        setCopied(true);
        if (copyTimerRef.current) {
            clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => {
            setCopied(false);
        }, 1500);
    };

    const handleEditKeyDown = (event: TargetedKeyboardEvent<HTMLTextAreaElement>) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
            event.preventDefault();
            onCancelEdit?.();
            return;
        }
        if (
            (event.ctrlKey || event.metaKey)
            && event.key === 'Enter'
            && !event.isComposing
            && (editDraft.trim().length > 0 || hasAttachments)
            && !isSessionStreaming
        ) {
            event.preventDefault();
            if (message.role === 'user' && onSaveAndResendEdit) {
                void onSaveAndResendEdit(message.id, editDraft);
            } else if (onSaveEdit) {
                void onSaveEdit(message.id, editDraft);
            }
        }
    };

    const handleEditKeyUp = (event: TargetedKeyboardEvent<HTMLTextAreaElement>) => {
        event.stopPropagation();
    };

    const showActions = !isEditing && !isStreaming && !isSyntheticStreaming;

    if (message.role === 'user') {
        const renderedUserContent = message.content
            ? applyWorkbenchRegex(message.content, regexRules, 'display', 'user')
            : '';
        return (
            <Fragment>
                <div
                    class="ag-ast-msg-row ag-ast-msg-row-user"
                    data-assistant-message={message.id}
                    data-message-role="user"
                    data-actions-open={actionsOpen ? 'true' : 'false'}
                >
                <div
                    class={
                        isEditing
                            ? 'ag-ast-msg-col ag-ast-msg-col-user ag-ast-msg-col-editing'
                            : 'ag-ast-msg-col ag-ast-msg-col-user'
                    }
                >
                    {isEditing ? (
                        <div class="ag-ast-edit-box" data-assistant-edit-box={message.id}>
                            <textarea
                                ref={editTextareaRef}
                                class="ag-ast-edit-textarea ag-thin-scroll"
                                data-assistant-edit-input={message.id}
                                aria-label={t('改写消息内容')}
                                value={editDraft}
                                onInput={(e) => setEditDraft(e.currentTarget.value)}
                                onKeyDown={handleEditKeyDown}
                                onKeyUp={handleEditKeyUp}
                            />
                            {hasAttachments ? (
                                <div class="ag-ast-edit-att-hint">
                                    {t('📎 保留原消息中的 {count} 个附件', { count: attachments.length })}
                                </div>
                            ) : null}
                            <div class="ag-ast-edit-actions">
                                <button
                                    type="button"
                                    class="ag-btn ag-btn-ghost ag-btn-sm"
                                    data-assistant-edit-cancel={message.id}
                                    onClick={() => onCancelEdit?.()}
                                >
                                    {t('取消')}
                                </button>
                                <button
                                    type="button"
                                    class="ag-btn ag-btn-secondary ag-btn-sm"
                                    data-assistant-edit-save={message.id}
                                    disabled={(!editDraft.trim() && !hasAttachments) || isSessionStreaming}
                                    onClick={() => void onSaveEdit?.(message.id, editDraft)}
                                >
                                    {t('仅保存')}
                                </button>
                                <button
                                    type="button"
                                    class="ag-btn ag-btn-primary ag-btn-sm"
                                    data-assistant-edit-resend={message.id}
                                    disabled={(!editDraft.trim() && !hasAttachments) || isSessionStreaming}
                                    onClick={() => void onSaveAndResendEdit?.(message.id, editDraft)}
                                >
                                    {t('保存并发送')}
                                </button>
                            </div>
                        </div>
                    ) : (
                        <div
                            class="ag-ast-bubble-user"
                            {...bubbleCtxProps}
                            onPointerDown={(e) => {
                                handlePointerDown(e);
                                bubbleCtxProps.onPointerDown(e);
                            }}
                            onClick={handleBubbleTap}
                        >
                            {hasAttachments ? (
                                <div
                                    class="ag-ast-msg-attachments"
                                    data-assistant-msg-attachments={message.id}
                                >
                                    {attachments.map((att) => {
                                        if (att.kind === 'image') {
                                            return (
                                                <button
                                                    key={att.id}
                                                    type="button"
                                                    class="ag-ast-att-image-btn"
                                                    title={t('预览图片：{name}', { name: att.name })}
                                                    aria-label={t('预览图片 {name}', { name: att.name })}
                                                    data-assistant-attachment-id={att.id}
                                                    data-attachment-kind="image"
                                                    onClick={() => onPreviewImage?.(att)}
                                                >
                                                    <img
                                                        src={att.dataUrl}
                                                        alt={att.name}
                                                        class="ag-ast-att-image"
                                                    />
                                                </button>
                                            );
                                        }
                                        if (att.kind === 'audio') {
                                            return (
                                                <div
                                                    key={att.id}
                                                    class="ag-ast-att-media-card"
                                                    data-assistant-attachment-id={att.id}
                                                    data-attachment-kind="audio"
                                                >
                                                    <div class="ag-ast-att-media-header">
                                                        <span class="ag-ast-att-media-name">
                                                            🎵 {att.name}
                                                        </span>
                                                        <span>{formatFileSize(att.size)}</span>
                                                    </div>
                                                    <audio
                                                        controls
                                                        preload="metadata"
                                                        src={att.dataUrl}
                                                        class="ag-ast-att-audio"
                                                    />
                                                </div>
                                            );
                                        }
                                        if (att.kind === 'video') {
                                            return (
                                                <div
                                                    key={att.id}
                                                    class="ag-ast-att-media-card"
                                                    data-assistant-attachment-id={att.id}
                                                    data-attachment-kind="video"
                                                >
                                                    <div class="ag-ast-att-media-header">
                                                        <span class="ag-ast-att-media-name">
                                                            🎬 {att.name}
                                                        </span>
                                                        <span>{formatFileSize(att.size)}</span>
                                                    </div>
                                                    <video
                                                        controls
                                                        playsInline
                                                        preload="metadata"
                                                        src={att.dataUrl}
                                                        class="ag-ast-att-video"
                                                    />
                                                </div>
                                            );
                                        }
                                        return (
                                            <div
                                                key={att.id}
                                                class="ag-ast-att-file-card"
                                                data-assistant-attachment-id={att.id}
                                                data-attachment-kind="file"
                                            >
                                                <span aria-hidden="true">📄</span>
                                                <span class="ag-ast-att-media-name">{att.name}</span>
                                                <span
                                                    style={{
                                                        fontSize: '10px',
                                                        color: 'var(--muted-foreground)',
                                                        flexShrink: 0,
                                                    }}
                                                >
                                                    {formatFileSize(att.size)}
                                                </span>
                                            </div>
                                        );
                                    })}
                                </div>
                            ) : null}

                            {renderedUserContent ? (
                                <div
                                    class="ag-ast-bubble-content"
                                    data-assistant-message-content={message.id}
                                >
                                    {renderSimpleMarkdown(renderedUserContent)}
                                </div>
                            ) : null}
                        </div>
                    )}

                    {showActions ? (
                        <div
                            class="ag-ast-msg-actions ag-ast-msg-actions-user"
                            data-assistant-msg-actions={message.id}
                        >
                            <div class="ag-ast-msg-actions-inner">
                                <button
                                    type="button"
                                    class="ag-ast-action-btn"
                                    data-msg-action="copy"
                                    title={copied ? t('已复制') : t('复制')}
                                    aria-label={t('复制消息')}
                                    onClick={() => void handleCopyClick()}
                                >
                                    {copied ? '✅' : '📋'}
                                </button>
                                <button
                                    type="button"
                                    class="ag-ast-action-btn"
                                    data-msg-action="edit"
                                    title={t('改写消息')}
                                    aria-label={t('改写消息')}
                                    disabled={isSessionStreaming}
                                    onClick={() => {
                                        onCloseActions?.();
                                        onStartEdit?.(message.id);
                                    }}
                                >
                                    ✏️
                                </button>
                                {canRegenerate ? (
                                    <button
                                        type="button"
                                        class="ag-ast-action-btn"
                                        data-msg-action="regenerate"
                                        title={t('重新生成')}
                                        aria-label={t('重新生成末尾消息')}
                                        disabled={isSessionStreaming}
                                        onClick={() => {
                                            onCloseActions?.();
                                            void onRegenerate?.();
                                        }}
                                    >
                                        🔄
                                    </button>
                                ) : null}
                                <button
                                    type="button"
                                    class="ag-ast-action-btn ag-ast-action-btn-danger"
                                    data-msg-action="retract"
                                    title={t('撤回消息')}
                                    aria-label={t('撤回消息')}
                                    disabled={isSessionStreaming}
                                    onClick={() => {
                                        onCloseActions?.();
                                        void onRetract?.(message.id);
                                    }}
                                >
                                    ↩️
                                </button>
                            </div>
                        </div>
                    ) : null}
                </div>
            </div>
                {message.compactionNotice ? (
                    <CompactionNoticePill
                        messageId={message.id}
                        notice={message.compactionNotice}
                    />
                ) : null}
            </Fragment>
        );
    }

    const toolCalls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
    const timeline = buildActivityTimeline(message, { isStreaming });
    const hasActivity = timeline.steps.length > 0;
    const displayContent = timeline.finalContent;
    const renderedAssistantContent = displayContent
        ? applyWorkbenchRegex(displayContent, regexRules, 'display', 'assistant')
        : '';

    const approvals: PendingApproval[] = Array.isArray(message.approvalIds)
        ? message.approvalIds
            .map((id) => approvalsById.get(id))
            .filter((item): item is PendingApproval => Boolean(item))
        : [];

    const fileRefs = Array.isArray(message.fileRefs) ? message.fileRefs : [];
    const hasPendingApprovals = approvals.some((a) => a.status === 'pending');
    const showContinueBar = Boolean(
        !isEditing
        && !isStreaming
        && _isLastMessage
        && !hasPendingApprovals
        && message.errorCode !== 'context_overflow'
        && (canContinue
            || message.canContinue
            || message.interrupted
            || (!displayContent.trim() && !hasMedia && toolCalls.length > 0 && approvals.length === 0)),
    );

    return (
        <Fragment>
            <div
                class="ag-ast-msg-row ag-ast-msg-row-assistant"
                data-assistant-message={message.id}
                data-message-role="assistant"
                data-actions-open={actionsOpen ? 'true' : 'false'}
            >
            <div class="ag-ast-msg-col ag-ast-msg-col-assistant">
                <div
                    class="ag-ast-bubble-assistant"
                    {...bubbleCtxProps}
                    onPointerDown={(e) => {
                        handlePointerDown(e);
                        bubbleCtxProps.onPointerDown(e);
                    }}
                    onClick={handleBubbleTap}
                >
                    {hasActivity ? (
                        <ActivityTimeline
                            message={message}
                            timeline={timeline}
                            isStreaming={isStreaming}
                            undoById={undoById}
                            busyUndoId={busyUndoId}
                            onApplyUndo={onApplyUndo}
                            onPreviewImage={onPreviewImage}
                        />
                    ) : null}

                    {isStreaming && message.retryStatus ? (
                        <div
                            class="ag-ast-retry-banner"
                            data-assistant-retry-banner={message.id}
                        >
                            <span class="ag-ast-retry-title">
                                <span class="ag-ast-retry-spin" aria-hidden="true">
                                    <IconRefresh size={13} />
                                </span>
                                <span>
                                    {/空响应|EMPTY_RESPONSE/i.test(message.retryStatus.reason)
                                        ? t('模型返回空响应，正在自动重试 ({attempt}/{max})…', {
                                              attempt: message.retryStatus.attempt,
                                              max: message.retryStatus.maxAttempts,
                                          })
                                        : t('网络波动，正在自动重试 ({attempt}/{max})…', {
                                              attempt: message.retryStatus.attempt,
                                              max: message.retryStatus.maxAttempts,
                                          })}
                                </span>
                            </span>
                            {message.retryStatus.reason ? (
                                <span class="ag-ast-retry-reason">{message.retryStatus.reason}</span>
                            ) : null}
                        </div>
                    ) : null}

                    {isEditing ? (
                        <div class="ag-ast-edit-box" data-assistant-edit-box={message.id}>
                            <textarea
                                ref={editTextareaRef}
                                class="ag-ast-edit-textarea ag-thin-scroll"
                                data-assistant-edit-input={message.id}
                                aria-label={t('改写消息内容')}
                                value={editDraft}
                                onInput={(e) => setEditDraft(e.currentTarget.value)}
                                onKeyDown={handleEditKeyDown}
                                onKeyUp={handleEditKeyUp}
                            />
                            <div class="ag-ast-edit-actions">
                                <button
                                    type="button"
                                    class="ag-btn ag-btn-ghost ag-btn-sm"
                                    data-assistant-edit-cancel={message.id}
                                    onClick={() => onCancelEdit?.()}
                                >
                                    {t('取消')}
                                </button>
                                <button
                                    type="button"
                                    class="ag-btn ag-btn-primary ag-btn-sm"
                                    data-assistant-edit-save={message.id}
                                    disabled={!editDraft.trim() || isSessionStreaming}
                                    onClick={() => void onSaveEdit?.(message.id, editDraft)}
                                >
                                    {t('保存改写')}
                                </button>
                            </div>
                        </div>
                    ) : (
                        <>
                            {(renderedAssistantContent || displayContent || isStreaming || !hasMedia) ? (
                                <div
                                    class="ag-ast-bubble-content ag-ast-bubble-markdown"
                                    data-assistant-message-content={message.id}
                                >
                                    {renderedAssistantContent ? (
                                        <MarkdownContent content={renderedAssistantContent} />
                                    ) : null}
                                    {isStreaming ? (
                                        <span class="ag-ast-streaming-cursor" aria-label={t('生成中')} />
                                    ) : null}
                                </div>
                            ) : null}

                            {hasMedia ? (
                                <MediaAttachmentGallery
                                    media={media}
                                    contextId={message.id}
                                />
                            ) : null}
                        </>
                    )}

                    {fileRefs.length > 0 ? (
                        <FileRefsStrip
                            messageId={message.id}
                            fileRefs={fileRefs}
                            onPreviewFile={onPreviewFile}
                        />
                    ) : null}

                    {approvals.length > 0 ? (
                        <div class="ag-ast-approvals-wrap" data-assistant-approvals={message.id}>
                            {approvals.map((approval) => (
                                <AttachedApprovalCard
                                    key={approval.id}
                                    approval={approval}
                                    undoRecord={
                                        approval.undoId
                                            ? (undoById.get(approval.undoId) ?? null)
                                            : null
                                    }
                                    busy={
                                        busyApprovalId === approval.id
                                        || (Boolean(approval.undoId) && busyUndoId === approval.undoId)
                                    }
                                    onDecide={onDecideApproval}
                                    onRetry={onRetryApproval}
                                    onApplyUndo={onApplyUndo}
                                />
                            ))}
                        </div>
                    ) : null}

                    {message.interrupted && message.errorCode === 'context_overflow' && !isEditing && !isStreaming ? (
                        <div
                            class="ag-ast-overflow-escape"
                            data-assistant-overflow-escape={message.id}
                        >
                            <div class="ag-ast-overflow-hint">
                                {t('⚠️ 上下文超出模型最大 Token 上限，可压缩历史后重试或撤回本轮消息：')}
                            </div>
                            <div class="ag-ast-overflow-actions">
                                <button
                                    type="button"
                                    class="ag-btn ag-btn-primary ag-btn-sm ag-ast-overflow-btn"
                                    data-overflow-action="compact-retry"
                                    disabled={isSessionStreaming || isCompacting}
                                    onClick={() => void onCompactAndRetryOverflow?.()}
                                >
                                    {isCompacting ? t('压缩中...') : t('压缩历史后重试')}
                                </button>
                                <button
                                    type="button"
                                    class="ag-btn ag-btn-danger ag-btn-sm ag-ast-overflow-btn"
                                    data-overflow-action="retract"
                                    disabled={isSessionStreaming || isCompacting}
                                    onClick={() => void onRetract?.(message.id)}
                                >
                                    {t('撤回本轮消息')}
                                </button>
                            </div>
                        </div>
                    ) : null}

                    {showContinueBar ? (
                        <div
                            class="ag-ast-continue-bar"
                            data-tone={getContinueTone(message)}
                            data-assistant-continue-bar={message.id}
                        >
                            <div class="ag-ast-continue-hint">
                                <span class="ag-ast-continue-hint-icon" aria-hidden="true">
                                    {getContinueTone(message) === 'warning' ? (
                                        <IconAlertTriangle size={14} />
                                    ) : (
                                        <IconInfo size={14} />
                                    )}
                                </span>
                                <span>{getContinueHint(message)}</span>
                            </div>
                            <div class="ag-ast-continue-actions">
                                <button
                                    type="button"
                                    class="ag-btn ag-btn-primary ag-btn-sm ag-ast-continue-btn"
                                    data-continue-action="continue"
                                    disabled={isSessionStreaming || isCompacting}
                                    onClick={() => void onContinue?.()}
                                >
                                    <span class="ag-btn-icon" aria-hidden="true">
                                        <IconPlay size={14} />
                                    </span>
                                    <span class="ag-btn-label">
                                        {message.errorCode === 'max_tool_rounds'
                                            ? t('继续执行')
                                            : t('继续生成')}
                                    </span>
                                </button>
                                {canRegenerate ? (
                                    <button
                                        type="button"
                                        class="ag-btn ag-btn-ghost ag-btn-sm ag-ast-continue-btn"
                                        data-continue-action="regenerate"
                                        disabled={isSessionStreaming || isCompacting}
                                        onClick={() => void onRegenerate?.()}
                                    >
                                        <span class="ag-btn-icon" aria-hidden="true">
                                            <IconRefresh size={14} />
                                        </span>
                                        <span class="ag-btn-label">{t('重新生成')}</span>
                                    </button>
                                ) : null}
                            </div>
                        </div>
                    ) : null}

                    <div class="ag-ast-bubble-footer">
                        <span>
                            {message.usage
                                ? t('缓存 {rate} · {tokens} tok', {
                                      rate: message.usage.cacheRate,
                                      tokens: message.usage.outputTokens,
                                  })
                                : message.interrupted
                                    ? getInterruptedStatusLabel(message.errorCode)
                                    : t('Agentic 助手')}
                        </span>
                        <span>
                            {isStreaming
                                ? message.retryStatus
                                    ? t('自动重试 {attempt}/{max}...', {
                                          attempt: message.retryStatus.attempt,
                                          max: message.retryStatus.maxAttempts,
                                      })
                                    : t('生成中...')
                                : message.interrupted && message.usage
                                    ? getInterruptedStatusLabel(message.errorCode)
                                    : formatAssistantTime(message.timestamp)}
                        </span>
                    </div>
                </div>

                {showActions ? (
                    <div
                        class="ag-ast-msg-actions ag-ast-msg-actions-assistant"
                        data-assistant-msg-actions={message.id}
                    >
                        <div class="ag-ast-msg-actions-inner">
                            {showContinueBar && onContinue ? (
                                <button
                                    type="button"
                                    class="ag-ast-action-btn"
                                    data-msg-action="continue"
                                    title={
                                        message.errorCode === 'max_tool_rounds'
                                            ? t('继续执行')
                                            : t('继续生成')
                                    }
                                    aria-label={
                                        message.errorCode === 'max_tool_rounds'
                                            ? t('继续执行')
                                            : t('继续生成')
                                    }
                                    disabled={isSessionStreaming || isCompacting}
                                    onClick={() => {
                                        onCloseActions?.();
                                        void onContinue();
                                    }}
                                >
                                    ▶
                                </button>
                            ) : null}
                            <button
                                type="button"
                                class="ag-ast-action-btn"
                                data-msg-action="copy"
                                title={copied ? t('已复制') : t('复制')}
                                aria-label={t('复制消息')}
                                onClick={() => void handleCopyClick()}
                            >
                                {copied ? '✅' : '📋'}
                            </button>
                            {canRegenerate ? (
                                <button
                                    type="button"
                                    class="ag-ast-action-btn"
                                    data-msg-action="regenerate"
                                    title={t('重新生成')}
                                    aria-label={t('重新生成末尾消息')}
                                    disabled={isSessionStreaming}
                                    onClick={() => {
                                        onCloseActions?.();
                                        void onRegenerate?.();
                                    }}
                                >
                                    🔄
                                </button>
                            ) : null}
                            <button
                                type="button"
                                class="ag-ast-action-btn"
                                data-msg-action="edit"
                                title={t('改写消息')}
                                aria-label={t('改写消息')}
                                disabled={isSessionStreaming}
                                onClick={() => {
                                    onCloseActions?.();
                                    onStartEdit?.(message.id);
                                }}
                            >
                                ✏️
                            </button>
                            <button
                                type="button"
                                class="ag-ast-action-btn ag-ast-action-btn-danger"
                                data-msg-action="retract"
                                title={t('撤回消息')}
                                aria-label={t('撤回消息')}
                                disabled={isSessionStreaming}
                                onClick={() => {
                                    onCloseActions?.();
                                    void onRetract?.(message.id);
                                }}
                            >
                                ↩️
                            </button>
                        </div>
                    </div>
                ) : null}
            </div>
        </div>
            {message.compactionNotice ? (
                <CompactionNoticePill
                    messageId={message.id}
                    notice={message.compactionNotice}
                />
            ) : null}
        </Fragment>
    );
}
