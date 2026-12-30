import type { ComponentChildren, TargetedDragEvent, TargetedEvent } from 'preact';
import { useMemo, useRef, useState } from 'preact/hooks';
import {
    EXPORT_FORMAT_PRESET,
    EXPORT_FORMAT_PROMPT,
    EXPORT_FORMAT_PROMPTS,
    isPlainRecord,
    normalizePromptBlock,
    resolveActivePreset,
    validatePromptsImport,
} from '@/core/config';
import { validateCustomPromptBlock } from '@/core/context';
import {
    importSillyTavernOpenAIPreset,
    isSillyTavernOpenAIPreset,
} from '@/core/migration';
import type {
    AgentProfile,
    PresetMessageScript,
    PromptBlock,
    PromptTriggerType,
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
    SearchToggleButton,
    SegmentedControl,
    SelectInput,
    ShadowModal,
    TextInput,
    ToggleSwitch,
    useContextMenuTrigger,
    useIsMobileViewport,
} from '@/ui/components';
import {
    IconArrowDown,
    IconArrowUp,
    IconCheck,
    IconChevronRight,
    IconChevronsDown,
    IconChevronsUp,
    IconCode,
    IconCopy,
    IconEdit,
    IconExport,
    IconImport,
    IconPlus,
    IconTrash,
} from '@/ui/components/Icons';
import { t, useI18n } from '@/ui/i18n';
import {
    type ConsoleViewProps,
    useAppStore,
    useAppStoreInstance,
} from '@/ui/store';
import { PresetManagerPanel } from './PresetManagerPanel';
import { PresetVariablesPanel } from './PresetVariablesPanel';
import { PromptTriggerPicker } from './PromptTriggerPicker';
import {
    allocateUniqueId,
    copyTextToClipboard,
    downloadTextFile,
    getLocalizedPromptTriggerDisplay,
    getPromptPlacementMeta,
    getPromptPlacementOptions,
    moveArrayItem,
    withUpdatedAgent,
} from './studio-helpers';

interface PromptBlockListRowProps {
    block: PromptBlock;
    draggable: boolean;
    isDragOver: boolean;
    onDragStart: (e: TargetedDragEvent<HTMLDivElement>) => void;
    onDragOver: (e: TargetedDragEvent<HTMLDivElement>) => void;
    onDragLeave: () => void;
    onDrop: (e: TargetedDragEvent<HTMLDivElement>) => void;
    onDragEnd: () => void;
    getContextMenuDescriptor: () => ContextMenuDescriptor;
    children: ComponentChildren;
}

function PromptBlockListRow({
    block,
    draggable,
    isDragOver,
    onDragStart,
    onDragOver,
    onDragLeave,
    onDrop,
    onDragEnd,
    getContextMenuDescriptor,
    children,
}: PromptBlockListRowProps) {
    const ctxProps = useContextMenuTrigger(getContextMenuDescriptor);

    return (
        <div
            role="listitem"
            draggable={draggable}
            data-prompt-block-id={block.id}
            onDragStart={draggable ? onDragStart : undefined}
            onDragOver={draggable ? onDragOver : undefined}
            onDragLeave={draggable ? onDragLeave : undefined}
            onDrop={draggable ? onDrop : undefined}
            onDragEnd={draggable ? onDragEnd : undefined}
            style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '6px 8px',
                padding: '6px 10px',
                borderRadius: '10px',
                border: isDragOver
                    ? '1px solid var(--primary)'
                    : '1px solid var(--border)',
                borderLeft: block.enabled
                    ? '3px solid var(--success)'
                    : '3px solid var(--border)',
                background: isDragOver
                    ? 'color-mix(in srgb, var(--primary) 10%, var(--card))'
                    : 'var(--card)',
                opacity: block.enabled ? 1 : 0.72,
                minWidth: 0,
                transition: 'border-color 0.15s, background-color 0.15s',
            }}
            {...ctxProps}
        >
            {children}
        </div>
    );
}

function IconGrip({ size = 14 }: { size?: number }) {
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <line x1="4" y1="9" x2="20" y2="9" />
            <line x1="4" y1="15" x2="20" y2="15" />
        </svg>
    );
}

function IconEditPen({ size = 14 }: { size?: number }) {
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.9}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d="M12 20h9" />
            <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
        </svg>
    );
}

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

function getDynamicPromptMacros(): readonly {
    macro: string;
    label: string;
    title: string;
}[] {
    return [
        {
            macro: '{{loreHint}}',
            label: '{{loreHint}}',
            title: t('插入世界书关键词提醒占位符（支持放在固定开头 Prefix 或末尾 Tail；放 Prefix 时每轮动态刷新，可能降低前缀缓存命中率）'),
        },
        {
            macro: '{{sideHint}}',
            label: '{{sideHint}}',
            title: t('插入注释关键词提醒占位符（支持放在固定开头 Prefix 或末尾 Tail；放 Prefix 时每轮动态刷新，可能降低前缀缓存命中率）'),
        },
        {
            macro: '{{authorsNote}}',
            label: '{{authorsNote}}',
            title: t('插入当前聊天的作者注释占位符（支持放在固定开头 Prefix 或末尾 Tail；放 Prefix 时每轮动态刷新，可能降低前缀缓存命中率）'),
        },
    ];
}

const DYNAMIC_MACRO_PATTERN = /\{\{\s*(?:lore[_-]?hint|side[_-]?hint|authors?[_-]?note|turn[_-]?brief|side[_-]?brief|dynamic[_-]?reminders?|workspace[_-]?notice)\s*\}\}/i;

function getPromptRoleOptions(): ReadonlyArray<{ value: PromptBlock['role']; label: string }> {
    return [
        { value: 'system', label: 'system' },
        { value: 'user', label: 'user' },
        { value: 'assistant', label: 'assistant' },
        { value: 'custom', label: t('custom (自定义 JSON 消息)') },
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

export interface ParsedPromptImport {
    blocks: PromptBlock[];
    skippedCount: number;
    note?: string;
}

function extractPresetPromptBlocks(presetObj: Record<string, unknown>): ParsedPromptImport | null {
    if (!isPlainRecord(presetObj.agents)) {
        return null;
    }
    const agents = presetObj.agents;
    const mainId = typeof presetObj.mainAgentId === 'string' ? presetObj.mainAgentId : '';
    const mainCandidate = mainId ? agents[mainId] : undefined;
    const targetAgent: Record<string, unknown> | null = isPlainRecord(mainCandidate)
        ? mainCandidate
        : (Object.values(agents).find(isPlainRecord) ?? null);
    if (!targetAgent || !Array.isArray(targetAgent.promptBlocks)) {
        return null;
    }
    const blocks = targetAgent.promptBlocks
        .filter(isPlainRecord)
        .map((item, idx) =>
            normalizePromptBlock(item, `imported_${idx + 1}`, t('提示词 {index}', { index: idx + 1 })),
        );
    if (blocks.length === 0) {
        return null;
    }
    return {
        blocks,
        skippedCount: 0,
        note: t('已从 ST-Agentic 预设提取 {count} 条提示词', { count: blocks.length }),
    };
}

export function parseImportedPromptBlocks(raw: unknown): ParsedPromptImport {
    if (Array.isArray(raw)) {
        const blocks = raw
            .filter(isPlainRecord)
            .map((item, idx) =>
                normalizePromptBlock(item, `imported_${idx + 1}`, t('提示词 {index}', { index: idx + 1 })),
            );
        if (blocks.length === 0) {
            throw new Error(t('数组中未找到有效的提示词对象'));
        }
        return { blocks, skippedCount: 0 };
    }

    if (!isPlainRecord(raw)) {
        throw new Error(t('JSON 根节点必须是提示词数组或对象'));
    }

    if (raw.format === EXPORT_FORMAT_PROMPTS || raw.format === EXPORT_FORMAT_PROMPT) {
        const res = validatePromptsImport(raw);
        if (!res.ok) {
            throw new Error(res.error);
        }
        return {
            blocks: res.data.prompts,
            skippedCount: 0,
            note: t('已从 ST-Agentic 提示词包提取 {count} 条提示词', {
                count: res.data.prompts.length,
            }),
        };
    }

    if ((raw.format === EXPORT_FORMAT_PRESET || raw.format === undefined) && isPlainRecord(raw.preset)) {
        const extracted = extractPresetPromptBlocks(raw.preset);
        if (extracted) {
            return extracted;
        }
    }

    if (isPlainRecord(raw.agents) && typeof raw.mainAgentId === 'string') {
        const extracted = extractPresetPromptBlocks(raw);
        if (extracted) {
            return extracted;
        }
    }

    if (isSillyTavernOpenAIPreset(raw)) {
        const migrated = importSillyTavernOpenAIPreset(raw);
        const mainAgent =
            migrated.preset.agents[migrated.preset.mainAgentId]
            ?? Object.values(migrated.preset.agents)[0];
        const blocks = mainAgent?.promptBlocks ?? [];
        if (blocks.length === 0) {
            throw new Error(t('该 ST 预设中未包含可导入的自定义提示词条目'));
        }
        const skippedCount = migrated.report.skippedItems.length;
        return {
            blocks,
            skippedCount,
            note:
                skippedCount > 0
                    ? t('已从 ST 预设提取 {count} 条提示词（自动跳过 {skipped} 条内置槽位或 @D>=1 深度注入以保持缓存安全）', {
                        count: blocks.length,
                        skipped: skippedCount,
                    })
                    : t('已从 ST 预设提取 {count} 条提示词', { count: blocks.length }),
        };
    }

    if (Array.isArray(raw.prompts)) {
        return parseImportedPromptBlocks(raw.prompts);
    }

    if (Array.isArray(raw.promptBlocks)) {
        return parseImportedPromptBlocks(raw.promptBlocks);
    }

    if (isPlainRecord(raw.prompt)) {
        return {
            blocks: [normalizePromptBlock(raw.prompt, 'imported_1', t('导入提示词'))],
            skippedCount: 0,
        };
    }

    if (
        typeof raw.name === 'string'
        || typeof raw.content === 'string'
        || typeof raw.placement === 'string'
    ) {
        return {
            blocks: [normalizePromptBlock(raw, 'imported_1', t('导入提示词'))],
            skippedCount: 0,
        };
    }

    throw new Error(t('未能识别的提示词 JSON 格式（支持提示词数组、单个提示词或 ST OpenAI 预设）'));
}

/**
 * Independent Preset & Prompt List Editor view (`预设与提示词`):
 * manages prompt blocks strictly inside ST-Agentic's `settings.presets[currentPresetId]`
 * without mutating SillyTavern's native preset.
 */
export function PromptsView({ store: propStore, isMobile: propIsMobile }: ConsoleViewProps) {
    const { locale } = useI18n();
    const ctxStore = useAppStoreInstance();
    const detectedMobile = useIsMobileViewport();
    const store = propStore ?? ctxStore;
    const isMobile = propIsMobile ?? detectedMobile;
    const settings = useAppStore((s) => s.settings);

    const activePreset = useMemo(() => resolveActivePreset(settings), [settings]);
    const agentList = useMemo(
        () => Object.values(activePreset.agents),
        [activePreset.agents],
    );

    const [selectedAgentId, setSelectedAgentId] = useState<string>('');
    const activeAgent: AgentProfile | undefined = useMemo(() => {
        if (selectedAgentId && activePreset.agents[selectedAgentId]) {
            return activePreset.agents[selectedAgentId];
        }
        return (
            activePreset.agents[activePreset.mainAgentId]
            ?? agentList[0]
        );
    }, [activePreset.agents, activePreset.mainAgentId, agentList, selectedAgentId]);

    const promptBlocks = activeAgent?.promptBlocks ?? [];
    const enabledPromptCount = useMemo(
        () => promptBlocks.filter((b) => b.enabled).length,
        [promptBlocks],
    );
    const prefixHasTrailingSystem = useMemo(
        () => hasTrailingSystemInPrefix(promptBlocks),
        [promptBlocks],
    );
    const enabledRegexCount = useMemo(
        () => activePreset.regexRules.filter((r) => r.enabled).length,
        [activePreset.regexRules],
    );

    // Drag & drop state
    const [dragIndex, setDragIndex] = useState<number | null>(null);
    const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

    // Collapsible search state (#13)
    const [searchQuery, setSearchQuery] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);
    const isSearchFiltered = searchQuery.trim().length > 0;
    const filteredPromptItems = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        const indexed = promptBlocks.map((block, originalIndex) => ({ block, originalIndex }));
        if (!q) {
            return indexed;
        }
        return indexed.filter(({ block }) =>
            block.name.toLowerCase().includes(q)
            || block.content.toLowerCase().includes(q)
            || block.role.toLowerCase().includes(q)
            || block.id.toLowerCase().includes(q),
        );
    }, [promptBlocks, searchQuery]);

    const handleToggleSearch = () => {
        if (searchOpen || searchQuery.length > 0) {
            setSearchQuery('');
            setSearchOpen(false);
        } else {
            setSearchOpen(true);
        }
    };

    // Edit / Create modal state
    const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
    const [editingBlockId, setEditingBlockId] = useState<string | null>(null);
    const [draftName, setDraftName] = useState('');
    const [draftRole, setDraftRole] = useState<PromptBlock['role']>('system');
    const [draftPlacement, setDraftPlacement] = useState<PromptBlock['placement']>('prefix');
    const [draftEnabled, setDraftEnabled] = useState(true);
    const [draftTriggers, setDraftTriggers] = useState<PromptTriggerType[]>([]);
    const [draftContent, setDraftContent] = useState('');
    const [editError, setEditError] = useState<string | null>(null);
    const [customSaveErrors, setCustomSaveErrors] = useState<string[]>([]);

    const customValidation = useMemo(
        () => (draftRole === 'custom' ? validateCustomPromptBlock(draftContent) : null),
        [draftContent, draftRole],
    );

    const modalHasTrailingSystem = useMemo(() => {
        if (editorMode === null) {
            return false;
        }
        const draftPreview: PromptBlock = {
            id: editingBlockId ?? '__draft__',
            name: draftName || 'draft',
            role: draftRole,
            placement: draftPlacement,
            content: draftContent,
            enabled: draftEnabled,
        };
        const previewList =
            editorMode === 'create'
                ? [...promptBlocks, draftPreview]
                : promptBlocks.map((b) => (b.id === editingBlockId ? draftPreview : b));
        return hasTrailingSystemInPrefix(previewList);
    }, [
        draftContent,
        draftEnabled,
        draftName,
        draftPlacement,
        draftRole,
        editingBlockId,
        editorMode,
        promptBlocks,
    ]);

    // Import modal state
    const [importOpen, setImportOpen] = useState(false);
    const [importText, setImportText] = useState('');
    const [importMode, setImportMode] = useState<'append' | 'replace'>('append');
    const [importError, setImportError] = useState<string | null>(null);
    const importFileRef = useRef<HTMLInputElement | null>(null);

    // Export modal state
    const [exportOpen, setExportOpen] = useState(false);
    const [exportBlock, setExportBlock] = useState<PromptBlock | null>(null);

    // Preset-level message pre/post-process script modal state
    const [promptSubTab, setPromptSubTab] = useState<'prompts' | 'variables'>('prompts');
    const [scriptModalKind, setScriptModalKind] = useState<'preprocess' | 'postprocess' | null>(
        null,
    );
    const [scriptDraftEnabled, setScriptDraftEnabled] = useState(false);
    const [scriptDraftTriggers, setScriptDraftTriggers] = useState<PromptTriggerType[]>([]);
    const [scriptDraftCode, setScriptDraftCode] = useState('');

    const preprocessScriptActive = Boolean(
        activePreset.preprocessScript?.enabled && activePreset.preprocessScript.code.trim(),
    );
    const postprocessScriptActive = Boolean(
        activePreset.postprocessScript?.enabled && activePreset.postprocessScript.code.trim(),
    );

    const openScriptModal = (kind: 'preprocess' | 'postprocess') => {
        const existing =
            kind === 'preprocess'
                ? activePreset.preprocessScript
                : activePreset.postprocessScript;
        setScriptDraftEnabled(existing?.enabled ?? false);
        setScriptDraftTriggers(existing?.triggers ? [...existing.triggers] : []);
        setScriptDraftCode(existing?.code ?? '');
        setScriptModalKind(kind);
    };

    const handleSaveScriptModal = () => {
        if (!scriptModalKind) {
            return;
        }
        const targetPresetId = activePreset.id;
        const fieldKey =
            scriptModalKind === 'preprocess' ? 'preprocessScript' : 'postprocessScript';
        const nextScript: PresetMessageScript = {
            enabled: scriptDraftEnabled,
            code: scriptDraftCode,
            ...(scriptDraftTriggers.length > 0 ? { triggers: [...scriptDraftTriggers] } : {}),
        };
        void store.updateSettings((prev) => {
            const preset = prev.presets[targetPresetId];
            if (!preset) {
                return prev;
            }
            return {
                ...prev,
                presets: {
                    ...prev.presets,
                    [targetPresetId]: {
                        ...preset,
                        [fieldKey]: nextScript,
                    },
                },
            };
        });
        store.pushToast(
            scriptModalKind === 'preprocess'
                ? t('已保存预设消息预处理脚本')
                : t('已保存预设消息后处理脚本'),
            'success',
        );
        setScriptModalKind(null);
    };

    const mutateActiveAgentBlocks = (
        updater: (blocks: PromptBlock[]) => PromptBlock[],
    ): void => {
        if (!activeAgent) {
            return;
        }
        const targetAgentId = activeAgent.id;
        const targetPresetId = activePreset.id;
        void store.updateSettings((prev) => {
            const preset = prev.presets[targetPresetId];
            if (!preset) {
                return prev;
            }
            return {
                ...prev,
                presets: {
                    ...prev.presets,
                    [targetPresetId]: {
                        ...preset,
                        agents: withUpdatedAgent(preset.agents, targetAgentId, (ag) => ({
                            ...ag,
                            promptBlocks: updater(ag.promptBlocks),
                        })),
                    },
                },
            };
        });
    };

    const editingIndex = useMemo(() => {
        if (editorMode !== 'edit' || !editingBlockId) {
            return -1;
        }
        return promptBlocks.findIndex((b) => b.id === editingBlockId);
    }, [editingBlockId, editorMode, promptBlocks]);

    const openCreateModal = () => {
        setEditorMode('create');
        setEditingBlockId(null);
        setDraftName('');
        setDraftRole('system');
        setDraftPlacement('prefix');
        setDraftEnabled(true);
        setDraftTriggers([]);
        setDraftContent('');
        setEditError(null);
        setCustomSaveErrors([]);
    };

    const openEditModal = (block: PromptBlock) => {
        setEditorMode('edit');
        setEditingBlockId(block.id);
        setDraftName(block.name);
        setDraftRole(block.role);
        setDraftPlacement(block.placement);
        setDraftEnabled(block.enabled);
        setDraftTriggers(block.triggers ? [...block.triggers] : []);
        setDraftContent(block.content);
        setEditError(null);
        setCustomSaveErrors([]);
    };

    const handleSavePromptModal = () => {
        const trimmedName = draftName.trim();
        if (!trimmedName) {
            setEditError(t('请输入提示词名称'));
            return;
        }

        if (draftRole === 'custom') {
            const validation = validateCustomPromptBlock(draftContent);
            if (!validation.valid) {
                setCustomSaveErrors(
                    validation.errors.length > 0
                        ? validation.errors
                        : [t('自定义 JSON 消息格式无效，请检查语法与字段结构。')],
                );
                return;
            }
            setCustomSaveErrors([]);
        } else if (customSaveErrors.length > 0) {
            setCustomSaveErrors([]);
        }

        const nextTriggers = draftTriggers.length > 0 ? [...draftTriggers] : undefined;

        if (editorMode === 'create') {
            mutateActiveAgentBlocks((blocks) => {
                const nextId = allocateUniqueId(
                    trimmedName,
                    blocks.map((b) => b.id),
                    'prompt',
                );
                const created: PromptBlock = {
                    id: nextId,
                    name: trimmedName,
                    role: draftRole,
                    placement: draftPlacement,
                    content: draftContent,
                    enabled: draftEnabled,
                    ...(nextTriggers ? { triggers: nextTriggers } : {}),
                };
                return [...blocks, created];
            });
            store.pushToast(t('已添加提示词：{name}', { name: trimmedName }), 'success');
            setEditorMode(null);
            return;
        }

        if (editorMode === 'edit' && editingBlockId) {
            mutateActiveAgentBlocks((blocks) =>
                blocks.map((b) => {
                    if (b.id !== editingBlockId) {
                        return b;
                    }
                    const next: PromptBlock = {
                        ...b,
                        name: trimmedName,
                        role: draftRole,
                        placement: draftPlacement,
                        enabled: draftEnabled,
                        content: draftContent,
                    };
                    if (nextTriggers) {
                        next.triggers = nextTriggers;
                    } else {
                        delete next.triggers;
                    }
                    return next;
                }),
            );
            store.pushToast(t('已保存提示词：{name}', { name: trimmedName }), 'success');
            setEditorMode(null);
        }
    };

    const handleDuplicateEditingBlock = () => {
        if (!editingBlockId) {
            return;
        }
        if (draftRole === 'custom') {
            const validation = validateCustomPromptBlock(draftContent);
            if (!validation.valid) {
                setCustomSaveErrors(
                    validation.errors.length > 0
                        ? validation.errors
                        : [t('自定义 JSON 消息格式无效，请检查语法与字段结构。')],
                );
                return;
            }
            setCustomSaveErrors([]);
        }
        const trimmedName = draftName.trim() || t('提示词', undefined, 'singular');
        const copyName = t('{name} (副本)', { name: trimmedName });
        const nextTriggers = draftTriggers.length > 0 ? [...draftTriggers] : undefined;
        mutateActiveAgentBlocks((blocks) => {
            const idx = blocks.findIndex((b) => b.id === editingBlockId);
            const nextId = allocateUniqueId(
                `${editingBlockId}_copy`,
                blocks.map((b) => b.id),
                'prompt_copy',
            );
            const copyBlock: PromptBlock = {
                id: nextId,
                name: copyName,
                role: draftRole,
                placement: draftPlacement,
                content: draftContent,
                enabled: draftEnabled,
                ...(nextTriggers ? { triggers: nextTriggers } : {}),
            };
            if (idx < 0) {
                return [...blocks, copyBlock];
            }
            const next = [...blocks];
            next.splice(idx + 1, 0, copyBlock);
            return next;
        });
        store.pushToast(t('已复制提示词：{name}', { name: copyName }), 'success');
        setEditorMode(null);
    };

    const handleDeleteBlock = (block: PromptBlock) => {
        store.openModal({
            kind: 'confirm',
            title: t('删除提示词确认'),
            message: t('确定要删除提示词「{name}」吗？', { name: block.name }),
            confirmLabel: t('确认删除'),
            tone: 'danger',
            onConfirm: () => {
                mutateActiveAgentBlocks((blocks) =>
                    blocks.filter((b) => b.id !== block.id),
                );
                if (editingBlockId === block.id) {
                    setEditorMode(null);
                    setEditingBlockId(null);
                }
                store.pushToast(t('已删除提示词：{name}', { name: block.name }), 'warning');
            },
        });
    };

    const handleDuplicateBlock = (block: PromptBlock) => {
        const baseName = block.name.trim() || t('提示词', undefined, 'singular');
        const copyName = t('{name} (副本)', { name: baseName });
        mutateActiveAgentBlocks((blocks) => {
            const idx = blocks.findIndex((b) => b.id === block.id);
            const nextId = allocateUniqueId(
                `${block.id}_copy`,
                blocks.map((b) => b.id),
                'prompt_copy',
            );
            const copyBlock: PromptBlock = {
                ...block,
                id: nextId,
                name: copyName,
                ...(block.triggers ? { triggers: [...block.triggers] } : {}),
            };
            if (idx < 0) {
                return [...blocks, copyBlock];
            }
            const next = [...blocks];
            next.splice(idx + 1, 0, copyBlock);
            return next;
        });
        store.pushToast(t('已复制提示词：{name}', { name: copyName }), 'success');
    };

    const handleDropOnRow = (targetIndex: number) => {
        if (dragIndex !== null && dragIndex !== targetIndex) {
            mutateActiveAgentBlocks((blocks) =>
                moveArrayItem(blocks, dragIndex, targetIndex),
            );
        }
        setDragIndex(null);
        setDragOverIndex(null);
    };

    const buildPromptBlockContextMenu = (
        block: PromptBlock,
        index: number,
        totalCount: number,
    ): ContextMenuDescriptor => {
        const nextPlacement = block.placement === 'tail' ? 'prefix' : 'tail';
        const placementLabel = nextPlacement === 'tail'
            ? t('移至末尾提醒 (Tail)')
            : t('移至固定开头 (Prefix)');

        return {
            ariaLabel: t('提示词 {name} 操作菜单', { name: block.name }),
            headerLabel: block.name,
            items: [
                {
                    id: 'edit',
                    label: t('编辑提示词'),
                    icon: <IconEdit size={15} />,
                    onSelect: () => openEditModal(block),
                },
                {
                    id: 'toggle-enabled',
                    label: block.enabled ? t('停用此提示词') : t('启用此提示词'),
                    checked: block.enabled,
                    onSelect: () => {
                        mutateActiveAgentBlocks((blocks) =>
                            blocks.map((b) =>
                                b.id === block.id ? { ...b, enabled: !b.enabled } : b,
                            ),
                        );
                        store.pushToast(
                            block.enabled
                                ? t('已停用提示词：{name}', { name: block.name })
                                : t('已启用提示词：{name}', { name: block.name }),
                            'primary',
                        );
                    },
                },
                {
                    id: 'toggle-placement',
                    label: placementLabel,
                    icon: <IconCode size={15} />,
                    onSelect: () => {
                        mutateActiveAgentBlocks((blocks) =>
                            blocks.map((b) =>
                                b.id === block.id ? { ...b, placement: nextPlacement } : b,
                            ),
                        );
                        store.pushToast(
                            t('已将「{name}」设为 {placement}', {
                                name: block.name,
                                placement: nextPlacement === 'tail' ? 'Tail' : 'Prefix',
                            }),
                            'primary',
                        );
                    },
                },
                {
                    id: 'duplicate',
                    label: t('复制条目'),
                    icon: <IconCopy size={15} />,
                    onSelect: () => handleDuplicateBlock(block),
                },
                {
                    id: 'move-top',
                    label: t('置顶'),
                    sectionLabel: t('排序'),
                    separatorBefore: true,
                    icon: <IconChevronsUp size={15} />,
                    disabled: index <= 0,
                    onSelect: () =>
                        mutateActiveAgentBlocks((blocks) => moveArrayItem(blocks, index, 0)),
                },
                {
                    id: 'move-up',
                    label: t('上移一位'),
                    icon: <IconArrowUp size={15} />,
                    disabled: index <= 0,
                    onSelect: () =>
                        mutateActiveAgentBlocks((blocks) =>
                            moveArrayItem(blocks, index, index - 1),
                        ),
                },
                {
                    id: 'move-down',
                    label: t('下移一位'),
                    icon: <IconArrowDown size={15} />,
                    disabled: index >= totalCount - 1,
                    onSelect: () =>
                        mutateActiveAgentBlocks((blocks) =>
                            moveArrayItem(blocks, index, index + 1),
                        ),
                },
                {
                    id: 'move-bottom',
                    label: t('置底'),
                    icon: <IconChevronsDown size={15} />,
                    disabled: index >= totalCount - 1,
                    onSelect: () =>
                        mutateActiveAgentBlocks((blocks) =>
                            moveArrayItem(blocks, index, blocks.length - 1),
                        ),
                },
                {
                    id: 'copy-content',
                    label: t('复制指令正文'),
                    separatorBefore: true,
                    icon: <IconCopy size={15} />,
                    disabled: !block.content,
                    onSelect: () => {
                        void copyTextToClipboard(block.content).then((ok) => {
                            store.pushToast(
                                ok ? t('已复制提示词正文') : t('复制失败，请手动复制'),
                                ok ? 'success' : 'warning',
                            );
                        });
                    },
                },
                {
                    id: 'export-single',
                    label: t('导出单条 JSON'),
                    icon: <IconExport size={15} />,
                    onSelect: () => {
                        setExportBlock(block);
                        setExportOpen(true);
                    },
                },
                {
                    id: 'delete',
                    label: t('删除提示词'),
                    separatorBefore: true,
                    danger: true,
                    icon: <IconTrash size={15} />,
                    onSelect: () => handleDeleteBlock(block),
                },
            ],
        };
    };

    const handleRunImport = (rawText: string) => {
        setImportError(null);
        try {
            const parsed: unknown = JSON.parse(rawText);
            const result = parseImportedPromptBlocks(parsed);
            mutateActiveAgentBlocks((existing) => {
                const baseList = importMode === 'replace' ? [] : [...existing];
                const usedIds = new Set(baseList.map((b) => b.id));
                const assigned = result.blocks.map((block) => {
                    const uniqueId = allocateUniqueId(block.id, usedIds, 'prompt');
                    usedIds.add(uniqueId);
                    return { ...block, id: uniqueId };
                });
                return [...baseList, ...assigned];
            });
            store.pushToast(
                result.note ?? t('已导入 {count} 条提示词', { count: result.blocks.length }),
                'success',
            );
            setImportOpen(false);
            setImportText('');
        } catch (error) {
            setImportError(error instanceof Error ? error.message : String(error));
        }
    };

    const handleImportFileChange = async (event: TargetedEvent<HTMLInputElement, Event>) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (!file) {
            return;
        }
        try {
            const text = await file.text();
            setImportText(text);
            setImportError(null);
        } catch (error) {
            setImportError(error instanceof Error ? error.message : String(error));
        }
    };

    const exportJsonText = useMemo(() => {
        if (exportBlock) {
            return JSON.stringify(
                {
                    format: EXPORT_FORMAT_PROMPT,
                    version: 1,
                    prompt: exportBlock,
                },
                null,
                2,
            );
        }
        return JSON.stringify(
            {
                format: EXPORT_FORMAT_PROMPTS,
                version: 1,
                presetName: activePreset.name,
                agentId: activeAgent?.id ?? '',
                prompts: promptBlocks,
            },
            null,
            2,
        );
    }, [activeAgent?.id, activePreset.name, exportBlock, promptBlocks]);

    const agentOptions = useMemo(
        () =>
            agentList.map((ag) => ({
                value: ag.id,
                label:
                    ag.id === activePreset.mainAgentId
                        ? t('{name}（主叙事）', { name: ag.name })
                        : ag.name,
            })),
        [activePreset.mainAgentId, agentList, locale],
    );

    const promptPlacementOptions = useMemo(() => getPromptPlacementOptions(), [locale]);
    const promptRoleOptions = useMemo(() => getPromptRoleOptions(), [locale]);
    const dynamicPromptMacros = useMemo(() => getDynamicPromptMacros(), [locale]);
    const listSep = t('、');
    const semiSep = t('；', undefined, 'join');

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
                onPresetChanged={() => setSelectedAgentId('')}
            />

            <div
                class="pv-subtab-bar"
                style={{
                    padding: '6px 12px 4px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    flexWrap: 'wrap',
                }}
            >
                <SegmentedControl
                    value={promptSubTab}
                    options={[
                        { value: 'prompts', label: t('提示词积木') },
                        {
                            value: 'variables',
                            label:
                                (activePreset.presetVariables?.length ?? 0) > 0
                                    ? `${t('预设变量')} (${activePreset.presetVariables?.length ?? 0})`
                                    : t('预设变量'),
                        },
                    ]}
                    onChange={(v) => setPromptSubTab(v as 'prompts' | 'variables')}
                    ariaLabel={t('预设编辑子页签')}
                />
            </div>

            {promptSubTab === 'prompts' ? (
            <div class="ag-view-scroll ag-thin-scroll" style={{ flex: '1 1 auto', minHeight: 0 }}>
                <div class="ag-stack-v">
                    {/* Independent Preset Summary & Target Agent Bar */}
                    <div
                        class="ag-row-wrap"
                        style={{
                            justifyContent: 'space-between',
                            padding: '10px 12px',
                            borderRadius: '10px',
                            border: '1px solid var(--border)',
                            background: 'var(--content)',
                        }}
                    >
                        <div class="ag-stack-v" style={{ gap: '4px', flex: '1 1 220px' }}>
                            <div class="ag-row-wrap">
                                <Badge tone="primary">{t('独立预设')}</Badge>
                                <span style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
                                    {t('提示词: {prompts} (启用: {enabledPrompts}) · 正则: {regex} (启用: {enabledRegex}) · 智能体: {agents} · 自动任务: {triggers}', {
                                        prompts: promptBlocks.length,
                                        enabledPrompts: enabledPromptCount,
                                        regex: activePreset.regexRules.length,
                                        enabledRegex: enabledRegexCount,
                                        agents: agentList.length,
                                        triggers: activePreset.triggers.length,
                                    })}
                                </span>
                            </div>
                            <div class="ag-field-hint">
                                {t('仅作用于 ST-Agentic 独立预设（不会修改或覆盖 SillyTavern 原生预设）。')}
                            </div>
                        </div>

                        <div class="ag-row-wrap" style={{ alignItems: 'center', gap: '8px' }}>
                            <Button
                                size="sm"
                                variant="secondary"
                                active={preprocessScriptActive}
                                icon={<IconCode size={14} />}
                                className="ag-preset-preprocess-btn"
                                ariaLabel={t('消息预处理')}
                                title={t('配置预设级消息预处理脚本（发给 LLM 前）')}
                                onClick={() => openScriptModal('preprocess')}
                            >
                                <span class="ag-row" style={{ gap: '6px' }}>
                                    <span>{t('消息预处理')}</span>
                                    {preprocessScriptActive ? (
                                        <Badge tone="success">{t('已启用')}</Badge>
                                    ) : null}
                                </span>
                            </Button>
                            <Button
                                size="sm"
                                variant="secondary"
                                active={postprocessScriptActive}
                                icon={<IconCode size={14} />}
                                className="ag-preset-postprocess-btn"
                                ariaLabel={t('消息后处理')}
                                title={t('配置预设级消息后处理脚本（收到 LLM 返回时）')}
                                onClick={() => openScriptModal('postprocess')}
                            >
                                <span class="ag-row" style={{ gap: '6px' }}>
                                    <span>{t('消息后处理')}</span>
                                    {postprocessScriptActive ? (
                                        <Badge tone="success">{t('已启用')}</Badge>
                                    ) : null}
                                </span>
                            </Button>

                            {agentOptions.length > 0 ? (
                                <div style={{ minWidth: '180px', maxWidth: '100%' }}>
                                    <SelectInput
                                        ariaLabel={t('选择目标智能体')}
                                        value={activeAgent?.id ?? ''}
                                        options={agentOptions}
                                        onChange={(id) => setSelectedAgentId(id)}
                                    />
                                </div>
                            ) : null}
                        </div>
                    </div>

                    {/* Prompt List Card */}
                    <Card
                        title={
                            isSearchFiltered
                                ? t('提示词 ({shown}/{total})', {
                                    shown: filteredPromptItems.length,
                                    total: promptBlocks.length,
                                })
                                : t('提示词 ({count})', { count: promptBlocks.length })
                        }
                        subtitle={t('支持拖拽排序、独立开关与编辑；固定开头（Prefix）享受缓存加速，末尾提醒（Tail）仅本轮生效不写入历史')}
                        actions={
                            <div class="ag-row-wrap">
                                <SearchToggleButton
                                    expanded={searchOpen || searchQuery.length > 0}
                                    hasQuery={searchQuery.length > 0}
                                    ariaLabel={t('搜索提示词')}
                                    onToggle={handleToggleSearch}
                                />
                                <Button
                                    size="sm"
                                    variant="primary"
                                    icon={<IconPlus size={14} />}
                                    disabled={!activeAgent}
                                    onClick={openCreateModal}
                                >
                                    {t('添加')}
                                </Button>
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    icon={<IconImport size={14} />}
                                    disabled={!activeAgent}
                                    onClick={() => {
                                        setImportError(null);
                                        setImportOpen(true);
                                    }}
                                >
                                    {t('导入')}
                                </Button>
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    icon={<IconExport size={14} />}
                                    disabled={!activeAgent || promptBlocks.length === 0}
                                    onClick={() => {
                                        setExportBlock(null);
                                        setExportOpen(true);
                                    }}
                                >
                                    {t('导出')}
                                </Button>
                            </div>
                        }
                    >
                        <div style={{ marginBottom: searchOpen || searchQuery.length > 0 ? '10px' : 0 }}>
                            <CollapsibleSearchBar
                                value={searchQuery}
                                onChange={setSearchQuery}
                                expanded={searchOpen}
                                onExpandedChange={setSearchOpen}
                                hideToggle
                                ariaLabel={t('搜索提示词')}
                                placeholder={t('按名称、角色或正文搜索提示词...')}
                            />
                        </div>
                        {prefixHasTrailingSystem ? (
                            <div
                                class="ag-banner ag-banner-warning"
                                role="status"
                                style={{ marginBottom: '10px' }}
                            >
                                {t('提示：当前 Prefix 区域存在位于 custom / user / assistant 积木之后的 system 积木。Gemini 与 Claude 仅会将前导连续 system 消息放入顶层系统指令，建议将 system 积木置于 Prefix 最前。')}
                            </div>
                        ) : null}
                        {promptBlocks.length === 0 ? (
                            <EmptyState
                                title={t('暂无提示词条目')}
                                description={t('点击上方「添加」新建独立提示词，或点击「导入」从 ST 预设提取提示词条目。')}
                                action={
                                    <Button
                                        size="sm"
                                        variant="primary"
                                        icon={<IconPlus size={14} />}
                                        disabled={!activeAgent}
                                        onClick={openCreateModal}
                                    >
                                        {t('新增提示词')}
                                    </Button>
                                }
                            />
                        ) : filteredPromptItems.length === 0 ? (
                            <EmptyState
                                title={t('没有匹配的提示词')}
                                description={t('请尝试更换或清空搜索关键词。')}
                                action={
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        onClick={() => {
                                            setSearchQuery('');
                                            setSearchOpen(false);
                                        }}
                                    >
                                        {t('清空搜索')}
                                    </Button>
                                }
                            />
                        ) : (
                            <div class="ag-stack-v" style={{ gap: '8px' }} role="list">
                                {filteredPromptItems.map(({ block, originalIndex }) => {
                                    const isDragOver =
                                        !isSearchFiltered
                                        && dragOverIndex === originalIndex
                                        && dragIndex !== null
                                        && dragIndex !== originalIndex;

                                    return (
                                        <PromptBlockListRow
                                            key={block.id}
                                            block={block}
                                            draggable={!isMobile && !isSearchFiltered}
                                            isDragOver={isDragOver}
                                            onDragStart={(e) => {
                                                setDragIndex(originalIndex);
                                                setDragOverIndex(originalIndex);
                                                if (e.dataTransfer) {
                                                    e.dataTransfer.effectAllowed = 'move';
                                                    e.dataTransfer.setData('text/plain', String(originalIndex));
                                                }
                                            }}
                                            onDragOver={(e) => {
                                                e.preventDefault();
                                                if (e.dataTransfer) {
                                                    e.dataTransfer.dropEffect = 'move';
                                                }
                                                if (dragOverIndex !== originalIndex) {
                                                    setDragOverIndex(originalIndex);
                                                }
                                            }}
                                            onDragLeave={() => {
                                                if (dragOverIndex === originalIndex) {
                                                    setDragOverIndex(null);
                                                }
                                            }}
                                            onDrop={(e) => {
                                                e.preventDefault();
                                                handleDropOnRow(originalIndex);
                                            }}
                                            onDragEnd={() => {
                                                setDragIndex(null);
                                                setDragOverIndex(null);
                                            }}
                                            getContextMenuDescriptor={() =>
                                                buildPromptBlockContextMenu(
                                                    block,
                                                    originalIndex,
                                                    promptBlocks.length,
                                                )
                                            }
                                        >
                                            <div
                                                style={{
                                                    display: 'flex',
                                                    alignItems: 'center',
                                                    gap: '4px',
                                                    flex: '1 1 160px',
                                                    minWidth: 0,
                                                }}
                                            >
                                                <span
                                                    class="ag-drag-handle"
                                                    title={t('拖拽调整顺序')}
                                                    aria-hidden="true"
                                                    hidden={isMobile || isSearchFiltered}
                                                >
                                                    <IconGrip size={15} />
                                                </span>

                                                <Badge tone="neutral" className="ag-mono">
                                                    #{originalIndex + 1}
                                                </Badge>

                                                <button
                                                    type="button"
                                                    role="switch"
                                                    aria-checked={block.enabled}
                                                    aria-label={
                                                        block.enabled
                                                            ? t('停用 {name}', { name: block.name })
                                                            : t('启用 {name}', { name: block.name })
                                                    }
                                                    title={block.enabled ? t('点击停用') : t('点击启用')}
                                                    onClick={() =>
                                                        mutateActiveAgentBlocks((blocks) =>
                                                            blocks.map((b) =>
                                                                b.id === block.id
                                                                    ? { ...b, enabled: !b.enabled }
                                                                    : b,
                                                            ),
                                                        )
                                                    }
                                                    style={{
                                                        minWidth: '40px',
                                                        minHeight: '40px',
                                                        padding: 0,
                                                        border: 'none',
                                                        background: 'transparent',
                                                        display: 'inline-flex',
                                                        alignItems: 'center',
                                                        justifyContent: 'center',
                                                        cursor: 'pointer',
                                                        flexShrink: 0,
                                                    }}
                                                >
                                                    <span
                                                        style={{
                                                            width: '20px',
                                                            height: '20px',
                                                            borderRadius: '6px',
                                                            border: block.enabled
                                                                ? '1px solid var(--primary)'
                                                                : '1px solid var(--muted-foreground)',
                                                            background: block.enabled
                                                                ? 'var(--primary)'
                                                                : 'var(--content)',
                                                            color: 'var(--primary-foreground)',
                                                            display: 'inline-flex',
                                                            alignItems: 'center',
                                                            justifyContent: 'center',
                                                        }}
                                                    >
                                                        {block.enabled ? <IconCheck size={13} /> : null}
                                                    </span>
                                                </button>

                                                <div
                                                    style={{
                                                        display: 'flex',
                                                        flexWrap: 'wrap',
                                                        alignItems: 'center',
                                                        gap: '6px',
                                                        minWidth: 0,
                                                        flex: '1 1 auto',
                                                    }}
                                                >
                                                    <span
                                                        style={{
                                                            fontSize: '13px',
                                                            fontWeight: 600,
                                                            color: 'var(--foreground)',
                                                            wordBreak: 'break-word',
                                                        }}
                                                    >
                                                        {block.name}
                                                    </span>
                                                    {(() => {
                                                        const placementMeta = getPromptPlacementMeta(
                                                            block.placement,
                                                        );
                                                        return (
                                                            <Badge tone={placementMeta.tone}>
                                                                {placementMeta.label}
                                                            </Badge>
                                                        );
                                                    })()}
                                                    <Badge
                                                        tone={block.role === 'custom' ? 'primary' : 'neutral'}
                                                        className="ag-mono"
                                                    >
                                                        {block.role}
                                                    </Badge>
                                                    {block.triggers && block.triggers.length > 0 ? (
                                                        <>
                                                            {block.triggers.slice(0, 3).map((tag) => {
                                                                const disp = getLocalizedPromptTriggerDisplay(
                                                                    tag,
                                                                    activePreset.triggers,
                                                                );
                                                                return (
                                                                    <Badge
                                                                        key={tag}
                                                                        tone={disp.tone}
                                                                        title={disp.label}
                                                                    >
                                                                        {disp.shortLabel}
                                                                    </Badge>
                                                                );
                                                            })}
                                                            {block.triggers.length > 3 ? (
                                                                <Badge
                                                                    tone="neutral"
                                                                    title={block.triggers
                                                                        .map(
                                                                            (tag) =>
                                                                                getLocalizedPromptTriggerDisplay(
                                                                                    tag,
                                                                                    activePreset.triggers,
                                                                                ).label,
                                                                        )
                                                                        .join(listSep)}
                                                                >
                                                                    +{block.triggers.length - 3}
                                                                </Badge>
                                                            ) : null}
                                                        </>
                                                    ) : null}
                                                </div>
                                            </div>

                                            <div
                                                style={{
                                                    display: 'flex',
                                                    alignItems: 'center',
                                                    gap: '4px',
                                                    flexShrink: 0,
                                                }}
                                            >
                                                <Button
                                                    size="sm"
                                                    variant="ghost"
                                                    ariaLabel={t('编辑提示词 {name}', { name: block.name })}
                                                    title={t('编辑提示词')}
                                                    icon={<IconEditPen size={15} />}
                                                    onClick={() => openEditModal(block)}
                                                />
                                                <Button
                                                    size="sm"
                                                    variant="ghost"
                                                    ariaLabel={t('导出提示词 {name}', { name: block.name })}
                                                    title={t('导出单条提示词')}
                                                    icon={<IconExport size={15} />}
                                                    onClick={() => {
                                                        setExportBlock(block);
                                                        setExportOpen(true);
                                                    }}
                                                />
                                                <Button
                                                    size="sm"
                                                    variant="danger"
                                                    ariaLabel={t('删除提示词 {name}', { name: block.name })}
                                                    title={t('删除提示词')}
                                                    icon={<IconTrash size={15} />}
                                                    onClick={() => handleDeleteBlock(block)}
                                                />
                                            </div>
                                        </PromptBlockListRow>
                                    );
                                })}
                            </div>
                        )}
                    </Card>
                </div>
            </div>
            ) : (
                <PresetVariablesPanel store={store} isMobile={isMobile} />
            )}

            {/* Edit / Create Prompt ShadowModal */}
            <ShadowModal
                open={editorMode !== null}
                title={
                    editorMode === 'create'
                        ? t('新增提示词条目')
                        : t('编辑提示词：{name}', { name: draftName || t('未命名') })
                }
                maxWidth="720px"
                onClose={() => setEditorMode(null)}
                footer={
                    <div
                        class="ag-row-wrap"
                        style={{ width: '100%', justifyContent: 'space-between' }}
                    >
                        <div class="ag-row-wrap">
                            {editorMode === 'edit' && editingBlockId ? (
                                <>
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        ariaLabel={t('上移提示词')}
                                        title={t('上移')}
                                        disabled={editingIndex <= 0}
                                        icon={<IconArrowUp size={14} />}
                                        onClick={() =>
                                            mutateActiveAgentBlocks((blocks) =>
                                                moveArrayItem(blocks, editingIndex, editingIndex - 1),
                                            )
                                        }
                                    >
                                        {t('上移')}
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        ariaLabel={t('下移提示词')}
                                        title={t('下移')}
                                        disabled={
                                            editingIndex < 0 || editingIndex >= promptBlocks.length - 1
                                        }
                                        icon={<IconArrowDown size={14} />}
                                        onClick={() =>
                                            mutateActiveAgentBlocks((blocks) =>
                                                moveArrayItem(blocks, editingIndex, editingIndex + 1),
                                            )
                                        }
                                    >
                                        {t('下移')}
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        icon={<IconCopy size={14} />}
                                        onClick={handleDuplicateEditingBlock}
                                    >
                                        {t('复制条目')}
                                    </Button>
                                </>
                            ) : null}
                        </div>
                        <div class="ag-row-wrap">
                            <Button variant="secondary" onClick={() => setEditorMode(null)}>
                                {t('取消')}
                            </Button>
                            <Button
                                variant="primary"
                                icon={<IconCheck size={14} />}
                                onClick={handleSavePromptModal}
                            >
                                {editorMode === 'create' ? t('添加') : t('保存')}
                            </Button>
                        </div>
                    </div>
                }
            >
                <div class="ag-stack-v">
                    <div class="ag-grid-2">
                        <FormField label={t('提示词名称')} required error={editError ?? undefined}>
                            <TextInput
                                value={draftName}
                                placeholder={t('例如：身份定义 / 破甲指令')}
                                onInput={(val) => {
                                    setDraftName(val);
                                    if (editError) {
                                        setEditError(null);
                                    }
                                }}
                            />
                        </FormField>

                        <FormField label={t('启用状态')}>
                            <ToggleSwitch
                                checked={draftEnabled}
                                onChange={setDraftEnabled}
                                label={draftEnabled ? t('已启用') : t('已停用')}
                                description={t('停用后保留内容，不参与上下文组装')}
                            />
                        </FormField>

                        <FormField
                            label={t('插入位置')}
                            hint={t('固定开头（Prefix）适合稳定设定；末尾（Tail）适合动态提醒')}
                        >
                            <SelectInput<PromptBlock['placement']>
                                ariaLabel={t('提示词注入位置')}
                                value={draftPlacement}
                                options={promptPlacementOptions}
                                onChange={setDraftPlacement}
                            />
                        </FormField>

                        <FormField label={t('消息角色')}>
                            <SelectInput<PromptBlock['role']>
                                ariaLabel={t('提示词消息角色')}
                                value={draftRole}
                                options={promptRoleOptions}
                                onChange={(role) => {
                                    setDraftRole(role);
                                    setCustomSaveErrors([]);
                                }}
                            />
                        </FormField>
                    </div>

                    <FormField
                        label={t('生效场景筛选（可选）')}
                        hint={t('留空表示默认生效；选择后仅在对应的生成场景或自动任务中启用')}
                    >
                        <PromptTriggerPicker
                            value={draftTriggers}
                            onChange={setDraftTriggers}
                            placement={draftPlacement}
                            isMainAgent={activeAgent?.id === activePreset.mainAgentId}
                            presetTriggers={activePreset.triggers}
                        />
                    </FormField>

                    {draftRole === 'custom' ? (
                        <div class="ag-row-wrap" role="toolbar" aria-label={t('自定义 JSON 快捷模板')}>
                            <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => {
                                    setDraftContent(CUSTOM_INIT_TOOL_CONTEXT_TEMPLATE);
                                    setCustomSaveErrors([]);
                                }}
                            >
                                {t('插入初始工具上下文模板')}
                            </Button>
                            <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => {
                                    setDraftContent(CUSTOM_ASSISTANT_PREFILL_TEMPLATE);
                                    setCustomSaveErrors([]);
                                }}
                            >
                                {t('插入 Assistant Prefill 模板')}
                            </Button>
                        </div>
                    ) : null}

                    <CodeEditor
                        label={t('提示词正文 ({count} 字符)', { count: draftContent.length })}
                        languageHint={draftRole === 'custom' ? 'json' : 'markdown'}
                        rows={10}
                        minHeight="220px"
                        value={draftContent}
                        placeholder={
                            draftRole === 'custom'
                                ? t('输入合法 JSON 消息对象 {...}、消息数组 [{...}] 或外层 EJS 控制流模板...')
                                : t('输入提示词内容，支持 {{user}}、{{char}}、{{file::/path}} 等宏...')
                        }
                        onChange={(next) => {
                            setDraftContent(next);
                            if (customSaveErrors.length > 0) {
                                setCustomSaveErrors([]);
                            }
                        }}
                    />

                    {draftRole !== 'custom' ? (
                        <div class="ag-stack-v" style={{ gap: '6px' }}>
                            <div
                                class="ag-row-wrap"
                                role="toolbar"
                                aria-label={t('快捷插入动态定位宏')}
                                style={{ alignItems: 'center', gap: '6px' }}
                            >
                                <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--muted-foreground)' }}>
                                    {t('动态定位宏：')}
                                </span>
                                {dynamicPromptMacros.map((item) => (
                                    <Button
                                        key={item.macro}
                                        size="sm"
                                        variant="secondary"
                                        title={item.title}
                                        onClick={() =>
                                            setDraftContent((prev) =>
                                                prev && !prev.endsWith('\n')
                                                    ? `${prev}\n${item.macro}`
                                                    : `${prev}${item.macro}`,
                                            )
                                        }
                                    >
                                        {item.label}
                                    </Button>
                                ))}
                                <span class="ag-field-hint" data-dynamic-macro-cache-hint="true">
                                    {t('支持放入固定开头（Prefix）或末尾（Tail）积木；放入 Prefix 时会随每轮对话动态刷新，相比放 Tail 可能降低前缀缓存命中率。')}
                                </span>
                            </div>
                            {draftPlacement === 'prefix' && DYNAMIC_MACRO_PATTERN.test(draftContent) ? (
                                <div class="ag-banner ag-banner-neutral" role="status" data-dynamic-macro-prefix-note="true">
                                    {t('当前固定开头（Prefix）积木包含动态宏（如')}{' '}
                                    <code class="ag-mono">{'{{loreHint}}'}</code> /{' '}
                                    <code class="ag-mono">{'{{sideHint}}'}</code> /{' '}
                                    <code class="ag-mono">{'{{authorsNote}}'}</code>
                                    {t('）：支持在此处接管插入位置并按轮刷新；相比放在末尾（Tail），每轮内容变动可能会降低前缀缓存命中率。')}
                                </div>
                            ) : null}
                        </div>
                    ) : null}

                    <div class="ag-field-hint">
                        {t('其他定位宏（写入后将替换对应内容的默认自动插入位置）：静态宏（适合放固定开头 Prefix）包括')}{' '}
                        <code>{'{{systemBase}}'}</code>{listSep}
                        <code>{'{{assistantSystemPrompt}}'}</code>{listSep}
                        <code>{'{{coreManifest}}'}</code>{listSep}
                        <code>{'{{systemRules}}'}</code>{semiSep}
                        {t('动态宏（支持放 Prefix 或 Tail，放 Tail 更利于缓存命中）包括')}{' '}
                        <code>{'{{turnBrief}}'}</code>{listSep}
                        <code>{'{{sideBrief}}'}</code>{listSep}
                        <code>{'{{workspaceNotice}}'}</code>{listSep}
                        <code>{'{{dynamicReminders}}'}</code>{listSep}
                        <code>{'{{loreHint}}'}</code>{listSep}
                        <code>{'{{sideHint}}'}</code>{listSep}
                        <code>{'{{authorsNote}}'}</code>
                        {t('（支持下划线或短横线写法，如')}{' '}
                        <code>{'{{system-base}}'}</code> / <code>{'{{authors-note}}'}</code>
                        {t('）。')}
                    </div>

                    {draftRole === 'custom' && customSaveErrors.length > 0 ? (
                        <div class="ag-banner ag-banner-error" role="alert">
                            {customSaveErrors.join(semiSep)}
                        </div>
                    ) : null}

                    {draftRole === 'custom' && customValidation?.mode === 'ejs_template' ? (
                        <div class="ag-banner ag-banner-primary" role="status">
                            {getCustomEjsInfoHint()}
                        </div>
                    ) : null}

                    {draftRole === 'custom' && customValidation && customValidation.valid ? (() => {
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

                    {modalHasTrailingSystem ? (
                        <div class="ag-banner ag-banner-warning" role="status">
                            {t('提示：当前 Prefix 区域存在位于 custom / user / assistant 积木之后的 system 积木。Gemini 与 Claude 仅会将前导连续 system 消息放入顶层系统指令，建议将 system 积木置于 Prefix 最前。')}
                        </div>
                    ) : null}
                </div>
            </ShadowModal>

            {/* Import Prompts ShadowModal */}
            <ShadowModal
                open={importOpen}
                title={t('导入提示词到独立预设')}
                maxWidth="640px"
                onClose={() => setImportOpen(false)}
                footer={
                    <Button variant="secondary" onClick={() => setImportOpen(false)}>
                        {t('关闭弹窗')}
                    </Button>
                }
            >
                <div class="ag-stack-v">
                    <div class="ag-banner ag-banner-primary">
                        {t('支持导入单条提示词 JSON、提示词数组，或传统 SillyTavern OpenAI 预设 JSON（仅提取到当前 ST-Agentic 独立预设的「{agent}」，不会影响酒馆原生预设）。', {
                            agent: activeAgent?.name ?? '',
                        })}
                    </div>

                    <input
                        ref={importFileRef}
                        type="file"
                        accept=".json,application/json"
                        style={{ display: 'none' }}
                        onChange={handleImportFileChange}
                    />

                    <FormField label={t('导入方式')}>
                        <SelectInput<'append' | 'replace'>
                            ariaLabel={t('提示词导入方式')}
                            value={importMode}
                            options={[
                                { value: 'append', label: t('追加到当前提示词列表末尾') },
                                { value: 'replace', label: t('替换当前智能体的全部提示词') },
                            ]}
                            onChange={setImportMode}
                        />
                    </FormField>

                    <div class="ag-row-wrap">
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<IconImport size={14} />}
                            onClick={() => importFileRef.current?.click()}
                        >
                            {t('选择 JSON 文件')}
                        </Button>
                        <Button
                            variant="primary"
                            size="sm"
                            disabled={!importText.trim()}
                            icon={<IconCheck size={14} />}
                            onClick={() => handleRunImport(importText)}
                        >
                            {t('解析并导入')}
                        </Button>
                    </div>

                    <CodeEditor
                        label={t('粘贴提示词或 ST 预设 JSON')}
                        languageHint="json"
                        rows={8}
                        minHeight="160px"
                        showToolbar={false}
                        placeholder='[{"name": "Main Prompt", "role": "system", "placement": "prefix", "content": "..."}]'
                        value={importText}
                        onChange={setImportText}
                    />

                    {importError ? <div class="ag-banner ag-banner-error">{importError}</div> : null}
                </div>
            </ShadowModal>

            {/* Export Prompts ShadowModal */}
            <ShadowModal
                open={exportOpen}
                title={
                    exportBlock
                        ? t('导出提示词：{name}', { name: exportBlock.name })
                        : t('导出提示词列表 ({count})', { count: promptBlocks.length })
                }
                maxWidth="620px"
                onClose={() => setExportOpen(false)}
                footer={
                    <Button variant="secondary" onClick={() => setExportOpen(false)}>
                        {t('关闭弹窗')}
                    </Button>
                }
            >
                <div class="ag-stack-v">
                    <div class="ag-row-wrap">
                        <Button
                            variant="primary"
                            size="sm"
                            icon={<IconExport size={14} />}
                            onClick={() => {
                                const slug = exportBlock
                                    ? exportBlock.name
                                    : `${activePreset.name}_${activeAgent?.id ?? 'prompts'}`;
                                const safeSlug =
                                    slug.replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, '_') || 'prompts';
                                downloadTextFile(`agentic-prompts-${safeSlug}.json`, exportJsonText);
                                store.pushToast(t('已导出提示词 JSON 文件'), 'success');
                            }}
                        >
                            {t('导出 JSON 文件')}
                        </Button>
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<IconCopy size={14} />}
                            onClick={() =>
                                void copyTextToClipboard(exportJsonText).then((ok) => {
                                    store.pushToast(
                                        ok ? t('已复制提示词 JSON 到剪贴板') : t('剪贴板不可用，请手动复制'),
                                        ok ? 'success' : 'warning',
                                    );
                                })
                            }
                        >
                            {t('复制 JSON')}
                        </Button>
                    </div>

                    <CodeEditor
                        label={t('JSON 预览')}
                        languageHint="json"
                        readOnly
                        rows={10}
                        minHeight="200px"
                        showToolbar={false}
                        value={exportJsonText}
                        onChange={() => {}}
                    />
                </div>
            </ShadowModal>

            {/* Preset Message Preprocess / Postprocess Script ShadowModal */}
            <ShadowModal
                open={scriptModalKind !== null}
                title={
                    scriptModalKind === 'preprocess'
                        ? t('消息预处理脚本（发给 LLM 前）')
                        : t('消息后处理脚本（收到 LLM 返回时）')
                }
                maxWidth="700px"
                onClose={() => setScriptModalKind(null)}
                footer={
                    <div class="ag-row-wrap" style={{ justifyContent: 'flex-end' }}>
                        <Button variant="secondary" onClick={() => setScriptModalKind(null)}>
                            {t('取消')}
                        </Button>
                        <Button
                            variant="primary"
                            icon={<IconCheck size={14} />}
                            onClick={handleSaveScriptModal}
                        >
                            {t('保存')}
                        </Button>
                    </div>
                }
            >
                <div class="ag-stack-v">
                    <ToggleSwitch
                        checked={scriptDraftEnabled}
                        onChange={setScriptDraftEnabled}
                        label={scriptDraftEnabled ? t('已启用脚本') : t('已停用脚本')}
                        description={
                            scriptModalKind === 'preprocess'
                                ? t('仅修改本次发送给模型的临时消息与请求体，不会破坏持久化历史或 KV 前缀。')
                                : t('在收到模型返回后运行，可改写响应文本/工具调用，或触发自动重试与自我修正。')
                        }
                    />

                    <FormField
                        label={t('触发场景过滤（可选）')}
                        hint={t('默认留空即全部场景生效；勾选后仅在匹配场景中执行此脚本。')}
                    >
                        <PromptTriggerPicker
                            value={scriptDraftTriggers}
                            onChange={setScriptDraftTriggers}
                            presetTriggers={activePreset.triggers}
                        />
                    </FormField>

                    <details class="ag-round-reasoning">
                        <summary>
                            <IconChevronRight size={12} />
                            <span>{t('ctx 变量速查提示')}</span>
                        </summary>
                        {scriptModalKind === 'preprocess' ? (
                            <div class="ag-stack-v" style={{ gap: '4px', paddingTop: '4px' }}>
                                <div>
                                    <code class="ag-mono">ctx.messages</code>
                                    {t('：临时消息控制器（')}
                                    <code class="ag-mono">list()</code> /{' '}
                                    <code class="ag-mono">set(msgs)</code> /{' '}
                                    <code class="ag-mono">rollbackToolRounds(n)</code> /{' '}
                                    <code class="ag-mono">dropHistoryTurns(n)</code> /{' '}
                                    <code class="ag-mono">replaceContent(sel, fn)</code> /{' '}
                                    <code class="ag-mono">appendHint(text, role)</code>
                                    {t('）')}
                                </div>
                                <div>
                                    <code class="ag-mono">ctx.body</code>
                                    {t('：可写请求体浅拷贝（如')}{' '}
                                    <code class="ag-mono">ctx.body.temperature = 0.6</code>
                                    {t('）')}
                                </div>
                                <div>
                                    <code class="ag-mono">ctx.event.data.layers</code>
                                    {t('：分层边界索引（')}
                                    <code class="ag-mono">layer0End</code> /{' '}
                                    <code class="ag-mono">layer1End</code> /{' '}
                                    <code class="ag-mono">turnStart</code> /{' '}
                                    <code class="ag-mono">floatingTailStart</code>
                                    {t('）')}
                                </div>
                                <div>
                                    <code class="ag-mono">ctx.vars</code>
                                    {t('：读取或写入当前对话变量（')}
                                    <code class="ag-mono">await ctx.vars.get(key)</code>
                                    {t('）')}
                                </div>
                            </div>
                        ) : (
                            <div class="ag-stack-v" style={{ gap: '4px', paddingTop: '4px' }}>
                                <div>
                                    <code class="ag-mono">ctx.output</code>
                                    {t('：可写模型返回对象（')}
                                    <code class="ag-mono">ctx.output.text</code> /{' '}
                                    <code class="ag-mono">ctx.output.content</code> /{' '}
                                    <code class="ag-mono">ctx.output.reasoningContent</code> /{' '}
                                    <code class="ag-mono">ctx.output.toolCalls</code>
                                    {t('）')}
                                </div>
                                <div>
                                    <code class="ag-mono">ctx.control.retry(reason?)</code>
                                    {t('：按连接重试策略重新请求本轮')}
                                </div>
                                <div>
                                    <code class="ag-mono">ctx.control.requestFix(message)</code>
                                    {t('：附加修正要求进入下一轮自我修正')}
                                </div>
                                <div>
                                    <code class="ag-mono">ctx.vars</code> /{' '}
                                    <code class="ag-mono">ctx.event</code>
                                    {t('：访问当前变量与本轮元数据')}
                                </div>
                            </div>
                        )}
                    </details>

                    <CodeEditor
                        label={t('脚本代码 ({count} 字符)', { count: scriptDraftCode.length })}
                        languageHint="javascript"
                        rows={10}
                        minHeight="220px"
                        value={scriptDraftCode}
                        placeholder={
                            scriptModalKind === 'preprocess'
                                ? t('// 发给 LLM 前运行（仅修改本次临时请求，不影响持久化历史）\n// ctx.messages.appendHint("请保持客观克制");\n// ctx.body.temperature = 0.7;')
                                : t('// 收到 LLM 返回时运行\n// if (!ctx.output.content?.trim() && !ctx.output.toolCalls?.length) {\n//   ctx.control.retry("empty_output");\n// }')
                        }
                        onChange={setScriptDraftCode}
                    />
                </div>
            </ShadowModal>
        </div>
    );
}
