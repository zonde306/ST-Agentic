import type { ComponentChildren, TargetedEvent } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
    isPlainRecord,
    normalizeRegexRule,
    resolveActivePreset,
} from '@/core/config';
import {
    applyRegexRulesWithReport,
    compileRegexPattern,
    type CompiledRegexResult,
    type RegexExecutionOptions,
    type RegexSender,
    ruleMatchesStage,
    shouldApplyRegexRule,
    testRegexRule,
} from '@/core/regex';
import type { RegexRule, RegexStage } from '@/core/types';
import {
    Badge,
    type BadgeTone,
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
    TextAreaInput,
    TextInput,
    ToggleSwitch,
    useContextMenuTrigger,
    useIsMobileViewport,
} from '@/ui/components';
import {
    IconArrowDown,
    IconArrowUp,
    IconChevronsDown,
    IconChevronsUp,
    IconCopy,
    IconEdit,
    IconExport,
    IconFilter,
    IconImport,
    IconPlus,
    IconTrash,
} from '@/ui/components/Icons';
import {
    type ConsoleViewProps,
    useAppStore,
    useAppStoreInstance,
} from '@/ui/store';
import {
    allocateUniqueId,
    copyTextToClipboard,
    downloadTextFile,
    moveArrayItem,
    useDraftString,
} from './studio-helpers';

const DEFAULT_SAMPLE_TEXT = `<think>
用户正在调查井沿刻痕，应先读取银莲花设定。
</think>
夜风穿过竹梢，石井边缘浮现半枚银莲花印记。
<!-- status: {"hp":84,"location":"听竹小筑"} -->`;

interface HighlightSegment {
    text: string;
    isMatch: boolean;
}

function collectHighlightSegments(
    sample: string,
    compiled: CompiledRegexResult,
): { segments: HighlightSegment[]; matchCount: number } {
    if (!compiled.ok || !compiled.regex || !sample) {
        return { segments: [{ text: sample, isMatch: false }], matchCount: 0 };
    }
    try {
        const flags = compiled.regex.flags.includes('g')
            ? compiled.regex.flags
            : `${compiled.regex.flags}g`;
        const globalRe = new RegExp(compiled.regex.source, flags);
        const segments: HighlightSegment[] = [];
        let lastIdx = 0;
        let matchCount = 0;
        let match: RegExpExecArray | null;

        while ((match = globalRe.exec(sample)) !== null && matchCount < 200) {
            const start = match.index;
            const len = match[0].length;
            if (len === 0) {
                if (globalRe.lastIndex >= sample.length) {
                    break;
                }
                globalRe.lastIndex += 1;
                continue;
            }
            if (start > lastIdx) {
                segments.push({ text: sample.slice(lastIdx, start), isMatch: false });
            }
            segments.push({ text: match[0], isMatch: true });
            lastIdx = start + len;
            matchCount += 1;
            if (!compiled.regex.global) {
                break;
            }
        }
        if (lastIdx < sample.length) {
            segments.push({ text: sample.slice(lastIdx), isMatch: false });
        }
        if (segments.length === 0) {
            segments.push({ text: sample, isMatch: false });
        }
        return { segments, matchCount };
    } catch {
        return { segments: [{ text: sample, isMatch: false }], matchCount: 0 };
    }
}

const ALL_REGEX_STAGES: readonly RegexStage[] = ['display', 'ingest', 'lore_read', 'compact'];

type RegexScopeLocal = 'main' | 'workbench' | 'sidegen';
type ScopedRegexRule = RegexRule & { scope?: RegexScopeLocal };
type ScopedRegexExecutionOptions = RegexExecutionOptions & { scope?: RegexScopeLocal };

const REGEX_SCOPE_OPTIONS: ReadonlyArray<{ value: RegexScopeLocal; label: string }> = [
    { value: 'main', label: '主线对话 (main)' },
    { value: 'workbench', label: '工作台(助手) (workbench)' },
    { value: 'sidegen', label: '支线对话 (sidegen)' },
];

function getRuleScope(rule: RegexRule): RegexScopeLocal {
    const raw = (rule as ScopedRegexRule).scope;
    if (raw === 'workbench' || raw === 'sidegen' || raw === 'main') {
        return raw;
    }
    return 'main';
}

function scopeShortLabel(scope: RegexScopeLocal): string {
    if (scope === 'workbench') {
        return '工作台(助手)';
    }
    if (scope === 'sidegen') {
        return '支线对话';
    }
    return '主线对话';
}

interface RegexStageMeta {
    value: RegexStage;
    label: string;
    shortLabel: string;
    description: string;
    tone: BadgeTone;
}

const REGEX_STAGE_META: Record<RegexStage, RegexStageMeta> = {
    display: {
        value: 'display',
        label: '展示清洗',
        shortLabel: '展示清洗',
        description: '仅在界面展示时替换，不改写发给 AI 的持久历史',
        tone: 'success',
    },
    ingest: {
        value: 'ingest',
        label: '入库清洗',
        shortLabel: '入库清洗',
        description: '消息进入上下文轨时清洗一次并固化，保持缓存命中',
        tone: 'primary',
    },
    lore_read: {
        value: 'lore_read',
        label: '世界书读取清洗',
        shortLabel: '世界书读取',
        description: '读取世界书条目并完成模板求值后执行清洗',
        tone: 'warning',
    },
    compact: {
        value: 'compact',
        label: '历史归档过滤',
        shortLabel: '历史归档过滤',
        description: '高水位分块归档至历史记录及生成摘要前过滤冗余内容',
        tone: 'neutral',
    },
};

function getRuleStages(rule: Pick<RegexRule, 'stage' | 'stages'>): RegexStage[] {
    if (Array.isArray(rule.stages) && rule.stages.length > 0) {
        const deduped: RegexStage[] = [];
        for (const s of rule.stages) {
            if (ALL_REGEX_STAGES.includes(s) && !deduped.includes(s)) {
                deduped.push(s);
            }
        }
        if (deduped.length > 0) {
            return deduped;
        }
    }
    return [ALL_REGEX_STAGES.includes(rule.stage) ? rule.stage : 'display'];
}

function stageTone(stage: RegexStage): BadgeTone {
    return REGEX_STAGE_META[stage]?.tone ?? 'neutral';
}

function stageLabel(stage: RegexStage): string {
    return REGEX_STAGE_META[stage]?.label ?? stage;
}

function stageShortLabel(stage: RegexStage): string {
    return REGEX_STAGE_META[stage]?.shortLabel ?? stage;
}

function senderLabel(sender: RegexSender): string {
    if (sender === 'user') {
        return '用户消息';
    }
    if (sender === 'lore') {
        return '世界书';
    }
    return '助手回复';
}

interface RegexLiveComparisonProps {
    rule: RegexRule;
    allRules: readonly RegexRule[];
    sampleText: string;
    previewStage: RegexStage;
    previewScope: RegexScopeLocal;
    sender: RegexSender;
    previewMode: 'single' | 'stage_pipeline';
}

function RegexLiveComparison({
    rule,
    allRules,
    sampleText,
    previewStage,
    previewScope,
    sender,
    previewMode,
}: RegexLiveComparisonProps) {
    const compiled = useMemo(() => compileRegexPattern(rule.pattern), [rule.pattern]);
    const singleResult = useMemo(
        () => testRegexRule({ pattern: rule.pattern, replace: rule.replace }, sampleText),
        [rule.pattern, rule.replace, sampleText],
    );
    const highlights = useMemo(
        () => collectHighlightSegments(sampleText, compiled),
        [compiled, sampleText],
    );

    const ruleScope = getRuleScope(rule);
    const matchesSelectedStage = ruleMatchesStage(rule, previewStage);
    const matchesSelectedScope = previewStage === 'lore_read' || ruleScope === previewScope;
    const wouldRunInPipeline =
        shouldApplyRegexRule(rule, previewStage, sender) && matchesSelectedScope;

    const effectiveRules = useMemo(
        () =>
            allRules
                .map((item) => (item.id === rule.id ? rule : item))
                .filter(
                    (item) => previewStage === 'lore_read' || getRuleScope(item) === previewScope,
                ),
        [allRules, previewScope, previewStage, rule],
    );

    const pipelineReport = useMemo(() => {
        if (previewMode !== 'stage_pipeline') {
            return null;
        }
        return applyRegexRulesWithReport(sampleText, effectiveRules, {
            stage: previewStage,
            sender,
            scope: previewScope,
        } as ScopedRegexExecutionOptions);
    }, [effectiveRules, previewMode, previewScope, previewStage, sampleText, sender]);

    const outputText =
        previewMode === 'stage_pipeline' && pipelineReport
            ? pipelineReport.output
            : singleResult.output;

    const previewStageName = stageLabel(previewStage);
    const previewScopeName = scopeShortLabel(previewScope);
    const previewSenderName = senderLabel(sender);

    return (
        <div class="ag-stack-v">
            <div class="ag-row-wrap">
                {!singleResult.valid ? (
                    <Badge tone="error">语法错误：{singleResult.error}</Badge>
                ) : (
                    <Badge tone={singleResult.matched ? 'success' : 'neutral'}>
                        {singleResult.matched
                            ? `命中 ${highlights.matchCount} 处`
                            : '未命中样本'}
                    </Badge>
                )}
                <Badge tone={wouldRunInPipeline ? 'primary' : 'warning'}>
                    {wouldRunInPipeline
                        ? previewStage === 'lore_read'
                            ? `当前「${previewStageName} · ${previewSenderName}」生效`
                            : `当前「${previewStageName} · ${previewScopeName} · ${previewSenderName}」生效`
                        : !matchesSelectedStage
                            ? `当前规则未勾选「${previewStageName}」阶段`
                            : !matchesSelectedScope
                                ? `当前规则生效场景为「${scopeShortLabel(ruleScope)}」，不在「${previewScopeName}」触发`
                                : `当前「${previewStageName} · ${previewSenderName}」不触发（受启用或来源开关过滤）`}
                </Badge>
                {compiled.ok && compiled.isLiteral ? (
                    <Badge tone="neutral">纯文本字面匹配</Badge>
                ) : null}
            </div>

            {!singleResult.valid && singleResult.error ? (
                <div class="ag-banner ag-banner-error">
                    正则语法错误：{singleResult.error}
                </div>
            ) : null}

            <div class="ag-grid-2">
                <div style={{ minWidth: 0 }}>
                    <div class="ag-field-label" style={{ marginBottom: '6px' }}>
                        样本命中高亮
                    </div>
                    <pre class="ag-pre" style={{ minHeight: '110px' }}>
                        {highlights.segments.map((seg, idx) =>
                            seg.isMatch ? (
                                <mark
                                    key={idx}
                                    style={{
                                        background: 'color-mix(in srgb, var(--warning) 30%, transparent)',
                                        color: 'var(--foreground)',
                                        borderRadius: '3px',
                                        padding: '0 2px',
                                        outline: '1px solid color-mix(in srgb, var(--warning) 55%, transparent)',
                                    }}
                                >
                                    {seg.text}
                                </mark>
                            ) : (
                                <span key={idx}>{seg.text}</span>
                            ),
                        )}
                    </pre>
                </div>

                <div style={{ minWidth: 0 }}>
                    <div class="ag-field-label" style={{ marginBottom: '6px' }}>
                        {previewMode === 'stage_pipeline'
                            ? previewStage === 'lore_read'
                                ? `阶段管线串联输出（${previewStageName}）`
                                : `阶段管线串联输出（${previewStageName}） · ${previewScopeName}`
                            : '单条规则替换后输出'}
                    </div>
                    <pre
                        class="ag-pre"
                        style={{
                            minHeight: '110px',
                            borderColor: singleResult.valid
                                ? 'color-mix(in srgb, var(--success) 40%, var(--border))'
                                : 'color-mix(in srgb, var(--error) 45%, var(--border))',
                        }}
                    >
                        {outputText}
                    </pre>
                </div>
            </div>
        </div>
    );
}

interface RegexRuleListItemProps {
    ruleId: string;
    enabled: boolean;
    selected: boolean;
    isMobile: boolean;
    onSelect: () => void;
    getContextMenu: () => ContextMenuDescriptor;
    children: ComponentChildren;
}

function RegexRuleListItem({
    ruleId,
    enabled,
    selected,
    isMobile,
    onSelect,
    getContextMenu,
    children,
}: RegexRuleListItemProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <button
            type="button"
            data-regex-rule-id={ruleId}
            class={
                selected && !isMobile
                    ? 'ag-list-item ag-list-item-active'
                    : 'ag-list-item'
            }
            style={{ opacity: enabled ? 1 : 0.55 }}
            onClick={onSelect}
            {...ctxProps}
        >
            {children}
        </button>
    );
}

/**
 * View ⑦: Self-Developed Cache-Safe Regex Engine Rules (`tabId: 'regex'`).
 * Manages `preset.regexRules` across `display` / `ingest` / `lore_read` stages with
 * JSON import/export and a focus-preserving live sample replacement comparison pane.
 */
export function RegexView(props: Partial<ConsoleViewProps> = {}) {
    const ctxStore = useAppStoreInstance();
    const detectedMobile = useIsMobileViewport();
    const store = props.store ?? ctxStore;
    const isMobile = props.isMobile ?? detectedMobile;

    const settings = useAppStore((s) => s.settings);
    const activePreset = resolveActivePreset(settings);

    const [selectedRuleId, setSelectedRuleId] = useState<string>(
        activePreset.regexRules[0]?.id ?? '',
    );
    const [detailOpen, setDetailOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);

    // Live test state kept local so typing in pattern/replace/sample never remounts inputs.
    const [sampleText, setSampleText] = useState(DEFAULT_SAMPLE_TEXT);
    const [previewStage, setPreviewStage] = useState<RegexStage>(() => {
        const firstRule = activePreset.regexRules[0];
        return firstRule ? getRuleStages(firstRule)[0] : 'display';
    });
    const [previewScope, setPreviewScope] = useState<RegexScopeLocal>(() => {
        const firstRule = activePreset.regexRules[0];
        return firstRule ? getRuleScope(firstRule) : 'main';
    });
    const [sender, setSender] = useState<RegexSender>('assistant');
    const [previewMode, setPreviewMode] = useState<'single' | 'stage_pipeline'>('single');

    // Import/Export modal state inside Shadow DOM
    const [importModalOpen, setImportModalOpen] = useState(false);
    const [importJsonText, setImportJsonText] = useState('');
    const [importMode, setImportMode] = useState<'append' | 'replace'>('append');
    const [importError, setImportError] = useState<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    useEffect(() => {
        if (!activePreset.regexRules.some((r) => r.id === selectedRuleId)) {
            setSelectedRuleId(activePreset.regexRules[0]?.id ?? '');
        }
    }, [activePreset.regexRules, selectedRuleId]);

    const activeRule: RegexRule | undefined =
        activePreset.regexRules.find((r) => r.id === selectedRuleId)
        ?? activePreset.regexRules[0];

    const activeStages = useMemo(
        () => (activeRule ? getRuleStages(activeRule) : ['display'] as RegexStage[]),
        [activeRule],
    );

    const activeRuleIdForSync = activeRule?.id ?? '';
    useEffect(() => {
        if (!activeRule) {
            return;
        }
        const primaryStage = getRuleStages(activeRule)[0];
        setPreviewStage(primaryStage);
        setPreviewScope(getRuleScope(activeRule));
        if (primaryStage === 'lore_read') {
            setSender('lore');
        } else {
            setSender((prev) => (prev === 'lore' ? 'assistant' : prev));
        }
    }, [activeRuleIdForSync]);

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

    const mutateActiveRule = (updater: (rule: RegexRule) => RegexRule) => {
        if (!activeRule) {
            return;
        }
        mutatePreset((preset) => ({
            ...preset,
            regexRules: preset.regexRules.map((r) =>
                r.id === activeRule.id ? updater(r) : r,
            ),
        }));
    };

    const ruleResetKey = `${activePreset.id}:${activeRule?.id ?? ''}`;
    const nameDraft = useDraftString(
        ruleResetKey,
        activeRule?.name ?? '',
        (name) => mutateActiveRule((r) => ({ ...r, name })),
        { allowEmpty: false },
    );
    const patternDraft = useDraftString(
        ruleResetKey,
        activeRule?.pattern ?? '',
        (pattern) => mutateActiveRule((r) => ({ ...r, pattern })),
        { allowEmpty: true },
    );
    const replaceDraft = useDraftString(
        ruleResetKey,
        activeRule?.replace ?? '',
        (replace) => mutateActiveRule((r) => ({ ...r, replace })),
        { allowEmpty: true },
    );

    const handleAddRule = () => {
        const id = allocateUniqueId(
            'regex',
            activePreset.regexRules.map((r) => r.id),
            'regex',
        );
        const created: ScopedRegexRule = {
            id,
            name: `新正则规则 ${activePreset.regexRules.length + 1}`,
            pattern: '/<!--([\\s\\S]*?)-->/g',
            replace: '',
            stage: 'display',
            scope: 'main',
            applyToUser: false,
            applyToAssistant: true,
            enabled: true,
        };
        mutatePreset((preset) => ({
            ...preset,
            regexRules: [...preset.regexRules, created],
        }));
        setSelectedRuleId(created.id);
        if (isMobile) {
            setDetailOpen(true);
        }
        store.pushToast(`已添加正则规则：${created.name}`, 'success');
    };

    const handleDeleteRule = (rule: RegexRule) => {
        store.openModal({
            kind: 'confirm',
            title: '删除正则规则确认',
            message: `确定删除正则规则「${rule.name}」吗？`,
            confirmLabel: '确认删除',
            tone: 'danger',
            onConfirm: () => {
                mutatePreset((preset) => ({
                    ...preset,
                    regexRules: preset.regexRules.filter((r) => r.id !== rule.id),
                }));
                setDetailOpen(false);
                store.pushToast(`已删除正则规则：${rule.name}`, 'warning');
            },
        });
    };

    const handleExportJson = async (copyOnly: boolean) => {
        const json = JSON.stringify(activePreset.regexRules, null, 2);
        if (copyOnly) {
            const ok = await copyTextToClipboard(json);
            store.pushToast(
                ok ? '已复制正则规则列表 JSON' : '剪贴板不可用',
                ok ? 'success' : 'warning',
            );
        } else {
            const safeName = (activePreset.name || 'preset').replace(/[^\w.-]+/g, '_');
            downloadTextFile(`${safeName}_regex_rules.json`, json);
            store.pushToast('已导出正则规则 JSON 文件', 'success');
        }
    };

    const runImportRules = (rawText: string) => {
        try {
            setImportError(null);
            const parsed: unknown = JSON.parse(rawText);
            let rawArray: unknown[] = [];
            if (Array.isArray(parsed)) {
                rawArray = parsed;
            } else if (isPlainRecord(parsed) && Array.isArray(parsed.regexRules)) {
                rawArray = parsed.regexRules;
            } else if (isPlainRecord(parsed) && Array.isArray(parsed.regexs)) {
                rawArray = parsed.regexs;
            } else if (isPlainRecord(parsed) && isPlainRecord(parsed.preset) && Array.isArray(parsed.preset.regexRules)) {
                rawArray = parsed.preset.regexRules;
            } else {
                throw new Error('需要 RegexRule 数组或包含 regexRules 字段的 JSON 对象');
            }

            const existingIds =
                importMode === 'append'
                    ? activePreset.regexRules.map((r) => r.id)
                    : [];
            const usedIds = new Set<string>(existingIds);
            const imported: RegexRule[] = rawArray
                .filter(isPlainRecord)
                .map((item, idx) => {
                    const normalized = normalizeRegexRule(
                        item,
                        `regex_${idx + 1}`,
                        `导入正则 ${idx + 1}`,
                    );
                    const uniqueId = usedIds.has(normalized.id)
                        ? allocateUniqueId(normalized.id, usedIds, 'regex')
                        : normalized.id;
                    usedIds.add(uniqueId);
                    const rawScope = item.scope;
                    const validScope: RegexScopeLocal | undefined =
                        rawScope === 'main' || rawScope === 'workbench' || rawScope === 'sidegen'
                            ? rawScope
                            : undefined;
                    return {
                        ...normalized,
                        id: uniqueId,
                        ...(validScope ? { scope: validScope } : {}),
                    } as ScopedRegexRule;
                });

            if (imported.length === 0) {
                throw new Error('未在 JSON 中找到有效的正则规则对象');
            }

            mutatePreset((preset) => ({
                ...preset,
                regexRules:
                    importMode === 'replace'
                        ? imported
                        : [...preset.regexRules, ...imported],
            }));
            setSelectedRuleId(imported[0].id);
            setImportModalOpen(false);
            setImportJsonText('');
            store.pushToast(`成功导入 ${imported.length} 条正则规则`, 'success');
        } catch (error) {
            setImportError(error instanceof Error ? error.message : String(error));
        }
    };

    const handleFileSelected = (event: TargetedEvent<HTMLInputElement, Event>) => {
        const file = event.currentTarget.files?.[0];
        if (!file) {
            return;
        }
        const reader = new FileReader();
        reader.onload = () => {
            const content = typeof reader.result === 'string' ? reader.result : '';
            setImportJsonText(content);
            runImportRules(content);
        };
        reader.readAsText(file);
        event.currentTarget.value = '';
    };

    const filteredRegexItems = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        const indexed = activePreset.regexRules.map((rule, originalIndex) => ({
            rule,
            originalIndex,
        }));
        if (!q) {
            return indexed;
        }
        return indexed.filter(
            ({ rule }) =>
                rule.name.toLowerCase().includes(q)
                || rule.pattern.toLowerCase().includes(q)
                || rule.replace.toLowerCase().includes(q),
        );
    }, [activePreset.regexRules, searchQuery]);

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
                    正则规则 ({searchQuery.trim()
                        ? `${filteredRegexItems.length}/${activePreset.regexRules.length}`
                        : activePreset.regexRules.length})
                </span>
                <div class="ag-row" style={{ gap: '6px' }}>
                    <SearchToggleButton
                        expanded={searchOpen || searchQuery.length > 0}
                        hasQuery={searchQuery.length > 0}
                        ariaLabel="搜索正则规则"
                        onToggle={handleToggleSearch}
                    />
                    <Button
                        size="sm"
                        variant="primary"
                        icon={<IconPlus size={14} />}
                        onClick={handleAddRule}
                    >
                        新增规则
                    </Button>
                </div>
            </div>

            <CollapsibleSearchBar
                value={searchQuery}
                onChange={setSearchQuery}
                expanded={searchOpen}
                onExpandedChange={setSearchOpen}
                hideToggle
                ariaLabel="搜索正则规则"
                placeholder="按名称、查找正则或替换内容搜索..."
            />

            <div class="ag-row-wrap">
                <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconImport size={14} />}
                    onClick={() => {
                        setImportError(null);
                        setImportModalOpen(true);
                    }}
                >
                    导入 JSON
                </Button>
                <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconExport size={14} />}
                    disabled={activePreset.regexRules.length === 0}
                    onClick={() => void handleExportJson(false)}
                >
                    导出
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    icon={<IconCopy size={14} />}
                    disabled={activePreset.regexRules.length === 0}
                    onClick={() => void handleExportJson(true)}
                >
                    复制
                </Button>
            </div>

            <div class="ag-list" style={{ padding: 0 }}>
                {activePreset.regexRules.length === 0 ? (
                    <EmptyState
                        title="暂无正则规则"
                        description="点击上方「新增规则」创建展示清洗、入库清洗、世界书读取清洗或历史归档过滤规则。"
                    />
                ) : filteredRegexItems.length === 0 ? (
                    <EmptyState
                        title="没有匹配的正则规则"
                        description="请尝试更换或清空搜索关键词。"
                    />
                ) : (
                    filteredRegexItems.map(({ rule, originalIndex: index }) => {
                        const selected = activeRule?.id === rule.id;
                        const stages = getRuleStages(rule);
                        const shownStages = stages.slice(0, 2);
                        const extraStageCount = stages.length - shownStages.length;
                        const totalCount = activePreset.regexRules.length;
                        const selectRule = () => {
                            setSelectedRuleId(rule.id);
                            if (isMobile) {
                                setDetailOpen(true);
                            }
                        };
                        return (
                            <RegexRuleListItem
                                key={rule.id}
                                ruleId={rule.id}
                                enabled={rule.enabled}
                                selected={selected}
                                isMobile={isMobile}
                                onSelect={selectRule}
                                getContextMenu={() => ({
                                    ariaLabel: `正则规则 ${rule.name} 操作菜单`,
                                    headerLabel: rule.name,
                                    items: [
                                        {
                                            id: 'edit',
                                            label: '编辑规则',
                                            icon: <IconEdit size={15} />,
                                            onSelect: selectRule,
                                        },
                                        {
                                            id: 'toggle-enabled',
                                            label: rule.enabled ? '停用规则' : '启用规则',
                                            checked: rule.enabled,
                                            onSelect: () => {
                                                mutatePreset((preset) => ({
                                                    ...preset,
                                                    regexRules: preset.regexRules.map((r) =>
                                                        r.id === rule.id
                                                            ? { ...r, enabled: !r.enabled }
                                                            : r,
                                                    ),
                                                }));
                                                store.pushToast(
                                                    `${rule.enabled ? '已停用' : '已启用'}正则规则：${rule.name}`,
                                                    'primary',
                                                );
                                            },
                                        },
                                        {
                                            id: 'duplicate',
                                            label: '复制规则',
                                            icon: <IconCopy size={15} />,
                                            onSelect: () => {
                                                const copyId = allocateUniqueId(
                                                    `${rule.id}_copy`,
                                                    activePreset.regexRules.map((r) => r.id),
                                                    'regex_copy',
                                                );
                                                const clone: RegexRule = {
                                                    ...rule,
                                                    id: copyId,
                                                    name: `${rule.name} (副本)`,
                                                    ...(rule.stages
                                                        ? { stages: [...rule.stages] }
                                                        : {}),
                                                };
                                                mutatePreset((preset) => {
                                                    const next = [...preset.regexRules];
                                                    next.splice(index + 1, 0, clone);
                                                    return { ...preset, regexRules: next };
                                                });
                                                setSelectedRuleId(clone.id);
                                                store.pushToast(
                                                    `已复制正则规则：${clone.name}`,
                                                    'success',
                                                );
                                            },
                                        },
                                        {
                                            id: 'move-top',
                                            label: '置顶',
                                            sectionLabel: '排序',
                                            separatorBefore: true,
                                            icon: <IconChevronsUp size={15} />,
                                            disabled: index <= 0,
                                            onSelect: () =>
                                                mutatePreset((preset) => ({
                                                    ...preset,
                                                    regexRules: moveArrayItem(
                                                        preset.regexRules,
                                                        index,
                                                        0,
                                                    ),
                                                })),
                                        },
                                        {
                                            id: 'move-up',
                                            label: '上移一位',
                                            icon: <IconArrowUp size={15} />,
                                            disabled: index <= 0,
                                            onSelect: () =>
                                                mutatePreset((preset) => ({
                                                    ...preset,
                                                    regexRules: moveArrayItem(
                                                        preset.regexRules,
                                                        index,
                                                        index - 1,
                                                    ),
                                                })),
                                        },
                                        {
                                            id: 'move-down',
                                            label: '下移一位',
                                            icon: <IconArrowDown size={15} />,
                                            disabled: index >= totalCount - 1,
                                            onSelect: () =>
                                                mutatePreset((preset) => ({
                                                    ...preset,
                                                    regexRules: moveArrayItem(
                                                        preset.regexRules,
                                                        index,
                                                        index + 1,
                                                    ),
                                                })),
                                        },
                                        {
                                            id: 'move-bottom',
                                            label: '置底',
                                            icon: <IconChevronsDown size={15} />,
                                            disabled: index >= totalCount - 1,
                                            onSelect: () =>
                                                mutatePreset((preset) => ({
                                                    ...preset,
                                                    regexRules: moveArrayItem(
                                                        preset.regexRules,
                                                        index,
                                                        preset.regexRules.length - 1,
                                                    ),
                                                })),
                                        },
                                        {
                                            id: 'copy-pattern',
                                            label: '复制正则表达式',
                                            separatorBefore: true,
                                            icon: <IconCopy size={15} />,
                                            disabled: !rule.pattern,
                                            onSelect: () => {
                                                void copyTextToClipboard(rule.pattern).then((ok) => {
                                                    store.pushToast(
                                                        ok ? '已复制正则表达式' : '剪贴板不可用',
                                                        ok ? 'success' : 'warning',
                                                    );
                                                });
                                            },
                                        },
                                        {
                                            id: 'export-single',
                                            label: '导出单条规则 JSON',
                                            icon: <IconExport size={15} />,
                                            onSelect: () => {
                                                const safeName = (rule.name || rule.id).replace(
                                                    /[^\w.-]+/g,
                                                    '_',
                                                );
                                                downloadTextFile(
                                                    `${safeName}.regex.json`,
                                                    JSON.stringify(rule, null, 2),
                                                );
                                                store.pushToast(
                                                    `已导出 ${rule.name}`,
                                                    'success',
                                                );
                                            },
                                        },
                                        {
                                            id: 'delete',
                                            label: '删除规则',
                                            separatorBefore: true,
                                            danger: true,
                                            icon: <IconTrash size={15} />,
                                            onSelect: () => handleDeleteRule(rule),
                                        },
                                    ],
                                })}
                            >
                                <div class="ag-row-wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                                    <span class="ag-list-item-title">
                                        #{index + 1} · {rule.name}
                                    </span>
                                    <span
                                        class="ag-row-wrap"
                                        style={{ gap: '4px' }}
                                        title={stages.map((s) => `${stageLabel(s)} (${s})`).join('、')}
                                    >
                                        {getRuleScope(rule) !== 'main' ? (
                                            <Badge tone="primary">
                                                {scopeShortLabel(getRuleScope(rule))}
                                            </Badge>
                                        ) : null}
                                        {shownStages.map((s) => (
                                            <Badge key={s} tone={stageTone(s)}>
                                                {stageShortLabel(s)}
                                            </Badge>
                                        ))}
                                        {extraStageCount > 0 ? (
                                            <Badge tone="neutral">+{extraStageCount}</Badge>
                                        ) : null}
                                    </span>
                                </div>
                                <div class="ag-list-item-meta">
                                    <span class="ag-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                        {rule.pattern || '(空模式)'}
                                    </span>
                                </div>
                            </RegexRuleListItem>
                        );
                    })
                )}
            </div>
        </div>
    );

    const activeIndex = activeRule
        ? activePreset.regexRules.findIndex((r) => r.id === activeRule.id)
        : -1;

    const effectivePreviewRule: RegexRule | undefined = activeRule
        ? {
            ...activeRule,
            name: nameDraft.value,
            pattern: patternDraft.value,
            replace: replaceDraft.value,
        }
        : undefined;

    const handleToggleRuleStage = (targetStage: RegexStage) => {
        if (!activeRule) {
            return;
        }
        const current = getRuleStages(activeRule);
        const alreadySelected = current.includes(targetStage);
        if (alreadySelected && current.length <= 1) {
            store.pushToast('每条规则至少需保留一个生效阶段', 'warning');
            return;
        }
        const nextStages = alreadySelected
            ? current.filter((s) => s !== targetStage)
            : ALL_REGEX_STAGES.filter((s) => current.includes(s) || s === targetStage);

        mutateActiveRule((r) => ({
            ...r,
            stage: nextStages[0],
            stages: nextStages,
        }));

        const nextPreviewStage = alreadySelected
            ? (previewStage === targetStage ? nextStages[0] : previewStage)
            : targetStage;
        setPreviewStage(nextPreviewStage);
        if (nextPreviewStage === 'lore_read') {
            setSender('lore');
        } else if (sender === 'lore') {
            setSender('assistant');
        }
    };

    const hasChatStage = activeStages.some((s) => s !== 'lore_read');
    const hasLoreStage = activeStages.includes('lore_read');
    const activeScope = activeRule ? getRuleScope(activeRule) : 'main';

    const detailPane = activeRule && effectivePreviewRule ? (
        <div class="ag-view-scroll ag-thin-scroll">
            <div class="ag-stack-v">
                <Card
                    title={
                        <span class="ag-row-wrap">
                            <span>{activeRule.name}</span>
                            {activeScope !== 'main' ? (
                                <Badge tone="primary">{scopeShortLabel(activeScope)}</Badge>
                            ) : null}
                            {activeStages.slice(0, 3).map((s) => (
                                <Badge key={s} tone={stageTone(s)}>
                                    {stageLabel(s)}
                                </Badge>
                            ))}
                            {activeStages.length > 3 ? (
                                <Badge tone="neutral">+{activeStages.length - 3}</Badge>
                            ) : null}
                        </span>
                    }
                    subtitle="独立正则过滤引擎（按阶段精准清洗，不回改历史前缀以守护缓存命中）"
                    actions={
                        <div class="ag-row-wrap">
                            <ToggleSwitch
                                checked={activeRule.enabled}
                                onChange={(enabled) =>
                                    mutateActiveRule((r) => ({ ...r, enabled }))
                                }
                                label={activeRule.enabled ? '已启用' : '已停用'}
                            />
                            <Button
                                size="sm"
                                variant="secondary"
                                ariaLabel="上移正则规则"
                                disabled={activeIndex <= 0}
                                icon={<IconArrowUp size={14} />}
                                onClick={() =>
                                    mutatePreset((preset) => ({
                                        ...preset,
                                        regexRules: moveArrayItem(
                                            preset.regexRules,
                                            activeIndex,
                                            activeIndex - 1,
                                        ),
                                    }))
                                }
                            />
                            <Button
                                size="sm"
                                variant="secondary"
                                ariaLabel="下移正则规则"
                                disabled={
                                    activeIndex < 0
                                    || activeIndex >= activePreset.regexRules.length - 1
                                }
                                icon={<IconArrowDown size={14} />}
                                onClick={() =>
                                    mutatePreset((preset) => ({
                                        ...preset,
                                        regexRules: moveArrayItem(
                                            preset.regexRules,
                                            activeIndex,
                                            activeIndex + 1,
                                        ),
                                    }))
                                }
                            />
                            <Button
                                size="sm"
                                variant="danger"
                                icon={<IconTrash size={14} />}
                                onClick={() => handleDeleteRule(activeRule)}
                            >
                                删除
                            </Button>
                        </div>
                    }
                >
                    <div class="ag-stack-v">
                        <FormField
                            label="生效阶段（可多选）"
                            hint={activeStages
                                .map((s) => `${stageLabel(s)} (${s})：${REGEX_STAGE_META[s].description}`)
                                .join('；')}
                        >
                            <div
                                class="ag-row-wrap"
                                role="group"
                                aria-label="生效阶段选择"
                            >
                                {ALL_REGEX_STAGES.map((stage) => {
                                    const meta = REGEX_STAGE_META[stage];
                                    const selected = activeStages.includes(stage);
                                    return (
                                        <button
                                            key={stage}
                                            type="button"
                                            aria-pressed={selected}
                                            data-regex-stage-toggle={stage}
                                            title={`${meta.label} (${meta.value})：${meta.description}`}
                                            class={
                                                selected
                                                    ? 'ag-btn ag-btn-secondary ag-btn-sm ag-btn-active'
                                                    : 'ag-btn ag-btn-secondary ag-btn-sm'
                                            }
                                            onClick={() => handleToggleRuleStage(stage)}
                                        >
                                            <span class="ag-btn-label">{meta.label}</span>
                                        </button>
                                    );
                                })}
                            </div>
                        </FormField>

                        <FormField
                            label="生效场景"
                            htmlFor="regex-scope-select"
                            hint={
                                hasLoreStage && !hasChatStage
                                    ? '世界书读取清洗 (lore_read) 跨场景生效；若同时勾选展示、入库或归档阶段，则按此处所选对话场景生效'
                                    : '单选生效场景：默认主线对话，也可切换为工作台(助手)或支线对话'
                            }
                        >
                            <SelectInput<RegexScopeLocal>
                                id="regex-scope-select"
                                ariaLabel="生效场景"
                                value={activeScope}
                                options={REGEX_SCOPE_OPTIONS}
                                onChange={(nextScope) => {
                                    mutateActiveRule(
                                        (r) => ({ ...r, scope: nextScope }) as ScopedRegexRule,
                                    );
                                    setPreviewScope(nextScope);
                                }}
                            />
                        </FormField>

                        <div class="ag-grid-2">
                            <FormField label="规则名称" required>
                                <TextInput
                                    id="regex-name-input"
                                    value={nameDraft.value}
                                    onInput={nameDraft.onInput}
                                    onChange={nameDraft.onChange}
                                />
                            </FormField>

                            <FormField
                                label="查找正则"
                                hint="支持 /pattern/gimsuy 语法；不含首尾斜杠则按纯文本字面匹配"
                            >
                                <TextInput
                                    id="regex-pattern-input"
                                    className="ag-mono"
                                    value={patternDraft.value}
                                    placeholder="/<think>([\\s\\S]*?)<\\/think>/g"
                                    onInput={patternDraft.onInput}
                                    onChange={patternDraft.onChange}
                                />
                            </FormField>
                        </div>

                        <FormField
                            label="替换为"
                            hint="支持 $1、$2、$<name> 捕获组引用；留空即删除匹配片段"
                        >
                            <TextInput
                                id="regex-replace-input"
                                className="ag-mono"
                                value={replaceDraft.value}
                                placeholder="[思考已折叠: $1]"
                                onInput={replaceDraft.onInput}
                                onChange={replaceDraft.onChange}
                            />
                        </FormField>

                        {hasChatStage ? (
                            <div class="ag-grid-2">
                                <ToggleSwitch
                                    checked={activeRule.applyToUser}
                                    onChange={(applyToUser) =>
                                        mutateActiveRule((r) => ({ ...r, applyToUser }))
                                    }
                                    label="作用于用户消息"
                                    description="applyToUser · 展示、入库或历史归档过滤用户楼层时匹配"
                                />
                                <ToggleSwitch
                                    checked={activeRule.applyToAssistant}
                                    onChange={(applyToAssistant) =>
                                        mutateActiveRule((r) => ({ ...r, applyToAssistant }))
                                    }
                                    label="作用于助手回复"
                                    description="applyToAssistant · 展示、入库或历史归档过滤助手回复时匹配"
                                />
                            </div>
                        ) : null}

                        {hasLoreStage ? (
                            <div class="ag-banner ag-banner-warning">
                                <strong>世界书读取清洗</strong>（<span class="ag-mono">lore_read</span>）在读取{' '}
                                <span class="ag-mono">/lorebooks/*</span> 并完成宏与模板求值后执行，不受用户/助手来源开关限制。
                            </div>
                        ) : null}
                    </div>
                </Card>

                {/* Focus-Preserving Live Sample Comparison Pane */}
                <Card
                    title="实时正则替换对比测试"
                    subtitle="支持按阶段（含历史归档过滤）和消息来源即时预览单条规则或完整管线效果"
                    actions={
                        <SegmentedControl<'single' | 'stage_pipeline'>
                            ariaLabel="正则预览模式"
                            value={previewMode}
                            options={[
                                { value: 'single', label: '单条规则测试' },
                                { value: 'stage_pipeline', label: '同阶段串联' },
                            ]}
                            onChange={setPreviewMode}
                        />
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-grid-2">
                            <FormField label="测试阶段" htmlFor="regex-preview-stage-select">
                                <SelectInput<RegexStage>
                                    id="regex-preview-stage-select"
                                    ariaLabel="测试阶段"
                                    value={previewStage}
                                    options={ALL_REGEX_STAGES.map((stage) => ({
                                        value: stage,
                                        label: `${stageLabel(stage)} (${stage})`,
                                    }))}
                                    onChange={(nextStage) => {
                                        setPreviewStage(nextStage);
                                        if (nextStage === 'lore_read') {
                                            setSender('lore');
                                        } else if (sender === 'lore') {
                                            setSender('assistant');
                                        }
                                    }}
                                />
                            </FormField>

                            <FormField label="测试场景" htmlFor="regex-preview-scope-select">
                                <SelectInput<RegexScopeLocal>
                                    id="regex-preview-scope-select"
                                    ariaLabel="测试场景"
                                    value={previewScope}
                                    options={REGEX_SCOPE_OPTIONS}
                                    onChange={setPreviewScope}
                                />
                            </FormField>
                        </div>

                        <FormField label="模拟消息来源">
                            <SegmentedControl<RegexSender>
                                ariaLabel="模拟消息来源"
                                value={sender}
                                options={[
                                    { value: 'assistant', label: '助手回复' },
                                    { value: 'user', label: '用户消息' },
                                    { value: 'lore', label: '世界书' },
                                ]}
                                onChange={setSender}
                            />
                        </FormField>

                        <FormField label="测试样本文本">
                            <TextAreaInput
                                id="regex-sample-input"
                                className="ag-mono"
                                rows={4}
                                value={sampleText}
                                placeholder="粘贴需要测试的对话、世界书或历史归档片段..."
                                onInput={setSampleText}
                            />
                        </FormField>

                        <RegexLiveComparison
                            rule={effectivePreviewRule}
                            allRules={activePreset.regexRules}
                            sampleText={sampleText}
                            previewStage={previewStage}
                            previewScope={previewScope}
                            sender={sender}
                            previewMode={previewMode}
                        />
                    </div>
                </Card>
            </div>
        </div>
    ) : (
        <EmptyState
            icon={<IconFilter size={22} />}
            title="暂无选中正则规则"
            description="在左侧选择一条规则或点击「新增规则」。"
        />
    );

    return (
        <>
            <MasterDetailLayout
                master={masterPane}
                detail={detailPane}
                detailOpen={detailOpen}
                onDetailOpenChange={setDetailOpen}
                detailTitle={activeRule?.name ?? '正则清洗规则'}
                isMobile={isMobile}
                emptyDetailTitle="请选择左侧正则规则"
            />

            <ShadowModal
                open={importModalOpen}
                title="导入正则规则 JSON"
                maxWidth="580px"
                onClose={() => setImportModalOpen(false)}
                footer={
                    <Button variant="secondary" onClick={() => setImportModalOpen(false)}>
                        关闭
                    </Button>
                }
            >
                <div class="ag-stack-v">
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept=".json,application/json"
                        style={{ display: 'none' }}
                        onChange={handleFileSelected}
                    />
                    <FormField label="导入合并方式">
                        <SegmentedControl<'append' | 'replace'>
                            ariaLabel="正则导入方式"
                            value={importMode}
                            options={[
                                { value: 'append', label: '追加到当前规则列表' },
                                { value: 'replace', label: '替换当前规则列表' },
                            ]}
                            onChange={setImportMode}
                        />
                    </FormField>
                    <div class="ag-row-wrap">
                        <Button
                            size="sm"
                            variant="secondary"
                            icon={<IconImport size={14} />}
                            onClick={() => fileInputRef.current?.click()}
                        >
                            选择 JSON 文件
                        </Button>
                        <Button
                            size="sm"
                            variant="primary"
                            disabled={!importJsonText.trim()}
                            onClick={() => runImportRules(importJsonText)}
                        >
                            导入粘贴内容
                        </Button>
                    </div>
                    <CodeEditor
                        label="粘贴 RegexRule[] JSON"
                        languageHint="json"
                        rows={7}
                        minHeight="150px"
                        showToolbar={false}
                        placeholder='[{"name":"...","pattern":"/foo/g","replace":"bar","stage":"display"}]'
                        value={importJsonText}
                        onChange={setImportJsonText}
                    />
                    {importError ? <div class="ag-banner ag-banner-error">{importError}</div> : null}
                </div>
            </ShadowModal>
        </>
    );
}
