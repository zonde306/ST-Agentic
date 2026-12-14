import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
    createDefaultMainAgent,
    DEFAULT_WATERMARK,
    resolveActivePreset,
} from '@/core/config';
import { validateCustomPromptBlock } from '@/core/context';
import { BUILTIN_TOOL_NAMES } from '@/core/tools';
import type {
    AgentProfile,
    PromptBlock,
    SessionMode,
    StrictToolLoopOverride,
    TriggerRule,
} from '@/core/types';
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
    SelectInput,
    TextInput,
    ToggleSwitch,
    useContextMenuTrigger,
    useIsMobileViewport,
} from '@/ui/components';
import {
    IconArrowDown,
    IconArrowUp,
    IconBot,
    IconChevronRight,
    IconChevronsDown,
    IconChevronsUp,
    IconCode,
    IconCopy,
    IconEdit,
    IconLayers,
    IconPlus,
    IconStar,
    IconTerminal,
    IconTrash,
} from '@/ui/components/Icons';
import { t, useI18n } from '@/ui/i18n';
import {
    type ConsoleViewProps,
    type DeepLinkState,
    type ToastTone,
    useAppStore,
    useAppStoreInstance,
} from '@/ui/store';
import { PresetManagerPanel } from './PresetManagerPanel';
import { PromptTriggerPicker } from './PromptTriggerPicker';
import {
    allocateUniqueId,
    copyTextToClipboard,
    getPromptPlacementMeta,
    getPromptPlacementOptions,
    moveArrayItem,
    useDraftNumber,
    useDraftString,
    withUpdatedAgent,
} from './studio-helpers';

function getCustomEjsInfoHint(): string {
    return t('检测到外层 EJS 控制流，将在上下文组装时求值后解析为 JSON 消息');
}

const CUSTOM_INIT_TOOL_CONTEXT_TEMPLATE = JSON.stringify(
    [
        {
            role: 'user',
            content: '请先读取当前场景设定与状态。',
        },
        {
            role: 'assistant',
            content: '',
            tool_calls: [
                {
                    id: 'call_init_read_1',
                    type: 'function',
                    function: {
                        name: 'read_file',
                        arguments: '{"path":"/state/variables.json"}',
                    },
                },
            ],
        },
        {
            role: 'tool',
            tool_call_id: 'call_init_read_1',
            name: 'read_file',
            content: '{"status":"ready"}',
        },
    ],
    null,
    2,
);

const CUSTOM_ASSISTANT_PREFILL_TEMPLATE = JSON.stringify(
    {
        role: 'assistant',
        content: '好的，我将严格按照设定与工具规范执行。',
        partial: true,
    },
    null,
    2,
);

function getPromptRoleOptions(): ReadonlyArray<{ value: PromptBlock['role']; label: string }> {
    return [
        { value: 'system', label: 'system' },
        { value: 'user', label: 'user' },
        { value: 'assistant', label: 'assistant' },
        { value: 'custom', label: t('custom (自定义 JSON 消息)') },
    ];
}

function getStrictToolLoopOptions(): ReadonlyArray<{ value: StrictToolLoopOverride; label: string }> {
    return [
        { value: 'inherit', label: t('跟随 API 连接设置') },
        { value: 'on', label: t('强制开启') },
        { value: 'off', label: t('强制关闭') },
    ];
}

function hasTrailingSystemInPrefix(blocks: readonly PromptBlock[]): boolean {
    let seenNonSystemPrefix = false;
    for (const block of blocks) {
        if (!block.enabled || block.placement !== 'prefix') {
            continue;
        }
        if (block.role === 'system') {
            if (seenNonSystemPrefix) {
                return true;
            }
        } else {
            seenNonSystemPrefix = true;
        }
    }
    return false;
}

function getBuiltinToolDescription(name: string): string {
    const descriptions: Record<string, string> = {
        list_dir: t('列出目录内的文件清单'),
        glob_files: t('按通配符查找文件路径'),
        grep_search: t('按关键词或正则搜索文件内容'),
        search_files: t('按相关度搜索世界书、笔记与资料'),
        read_file: t('读取文件内容（读取时自动解析宏与脚本）'),
        write_file: t('写入或覆盖文件（随当前回复分支保存）'),
        edit_file: t('局部修改已有文件内容'),
        read_variables: t('读取当前变量数据与结构定义'),
        patch_variables: t('按字段增量更新变量并做格式校验'),
        search_history: t('搜索早期已压缩的对话记录 (/history/*)'),
        read_history: t('读取早期压缩对话或摘要正文'),
        append_reply_view: t('在消息显示区域追加内容（不影响缓存）'),
        replace_reply_view: t('替换消息显示文本（不改底层记录）'),
        attach_media: t('为当前楼层附加图片、音频或视频'),
    };
    return descriptions[name] ?? t('内置工具');
}

const MOBILE_DOUBLE_TAP_WINDOW_MS = 320;

function findDetailScrollContainer(el: HTMLElement | null): HTMLElement | null {
    let fallbackOverflowContainer: HTMLElement | null = null;
    let current = el;
    while (current) {
        if (typeof window !== 'undefined') {
            const overflowY = window.getComputedStyle(current).overflowY;
            if (overflowY === 'auto' || overflowY === 'scroll') {
                if (!fallbackOverflowContainer) {
                    fallbackOverflowContainer = current;
                }
                if (current.scrollHeight > current.clientHeight + 1) {
                    return current;
                }
            }
        }
        current = current.parentElement;
    }
    return fallbackOverflowContainer;
}

function scrollContainerToTop(
    container: HTMLElement,
    top: number,
    behavior: ScrollBehavior,
): void {
    if (typeof container.scrollTo === 'function') {
        container.scrollTo({ top, behavior });
    } else {
        container.scrollTop = top;
    }
}

interface PromptBlockCardProps {
    agentId: string;
    isMainAgent: boolean;
    presetTriggers: readonly TriggerRule[];
    block: PromptBlock;
    index: number;
    total: number;
    isExpanded: boolean;
    isFocused: boolean;
    onToggleExpand: () => void;
    cardRef?: (el: HTMLDivElement | null) => void;
    onUpdate: (patch: Partial<PromptBlock>) => void;
    onMove: (toIndex: number) => void;
    onDuplicate: () => void;
    onDelete: () => void;
    onNotify: (message: string, tone?: ToastTone) => void;
}

function PromptBlockCard({
    agentId,
    isMainAgent,
    presetTriggers,
    block,
    index,
    total,
    isExpanded,
    isFocused,
    onToggleExpand,
    cardRef,
    onUpdate,
    onMove,
    onDuplicate,
    onDelete,
    onNotify,
}: PromptBlockCardProps) {
    useI18n();
    const resetKey = `${agentId}:${block.id}`;
    const nameDraft = useDraftString(
        resetKey,
        block.name,
        (next) => onUpdate({ name: next }),
        { allowEmpty: false },
    );
    const [contentText, setContentText] = useState(block.content);
    const prevContentKeyRef = useRef(resetKey);
    const prevExternalContentRef = useRef(block.content);
    const lastCommittedContentRef = useRef(block.content);

    let effectiveContentText = contentText;
    if (prevContentKeyRef.current !== resetKey) {
        prevContentKeyRef.current = resetKey;
        prevExternalContentRef.current = block.content;
        lastCommittedContentRef.current = block.content;
        effectiveContentText = block.content;
        if (contentText !== block.content) {
            setContentText(block.content);
        }
    } else if (prevExternalContentRef.current !== block.content) {
        prevExternalContentRef.current = block.content;
        if (block.content !== lastCommittedContentRef.current) {
            lastCommittedContentRef.current = block.content;
            effectiveContentText = block.content;
            if (contentText !== block.content) {
                setContentText(block.content);
            }
        }
    }

    const customValidation = useMemo(
        () => (block.role === 'custom' ? validateCustomPromptBlock(effectiveContentText) : null),
        [block.role, effectiveContentText],
    );

    const handleContentChange = (next: string) => {
        setContentText(next);
        if (block.role === 'custom') {
            const validation = validateCustomPromptBlock(next);
            if (!validation.valid) {
                return;
            }
        }
        lastCommittedContentRef.current = next;
        onUpdate({ content: next });
    };

    const orderDraft = useDraftNumber(
        `${resetKey}:order:${index}`,
        index + 1,
        (targetOneBased) => {
            const clampedIdx = Math.max(0, Math.min(total - 1, targetOneBased - 1));
            if (clampedIdx !== index) {
                onMove(clampedIdx);
            }
        },
        { min: 1, max: Math.max(1, total), integer: true },
    );

    const ctxProps = useContextMenuTrigger((): ContextMenuDescriptor => {
        const nextPlacement = block.placement === 'tail' ? 'prefix' : 'tail';
        return {
            ariaLabel: t('提示词积木 {name} 操作菜单', { name: block.name }),
            headerLabel: block.name,
            items: [
                {
                    id: 'toggle-enabled',
                    label: block.enabled ? t('停用积木') : t('启用积木'),
                    checked: block.enabled,
                    onSelect: () => onUpdate({ enabled: !block.enabled }),
                },
                {
                    id: 'toggle-placement',
                    label:
                        nextPlacement === 'tail'
                            ? t('切换为末尾提醒 (Tail)')
                            : t('切换为固定开头 (Prefix)'),
                    icon: <IconCode size={15} />,
                    onSelect: () => onUpdate({ placement: nextPlacement }),
                },
                {
                    id: 'duplicate',
                    label: t('复制积木'),
                    icon: <IconCopy size={15} />,
                    onSelect: onDuplicate,
                },
                {
                    id: 'move-top',
                    label: t('置顶'),
                    sectionLabel: t('顺序'),
                    separatorBefore: true,
                    icon: <IconChevronsUp size={15} />,
                    disabled: index <= 0,
                    onSelect: () => onMove(0),
                },
                {
                    id: 'move-up',
                    label: t('上移一位'),
                    icon: <IconArrowUp size={15} />,
                    disabled: index <= 0,
                    onSelect: () => onMove(index - 1),
                },
                {
                    id: 'move-down',
                    label: t('下移一位'),
                    icon: <IconArrowDown size={15} />,
                    disabled: index >= total - 1,
                    onSelect: () => onMove(index + 1),
                },
                {
                    id: 'move-bottom',
                    label: t('置底'),
                    icon: <IconChevronsDown size={15} />,
                    disabled: index >= total - 1,
                    onSelect: () => onMove(total - 1),
                },
                {
                    id: 'copy-content',
                    label: t('复制指令正文'),
                    separatorBefore: true,
                    icon: <IconCopy size={15} />,
                    disabled: !contentText,
                    onSelect: () => {
                        void copyTextToClipboard(contentText).then((ok) => {
                            onNotify(
                                ok ? t('已复制积木正文') : t('复制失败，请手动复制'),
                                ok ? 'success' : 'warning',
                            );
                        });
                    },
                },
                {
                    id: 'delete',
                    label: t('删除积木'),
                    separatorBefore: true,
                    danger: true,
                    icon: <IconTrash size={15} />,
                    onSelect: onDelete,
                },
            ],
        };
    });

    const placementMeta = getPromptPlacementMeta(block.placement);
    const semiSep = t('；', undefined, 'join');

    return (
        <div
            ref={cardRef}
            data-agent-prompt-block-id={block.id}
            data-expanded={isExpanded ? 'true' : 'false'}
            data-focused={isFocused ? 'true' : 'false'}
            class={[
                'ag-prompt-block-card',
                !block.enabled ? 'ag-prompt-block-card-disabled' : '',
                isFocused ? 'ag-prompt-block-card-focused' : '',
            ]
                .filter(Boolean)
                .join(' ')}
            {...ctxProps}
        >
            <div
                class="ag-prompt-block-header"
                data-expanded={isExpanded ? 'true' : 'false'}
            >
                <button
                    type="button"
                    class="ag-prompt-block-toggle"
                    aria-expanded={isExpanded}
                    data-agent-prompt-block-toggle={block.id}
                    onClick={onToggleExpand}
                >
                    <span
                        class="ag-collapse-chevron"
                        data-open={isExpanded ? 'true' : 'false'}
                        aria-hidden="true"
                    >
                        <IconChevronRight size={14} />
                    </span>
                    <Badge tone={placementMeta.tone}>
                        #{index + 1} · {placementMeta.label}
                    </Badge>
                    <Badge
                        tone={block.role === 'custom' ? 'primary' : 'neutral'}
                        className="ag-mono"
                    >
                        {block.role}
                    </Badge>
                    <span class="ag-prompt-block-title">{block.name}</span>
                </button>

                <div class="ag-row-wrap">
                    <ToggleSwitch
                        checked={block.enabled}
                        onChange={(checked) => onUpdate({ enabled: checked })}
                        label={block.enabled ? t('启用') : t('停用')}
                    />
                    <Button
                        size="sm"
                        variant="secondary"
                        ariaLabel={t('上移积木')}
                        title={t('上移')}
                        disabled={index === 0}
                        icon={<IconArrowUp size={14} />}
                        onClick={() => onMove(index - 1)}
                    />
                    <Button
                        size="sm"
                        variant="secondary"
                        ariaLabel={t('下移积木')}
                        title={t('下移')}
                        disabled={index >= total - 1}
                        icon={<IconArrowDown size={14} />}
                        onClick={() => onMove(index + 1)}
                    />
                    <Button
                        size="sm"
                        variant="danger"
                        ariaLabel={t('删除积木')}
                        title={t('删除积木')}
                        icon={<IconTrash size={14} />}
                        onClick={onDelete}
                    />
                </div>
            </div>

            {isExpanded ? (
                <div class="ag-prompt-block-body">
                    <div class="ag-grid-2">
                        <FormField label={t('积木名称')}>
                            <TextInput
                                ariaLabel={t('积木 {index} 名称', { index: index + 1 })}
                                value={nameDraft.value}
                                onInput={nameDraft.onInput}
                                onChange={nameDraft.onChange}
                            />
                        </FormField>

                        <FormField label={t('排列序号')}>
                            <TextInput
                                type="number"
                                min={1}
                                max={Math.max(1, total)}
                                step={1}
                                ariaLabel={t('积木 {name} 序号', { name: block.name })}
                                value={orderDraft.value}
                                onInput={orderDraft.onInput}
                                onChange={orderDraft.onChange}
                            />
                        </FormField>
                    </div>

                    <div class="ag-grid-2">
                        <FormField
                            label={t('插入位置')}
                            hint={t('固定开头（Prefix）适合稳定设定；末尾（Tail）适合动态提醒')}
                        >
                            <SelectInput<PromptBlock['placement']>
                                ariaLabel={t('积木位置')}
                                value={block.placement}
                                options={getPromptPlacementOptions()}
                                onChange={(placement) => onUpdate({ placement })}
                            />
                        </FormField>

                        <FormField label={t('消息角色')}>
                            <SelectInput<PromptBlock['role']>
                                ariaLabel={t('积木角色')}
                                value={block.role}
                                options={getPromptRoleOptions()}
                                onChange={(role) => {
                                    if (role !== 'custom' && effectiveContentText !== lastCommittedContentRef.current) {
                                        lastCommittedContentRef.current = effectiveContentText;
                                        onUpdate({ role, content: effectiveContentText });
                                    } else {
                                        onUpdate({ role });
                                    }
                                }}
                            />
                        </FormField>
                    </div>

                    <FormField label={t('生效场景筛选（可选）')}>
                        <PromptTriggerPicker
                            value={block.triggers ?? []}
                            onChange={(triggers) =>
                                onUpdate({ triggers: triggers.length > 0 ? triggers : undefined })
                            }
                            placement={block.placement}
                            isMainAgent={isMainAgent}
                            presetTriggers={presetTriggers}
                        />
                    </FormField>

                    {block.role === 'custom' ? (
                        <div class="ag-row-wrap" role="toolbar" aria-label={t('自定义 JSON 快捷模板')}>
                            <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => handleContentChange(CUSTOM_INIT_TOOL_CONTEXT_TEMPLATE)}
                            >
                                {t('插入初始工具上下文模板')}
                            </Button>
                            <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => handleContentChange(CUSTOM_ASSISTANT_PREFILL_TEMPLATE)}
                            >
                                {t('插入 Assistant Prefill 模板')}
                            </Button>
                        </div>
                    ) : null}

                    <CodeEditor
                        label={t('积木指令正文')}
                        languageHint={block.role === 'custom' ? 'json' : 'markdown'}
                        rows={4}
                        minHeight="110px"
                        placeholder={
                            block.role === 'custom'
                                ? t('输入合法 JSON 消息对象 {...}、消息数组 [{...}] 或外层 EJS 控制流模板...')
                                : undefined
                        }
                        value={effectiveContentText}
                        onChange={handleContentChange}
                    />

                    {block.role === 'custom' && customValidation && !customValidation.valid ? (
                        <div class="ag-banner ag-banner-error" role="alert">
                            {customValidation.errors.join(semiSep)}
                        </div>
                    ) : null}

                    {block.role === 'custom' && customValidation?.mode === 'ejs_template' ? (
                        <div class="ag-banner ag-banner-primary" role="status">
                            {getCustomEjsInfoHint()}
                        </div>
                    ) : null}

                    {block.role === 'custom' && customValidation && customValidation.valid ? (() => {
                        const filteredWarnings = customValidation.warnings.filter(
                            (w) =>
                                customValidation.mode !== 'ejs_template'
                                || !w.includes('检测到外层 EJS 控制流'),
                        );
                        if (filteredWarnings.length === 0) {
                            return null;
                        }
                        if (customValidation.mode === 'empty') {
                            return (
                                <div class="ag-field-hint" role="status">
                                    {filteredWarnings.join(' ')}
                                </div>
                            );
                        }
                        return (
                            <div class="ag-banner ag-banner-warning" role="status">
                                {filteredWarnings.join(semiSep)}
                            </div>
                        );
                    })() : null}
                </div>
            ) : null}
        </div>
    );
}

interface GlobPatternListEditorProps {
    label: string;
    hint: string;
    patterns: readonly string[];
    presets: readonly string[];
    onChange: (next: string[]) => void;
}

function GlobPatternListEditor({
    label,
    hint,
    patterns,
    presets,
    onChange,
}: GlobPatternListEditorProps) {
    useI18n();
    const [newPattern, setNewPattern] = useState('');

    const addPattern = (raw: string) => {
        const trimmed = raw.trim();
        if (!trimmed) {
            return;
        }
        if (patterns.includes(trimmed)) {
            return;
        }
        onChange([...patterns, trimmed]);
    };

    return (
        <div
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
        >
            <div class="ag-row-wrap" style={{ justifyContent: 'space-between' }}>
                <div>
                    <div style={{ fontSize: '13px', fontWeight: 600 }}>{label}</div>
                    <div class="ag-field-hint">{hint}</div>
                </div>
                <Badge tone="neutral">{t('{count} 条', { count: patterns.length }, 'items')}</Badge>
            </div>

            {patterns.length === 0 ? (
                <div class="ag-field-hint">{t('当前列表为空（禁止任何对应路径访问）。')}</div>
            ) : (
                <div class="ag-stack-v">
                    {patterns.map((pattern, idx) => (
                        <div key={idx} class="ag-row">
                            <div style={{ flex: '1 1 auto', minWidth: 0 }}>
                                <TextInput
                                    ariaLabel={t('{label} 规则 {index}', { label, index: idx + 1 })}
                                    className="ag-mono"
                                    value={pattern}
                                    onInput={(val) => {
                                        const next = [...patterns];
                                        next[idx] = val;
                                        onChange(next);
                                    }}
                                    onChange={(val) => {
                                        const trimmed = val.trim();
                                        if (!trimmed) {
                                            onChange(patterns.filter((_, i) => i !== idx));
                                        } else {
                                            const next = [...patterns];
                                            next[idx] = trimmed;
                                            onChange(next);
                                        }
                                    }}
                                />
                            </div>
                            <Button
                                size="sm"
                                variant="danger"
                                ariaLabel={t('删除规则 {pattern}', { pattern })}
                                icon={<IconTrash size={14} />}
                                onClick={() => onChange(patterns.filter((_, i) => i !== idx))}
                            />
                        </div>
                    ))}
                </div>
            )}

            <div class="ag-row">
                <div style={{ flex: '1 1 auto', minWidth: 0 }}>
                    <TextInput
                        ariaLabel={t('新增{label}', { label })}
                        className="ag-mono"
                        value={newPattern}
                        placeholder={t('例如 /lorebooks/**')}
                        onInput={setNewPattern}
                    />
                </div>
                <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconPlus size={14} />}
                    disabled={!newPattern.trim()}
                    onClick={() => {
                        addPattern(newPattern);
                        setNewPattern('');
                    }}
                >
                    {t('添加')}
                </Button>
            </div>

            <div class="ag-row-wrap">
                {presets.map((preset) => (
                    <Button
                        key={preset}
                        size="sm"
                        variant="ghost"
                        disabled={patterns.includes(preset)}
                        onClick={() => addPattern(preset)}
                    >
                        + {preset}
                    </Button>
                ))}
            </div>
        </div>
    );
}

interface AgentListItemProps {
    agent: AgentProfile;
    isMain: boolean;
    isSelected: boolean;
    isBlocksExpanded: boolean;
    hasBlocks: boolean;
    onSelect: () => void;
    onDblClick: () => void;
    getContextMenu: () => ContextMenuDescriptor;
}

function AgentListItem({
    agent,
    isMain,
    isSelected,
    isBlocksExpanded,
    hasBlocks,
    onSelect,
    onDblClick,
    getContextMenu,
}: AgentListItemProps) {
    useI18n();
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <button
            type="button"
            data-agent-id={agent.id}
            aria-expanded={hasBlocks ? isBlocksExpanded : undefined}
            class={
                isSelected
                    ? 'ag-list-item ag-list-item-active'
                    : 'ag-list-item'
            }
            onClick={onSelect}
            onDblClick={onDblClick}
            {...ctxProps}
        >
            <div class="ag-row-wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                <span class="ag-list-item-title">{agent.name}</span>
                <div class="ag-row-wrap">
                    {isMain ? <Badge tone="success">{t('主叙事')}</Badge> : null}
                    <Badge
                        tone={
                            agent.sessionMode === 'persistent'
                                ? 'primary'
                                : agent.sessionMode === 'agentic'
                                    ? 'success'
                                    : 'warning'
                        }
                        title={`sessionMode: ${agent.sessionMode}`}
                    >
                        {agent.sessionMode === 'persistent'
                            ? t('连续记忆')
                            : agent.sessionMode === 'agentic'
                                ? t('主动压缩')
                                : t('单次调用')}
                    </Badge>
                </div>
            </div>
            <div class="ag-list-item-meta">
                <span class="ag-mono">{agent.id}</span>
                <span class="ag-log-run-steps-hint">
                    <span>
                        {t('{blocks} 积木 · {tools} 工具', {
                            blocks: agent.promptBlocks.length,
                            tools: agent.enabledTools.length,
                        })}
                    </span>
                    {hasBlocks ? (
                        <span
                            class="ag-log-steps-chevron"
                            data-open={isBlocksExpanded ? 'true' : 'false'}
                            aria-hidden="true"
                        >
                            <IconChevronRight size={12} />
                        </span>
                    ) : null}
                </span>
            </div>
        </button>
    );
}

/**
 * View ④: Agents Configuration (`tabId: 'agents'`).
 * Manages `preset.agents`, connection binding, session mode, modular `promptBlocks`,
 * tool permissions checklist, VFS read/write Glob rules, and watermark thresholds.
 */
export function AgentsView(props: Partial<ConsoleViewProps> = {}) {
    const { locale } = useI18n();
    const ctxStore = useAppStoreInstance();
    const detectedMobile = useIsMobileViewport();
    const store = props.store ?? ctxStore;
    const isMobile = props.isMobile ?? detectedMobile;

    const settings = useAppStore((s) => s.settings);
    const deepLink = useAppStore((s) => s.deepLink);
    const activePreset = resolveActivePreset(settings);
    const agentList = useMemo(
        () => Object.values(activePreset.agents),
        [activePreset.agents],
    );

    const [selectedAgentId, setSelectedAgentId] = useState<string>(activePreset.mainAgentId);
    const [detailOpen, setDetailOpen] = useState(false);
    const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);
    const [highlightedBlockId, setHighlightedBlockId] = useState<string | null>(null);
    const [expandedBlockKeys, setExpandedBlockKeys] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const [blockScrollRequest, setBlockScrollRequest] = useState<{
        agentId: string;
        blockId: string | null;
        nonce: number;
    } | null>(null);
    const [extraToolName, setExtraToolName] = useState('');
    const [searchQuery, setSearchQuery] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);
    const lastDeepLinkRef = useRef<DeepLinkState | null>(null);
    const lastMobileTapRef = useRef<{ agentId: string; at: number } | null>(null);
    const detailScrollRef = useRef<HTMLDivElement | null>(null);
    const blockCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
    const lastHandledScrollNonceRef = useRef(0);

    useEffect(() => {
        if (!deepLink || deepLink === lastDeepLinkRef.current) {
            return;
        }
        if (deepLink.agentId && activePreset.agents[deepLink.agentId]) {
            lastDeepLinkRef.current = deepLink;
            setSelectedAgentId(deepLink.agentId);
            if (isMobile) {
                setDetailOpen(true);
            }
        }
    }, [deepLink, activePreset.agents, isMobile]);

    useEffect(() => {
        if (!activePreset.agents[selectedAgentId]) {
            setSelectedAgentId(activePreset.mainAgentId || agentList[0]?.id || '');
        }
    }, [activePreset.agents, activePreset.mainAgentId, agentList, selectedAgentId]);

    const activeAgent: AgentProfile | undefined =
        activePreset.agents[selectedAgentId] ?? activePreset.agents[activePreset.mainAgentId] ?? agentList[0];

    useEffect(() => {
        if (
            !blockScrollRequest
            || blockScrollRequest.nonce === lastHandledScrollNonceRef.current
        ) {
            return;
        }
        if (!activeAgent || activeAgent.id !== blockScrollRequest.agentId) {
            return;
        }
        if (isMobile && !detailOpen) {
            return;
        }

        const rafId = requestAnimationFrame(() => {
            const prefersReducedMotion =
                typeof window !== 'undefined'
                && typeof window.matchMedia === 'function'
                && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';

            if (blockScrollRequest.blockId === null) {
                const container = findDetailScrollContainer(detailScrollRef.current);
                if (container) {
                    scrollContainerToTop(container, 0, behavior);
                }
                lastHandledScrollNonceRef.current = blockScrollRequest.nonce;
                return;
            }

            const refKey = `${blockScrollRequest.agentId}::${blockScrollRequest.blockId}`;
            const cardEl = blockCardRefs.current.get(refKey);
            if (!cardEl) {
                return;
            }
            const container = findDetailScrollContainer(cardEl.parentElement);
            if (container) {
                const containerRect = container.getBoundingClientRect();
                const cardRect = cardEl.getBoundingClientRect();
                const nextTop = Math.max(
                    0,
                    container.scrollTop + (cardRect.top - containerRect.top) - 12,
                );
                scrollContainerToTop(container, nextTop, behavior);
            } else if (typeof cardEl.scrollIntoView === 'function') {
                cardEl.scrollIntoView({ behavior, block: 'start', inline: 'nearest' });
            }
            lastHandledScrollNonceRef.current = blockScrollRequest.nonce;
        });

        return () => cancelAnimationFrame(rafId);
    }, [activeAgent, blockScrollRequest, detailOpen, isMobile]);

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

    const mutateActiveAgent = (updater: (agent: AgentProfile) => AgentProfile) => {
        if (!activeAgent) {
            return;
        }
        mutatePreset((preset) => ({
            ...preset,
            agents: withUpdatedAgent(preset.agents, activeAgent.id, updater),
        }));
    };

    const agentResetKey = `${activePreset.id}:${activeAgent?.id ?? ''}`;
    const nameDraft = useDraftString(
        agentResetKey,
        activeAgent?.name ?? '',
        (next) => mutateActiveAgent((ag) => ({ ...ag, name: next })),
        { allowEmpty: false },
    );
    const descDraft = useDraftString(
        agentResetKey,
        activeAgent?.description ?? '',
        (next) => mutateActiveAgent((ag) => ({ ...ag, description: next })),
        { allowEmpty: true },
    );
    const maxRoundsDraft = useDraftNumber(
        agentResetKey,
        activeAgent?.maxToolRounds ?? 0,
        (next) => mutateActiveAgent((ag) => ({ ...ag, maxToolRounds: next })),
        { min: 0, max: 1000, integer: true },
    );
    const ephWindowDraft = useDraftNumber(
        agentResetKey,
        activeAgent?.ephemeralWindowSize ?? 6,
        (next) => mutateActiveAgent((ag) => ({ ...ag, ephemeralWindowSize: next })),
        { min: 1, max: 500, integer: true },
    );
    const highWmDraft = useDraftNumber(
        agentResetKey,
        activeAgent?.watermark?.high ?? DEFAULT_WATERMARK.high,
        (high) =>
            mutateActiveAgent((ag) => {
                const prevLow = ag.watermark?.low ?? DEFAULT_WATERMARK.low;
                return {
                    ...ag,
                    watermark: {
                        high,
                        low: Math.min(high, prevLow),
                    },
                };
            }),
        { min: 1000, max: 2_000_000, integer: true },
    );
    const lowWmDraft = useDraftNumber(
        agentResetKey,
        activeAgent?.watermark?.low ?? DEFAULT_WATERMARK.low,
        (low) =>
            mutateActiveAgent((ag) => {
                const high = ag.watermark?.high ?? DEFAULT_WATERMARK.high;
                return {
                    ...ag,
                    watermark: {
                        high,
                        low: Math.min(high, low),
                    },
                };
            }),
        { min: 500, max: activeAgent?.watermark?.high ?? DEFAULT_WATERMARK.high, integer: true },
    );

    const connectionOptions = useMemo(
        () => [
            { value: 'inherit', label: t('跟随当前主连接') },
            ...Object.values(settings.connections).map((conn) => ({
                value: conn.id,
                label: `${conn.name} (${conn.model || t('未填模型')})`,
            })),
        ],
        [settings.connections, locale],
    );

    const allKnownTools = useMemo(() => {
        const customNames = activePreset.customTools.map((tool) => ({
            name: tool.name,
            desc: tool.description || (tool.kind === 'slash_bridge' ? t('斜杠命令工具') : t('自定义 JS 工具')),
            badge: tool.kind === 'slash_bridge' ? t('斜杠') : t('JS工具'),
        }));
        const builtinList = BUILTIN_TOOL_NAMES.map((name) => ({
            name,
            desc: getBuiltinToolDescription(name),
            badge: t('内置'),
        }));
        const knownSet = new Set<string>([
            ...builtinList.map((tool) => tool.name),
            ...customNames.map((tool) => tool.name),
        ]);
        const extraList = (activeAgent?.enabledTools ?? [])
            .filter((name) => !knownSet.has(name))
            .map((name) => ({
                name,
                desc: t('外部 / 世界书 @@tool 或 @@agent 工具'),
                badge: t('扩展'),
            }));

        return [...builtinList, ...customNames, ...extraList];
    }, [activeAgent?.enabledTools, activePreset.customTools, locale]);

    const handleCreateAgent = () => {
        const id = allocateUniqueId('agent', Object.keys(activePreset.agents), 'agent');
        const created = createDefaultMainAgent({
            id,
            name: t('伴生智能体 {index}', { index: agentList.length + 1 }),
            connectionId: 'inherit',
            sessionMode: 'ephemeral',
            ephemeralWindowSize: 6,
            promptBlocks: [
                {
                    id: allocateUniqueId('block', [], 'block'),
                    name: t('智能体职责指令'),
                    role: 'system',
                    placement: 'prefix',
                    content: '请结合挂载的 /lorebooks/ 与 /state/variables.json 完成指派任务。',
                    enabled: true,
                },
            ],
            enabledTools: ['read_file', 'search_files', 'read_variables'],
            permissions: { read: ['/**'], write: [] },
        });
        mutatePreset((preset) => ({
            ...preset,
            agents: {
                ...preset.agents,
                [created.id]: created,
            },
        }));
        setSelectedAgentId(created.id);
        if (isMobile) {
            setDetailOpen(true);
        }
        store.pushToast(t('已创建智能体：{name}', { name: created.name }), 'success');
    };

    const duplicateAgent = (targetAgent: AgentProfile) => {
        const id = allocateUniqueId(
            `${targetAgent.id}_copy`,
            Object.keys(activePreset.agents),
            'agent_copy',
        );
        const clone: AgentProfile = {
            ...targetAgent,
            id,
            name: t('{name} (副本)', { name: targetAgent.name }),
            promptBlocks: targetAgent.promptBlocks.map((b) => ({
                ...b,
                ...(b.triggers ? { triggers: [...b.triggers] } : {}),
            })),
            enabledTools: [...targetAgent.enabledTools],
            permissions: {
                read: [...targetAgent.permissions.read],
                write: [...targetAgent.permissions.write],
            },
            ...(targetAgent.watermark ? { watermark: { ...targetAgent.watermark } } : {}),
        };
        mutatePreset((preset) => ({
            ...preset,
            agents: {
                ...preset.agents,
                [clone.id]: clone,
            },
        }));
        setSelectedAgentId(clone.id);
        store.pushToast(t('已复制智能体：{name}', { name: clone.name }), 'success');
    };

    const deleteAgent = (targetAgent: AgentProfile) => {
        if (targetAgent.id === activePreset.mainAgentId) {
            store.pushToast(t('主叙事智能体不可直接删除，请先将其他智能体设为主智能体'), 'warning');
            return;
        }
        store.openModal({
            kind: 'confirm',
            title: t('删除智能体确认'),
            message: t('确定从预设「{preset}」中删除智能体「{agent}」吗？', {
                preset: activePreset.name,
                agent: targetAgent.name,
            }),
            confirmLabel: t('确认删除'),
            tone: 'danger',
            onConfirm: () => {
                mutatePreset((preset) => {
                    const nextAgents = { ...preset.agents };
                    delete nextAgents[targetAgent.id];
                    return {
                        ...preset,
                        agents: nextAgents,
                    };
                });
                if (selectedAgentId === targetAgent.id) {
                    setSelectedAgentId(activePreset.mainAgentId);
                    setDetailOpen(false);
                }
                store.pushToast(t('已删除智能体：{name}', { name: targetAgent.name }), 'warning');
            },
        });
    };

    const handleDuplicateAgent = () => {
        if (activeAgent) {
            duplicateAgent(activeAgent);
        }
    };

    const handleDeleteAgent = () => {
        if (activeAgent) {
            deleteAgent(activeAgent);
        }
    };

    const handleToggleTool = (toolName: string) => {
        if (!activeAgent) {
            return;
        }
        const hasTool = activeAgent.enabledTools.includes(toolName);
        const nextTools = hasTool
            ? activeAgent.enabledTools.filter((t) => t !== toolName)
            : [...activeAgent.enabledTools, toolName];
        mutateActiveAgent((ag) => ({ ...ag, enabledTools: nextTools }));
    };

    const toggleBlockExpanded = (agentId: string, blockId: string) => {
        const key = `${agentId}::${blockId}`;
        setExpandedBlockKeys((prev) => {
            const next = new Set(prev);
            if (next.has(key)) {
                next.delete(key);
            } else {
                next.add(key);
            }
            return next;
        });
    };

    const handleExpandAllBlocks = (agent: AgentProfile) => {
        setExpandedBlockKeys((prev) => {
            const next = new Set(prev);
            for (const block of agent.promptBlocks) {
                next.add(`${agent.id}::${block.id}`);
            }
            return next;
        });
    };

    const handleCollapseAllBlocks = (agent: AgentProfile) => {
        const prefix = `${agent.id}::`;
        setExpandedBlockKeys((prev) => {
            const next = new Set(prev);
            for (const key of Array.from(next)) {
                if (key.startsWith(prefix)) {
                    next.delete(key);
                }
            }
            return next;
        });
    };

    const openAgentDetailTop = (agentId: string) => {
        setSelectedAgentId(agentId);
        setHighlightedBlockId(null);
        setDetailOpen(true);
        setBlockScrollRequest((prev) => ({
            agentId,
            blockId: null,
            nonce: (prev?.nonce ?? 0) + 1,
        }));
    };

    const handleClickAgentItem = (agent: AgentProfile) => {
        const hasBlocks = agent.promptBlocks.length > 0;
        if (isMobile) {
            const now = Date.now();
            const lastTap = lastMobileTapRef.current;
            if (
                lastTap
                && lastTap.agentId === agent.id
                && now - lastTap.at <= MOBILE_DOUBLE_TAP_WINDOW_MS
            ) {
                lastMobileTapRef.current = null;
                openAgentDetailTop(agent.id);
                return;
            }
            lastMobileTapRef.current = { agentId: agent.id, at: now };
            setSelectedAgentId(agent.id);
            setHighlightedBlockId(null);
            setExpandedAgentId((prev) => {
                if (!hasBlocks) {
                    return null;
                }
                return prev === agent.id ? null : agent.id;
            });
            return;
        }
        const wasSelected = activeAgent?.id === agent.id;
        setSelectedAgentId(agent.id);
        setHighlightedBlockId(null);
        setExpandedAgentId((prev) => {
            if (!hasBlocks) {
                return null;
            }
            if (wasSelected && prev === agent.id) {
                return null;
            }
            return agent.id;
        });
        setBlockScrollRequest((prev) => ({
            agentId: agent.id,
            blockId: null,
            nonce: (prev?.nonce ?? 0) + 1,
        }));
    };

    const handleDblClickAgentItem = (agent: AgentProfile) => {
        if (!isMobile) {
            return;
        }
        lastMobileTapRef.current = null;
        openAgentDetailTop(agent.id);
    };

    const handleSelectAgentBlock = (agentId: string, blockId: string) => {
        const key = `${agentId}::${blockId}`;
        setExpandedBlockKeys((prev) => {
            if (prev.has(key)) {
                return prev;
            }
            const next = new Set(prev);
            next.add(key);
            return next;
        });
        setSelectedAgentId(agentId);
        setExpandedAgentId(agentId);
        setHighlightedBlockId(blockId);
        setDetailOpen(true);
        setBlockScrollRequest((prev) => ({
            agentId,
            blockId,
            nonce: (prev?.nonce ?? 0) + 1,
        }));
    };

    const handleAddBlock = () => {
        if (!activeAgent) {
            return;
        }
        const id = allocateUniqueId(
            'block',
            activeAgent.promptBlocks.map((b) => b.id),
            'block',
        );
        const newBlock: PromptBlock = {
            id,
            name: t('新指令积木 {index}', { index: activeAgent.promptBlocks.length + 1 }),
            role: 'system',
            placement: 'prefix',
            content: '',
            enabled: true,
        };
        mutateActiveAgent((ag) => ({
            ...ag,
            promptBlocks: [...ag.promptBlocks, newBlock],
        }));
        const expandKey = `${activeAgent.id}::${id}`;
        setExpandedBlockKeys((prev) => {
            const next = new Set(prev);
            next.add(expandKey);
            return next;
        });
        setHighlightedBlockId(id);
        setBlockScrollRequest((prev) => ({
            agentId: activeAgent.id,
            blockId: id,
            nonce: (prev?.nonce ?? 0) + 1,
        }));
    };

    const filteredAgents = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        if (!q) {
            return agentList;
        }
        return agentList.filter(
            (agent) =>
                agent.name.toLowerCase().includes(q)
                || agent.id.toLowerCase().includes(q)
                || (agent.description?.toLowerCase().includes(q) ?? false)
                || agent.enabledTools.some((tool) => tool.toLowerCase().includes(q))
                || agent.promptBlocks.some((block) => block.name.toLowerCase().includes(q)),
        );
    }, [agentList, searchQuery]);

    const handleToggleSearch = () => {
        if (searchOpen || searchQuery.length > 0) {
            setSearchQuery('');
            setSearchOpen(false);
        } else {
            setSearchOpen(true);
        }
    };

    const masterPane = (
        <div class="ag-stack-v" style={{ padding: '10px' }}>
            <div class="ag-row-wrap" style={{ justifyContent: 'space-between' }}>
                <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--muted-foreground)' }}>
                    {searchQuery.trim()
                        ? t('智能体档案 ({shown}/{total})', {
                            shown: filteredAgents.length,
                            total: agentList.length,
                        })
                        : t('智能体档案 ({count})', { count: agentList.length })}
                </span>
                <div class="ag-row" style={{ gap: '6px' }}>
                    <SearchToggleButton
                        expanded={searchOpen || searchQuery.length > 0}
                        hasQuery={searchQuery.length > 0}
                        ariaLabel={t('搜索智能体')}
                        onToggle={handleToggleSearch}
                    />
                    <Button
                        size="sm"
                        variant="primary"
                        icon={<IconPlus size={14} />}
                        onClick={handleCreateAgent}
                    >
                        {t('新增智能体')}
                    </Button>
                </div>
            </div>

            <CollapsibleSearchBar
                value={searchQuery}
                onChange={setSearchQuery}
                expanded={searchOpen}
                onExpandedChange={setSearchOpen}
                hideToggle
                ariaLabel={t('搜索智能体')}
                placeholder={t('按名称、ID、职责、工具或积木名搜索...')}
            />

            {filteredAgents.length === 0 ? (
                <EmptyState
                    icon={<IconBot size={20} />}
                    title={t('没有匹配的智能体')}
                    description={t('请尝试更换或清空搜索关键词。')}
                />
            ) : (
            <div class="ag-list" style={{ padding: 0, gap: '8px' }}>
                {filteredAgents.map((agent) => {
                    const isMain = agent.id === activePreset.mainAgentId;
                    const isSelected = activeAgent?.id === agent.id;
                    const hasBlocks = agent.promptBlocks.length > 0;
                    const isBlocksExpanded = hasBlocks && expandedAgentId === agent.id;
                    const nextMode: SessionMode =
                        agent.sessionMode === 'persistent'
                            ? 'agentic'
                            : agent.sessionMode === 'agentic'
                                ? 'ephemeral'
                                : 'persistent';
                    return (
                        <div
                            key={agent.id}
                            class="ag-log-run-group"
                            data-agent-group-id={agent.id}
                        >
                            <AgentListItem
                                agent={agent}
                                isMain={isMain}
                                isSelected={isSelected}
                                isBlocksExpanded={isBlocksExpanded}
                                hasBlocks={hasBlocks}
                                onSelect={() => handleClickAgentItem(agent)}
                                onDblClick={() => handleDblClickAgentItem(agent)}
                                getContextMenu={() => ({
                                    ariaLabel: t('智能体 {name} 操作菜单', { name: agent.name }),
                                    headerLabel: agent.name,
                                    items: [
                                        {
                                            id: 'edit',
                                            label: t('编辑智能体'),
                                            icon: <IconEdit size={15} />,
                                            onSelect: () => {
                                                openAgentDetailTop(agent.id);
                                            },
                                        },
                                        {
                                            id: 'set-main',
                                            label: t('设为主叙事智能体'),
                                            icon: <IconStar size={15} />,
                                            checked: isMain,
                                            disabled: isMain,
                                            onSelect: () => {
                                                mutatePreset((preset) => ({
                                                    ...preset,
                                                    mainAgentId: agent.id,
                                                }));
                                                store.pushToast(
                                                    t('已将「{name}」设为主智能体', { name: agent.name }),
                                                    'success',
                                                );
                                            },
                                        },
                                        {
                                            id: 'toggle-mode',
                                            label:
                                                nextMode === 'agentic'
                                                    ? t('切换为主动压缩 (Agentic)')
                                                    : nextMode === 'ephemeral'
                                                        ? t('切换为单次调用 (Ephemeral)')
                                                        : t('切换为连续记忆 (Persistent)'),
                                            icon: <IconBot size={15} />,
                                            onSelect: () => {
                                                mutatePreset((preset) => ({
                                                    ...preset,
                                                    agents: withUpdatedAgent(preset.agents, agent.id, (ag) => ({
                                                        ...ag,
                                                        sessionMode: nextMode,
                                                        ...(nextMode !== 'ephemeral' && !ag.watermark
                                                            ? { watermark: { ...DEFAULT_WATERMARK } }
                                                            : {}),
                                                        ...(nextMode === 'ephemeral'
                                                        && ag.ephemeralWindowSize === undefined
                                                            ? { ephemeralWindowSize: 6 }
                                                            : {}),
                                                    })),
                                                }));
                                                store.pushToast(
                                                    t('已将「{name}」设为 {mode}', {
                                                        name: agent.name,
                                                        mode: nextMode === 'persistent'
                                                            ? t('连续记忆')
                                                            : nextMode === 'agentic'
                                                                ? t('主动压缩')
                                                                : t('单次调用'),
                                                    }),
                                                    'primary',
                                                );
                                            },
                                        },
                                        {
                                            id: 'duplicate',
                                            label: t('复制智能体'),
                                            icon: <IconCopy size={15} />,
                                            onSelect: () => duplicateAgent(agent),
                                        },
                                        ...(agent.sessionMode !== 'ephemeral' &&
                                        store.services.compactAgentContext
                                            ? [
                                                  {
                                                      id: 'compact',
                                                      label: t('立即压缩旧历史'),
                                                      separatorBefore: true,
                                                      icon: <IconLayers size={15} />,
                                                      onSelect: () => {
                                                          void store.services
                                                              .compactAgentContext?.(agent.id)
                                                              .then(() => {
                                                                  store.pushToast(
                                                                      t('已触发「{name}」历史压缩', {
                                                                          name: agent.name,
                                                                      }),
                                                                      'success',
                                                                  );
                                                              })
                                                              .catch((err: unknown) => {
                                                                  store.pushToast(
                                                                      t('压缩失败：{error}', {
                                                                          error: err instanceof Error ? err.message : String(err),
                                                                      }),
                                                                      'error',
                                                                  );
                                                              });
                                                      },
                                                  },
                                              ]
                                            : []),
                                        {
                                            id: 'view-logs',
                                            label: t('在运行日志中查看'),
                                            separatorBefore:
                                                agent.sessionMode === 'ephemeral' ||
                                                !store.services.compactAgentContext,
                                            icon: <IconTerminal size={15} />,
                                            onSelect: () =>
                                                store.openConsole('logs', { searchQuery: agent.name }),
                                        },
                                        {
                                            id: 'delete',
                                            label: t('删除智能体'),
                                            separatorBefore: true,
                                            danger: true,
                                            disabled: isMain,
                                            icon: <IconTrash size={15} />,
                                            onSelect: () => deleteAgent(agent),
                                        },
                                    ],
                                })}
                            />

                            {isBlocksExpanded ? (
                                <div
                                    class="ag-log-step-branch"
                                    data-agent-blocks-list={agent.id}
                                >
                                    {agent.promptBlocks.map((block, idx) => {
                                        const placementMeta = getPromptPlacementMeta(block.placement);
                                        const blockSelected =
                                            isSelected && highlightedBlockId === block.id;
                                        return (
                                            <button
                                                key={`${agent.id}_${block.id}`}
                                                type="button"
                                                class={
                                                    blockSelected && !isMobile
                                                        ? 'ag-log-step-item ag-log-step-item-active'
                                                        : 'ag-log-step-item'
                                                }
                                                data-agent-block-btn={block.id}
                                                data-agent-block-index={idx}
                                                title={`#${idx + 1} ${block.name}`}
                                                onClick={() =>
                                                    handleSelectAgentBlock(agent.id, block.id)
                                                }
                                            >
                                                <span class="ag-log-step-name">
                                                    #{idx + 1} {block.name}
                                                </span>
                                                <span class="ag-log-step-meta">
                                                    <Badge tone={placementMeta.tone}>
                                                        {placementMeta.label}
                                                    </Badge>
                                                    {!block.enabled ? (
                                                        <Badge tone="neutral">{t('停用')}</Badge>
                                                    ) : null}
                                                </span>
                                            </button>
                                        );
                                    })}
                                </div>
                            ) : null}
                        </div>
                    );
                })}
            </div>
            )}
        </div>
    );

    const expandedBlocksForActiveCount = activeAgent
        ? activeAgent.promptBlocks.reduce(
              (acc, b) => acc + (expandedBlockKeys.has(`${activeAgent.id}::${b.id}`) ? 1 : 0),
              0,
          )
        : 0;
    const allActiveBlocksExpanded = Boolean(
        activeAgent
        && activeAgent.promptBlocks.length > 0
        && expandedBlocksForActiveCount === activeAgent.promptBlocks.length,
    );

    const detailPane = activeAgent ? (
        <div ref={detailScrollRef} class="ag-view-scroll ag-thin-scroll">
            <div class="ag-stack-v">
                <Card
                    title={
                        <span class="ag-row-wrap">
                            <span>{activeAgent.name}</span>
                            {activeAgent.id === activePreset.mainAgentId ? (
                                <Badge tone="success">{t('主叙事智能体')}</Badge>
                            ) : null}
                            <Badge tone="neutral" className="ag-mono">
                                {activeAgent.id}
                            </Badge>
                        </span>
                    }
                    subtitle={t('配置模型连接、记忆模式、提示词积木、可用工具与文件读写范围')}
                    actions={
                        <div class="ag-row-wrap">
                            {activeAgent.id !== activePreset.mainAgentId ? (
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => {
                                        mutatePreset((preset) => ({
                                            ...preset,
                                            mainAgentId: activeAgent.id,
                                        }));
                                        store.pushToast(
                                            t('已将「{name}」设为主智能体', { name: activeAgent.name }),
                                            'success',
                                        );
                                    }}
                                >
                                    {t('设为主智能体')}
                                </Button>
                            ) : null}
                            <Button
                                size="sm"
                                variant="secondary"
                                icon={<IconCopy size={14} />}
                                onClick={handleDuplicateAgent}
                            >
                                {t('复制', undefined, 'duplicate')}
                            </Button>
                            <Button
                                size="sm"
                                variant="danger"
                                icon={<IconTrash size={14} />}
                                disabled={activeAgent.id === activePreset.mainAgentId}
                                onClick={handleDeleteAgent}
                            >
                                {t('删除')}
                            </Button>
                        </div>
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-grid-2">
                            <FormField label={t('智能体名称')} required>
                                <TextInput
                                    value={nameDraft.value}
                                    onInput={nameDraft.onInput}
                                    onChange={nameDraft.onChange}
                                />
                            </FormField>

                            <FormField label={t('使用的 API 连接')}>
                                <SelectInput
                                    value={activeAgent.connectionId}
                                    options={connectionOptions}
                                    onChange={(connectionId) =>
                                        mutateActiveAgent((ag) => ({ ...ag, connectionId }))
                                    }
                                />
                            </FormField>

                            <FormField
                                label={t('记忆模式')}
                                hint={t('sessionMode · 连续记忆保留多轮上下文并享受缓存；主动压缩允许模型自行把旧轮次折叠成摘要；单次调用每次仅看最近几轮')}
                            >
                                <SelectInput<SessionMode>
                                    value={activeAgent.sessionMode}
                                    options={[
                                        { value: 'persistent', label: t('连续记忆（保留多轮上下文与缓存）') },
                                        { value: 'agentic', label: t('主动压缩（模型自行折叠旧轮次为摘要）') },
                                        { value: 'ephemeral', label: t('单次调用（每次仅附带最近几轮）') },
                                    ]}
                                    onChange={(sessionMode) =>
                                        mutateActiveAgent((ag) => ({
                                            ...ag,
                                            sessionMode,
                                            ...(sessionMode !== 'ephemeral' && !ag.watermark
                                                ? { watermark: { ...DEFAULT_WATERMARK } }
                                                : {}),
                                            ...(sessionMode === 'ephemeral'
                                            && ag.ephemeralWindowSize === undefined
                                                ? { ephemeralWindowSize: 6 }
                                                : {}),
                                        }))
                                    }
                                />
                            </FormField>

                            <FormField
                                label={t('单轮最多调用工具次数')}
                                hint={t('maxToolRounds · 0 表示不限制（默认），设为正整数可限制单轮步数')}
                            >
                                <TextInput
                                    type="number"
                                    min={0}
                                    max={1000}
                                    step={1}
                                    value={maxRoundsDraft.value}
                                    onInput={maxRoundsDraft.onInput}
                                    onChange={maxRoundsDraft.onChange}
                                />
                            </FormField>

                            <FormField
                                label={t('强约束工具闭环')}
                                hint={t('strictToolLoop · 覆盖当前连接的设置，防止模型跳过工具或中途停止')}
                            >
                                <SelectInput<StrictToolLoopOverride>
                                    ariaLabel={t('强约束工具闭环')}
                                    value={activeAgent.strictToolLoop ?? 'inherit'}
                                    options={getStrictToolLoopOptions()}
                                    onChange={(strictToolLoop) =>
                                        mutateActiveAgent((ag) => ({ ...ag, strictToolLoop }))
                                    }
                                />
                            </FormField>

                            {activeAgent.sessionMode === 'ephemeral' ? (
                                <FormField
                                    label={t('附带最近对话轮数')}
                                    hint={t('ephemeralWindowSize · 仅在单次调用模式下生效')}
                                >
                                    <TextInput
                                        type="number"
                                        min={1}
                                        max={500}
                                        step={1}
                                        value={ephWindowDraft.value}
                                        onInput={ephWindowDraft.onInput}
                                        onChange={ephWindowDraft.onChange}
                                    />
                                </FormField>
                            ) : (
                                <>
                                    <FormField
                                        label={t('自动压缩字数上限')}
                                        hint={t('High Watermark (Tokens) · 对话达到此长度时自动把早期消息压缩成摘要')}
                                    >
                                        <TextInput
                                            type="number"
                                            min={1000}
                                            max={2000000}
                                            step={1000}
                                            value={highWmDraft.value}
                                            onInput={highWmDraft.onInput}
                                            onChange={highWmDraft.onChange}
                                        />
                                    </FormField>
                                    <FormField
                                        label={t('压缩后保留字数')}
                                        hint={t('Low Watermark (Tokens) · 每次压缩后保留的最近对话长度（不能高于上限）')}
                                    >
                                        <TextInput
                                            type="number"
                                            min={500}
                                            max={activeAgent.watermark?.high ?? DEFAULT_WATERMARK.high}
                                            step={500}
                                            value={lowWmDraft.value}
                                            onInput={lowWmDraft.onInput}
                                            onChange={lowWmDraft.onChange}
                                        />
                                    </FormField>
                                </>
                            )}
                        </div>

                        <FormField
                            label={t('职责说明（可选）')}
                            hint={t('供主智能体或 @@agent 调用时了解该智能体的用途')}
                        >
                            <TextInput
                                value={descDraft.value}
                                placeholder={t('例如：负责考据角色过往设定与世界观细节')}
                                onInput={descDraft.onInput}
                                onChange={descDraft.onChange}
                            />
                        </FormField>
                    </div>
                </Card>

                {/* Prompt Blocks Editor */}
                <Card
                    title={t('提示词积木 ({count})', { count: activeAgent.promptBlocks.length })}
                    subtitle={t('支持固定开头（Prefix，保持缓存命中）或末尾提醒（Tail，仅本轮生效不写入历史）')}
                    actions={
                        <div class="ag-row-wrap">
                            {activeAgent.promptBlocks.length > 0 ? (
                                <>
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        disabled={allActiveBlocksExpanded}
                                        onClick={() => handleExpandAllBlocks(activeAgent)}
                                    >
                                        {t('全部展开')}
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        disabled={expandedBlocksForActiveCount === 0}
                                        onClick={() => handleCollapseAllBlocks(activeAgent)}
                                    >
                                        {t('全部折叠')}
                                    </Button>
                                </>
                            ) : null}
                            <Button
                                size="sm"
                                variant="primary"
                                icon={<IconPlus size={14} />}
                                onClick={handleAddBlock}
                            >
                                {t('新增积木')}
                            </Button>
                        </div>
                    }
                >
                    {hasTrailingSystemInPrefix(activeAgent.promptBlocks) ? (
                        <div
                            class="ag-banner ag-banner-warning"
                            role="status"
                            style={{ marginBottom: '10px' }}
                        >
                            {t('提示：当前 Prefix 区域存在位于 custom / user / assistant 积木之后的 system 积木。Gemini 与 Claude 仅会将前导连续 system 消息放入顶层系统指令，建议将 system 积木置于 Prefix 最前。')}
                        </div>
                    ) : null}
                    {activeAgent.promptBlocks.length === 0 ? (
                        <EmptyState
                            title={t('暂无提示词积木')}
                            description={t('点击上方「新增积木」添加静态 Prefix 指令或尾部 Tail 提醒。')}
                        />
                    ) : (
                        <div class="ag-stack-v">
                            {activeAgent.promptBlocks.map((block, index) => {
                                const blockRefKey = `${activeAgent.id}::${block.id}`;
                                const isExpanded = expandedBlockKeys.has(blockRefKey);
                                const isFocused = highlightedBlockId === block.id;
                                return (
                                    <PromptBlockCard
                                        key={block.id}
                                        agentId={activeAgent.id}
                                        isMainAgent={activeAgent.id === activePreset.mainAgentId}
                                        presetTriggers={activePreset.triggers}
                                        block={block}
                                        index={index}
                                        total={activeAgent.promptBlocks.length}
                                        isExpanded={isExpanded}
                                        isFocused={isFocused}
                                        onToggleExpand={() =>
                                            toggleBlockExpanded(activeAgent.id, block.id)
                                        }
                                        cardRef={(el) => {
                                            if (el) {
                                                blockCardRefs.current.set(blockRefKey, el);
                                            } else {
                                                blockCardRefs.current.delete(blockRefKey);
                                            }
                                        }}
                                        onUpdate={(patch) =>
                                            mutateActiveAgent((ag) => ({
                                                ...ag,
                                                promptBlocks: ag.promptBlocks.map((b) => {
                                                    if (b.id !== block.id) {
                                                        return b;
                                                    }
                                                    const next = { ...b, ...patch };
                                                    if (!next.triggers || next.triggers.length === 0) {
                                                        delete next.triggers;
                                                    }
                                                    return next;
                                                }),
                                            }))
                                        }
                                        onMove={(toIndex) =>
                                            mutateActiveAgent((ag) => ({
                                                ...ag,
                                                promptBlocks: moveArrayItem(ag.promptBlocks, index, toIndex),
                                            }))
                                        }
                                        onDuplicate={() => {
                                            const copyId = allocateUniqueId(
                                                `${block.id}_copy`,
                                                activeAgent.promptBlocks.map((b) => b.id),
                                                'block_copy',
                                            );
                                            mutateActiveAgent((ag) => {
                                                const copyBlock: PromptBlock = {
                                                    ...block,
                                                    id: copyId,
                                                    name: t('{name} (副本)', { name: block.name }),
                                                    ...(block.triggers
                                                        ? { triggers: [...block.triggers] }
                                                        : {}),
                                                };
                                                const next = [...ag.promptBlocks];
                                                next.splice(index + 1, 0, copyBlock);
                                                return { ...ag, promptBlocks: next };
                                            });
                                            setExpandedBlockKeys((prev) => {
                                                const next = new Set(prev);
                                                next.add(`${activeAgent.id}::${copyId}`);
                                                return next;
                                            });
                                            setHighlightedBlockId(copyId);
                                        }}
                                        onDelete={() =>
                                            mutateActiveAgent((ag) => ({
                                                ...ag,
                                                promptBlocks: ag.promptBlocks.filter((b) => b.id !== block.id),
                                            }))
                                        }
                                        onNotify={(msg, tone = 'primary') => store.pushToast(msg, tone)}
                                    />
                                );
                            })}
                        </div>
                    )}
                </Card>

                {/* Enabled Tools Checklist */}
                <Card
                    title={t('可用工具清单 ({count})', { count: activeAgent.enabledTools.length })}
                    subtitle={t('勾选允许该智能体调用的内置工具、自定义工具与斜杠命令')}
                    actions={
                        <div class="ag-row-wrap">
                            <Button
                                size="sm"
                                variant="secondary"
                                onClick={() =>
                                    mutateActiveAgent((ag) => ({
                                        ...ag,
                                        enabledTools: Array.from(
                                            new Set([
                                                ...ag.enabledTools,
                                                'list_dir',
                                                'glob_files',
                                                'grep_search',
                                                'search_files',
                                                'read_file',
                                                'read_variables',
                                                'search_history',
                                                'read_history',
                                            ]),
                                        ),
                                    }))
                                }
                            >
                                {t('全选只读检索工具')}
                            </Button>
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                    mutateActiveAgent((ag) => ({ ...ag, enabledTools: [] }))
                                }
                            >
                                {t('清空')}
                            </Button>
                        </div>
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-grid-2">
                            {allKnownTools.map((tool) => {
                                const enabled = activeAgent.enabledTools.includes(tool.name);
                                return (
                                    <div
                                        key={tool.name}
                                        style={{
                                            border: enabled
                                                ? '1px solid var(--primary)'
                                                : '1px solid var(--border)',
                                            borderRadius: '10px',
                                            background: enabled
                                                ? 'color-mix(in srgb, var(--primary) 8%, var(--card))'
                                                : 'var(--card)',
                                            padding: '10px 12px',
                                            minWidth: 0,
                                        }}
                                    >
                                        <ToggleSwitch
                                            checked={enabled}
                                            onChange={() => handleToggleTool(tool.name)}
                                            label={`${tool.name} [${tool.badge}]`}
                                            description={tool.desc}
                                        />
                                    </div>
                                );
                            })}
                        </div>

                        <div class="ag-row">
                            <div style={{ flex: '1 1 auto', minWidth: 0 }}>
                                <TextInput
                                    ariaLabel={t('添加自定义或世界书工具名')}
                                    className="ag-mono"
                                    value={extraToolName}
                                    placeholder={t('添加世界书 @@tool / @@agent 名称，例如 archivist')}
                                    onInput={setExtraToolName}
                                />
                            </div>
                            <Button
                                size="sm"
                                variant="secondary"
                                icon={<IconPlus size={14} />}
                                disabled={!extraToolName.trim()}
                                onClick={() => {
                                    const trimmed = extraToolName.trim();
                                    if (trimmed && !activeAgent.enabledTools.includes(trimmed)) {
                                        mutateActiveAgent((ag) => ({
                                            ...ag,
                                            enabledTools: [...ag.enabledTools, trimmed],
                                        }));
                                    }
                                    setExtraToolName('');
                                }}
                            >
                                {t('添加工具')}
                            </Button>
                        </div>
                    </div>
                </Card>

                {/* VFS Glob Permissions */}
                <Card
                    title={t('文件读写范围限制')}
                    subtitle={t('限制智能体能访问哪些虚拟文件路径；角色卡、人设、预设文件、压缩历史和技能目录始终只读')}
                >
                    <div class="ag-grid-2">
                        <GlobPatternListEditor
                            label={t('可读路径白名单')}
                            hint={t('read · 例：/** 允许读全部，或 /lorebooks/**, /state/variables.json')}
                            patterns={activeAgent.permissions.read}
                            presets={['/**', '/lorebooks/**', '/character/**', '/state/variables.json', '/history/**']}
                            onChange={(read) =>
                                mutateActiveAgent((ag) => ({
                                    ...ag,
                                    permissions: { ...ag.permissions, read },
                                }))
                            }
                        />
                        <GlobPatternListEditor
                            label={t('可写路径白名单')}
                            hint={t('write · 例：/memory/**, /scratch/**, /state/variables.json, /lorebooks/**')}
                            patterns={activeAgent.permissions.write}
                            presets={['/memory/**', '/scratch/**', '/state/variables.json', '/lorebooks/**']}
                            onChange={(write) =>
                                mutateActiveAgent((ag) => ({
                                    ...ag,
                                    permissions: { ...ag.permissions, write },
                                }))
                            }
                        />
                    </div>
                </Card>
            </div>
        </div>
    ) : (
        <EmptyState
            icon={<IconBot size={22} />}
            title={t('请选择或创建智能体')}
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
            <PresetManagerPanel
                store={store}
                compact
                onPresetChanged={() => setDetailOpen(false)}
            />
            <div style={{ flex: '1 1 auto', minHeight: 0, minWidth: 0 }}>
                <MasterDetailLayout
                    master={masterPane}
                    detail={detailPane}
                    detailOpen={detailOpen}
                    onDetailOpenChange={setDetailOpen}
                    detailTitle={activeAgent?.name ?? t('智能体配置')}
                    isMobile={isMobile}
                    emptyDetailTitle={t('请选择左侧智能体档案')}
                />
            </div>
        </div>
    );
}
