import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { resolveActivePreset } from '@/core/config';
import { buildWorldInfoTriggerRuleId, DecoratorCompiler } from '@/core/triggers';
import type {
    BarrierPolicy,
    ClassifiedLoreEntry,
    PipelinePhase,
    Preset,
    TriggerCondition,
    TriggerEventType,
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
    SegmentedControl,
    SelectInput,
    TextInput,
    ToggleSwitch,
    useContextMenuTrigger,
    useIsMobileViewport,
} from '@/ui/components';
import {
    IconCheck,
    IconCopy,
    IconEdit,
    IconGitBranch,
    IconLayers,
    IconPlay,
    IconPlus,
    IconRefresh,
    IconTrash,
} from '@/ui/components/Icons';
import {
    type ConsoleViewProps,
    type DeepLinkState,
    useAppStore,
    useAppStoreInstance,
} from '@/ui/store';
import { PresetManagerPanel } from './PresetManagerPanel';
import {
    allocateUniqueId,
    copyTextToClipboard,
    useDraftNumber,
    useDraftString,
    useDraftTagList,
    withUpdatedTrigger,
} from './studio-helpers';

const PIPELINE_PHASES: readonly {
    id: PipelinePhase;
    title: string;
    subtitle: string;
}[] = [
    { id: 'before_turn', title: '1. 生成回复前', subtitle: '在写正文前提前推演剧情或准备状态' },
    { id: 'main_turn', title: '2. 生成主回复时', subtitle: '正文写作过程' },
    { id: 'after_turn', title: '3. 生成回复后', subtitle: '回复写完后更新变量、记摘要等' },
    { id: 'maintenance', title: '4. 历史过长整理时', subtitle: '对话变长时自动归档旧消息' },
];

function phaseDisplayTitle(phase: PipelinePhase): string {
    return PIPELINE_PHASES.find((p) => p.id === phase)?.title ?? phase;
}

function barrierShortLabel(barrier: BarrierPolicy): string {
    if (barrier === 'turn') {
        return '等待完成';
    }
    if (barrier === 'self') {
        return '后台排队';
    }
    return '后台并行';
}

type PipelineListViewMode = 'all' | 'events_only' | 'by_event';

interface TriggerEventOptionMeta {
    id: TriggerEventType;
    label: string;
    desc: string;
    tone: 'warning' | 'primary';
}

const TRIGGER_EVENT_GROUPS: readonly {
    id: string;
    title: string;
    events: readonly TriggerEventOptionMeta[];
}[] = [
    {
        id: 'recovery',
        title: '出错或中断时',
        events: [
            {
                id: 'generation_error',
                label: '生成错误',
                desc: '请求报错退出前拦截，可回退工具轮或切换连接重试',
                tone: 'warning',
            },
            {
                id: 'turn_interrupted',
                label: '回复中断',
                desc: '手动停止、输出截断或异常中断时触发',
                tone: 'warning',
            },
            {
                id: 'turn_aborted',
                label: '回复中止',
                desc: '切换版本、重生成或任务取消时触发',
                tone: 'warning',
            },
        ],
    },
    {
        id: 'pipeline',
        title: '回复生成流程中',
        events: [
            {
                id: 'prompt_preprocess',
                label: '发送给 AI 前',
                desc: '向模型发请求前调整本次临时消息与请求参数',
                tone: 'primary',
            },
            {
                id: 'output_postprocess',
                label: '收到 AI 返回后',
                desc: '收到模型返回后改写输出或触发重试与修正',
                tone: 'primary',
            },
            {
                id: 'output_updated',
                label: '正文更新后',
                desc: '写入或更新当前回复正文 (/output.md) 后触发',
                tone: 'primary',
            },
            {
                id: 'turn_started',
                label: '本轮开始',
                desc: '主回复开始生成时触发',
                tone: 'primary',
            },
            {
                id: 'turn_completed',
                label: '本轮完成',
                desc: '主回复正常完成时触发',
                tone: 'primary',
            },
        ],
    },
    {
        id: 'host',
        title: '聊天操作时',
        events: [
            {
                id: 'chat_changed',
                label: '切换聊天',
                desc: '切换角色卡或聊天记录时触发',
                tone: 'primary',
            },
            {
                id: 'message_sent',
                label: '发送消息',
                desc: '用户发送新消息时触发',
                tone: 'primary',
            },
            {
                id: 'message_received',
                label: '收到回复',
                desc: '聊天收到新回复时触发',
                tone: 'primary',
            },
            {
                id: 'message_edited',
                label: '编辑消息',
                desc: '消息内容被编辑保存时触发',
                tone: 'primary',
            },
            {
                id: 'message_deleted',
                label: '删除消息',
                desc: '消息楼层被删除时触发',
                tone: 'primary',
            },
            {
                id: 'message_swiped',
                label: '切换回复版本 (Swipe)',
                desc: '左右切换同一楼层的不同回复版本时触发',
                tone: 'primary',
            },
        ],
    },
];

const TRIGGER_EVENT_META_MAP = new Map<TriggerEventType, TriggerEventOptionMeta>(
    TRIGGER_EVENT_GROUPS.flatMap((group) => group.events.map((ev) => [ev.id, ev] as const)),
);

const ALL_TRIGGER_EVENT_ORDER: readonly TriggerEventOptionMeta[] =
    TRIGGER_EVENT_GROUPS.flatMap((group) => group.events);

function getTriggerEventTone(eventType: TriggerEventType): 'warning' | 'primary' {
    return TRIGGER_EVENT_META_MAP.get(eventType)?.tone ?? 'primary';
}

const TRIGGER_DECORATOR_PREFIXES = [
    '@@trigger',
    '@@script',
    '@@replace',
    '@@variables',
    '@@append_output',
    '@@replace_output',
    '@@evaluate_ejs',
];

const WI_RULE_COMPILER = new DecoratorCompiler();

function isPipelineLoreEntry(item: ClassifiedLoreEntry): boolean {
    return item.decorators.some((d) =>
        TRIGGER_DECORATOR_PREFIXES.some((prefix) => d.name.startsWith(prefix)),
    );
}

/**
 * Compile a scanned World Info entry into an editable `TriggerRule` preview/import model
 * using `DecoratorCompiler` so `targetPath`, multiline fenced schemas, `condition`,
 * `ifConditions`, and `@@*_ejs*` scripts match runtime compilation.
 */
export function inferRuleFromLoreEntry(
    item: ClassifiedLoreEntry,
    preset: Preset,
): TriggerRule {
    const compiled = WI_RULE_COMPILER.compileEntry(item.entry, { preset });
    if (compiled?.trigger) {
        const rule = compiled.trigger;
        const validAgentProfileId =
            rule.kind === 'script' || Object.hasOwn(preset.agents, rule.agentProfileId)
                ? rule.agentProfileId
                : preset.mainAgentId;
        return {
            ...rule,
            agentProfileId: validAgentProfileId,
            enabled: !item.entry.disable,
        };
    }

    const primary =
        item.decorators.find((d) =>
            TRIGGER_DECORATOR_PREFIXES.some((prefix) => d.name.startsWith(prefix)),
        ) ?? item.decorators[0];
    const decName = primary?.name ?? '@@trigger';
    const sourceWorld = item.entry.world?.trim() || undefined;
    return {
        id: buildWorldInfoTriggerRuleId(item.entry.world, item.entry.uid),
        label: item.entry.comment?.trim() || `${decName} (${item.slug})`,
        source: 'worldinfo',
        ...(sourceWorld ? { sourceWorld } : {}),
        ...(typeof item.entry.uid === 'number' && Number.isFinite(item.entry.uid)
            ? { sourceEntryUid: item.entry.uid }
            : {}),
        phase: decName.endsWith('_before') ? 'before_turn' : 'after_turn',
        order: 1,
        barrier: decName.endsWith('_before') ? 'turn' : 'self',
        agentProfileId: preset.mainAgentId,
        kind: decName === '@@script' || decName.includes('_ejs') ? 'script' : 'agent',
        condition: { type: 'always' },
        instructionTemplate: item.cleanContent,
        decorator: decName,
        enabled: !item.entry.disable,
    };
}

function barrierTone(barrier: BarrierPolicy): 'error' | 'warning' | 'primary' {
    if (barrier === 'turn') {
        return 'error';
    }
    if (barrier === 'self') {
        return 'warning';
    }
    return 'primary';
}

function conditionSummary(condition: TriggerCondition): string {
    switch (condition.type) {
        case 'interval':
            return `每 ${condition.interval ?? 1} 轮`;
        case 'regex':
            return `正则 ${condition.pattern || '(空)'}`;
        case 'keyword':
            return `关键词 ${(condition.keys ?? []).join(', ') || '(空)'}`;
        case 'js_predicate':
            return '自定义脚本条件';
        default:
            return '每轮都运行';
    }
}

type PipelineSelection =
    | { kind: 'preset_rule'; ruleId: string }
    | { kind: 'scanned_wi'; vfsPath: string };

type PipelineMasterEntry =
    | { kind: 'preset_rule'; key: string; order: number; rule: TriggerRule }
    | { kind: 'scanned_wi'; key: string; order: number; lore: ClassifiedLoreEntry; rule: TriggerRule };

interface PipelineMasterRuleButtonProps {
    entry: PipelineMasterEntry;
    isSelected: boolean;
    isMobile: boolean;
    onSelect: () => void;
    getContextMenu: () => ContextMenuDescriptor;
}

function PipelineMasterRuleButton({
    entry,
    isSelected,
    isMobile,
    onSelect,
    getContextMenu,
}: PipelineMasterRuleButtonProps) {
    const r = entry.rule;
    const events = r.events ?? [];
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <button
            type="button"
            class={
                isSelected && !isMobile
                    ? 'ag-list-item ag-list-item-active'
                    : 'ag-list-item'
            }
            data-pipeline-rule-id={r.id}
            data-pipeline-rule-events={events.length > 0 ? events.join(',') : undefined}
            style={{
                opacity: r.enabled ? 1 : 0.55,
                minHeight: '48px',
            }}
            onClick={onSelect}
            {...ctxProps}
        >
            <div
                class="ag-row-wrap"
                style={{ justifyContent: 'space-between', width: '100%' }}
            >
                <span class="ag-list-item-title">
                    #{r.order} · {r.label}
                </span>
                <Badge tone={barrierTone(r.barrier)} title={`barrier: ${r.barrier}`}>
                    {barrierShortLabel(r.barrier)}
                </Badge>
            </div>
            {events.length > 0 ? (
                <div class="ag-row-wrap" style={{ gap: '4px', marginTop: '2px' }}>
                    {events.slice(0, 2).map((ev) => (
                        <Badge
                            key={ev}
                            tone={getTriggerEventTone(ev)}
                            className="ag-mono"
                            title={TRIGGER_EVENT_META_MAP.get(ev)?.desc ?? ev}
                        >
                            on:{ev}
                        </Badge>
                    ))}
                    {events.length > 2 ? (
                        <Badge
                            tone="neutral"
                            title={events.map((ev) => `on:${ev}`).join('、')}
                        >
                            +{events.length - 2}
                        </Badge>
                    ) : null}
                </div>
            ) : null}
            <div class="ag-list-item-meta">
                <span>
                    {entry.kind === 'scanned_wi'
                        ? '来自世界书（自动识别）'
                        : r.source === 'worldinfo'
                            ? '来自世界书（已导入）'
                            : '预设自带任务'}
                    {r.groupName ? ` · 合并组 ${r.groupName}` : ''}
                </span>
                <span>{conditionSummary(r.condition)}</span>
            </div>
        </button>
    );
}

/**
 * View ⑤: 4-Phase Trigger Pipeline (`tabId: 'pipeline'`).
 * Merges preset `TriggerRule`s and scanned WI `@@` decorator entries across
 * `before_turn`, `main_turn`, `after_turn`, and `maintenance` swimlanes.
 */
export function PipelineView(props: Partial<ConsoleViewProps> = {}) {
    const ctxStore = useAppStoreInstance();
    const detectedMobile = useIsMobileViewport();
    const store = props.store ?? ctxStore;
    const isMobile = props.isMobile ?? detectedMobile;

    const settings = useAppStore((s) => s.settings);
    const activeTarget = useAppStore((s) => s.activeTarget);
    const deepLink = useAppStore((s) => s.deepLink);
    const activePreset = resolveActivePreset(settings);

    const [loreEntries, setLoreEntries] = useState<ClassifiedLoreEntry[]>([]);
    const [scanningLore, setScanningLore] = useState(false);
    const [selection, setSelection] = useState<PipelineSelection | null>(null);
    const [detailOpen, setDetailOpen] = useState(false);
    const [runningRuleId, setRunningRuleId] = useState<string | null>(null);
    const [listViewMode, setListViewMode] = useState<PipelineListViewMode>('all');
    const [searchQuery, setSearchQuery] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);
    const lastDeepLinkRef = useRef<DeepLinkState | null>(null);

    useEffect(() => {
        if (!deepLink || deepLink === lastDeepLinkRef.current) {
            return;
        }
        if (
            deepLink.triggerId
            && activePreset.triggers.some((t) => t.id === deepLink.triggerId)
        ) {
            lastDeepLinkRef.current = deepLink;
            setSelection({ kind: 'preset_rule', ruleId: deepLink.triggerId });
            if (isMobile) {
                setDetailOpen(true);
            }
        }
    }, [deepLink, activePreset.triggers, isMobile]);

    const hasValidTarget =
        Number.isInteger(activeTarget.messageId)
        && activeTarget.messageId >= 0
        && Number.isInteger(activeTarget.swipeId)
        && activeTarget.swipeId >= 0;
    const targetLabel = hasValidTarget
        ? `#${activeTarget.messageId}#${activeTarget.swipeId}`
        : '无楼层';

    const refreshLoreScan = useCallback(async () => {
        try {
            setScanningLore(true);
            const res = await store.services.listClassifiedLoreEntries(
                activePreset.wiRouterOverrides,
            );
            setLoreEntries(res.entries.filter(isPipelineLoreEntry));
        } catch {
            setLoreEntries([]);
        } finally {
            setScanningLore(false);
        }
    }, [activePreset.wiRouterOverrides, store.services]);

    useEffect(() => {
        void refreshLoreScan();
    }, [refreshLoreScan]);

    const scannedVirtualEntries = useMemo(() => {
        const existingIds = new Set(activePreset.triggers.map((t) => t.id));
        const importedWorldUids = new Set<string>();
        for (const rule of activePreset.triggers) {
            if (rule.source === 'worldinfo' && rule.sourceWorld && rule.sourceEntryUid !== undefined) {
                importedWorldUids.add(`${rule.sourceWorld}::${rule.sourceEntryUid}`);
            }
        }
        return loreEntries
            .map((entry) => ({
                lore: entry,
                inferred: inferRuleFromLoreEntry(entry, activePreset),
            }))
            .filter(({ lore, inferred }) => {
                if (existingIds.has(inferred.id)) {
                    return false;
                }
                if (existingIds.has(`wi:${lore.entry.world}:${lore.entry.uid}`)) {
                    return false;
                }
                if (importedWorldUids.has(`${lore.entry.world}::${lore.entry.uid}`)) {
                    return false;
                }
                return true;
            });
    }, [activePreset, loreEntries]);

    useEffect(() => {
        if (!selection) {
            if (activePreset.triggers.length > 0) {
                setSelection({ kind: 'preset_rule', ruleId: activePreset.triggers[0].id });
            } else if (scannedVirtualEntries.length > 0) {
                setSelection({
                    kind: 'scanned_wi',
                    vfsPath: scannedVirtualEntries[0].lore.vfsPath,
                });
            }
            return;
        }
        if (
            selection.kind === 'preset_rule'
            && !activePreset.triggers.some((t) => t.id === selection.ruleId)
        ) {
            if (activePreset.triggers.length > 0) {
                setSelection({ kind: 'preset_rule', ruleId: activePreset.triggers[0].id });
            } else if (scannedVirtualEntries.length > 0) {
                setSelection({
                    kind: 'scanned_wi',
                    vfsPath: scannedVirtualEntries[0].lore.vfsPath,
                });
            } else {
                setSelection(null);
            }
        }
    }, [activePreset.triggers, scannedVirtualEntries, selection]);

    const activePresetRule: TriggerRule | undefined =
        selection?.kind === 'preset_rule'
            ? activePreset.triggers.find((t) => t.id === selection.ruleId)
            : undefined;

    const activeScannedItem =
        selection?.kind === 'scanned_wi'
            ? scannedVirtualEntries.find((item) => item.lore.vfsPath === selection.vfsPath)
            : undefined;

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

    const mutateActiveRule = (updater: (rule: TriggerRule) => TriggerRule) => {
        if (!activePresetRule) {
            return;
        }
        mutatePreset((preset) => ({
            ...preset,
            triggers: withUpdatedTrigger(preset.triggers, activePresetRule.id, updater),
        }));
    };

    const ruleResetKey = `${activePreset.id}:${activePresetRule?.id ?? ''}`;
    const labelDraft = useDraftString(
        ruleResetKey,
        activePresetRule?.label ?? '',
        (label) => mutateActiveRule((r) => ({ ...r, label })),
        { allowEmpty: false },
    );
    const orderDraft = useDraftNumber(
        ruleResetKey,
        activePresetRule?.order ?? 1,
        (order) => mutateActiveRule((r) => ({ ...r, order })),
        { min: -1_000_000, max: 1_000_000, integer: true },
    );
    const tagDraft = useDraftString(
        ruleResetKey,
        activePresetRule?.tag ?? '',
        (tag) => mutateActiveRule((r) => ({ ...r, tag })),
        { allowEmpty: true },
    );
    const groupDraft = useDraftString(
        ruleResetKey,
        activePresetRule?.groupName ?? '',
        (groupName) => mutateActiveRule((r) => ({ ...r, groupName: groupName.trim() || undefined })),
        { allowEmpty: true },
    );
    const targetPathDraft = useDraftString(
        ruleResetKey,
        activePresetRule?.targetPath ?? '',
        (targetPath) => mutateActiveRule((r) => ({ ...r, targetPath: targetPath.trim() || undefined })),
        { allowEmpty: true },
    );
    const instructionDraft = useDraftString(
        ruleResetKey,
        activePresetRule?.instructionTemplate ?? '',
        (instructionTemplate) => mutateActiveRule((r) => ({ ...r, instructionTemplate })),
        { allowEmpty: true },
    );
    const scriptCodeDraft = useDraftString(
        ruleResetKey,
        activePresetRule?.scriptCode ?? '',
        (scriptCode) => mutateActiveRule((r) => ({ ...r, scriptCode })),
        { allowEmpty: true },
    );
    const intervalDraft = useDraftNumber(
        ruleResetKey,
        activePresetRule?.condition.interval ?? 2,
        (interval) =>
            mutateActiveRule((r) => ({
                ...r,
                condition: { ...r.condition, interval },
            })),
        { min: 1, max: 10000, integer: true },
    );
    const regexPatternDraft = useDraftString(
        ruleResetKey,
        activePresetRule?.condition.pattern ?? '',
        (pattern) =>
            mutateActiveRule((r) => ({
                ...r,
                condition: { ...r.condition, pattern },
            })),
        { allowEmpty: true },
    );
    const keysDraft = useDraftTagList(
        ruleResetKey,
        activePresetRule?.condition.keys ?? [],
        (keys) =>
            mutateActiveRule((r) => ({
                ...r,
                condition: {
                    ...r.condition,
                    keys,
                },
            })),
    );
    const predicateDraft = useDraftString(
        ruleResetKey,
        activePresetRule?.condition.predicateCode ?? '',
        (predicateCode) =>
            mutateActiveRule((r) => ({
                ...r,
                condition: { ...r.condition, predicateCode },
            })),
        { allowEmpty: true },
    );
    const schemaRawDraft = useDraftString(
        ruleResetKey,
        activePresetRule?.schemaSource?.raw ?? '',
        (raw) =>
            mutateActiveRule((r) => ({
                ...r,
                schemaSource: {
                    kind: r.schemaSource?.kind ?? 'json',
                    raw,
                },
            })),
        { allowEmpty: true },
    );

    const agentOptions = useMemo(
        () =>
            Object.values(activePreset.agents).map((ag) => ({
                value: ag.id,
                label: `${ag.name}（${ag.sessionMode === 'persistent' ? '连续记忆' : '单次调用'}）`,
            })),
        [activePreset.agents],
    );

    const handleAddRule = (phase: PipelinePhase = 'after_turn') => {
        const id = allocateUniqueId(
            `trigger_${phase}`,
            activePreset.triggers.map((t) => t.id),
            'trigger',
        );
        const phaseRules = activePreset.triggers.filter((t) => t.phase === phase);
        const nextOrder =
            phaseRules.length > 0
                ? Math.max(...phaseRules.map((t) => t.order)) + 1
                : 1;
        const created: TriggerRule = {
            id,
            label: `新自动任务 (${phaseDisplayTitle(phase)})`,
            source: 'preset',
            phase,
            order: nextOrder,
            barrier: phase === 'before_turn' ? 'turn' : 'self',
            agentProfileId: activePreset.mainAgentId,
            kind: 'agent',
            decorator: '@@trigger',
            condition: { type: 'always' },
            instructionTemplate: '请根据本轮最新对话执行对应后台更新任务。',
            enabled: true,
        };
        mutatePreset((preset) => ({
            ...preset,
            triggers: [...preset.triggers, created],
        }));
        setSelection({ kind: 'preset_rule', ruleId: created.id });
        if (isMobile) {
            setDetailOpen(true);
        }
        store.pushToast(`已添加自动任务：${created.label}`, 'success');
    };

    const handleImportScannedRule = (inferred: TriggerRule) => {
        mutatePreset((preset) => ({
            ...preset,
            triggers: [...preset.triggers, inferred],
        }));
        setSelection({ kind: 'preset_rule', ruleId: inferred.id });
        store.pushToast(`已将世界书条目「${inferred.label}」导入预设以便编辑`, 'success');
    };

    const handleDeleteRule = (rule: TriggerRule) => {
        store.openModal({
            kind: 'confirm',
            title: '删除自动任务确认',
            message: `确定从预设「${activePreset.name}」删除自动任务「${rule.label}」吗？`,
            confirmLabel: '确认删除',
            tone: 'danger',
            onConfirm: () => {
                mutatePreset((preset) => ({
                    ...preset,
                    triggers: preset.triggers.filter((t) => t.id !== rule.id),
                }));
                setSelection(null);
                setDetailOpen(false);
                store.pushToast(`已删除自动任务：${rule.label}`, 'warning');
            },
        });
    };

    const handleRunRule = async (rule: TriggerRule) => {
        if (runningRuleId !== null || rule.phase !== 'after_turn' || !hasValidTarget) {
            return;
        }
        const target = { ...activeTarget };
        const prevRunIds = new Set(store.getSnapshot().traces.map((t) => t.runId));
        setRunningRuleId(rule.id);
        try {
            await store.rerunAfterTurn(target, {
                triggerIds: [rule.id],
                force: true,
                label: rule.label,
                silentToast: true,
            });
            await store.refreshTraces().catch(() => {});
            const newestTrace = store
                .getSnapshot()
                .traces.find(
                    (t) =>
                        !prevRunIds.has(t.runId)
                        && t.target.messageId === target.messageId
                        && t.target.swipeId === target.swipeId
                        && t.phase === 'after_turn',
                );
            const action = {
                label: '查看日志',
                onClick: () =>
                    store.openConsole('logs', {
                        messageId: target.messageId,
                        swipeId: target.swipeId,
                        ...(newestTrace ? { logId: newestTrace.runId } : {}),
                    }),
            };
            if (newestTrace?.status === 'error') {
                store.pushToast(
                    `触发器「${rule.label}」在 ${targetLabel} 执行失败：${newestTrace.error || '请查看日志'}`,
                    'error',
                    5000,
                    action,
                );
            } else if (newestTrace) {
                store.pushToast(
                    `已在 ${targetLabel} 运行触发器「${rule.label}」`,
                    'success',
                    5000,
                    action,
                );
            } else {
                store.pushToast(
                    `已派发 ${targetLabel} 的后置触发：${rule.label}`,
                    'primary',
                    5000,
                    action,
                );
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(`运行触发器失败：${msg}`, 'error');
        } finally {
            setRunningRuleId((prev) => (prev === rule.id ? null : prev));
        }
    };

    const toggleRuleEvent = (eventType: TriggerEventType) => {
        mutateActiveRule((rule) => {
            const current = rule.events ?? [];
            const exists = current.includes(eventType);
            const nextEvents = exists
                ? current.filter((ev) => ev !== eventType)
                : [...current, eventType];
            if (nextEvents.length === 0) {
                const next = { ...rule };
                delete next.events;
                return next;
            }
            return {
                ...rule,
                events: nextEvents,
            };
        });
    };

    const allMasterEntries = useMemo(() => {
        const presetItems = activePreset.triggers.map((rule) => ({
            kind: 'preset_rule' as const,
            key: rule.id,
            order: rule.order,
            rule,
        }));
        const wiItems = scannedVirtualEntries.map(({ lore, inferred }) => ({
            kind: 'scanned_wi' as const,
            key: lore.vfsPath,
            order: inferred.order,
            lore,
            rule: inferred,
        }));
        return [...presetItems, ...wiItems];
    }, [activePreset.triggers, scannedVirtualEntries]);

    const filteredMasterEntries = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        if (!q) {
            return allMasterEntries;
        }
        return allMasterEntries.filter(({ rule }) =>
            rule.label.toLowerCase().includes(q)
            || rule.id.toLowerCase().includes(q)
            || (rule.tag?.toLowerCase().includes(q) ?? false)
            || (rule.groupName?.toLowerCase().includes(q) ?? false)
            || (rule.decorator?.toLowerCase().includes(q) ?? false)
            || (rule.targetPath?.toLowerCase().includes(q) ?? false)
            || (rule.scriptCode?.toLowerCase().includes(q) ?? false)
            || rule.instructionTemplate.toLowerCase().includes(q)
            || (rule.sourceWorld?.toLowerCase().includes(q) ?? false),
        );
    }, [allMasterEntries, searchQuery]);

    const eventSubscribedEntries = useMemo(
        () => filteredMasterEntries.filter((entry) => (entry.rule.events?.length ?? 0) > 0),
        [filteredMasterEntries],
    );

    const handleToggleSearch = () => {
        if (searchOpen || searchQuery.length > 0) {
            setSearchQuery('');
            setSearchOpen(false);
        } else {
            setSearchOpen(true);
        }
    };

    const renderMasterRuleButton = (
        entry: PipelineMasterEntry,
        keyPrefix = '',
    ) => {
        const isSelected =
            (entry.kind === 'preset_rule'
                && selection?.kind === 'preset_rule'
                && selection.ruleId === entry.rule.id)
            || (entry.kind === 'scanned_wi'
                && selection?.kind === 'scanned_wi'
                && selection.vfsPath === entry.key);
        const r = entry.rule;
        const selectEntry = () => {
            if (entry.kind === 'preset_rule') {
                setSelection({ kind: 'preset_rule', ruleId: r.id });
            } else {
                setSelection({ kind: 'scanned_wi', vfsPath: entry.key });
            }
            if (isMobile) {
                setDetailOpen(true);
            }
        };

        const getContextMenu = (): ContextMenuDescriptor => {
            if (entry.kind === 'scanned_wi') {
                return {
                    ariaLabel: `世界书任务 ${r.label} 操作菜单`,
                    headerLabel: r.label,
                    items: [
                        {
                            id: 'view-details',
                            label: '查看识别详情',
                            icon: <IconEdit size={15} />,
                            onSelect: selectEntry,
                        },
                        {
                            id: 'import-preset',
                            label: '导入到预设中编辑',
                            icon: <IconPlus size={15} />,
                            onSelect: () => handleImportScannedRule(r),
                        },
                        {
                            id: 'copy-wi-path',
                            label: '复制世界书路径',
                            separatorBefore: true,
                            icon: <IconCopy size={15} />,
                            onSelect: () => {
                                void copyTextToClipboard(entry.key).then((ok) => {
                                    store.pushToast(
                                        ok ? '已复制世界书虚拟路径' : '复制失败，请手动复制',
                                        ok ? 'success' : 'warning',
                                    );
                                });
                            },
                        },
                        {
                            id: 'open-wi-router',
                            label: '打开世界书分类页',
                            icon: <IconLayers size={15} />,
                            onSelect: () => store.openConsole('wi'),
                        },
                    ],
                };
            }

            const copyText =
                r.kind === 'script'
                    ? (r.scriptCode ?? '')
                    : (r.instructionTemplate ?? '');

            return {
                ariaLabel: `自动任务 ${r.label} 操作菜单`,
                headerLabel: r.label,
                items: [
                    {
                        id: 'edit',
                        label: '编辑任务',
                        icon: <IconEdit size={15} />,
                        onSelect: selectEntry,
                    },
                    ...(r.phase === 'after_turn'
                        ? [
                              {
                                  id: 'run-now',
                                  label: `立即对 ${targetLabel} 运行`,
                                  icon: <IconPlay size={15} />,
                                  disabled: !hasValidTarget || runningRuleId !== null,
                                  onSelect: () => {
                                      void handleRunRule(r);
                                  },
                              },
                          ]
                        : []),
                    {
                        id: 'toggle-enabled',
                        label: r.enabled ? '停用任务' : '启用任务',
                        checked: r.enabled,
                        onSelect: () => {
                            mutatePreset((preset) => ({
                                ...preset,
                                triggers: withUpdatedTrigger(preset.triggers, r.id, (t) => ({
                                    ...t,
                                    enabled: !t.enabled,
                                })),
                            }));
                            store.pushToast(
                                `${r.enabled ? '已停用' : '已启用'}自动任务：${r.label}`,
                                'primary',
                            );
                        },
                    },
                    {
                        id: 'duplicate',
                        label: '复制任务',
                        icon: <IconCopy size={15} />,
                        onSelect: () => {
                            const nextId = allocateUniqueId(
                                `${r.id}_copy`,
                                activePreset.triggers.map((t) => t.id),
                                'trigger_copy',
                            );
                            const clone: TriggerRule = {
                                ...r,
                                id: nextId,
                                label: `${r.label} (副本)`,
                                source: 'preset',
                                ...(r.events ? { events: [...r.events] } : {}),
                            };
                            mutatePreset((preset) => ({
                                ...preset,
                                triggers: [...preset.triggers, clone],
                            }));
                            setSelection({ kind: 'preset_rule', ruleId: clone.id });
                            store.pushToast(`已复制自动任务：${clone.label}`, 'success');
                        },
                    },
                    ...PIPELINE_PHASES.map((phaseMeta, phaseIdx) => ({
                        id: `move-phase-${phaseMeta.id}`,
                        label: phaseMeta.title,
                        sectionLabel: phaseIdx === 0 ? '移动到阶段' : undefined,
                        separatorBefore: phaseIdx === 0,
                        icon: <IconGitBranch size={15} />,
                        checked: r.phase === phaseMeta.id,
                        onSelect: () => {
                            mutatePreset((preset) => ({
                                ...preset,
                                triggers: withUpdatedTrigger(preset.triggers, r.id, (t) => ({
                                    ...t,
                                    phase: phaseMeta.id,
                                })),
                            }));
                            store.pushToast(
                                `已将「${r.label}」移动至 ${phaseMeta.title}`,
                                'primary',
                            );
                        },
                    })),
                    {
                        id: 'copy-script-or-instruction',
                        label: r.kind === 'script' ? '复制脚本代码' : '复制任务指令',
                        separatorBefore: true,
                        icon: <IconCopy size={15} />,
                        disabled: !copyText,
                        onSelect: () => {
                            void copyTextToClipboard(copyText).then((ok) => {
                                store.pushToast(
                                    ok ? '已复制任务内容' : '复制失败，请手动复制',
                                    ok ? 'success' : 'warning',
                                );
                            });
                        },
                    },
                    {
                        id: 'delete',
                        label: '删除自动任务',
                        separatorBefore: true,
                        danger: true,
                        icon: <IconTrash size={15} />,
                        onSelect: () => handleDeleteRule(r),
                    },
                ],
            };
        };

        return (
            <PipelineMasterRuleButton
                key={`${keyPrefix}${entry.key}`}
                entry={entry}
                isSelected={isSelected}
                isMobile={isMobile}
                onSelect={selectEntry}
                getContextMenu={getContextMenu}
            />
        );
    };

    const masterPane = (
        <div class="ag-stack-v" style={{ padding: '10px' }}>
            <div class="ag-row-wrap" style={{ justifyContent: 'space-between' }}>
                <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--muted-foreground)' }}>
                    按执行时机分类
                </span>
                <div class="ag-row-wrap">
                    <SearchToggleButton
                        expanded={searchOpen || searchQuery.length > 0}
                        hasQuery={searchQuery.length > 0}
                        ariaLabel="搜索自动任务"
                        onToggle={handleToggleSearch}
                    />
                    <Button
                        size="sm"
                        variant="secondary"
                        loading={scanningLore}
                        icon={<IconRefresh size={14} />}
                        onClick={() => void refreshLoreScan()}
                    >
                        刷新世界书任务
                    </Button>
                    <Button
                        size="sm"
                        variant="primary"
                        icon={<IconPlus size={14} />}
                        onClick={() => handleAddRule('after_turn')}
                    >
                        新增任务
                    </Button>
                </div>
            </div>

            <CollapsibleSearchBar
                value={searchQuery}
                onChange={setSearchQuery}
                expanded={searchOpen}
                onExpandedChange={setSearchOpen}
                hideToggle
                ariaLabel="搜索自动任务"
                placeholder="按名称、ID、标签、合并组、装饰器、路径或脚本搜索..."
            />

            <div class="ag-row-wrap" style={{ justifyContent: 'space-between', gap: '6px' }}>
                <SegmentedControl<PipelineListViewMode>
                    ariaLabel="自动任务筛选视图"
                    value={listViewMode}
                    options={[
                        { value: 'all', label: '按执行时机' },
                        { value: 'events_only', label: `仅特定动作触发 (${eventSubscribedEntries.length})` },
                        { value: 'by_event', label: '按触发动作分类' },
                    ]}
                    onChange={setListViewMode}
                />
            </div>

            {searchQuery.trim() && filteredMasterEntries.length === 0 ? (
                <EmptyState
                    icon={<IconGitBranch size={18} />}
                    title="没有匹配的自动任务"
                    description="请尝试更换或清空搜索关键词。"
                />
            ) : listViewMode === 'by_event' ? (
                eventSubscribedEntries.length === 0 ? (
                    <EmptyState
                        icon={<IconGitBranch size={18} />}
                        title="暂无特定动作触发的任务"
                        description="在任意任务详情的「特定动作触发」中勾选动作（如生成错误），即可按触发动作分组查看。"
                    />
                ) : (
                    ALL_TRIGGER_EVENT_ORDER.map((eventMeta) => {
                        const grouped = eventSubscribedEntries
                            .filter((entry) => entry.rule.events?.includes(eventMeta.id))
                            .sort(
                                (a, b) =>
                                    a.order - b.order || a.rule.label.localeCompare(b.rule.label),
                            );
                        if (grouped.length === 0) {
                            return null;
                        }
                        return (
                            <div
                                key={eventMeta.id}
                                data-pipeline-event-group={eventMeta.id}
                                style={{
                                    border: '1px solid var(--border)',
                                    borderRadius: '10px',
                                    background: 'var(--card)',
                                    padding: '8px',
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: '6px',
                                    minWidth: 0,
                                }}
                            >
                                <div
                                    class="ag-row-wrap"
                                    style={{ justifyContent: 'space-between', alignItems: 'center' }}
                                >
                                    <div class="ag-row-wrap" style={{ gap: '6px' }}>
                                        <Badge tone={eventMeta.tone} className="ag-mono">
                                            on:{eventMeta.id}
                                        </Badge>
                                        <span style={{ fontSize: '12px', fontWeight: 700 }}>
                                            {eventMeta.label}
                                        </span>
                                    </div>
                                    <Badge tone="neutral">{grouped.length} 条</Badge>
                                </div>
                                <div class="ag-stack-v" style={{ gap: '6px' }}>
                                    {grouped.map((entry) =>
                                        renderMasterRuleButton(entry, `ev_${eventMeta.id}_`),
                                    )}
                                </div>
                            </div>
                        );
                    })
                )
            ) : listViewMode === 'events_only' && eventSubscribedEntries.length === 0 ? (
                <EmptyState
                    icon={<IconGitBranch size={18} />}
                    title="当前没有配置特定动作触发的任务"
                    description="切换到「按执行时机」选择任务，并在右侧「特定动作触发」中勾选动作。"
                />
            ) : (
                PIPELINE_PHASES.map((phaseMeta) => {
                    const sourceList =
                        listViewMode === 'events_only' ? eventSubscribedEntries : filteredMasterEntries;
                    const combined = sourceList
                        .filter((entry) => entry.rule.phase === phaseMeta.id)
                        .sort(
                            (a, b) => a.order - b.order || a.rule.label.localeCompare(b.rule.label),
                        );

                    return (
                        <div
                            key={phaseMeta.id}
                            style={{
                                border: '1px solid var(--border)',
                                borderRadius: '10px',
                                background: 'var(--card)',
                                padding: '8px',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '6px',
                                minWidth: 0,
                            }}
                        >
                            <div class="ag-row-wrap" style={{ justifyContent: 'space-between' }}>
                                <div>
                                    <div style={{ fontSize: '12px', fontWeight: 700 }}>
                                        {phaseMeta.title}
                                    </div>
                                    <div class="ag-field-hint">{phaseMeta.subtitle}</div>
                                </div>
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    ariaLabel={`在 ${phaseMeta.title} 新增任务`}
                                    icon={<IconPlus size={13} />}
                                    onClick={() => handleAddRule(phaseMeta.id)}
                                />
                            </div>

                            {combined.length === 0 ? (
                                <div class="ag-field-hint" style={{ padding: '4px 2px' }}>
                                    {listViewMode === 'events_only'
                                        ? '该时机暂无特定动作任务'
                                        : '该时机暂无任务'}
                                </div>
                            ) : (
                                <div class="ag-stack-v" style={{ gap: '6px' }}>
                                    {combined.map((entry) => renderMasterRuleButton(entry))}
                                </div>
                            )}
                        </div>
                    );
                })
            )}
        </div>
    );

    const detailPane = activePresetRule ? (
        <div class="ag-view-scroll ag-thin-scroll">
            <div class="ag-stack-v">
                <Card
                    title={
                        <span class="ag-row-wrap">
                            <span>{activePresetRule.label}</span>
                            <Badge
                                tone={barrierTone(activePresetRule.barrier)}
                                title={`barrier: ${activePresetRule.barrier}`}
                            >
                                {barrierShortLabel(activePresetRule.barrier)}
                            </Badge>
                            {activePresetRule.decorator ? (
                                <Badge tone="primary" className="ag-mono">
                                    {activePresetRule.decorator}
                                </Badge>
                            ) : null}
                        </span>
                    }
                    subtitle={`ID: ${activePresetRule.id} · 来源：${
                        activePresetRule.source === 'worldinfo' ? '来自世界书（已导入）' : '预设自带任务'
                    }`}
                    actions={
                        <div class="ag-row-wrap">
                            <ToggleSwitch
                                checked={activePresetRule.enabled}
                                onChange={(enabled) =>
                                    mutateActiveRule((r) => ({ ...r, enabled }))
                                }
                                label={activePresetRule.enabled ? '已启用' : '已停用'}
                            />
                            <Button
                                size="sm"
                                variant="primary"
                                className="ag-pipeline-run-btn"
                                icon={<IconPlay size={14} />}
                                loading={runningRuleId === activePresetRule.id}
                                disabled={
                                    runningRuleId !== null
                                    || activePresetRule.phase !== 'after_turn'
                                    || !hasValidTarget
                                }
                                title={
                                    activePresetRule.phase !== 'after_turn'
                                        ? '仅支持手动运行「生成回复后」的任务'
                                        : !hasValidTarget
                                            ? '当前会话暂无可作用的楼层'
                                            : `在当前楼层 ${targetLabel} 手动强制运行一次此任务（忽略条件与停用状态）`
                                }
                                onClick={() => void handleRunRule(activePresetRule)}
                            >
                                {runningRuleId === activePresetRule.id
                                    ? '运行中...'
                                    : `立即运行 (${targetLabel})`}
                            </Button>
                            <Button
                                size="sm"
                                variant="danger"
                                icon={<IconTrash size={14} />}
                                ariaLabel={`删除任务 ${activePresetRule.label}`}
                                title="删除此自动任务"
                                onClick={() => handleDeleteRule(activePresetRule)}
                            />
                        </div>
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-grid-2">
                            <FormField label="任务名称" required>
                                <TextInput
                                    value={labelDraft.value}
                                    onInput={labelDraft.onInput}
                                    onChange={labelDraft.onChange}
                                />
                            </FormField>

                            <FormField label="执行时机">
                                <SelectInput<PipelinePhase>
                                    value={activePresetRule.phase}
                                    options={PIPELINE_PHASES.map((p) => ({
                                        value: p.id,
                                        label: `${p.title}（${p.subtitle}）`,
                                    }))}
                                    onChange={(phase) =>
                                        mutateActiveRule((r) => ({ ...r, phase }))
                                    }
                                />
                            </FormField>

                            <FormField
                                label="执行顺序"
                                hint="order · 数字越小越先执行；同时机、同顺序且同分组会合并运行"
                            >
                                <TextInput
                                    type="number"
                                    step={1}
                                    value={orderDraft.value}
                                    onInput={orderDraft.onInput}
                                    onChange={orderDraft.onChange}
                                />
                            </FormField>

                            <FormField
                                label="运行方式"
                                hint="barrier · 控制是否等待跑完再继续聊天，以及重复触发时的排队方式"
                            >
                                <SelectInput<BarrierPolicy>
                                    value={activePresetRule.barrier}
                                    options={[
                                        { value: 'turn', label: '等待跑完再继续（防止数据冲突）' },
                                        { value: 'self', label: '后台排队运行（不卡聊天，按顺序跑）' },
                                        { value: 'none', label: '后台同时运行（不卡聊天，各自独立跑）' },
                                    ]}
                                    onChange={(barrier) =>
                                        mutateActiveRule((r) => ({ ...r, barrier }))
                                    }
                                />
                            </FormField>

                            <FormField label="执行类型">
                                <SelectInput<'agent' | 'script'>
                                    value={activePresetRule.kind}
                                    options={[
                                        { value: 'agent', label: '调用智能体（AI 分析并调用工具）' },
                                        { value: 'script', label: '运行脚本（零消耗，直接执行 JS）' },
                                    ]}
                                    onChange={(kind) =>
                                        mutateActiveRule((r) => ({ ...r, kind }))
                                    }
                                />
                            </FormField>

                            <FormField label="负责执行的智能体">
                                <SelectInput
                                    value={activePresetRule.agentProfileId}
                                    options={agentOptions}
                                    onChange={(agentProfileId) =>
                                        mutateActiveRule((r) => ({ ...r, agentProfileId }))
                                    }
                                />
                            </FormField>

                            <FormField
                                label="任务标签（可选）"
                                hint="tag · 对应世界书 @@ 装饰器后的匹配标识"
                            >
                                <TextInput
                                    value={tagDraft.value}
                                    placeholder="例如：好感结算"
                                    onInput={tagDraft.onInput}
                                    onChange={tagDraft.onChange}
                                />
                            </FormField>

                            <FormField
                                label="合并分组名（可选）"
                                hint="groupName / @@group · 留空则独立运行；同组同顺序才会合并"
                            >
                                <TextInput
                                    value={groupDraft.value}
                                    placeholder="留空则默认不合并"
                                    onInput={groupDraft.onInput}
                                    onChange={groupDraft.onChange}
                                />
                            </FormField>
                        </div>

                        <FormField
                            label="限定写入文件路径（可选）"
                            hint="targetPath · 仅允许该任务修改指定文件（例如 /state/variables.json 或 /memory/outline.md）"
                        >
                            <TextInput
                                className="ag-mono"
                                value={targetPathDraft.value}
                                placeholder="/state/variables.json"
                                onInput={targetPathDraft.onInput}
                                onChange={targetPathDraft.onChange}
                            />
                        </FormField>
                    </div>
                </Card>

                {/* Event Subscriptions */}
                <Card
                    title="特定动作触发（可选）"
                    subtitle="勾选后会在对应动作发生时自动运行；都不勾选则按上方的「执行时机」常规运行。"
                    actions={
                        activePresetRule.events && activePresetRule.events.length > 0 ? (
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                    mutateActiveRule((rule) => {
                                        const next = { ...rule };
                                        delete next.events;
                                        return next;
                                    })
                                }
                            >
                                清空动作
                            </Button>
                        ) : undefined
                    }
                >
                    <div class="ag-stack-v" style={{ gap: '10px' }}>
                        <div class="ag-row-wrap" style={{ gap: '6px' }}>
                            {activePresetRule.events && activePresetRule.events.length > 0 ? (
                                activePresetRule.events.map((ev) => (
                                    <Badge
                                        key={ev}
                                        tone={getTriggerEventTone(ev)}
                                        className="ag-mono"
                                    >
                                        on:{ev}
                                    </Badge>
                                ))
                            ) : (
                                <span class="ag-field-hint">
                                    未勾选特定动作（按上方执行时机常规运行）
                                </span>
                            )}
                        </div>

                        {TRIGGER_EVENT_GROUPS.map((group) => (
                            <div key={group.id} class="ag-trigger-group">
                                <div class="ag-trigger-group-title">{group.title}</div>
                                <div class="ag-trigger-options">
                                    {group.events.map((ev) => {
                                        const checked = Boolean(
                                            activePresetRule.events?.includes(ev.id),
                                        );
                                        return (
                                            <button
                                                key={ev.id}
                                                type="button"
                                                aria-pressed={checked}
                                                data-pipeline-event-toggle={ev.id}
                                                title={`on:${ev.id} · ${ev.desc}`}
                                                class={
                                                    checked
                                                        ? 'ag-trigger-option ag-trigger-option-active'
                                                        : 'ag-trigger-option'
                                                }
                                                style={{ minHeight: '44px', minWidth: '40px' }}
                                                onClick={() => toggleRuleEvent(ev.id)}
                                            >
                                                <div class="ag-trigger-option-head">
                                                    <span class="ag-trigger-option-label">
                                                        {ev.label}
                                                    </span>
                                                    {checked ? (
                                                        <span class="ag-trigger-option-check">
                                                            <IconCheck size={13} />
                                                        </span>
                                                    ) : null}
                                                </div>
                                                <div class="ag-trigger-option-desc ag-mono">
                                                    on:{ev.id}
                                                </div>
                                                <div class="ag-trigger-option-desc">
                                                    {ev.desc}
                                                </div>
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>
                        ))}
                    </div>
                </Card>

                {/* Trigger Condition */}
                <Card title="运行条件">
                    <div class="ag-stack-v">
                        <FormField label="条件类型">
                            <SelectInput<TriggerCondition['type']>
                                value={activePresetRule.condition.type}
                                options={[
                                    { value: 'always', label: '每轮都运行' },
                                    { value: 'interval', label: '每隔 N 轮运行一次' },
                                    { value: 'regex', label: '内容匹配正则时运行' },
                                    { value: 'keyword', label: '出现关键词时运行' },
                                    { value: 'js_predicate', label: '满足自定义脚本条件时运行' },
                                ]}
                                onChange={(type) =>
                                    mutateActiveRule((r) => ({
                                        ...r,
                                        condition: {
                                            ...r.condition,
                                            type,
                                            ...(type === 'interval' && !r.condition.interval
                                                ? { interval: 2 }
                                                : {}),
                                        },
                                    }))
                                }
                            />
                        </FormField>

                        {activePresetRule.condition.type === 'interval' ? (
                            <FormField label="间隔轮数" hint="interval · 每隔几轮运行一次">
                                <TextInput
                                    type="number"
                                    min={1}
                                    max={10000}
                                    step={1}
                                    value={intervalDraft.value}
                                    onInput={intervalDraft.onInput}
                                    onChange={intervalDraft.onChange}
                                />
                            </FormField>
                        ) : null}

                        {activePresetRule.condition.type === 'regex' ? (
                            <FormField label="匹配正则表达式" hint="pattern · 匹配本轮输入或回复内容">
                                <TextInput
                                    className="ag-mono"
                                    value={regexPatternDraft.value}
                                    placeholder="/(战斗|突破|重要人物)/"
                                    onInput={regexPatternDraft.onInput}
                                    onChange={regexPatternDraft.onChange}
                                />
                            </FormField>
                        ) : null}

                        {activePresetRule.condition.type === 'keyword' ? (
                            <FormField label="触发关键词列表（逗号分隔）">
                                <TextInput
                                    value={keysDraft.value}
                                    placeholder="银莲花, 玉佩, 密道"
                                    onInput={keysDraft.onInput}
                                    onChange={keysDraft.onChange}
                                />
                            </FormField>
                        ) : null}

                        {activePresetRule.condition.type === 'js_predicate' ? (
                            <CodeEditor
                                label="自定义条件脚本（返回 true 时运行）"
                                languageHint="javascript"
                                rows={4}
                                minHeight="100px"
                                value={predicateDraft.value}
                                placeholder="return ctx.vars.get('战斗中') === true;"
                                onChange={predicateDraft.onInput}
                            />
                        ) : null}
                    </div>
                </Card>

                {/* Instruction / Script / Schema */}
                <Card
                    title={
                        activePresetRule.kind === 'script'
                            ? '脚本代码与任务说明'
                            : '任务指令与数据格式校验'
                    }
                >
                    <div class="ag-stack-v">
                        <CodeEditor
                            label="任务指令内容"
                            languageHint="markdown"
                            rows={5}
                            minHeight="130px"
                            value={instructionDraft.value}
                            onChange={instructionDraft.onInput}
                        />

                        {activePresetRule.kind === 'script' ? (
                            <CodeEditor
                                label="自动化脚本代码"
                                languageHint="javascript"
                                rows={6}
                                minHeight="150px"
                                value={scriptCodeDraft.value}
                                placeholder="await ctx.vars.patch({ round: (await ctx.vars.get('round') ?? 0) + 1 });"
                                onChange={scriptCodeDraft.onInput}
                            />
                        ) : null}

                        <FormField label="变量格式校验（可选）" hint="schemaSource · 限制变量修改必须符合指定结构">
                            <SelectInput<'none' | 'json' | 'zod'>
                                value={activePresetRule.schemaSource?.kind ?? 'none'}
                                options={[
                                    { value: 'none', label: '不单独校验（使用全局规则或不校验）' },
                                    { value: 'json', label: 'JSON Schema (@@json_schema)' },
                                    { value: 'zod', label: 'Zod Schema (@@zod_schema)' },
                                ]}
                                onChange={(kind) => {
                                    if (kind === 'none') {
                                        mutateActiveRule((r) => {
                                            const next = { ...r };
                                            delete next.schemaSource;
                                            return next;
                                        });
                                    } else {
                                        mutateActiveRule((r) => ({
                                            ...r,
                                            schemaSource: {
                                                kind,
                                                raw: r.schemaSource?.raw ?? '',
                                            },
                                        }));
                                    }
                                }}
                            />
                        </FormField>

                        {activePresetRule.schemaSource ? (
                            <CodeEditor
                                label={
                                    activePresetRule.schemaSource.kind === 'zod'
                                        ? 'Zod Schema 表达式'
                                        : 'JSON Schema 对象'
                                }
                                languageHint={
                                    activePresetRule.schemaSource.kind === 'zod'
                                        ? 'javascript'
                                        : 'json'
                                }
                                rows={5}
                                minHeight="120px"
                                value={schemaRawDraft.value}
                                placeholder={
                                    activePresetRule.schemaSource.kind === 'zod'
                                        ? 'z.object({ hp: z.number().min(0).max(100) })'
                                        : '{"type":"object","properties":{"hp":{"type":"number"}}}'
                                }
                                onChange={schemaRawDraft.onInput}
                            />
                        ) : null}
                    </div>
                </Card>
            </div>
        </div>
    ) : activeScannedItem ? (
        <div class="ag-view-scroll ag-thin-scroll">
            <div class="ag-stack-v">
                <Card
                    title={activeScannedItem.inferred.label}
                    subtitle={`来自世界书：${activeScannedItem.lore.vfsPath} (UID #${activeScannedItem.lore.entry.uid})`}
                    actions={
                        <div class="ag-row-wrap">
                            <Button
                                size="sm"
                                variant="secondary"
                                className="ag-pipeline-run-btn"
                                icon={<IconPlay size={14} />}
                                loading={runningRuleId === activeScannedItem.inferred.id}
                                disabled={
                                    runningRuleId !== null
                                    || activeScannedItem.inferred.phase !== 'after_turn'
                                    || !hasValidTarget
                                }
                                title={
                                    activeScannedItem.inferred.phase !== 'after_turn'
                                        ? '仅支持手动运行「生成回复后」的任务'
                                        : !hasValidTarget
                                            ? '当前会话暂无可作用的楼层'
                                            : `无需导入预设，直接在当前楼层 ${targetLabel} 强制运行一次此世界书任务`
                                }
                                onClick={() => void handleRunRule(activeScannedItem.inferred)}
                            >
                                {runningRuleId === activeScannedItem.inferred.id
                                    ? '运行中...'
                                    : `立即运行 (${targetLabel})`}
                            </Button>
                            <Button
                                size="sm"
                                variant="primary"
                                icon={<IconPlus size={14} />}
                                onClick={() => handleImportScannedRule(activeScannedItem.inferred)}
                            >
                                导入到预设以便编辑
                            </Button>
                        </div>
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-banner ag-banner-primary">
                            此任务由当前世界书的 <span class="ag-mono">@@</span> 标记自动识别。点击右上角「导入到预设以便编辑」后，可在当前预设中调整其执行时机、运行方式、条件与智能体。
                        </div>

                        <div class="ag-row-wrap">
                            <Badge tone="primary">
                                时机：{phaseDisplayTitle(activeScannedItem.inferred.phase)}
                            </Badge>
                            <Badge
                                tone={barrierTone(activeScannedItem.inferred.barrier)}
                                title={`barrier: ${activeScannedItem.inferred.barrier}`}
                            >
                                {barrierShortLabel(activeScannedItem.inferred.barrier)}
                            </Badge>
                            <Badge tone="neutral">
                                顺序 #{activeScannedItem.inferred.order}
                            </Badge>
                            {activeScannedItem.inferred.targetPath ? (
                                <Badge tone="neutral" className="ag-mono">
                                    目标: {activeScannedItem.inferred.targetPath}
                                </Badge>
                            ) : null}
                            {activeScannedItem.inferred.schemaSource ? (
                                <Badge tone="neutral" className="ag-mono">
                                    校验: {activeScannedItem.inferred.schemaSource.kind}
                                </Badge>
                            ) : null}
                            {activeScannedItem.inferred.events?.map((ev) => (
                                <Badge
                                    key={ev}
                                    tone={getTriggerEventTone(ev)}
                                    className="ag-mono"
                                >
                                    on:{ev}
                                </Badge>
                            ))}
                            {activeScannedItem.lore.decorators.map((dec, idx) => (
                                <Badge key={`${dec.name}_${idx}`} tone="warning" className="ag-mono">
                                    {dec.name}
                                    {dec.rawArgs ? ` ${dec.rawArgs}` : ''}
                                </Badge>
                            ))}
                        </div>

                        <CodeEditor
                            label="世界书条目正文（去除 @@ 标记头）"
                            languageHint="markdown"
                            readOnly
                            rows={8}
                            minHeight="180px"
                            showToolbar={false}
                            value={activeScannedItem.lore.cleanContent}
                            onChange={() => {}}
                        />
                    </div>
                </Card>
            </div>
        </div>
    ) : (
        <EmptyState
            icon={<IconGitBranch size={22} />}
            title="暂无选中的自动任务"
            description="在左侧选择已有任务，或点击「新增任务」创建自动运行规则。"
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
                onPresetChanged={() => {
                    setSelection(null);
                    setDetailOpen(false);
                }}
            />
            <div style={{ flex: '1 1 auto', minHeight: 0, minWidth: 0 }}>
                <MasterDetailLayout
                    master={masterPane}
                    detail={detailPane}
                    detailOpen={detailOpen}
                    onDetailOpenChange={setDetailOpen}
                    detailTitle={
                        activePresetRule?.label
                        ?? activeScannedItem?.inferred.label
                        ?? '自动任务详情'
                    }
                    isMobile={isMobile}
                    emptyDetailTitle="请选择左侧自动任务"
                />
            </div>
        </div>
    );
}
