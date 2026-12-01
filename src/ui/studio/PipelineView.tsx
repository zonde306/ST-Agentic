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
import { t, useI18n } from '@/ui/i18n';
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

function getPipelinePhases(): readonly {
    id: PipelinePhase;
    title: string;
    subtitle: string;
}[] {
    return [
        { id: 'before_turn', title: t('1. 生成回复前'), subtitle: t('在写正文前提前推演剧情或准备状态') },
        { id: 'main_turn', title: t('2. 生成主回复时'), subtitle: t('正文写作过程') },
        { id: 'after_turn', title: t('3. 生成回复后'), subtitle: t('回复写完后更新变量、记摘要等') },
        { id: 'maintenance', title: t('4. 历史过长整理时'), subtitle: t('对话变长时自动归档旧消息') },
    ];
}

function phaseDisplayTitle(phase: PipelinePhase): string {
    return getPipelinePhases().find((p) => p.id === phase)?.title ?? phase;
}

function barrierShortLabel(barrier: BarrierPolicy): string {
    if (barrier === 'turn') {
        return t('等待完成');
    }
    if (barrier === 'self') {
        return t('后台排队');
    }
    return t('后台并行');
}

export function resolveEffectiveTriggerBarrier(
    rule: Pick<TriggerRule, 'id' | 'barrier'>,
    preset: Pick<Preset, 'triggerBarrierOverrides'>,
): BarrierPolicy {
    const override = preset.triggerBarrierOverrides?.[rule.id];
    if (override === 'turn' || override === 'self' || override === 'none') {
        return override;
    }
    return rule.barrier;
}

export function isNonBlockingBarrier(barrier: BarrierPolicy): boolean {
    return barrier === 'self' || barrier === 'none';
}

function blockingStatusLabel(barrier: BarrierPolicy): string {
    return isNonBlockingBarrier(barrier) ? t('不阻塞') : t('阻塞主生成');
}

function blockingStatusTone(barrier: BarrierPolicy): 'success' | 'warning' {
    return isNonBlockingBarrier(barrier) ? 'success' : 'warning';
}

type PipelineListViewMode = 'all' | 'events_only' | 'by_event';

interface TriggerEventOptionMeta {
    id: TriggerEventType;
    label: string;
    desc: string;
    tone: 'warning' | 'primary';
}

function getTriggerEventGroups(): readonly {
    id: string;
    title: string;
    events: readonly TriggerEventOptionMeta[];
}[] {
    return [
        {
            id: 'recovery',
            title: t('出错或中断时'),
            events: [
                {
                    id: 'generation_error',
                    label: t('生成错误'),
                    desc: t('请求报错退出前拦截，可回退工具轮或切换连接重试'),
                    tone: 'warning',
                },
                {
                    id: 'turn_interrupted',
                    label: t('回复中断'),
                    desc: t('手动停止、输出截断或异常中断时触发'),
                    tone: 'warning',
                },
                {
                    id: 'turn_aborted',
                    label: t('回复中止'),
                    desc: t('切换版本、重生成或任务取消时触发'),
                    tone: 'warning',
                },
            ],
        },
        {
            id: 'pipeline',
            title: t('回复生成流程中'),
            events: [
                {
                    id: 'prompt_preprocess',
                    label: t('发送给 AI 前'),
                    desc: t('向模型发请求前调整本次临时消息与请求参数'),
                    tone: 'primary',
                },
                {
                    id: 'output_postprocess',
                    label: t('收到 AI 返回后'),
                    desc: t('收到模型返回后改写输出或触发重试与修正'),
                    tone: 'primary',
                },
                {
                    id: 'output_updated',
                    label: t('正文更新后'),
                    desc: t('写入或更新当前回复正文 (/output.md) 后触发'),
                    tone: 'primary',
                },
                {
                    id: 'turn_started',
                    label: t('本轮开始'),
                    desc: t('主回复开始生成时触发'),
                    tone: 'primary',
                },
                {
                    id: 'turn_completed',
                    label: t('本轮完成'),
                    desc: t('主回复正常完成时触发'),
                    tone: 'primary',
                },
            ],
        },
        {
            id: 'host',
            title: t('聊天操作时'),
            events: [
                {
                    id: 'chat_changed',
                    label: t('切换聊天'),
                    desc: t('切换角色卡或聊天记录时触发'),
                    tone: 'primary',
                },
                {
                    id: 'message_sent',
                    label: t('发送消息'),
                    desc: t('用户发送新消息时触发'),
                    tone: 'primary',
                },
                {
                    id: 'message_received',
                    label: t('收到回复'),
                    desc: t('聊天收到新回复时触发'),
                    tone: 'primary',
                },
                {
                    id: 'message_edited',
                    label: t('编辑消息', undefined, 'event'),
                    desc: t('消息内容被编辑保存时触发'),
                    tone: 'primary',
                },
                {
                    id: 'message_deleted',
                    label: t('删除消息', undefined, 'event'),
                    desc: t('消息楼层被删除时触发'),
                    tone: 'primary',
                },
                {
                    id: 'message_swiped',
                    label: t('切换回复版本 (Swipe)'),
                    desc: t('左右切换同一楼层的不同回复版本时触发'),
                    tone: 'primary',
                },
            ],
        },
    ];
}

const WARNING_TRIGGER_EVENTS = new Set<TriggerEventType>([
    'generation_error',
    'turn_interrupted',
    'turn_aborted',
]);

function getTriggerEventTone(eventType: TriggerEventType): 'warning' | 'primary' {
    return WARNING_TRIGGER_EVENTS.has(eventType) ? 'warning' : 'primary';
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

function conditionSummary(condition: TriggerCondition): string {
    switch (condition.type) {
        case 'interval':
            return t('每 {interval} 轮', { interval: condition.interval ?? 1 });
        case 'regex':
            return t('正则 {pattern}', { pattern: condition.pattern || t('(空)') });
        case 'keyword':
            return t('关键词 {keys}', { keys: (condition.keys ?? []).join(', ') || t('(空)') });
        case 'js_predicate':
            return t('自定义脚本条件');
        default:
            return t('每轮都运行');
    }
}

type PipelineSelection =
    | { kind: 'preset_rule'; ruleId: string }
    | { kind: 'scanned_wi'; vfsPath: string };

type PipelineMasterEntry =
    | {
        kind: 'preset_rule';
        key: string;
        order: number;
        rule: TriggerRule;
        effectiveBarrier: BarrierPolicy;
    }
    | {
        kind: 'scanned_wi';
        key: string;
        order: number;
        lore: ClassifiedLoreEntry;
        rule: TriggerRule;
        baseBarrier: BarrierPolicy;
        effectiveBarrier: BarrierPolicy;
    };

interface PipelineMasterRuleButtonProps {
    entry: PipelineMasterEntry;
    isSelected: boolean;
    isMobile: boolean;
    onSelect: () => void;
    getContextMenu: () => ContextMenuDescriptor;
    eventMetaMap: ReadonlyMap<TriggerEventType, TriggerEventOptionMeta>;
}

function PipelineMasterRuleButton({
    entry,
    isSelected,
    isMobile,
    onSelect,
    getContextMenu,
    eventMetaMap,
}: PipelineMasterRuleButtonProps) {
    useI18n();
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
                <Badge
                    tone={blockingStatusTone(entry.effectiveBarrier)}
                    title={`barrier: ${entry.effectiveBarrier} · ${barrierShortLabel(entry.effectiveBarrier)}`}
                >
                    {blockingStatusLabel(entry.effectiveBarrier)}
                </Badge>
            </div>
            {events.length > 0 ? (
                <div class="ag-row-wrap" style={{ gap: '4px', marginTop: '2px' }}>
                    {events.slice(0, 2).map((ev) => (
                        <Badge
                            key={ev}
                            tone={getTriggerEventTone(ev)}
                            className="ag-mono"
                            title={eventMetaMap.get(ev)?.desc ?? ev}
                        >
                            on:{ev}
                        </Badge>
                    ))}
                    {events.length > 2 ? (
                        <Badge
                            tone="neutral"
                            title={events.map((ev) => `on:${ev}`).join(t('、'))}
                        >
                            +{events.length - 2}
                        </Badge>
                    ) : null}
                </div>
            ) : null}
            <div class="ag-list-item-meta">
                <span>
                    {entry.kind === 'scanned_wi'
                        ? t('来自世界书（自动识别）')
                        : r.source === 'worldinfo'
                            ? t('来自世界书（已导入）')
                            : t('预设自带任务')}
                    {r.groupName ? t(' · 合并组 {group}', { group: r.groupName }) : ''}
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
    const { locale } = useI18n();
    const ctxStore = useAppStoreInstance();
    const detectedMobile = useIsMobileViewport();
    const store = props.store ?? ctxStore;
    const isMobile = props.isMobile ?? detectedMobile;

    const settings = useAppStore((s) => s.settings);
    const activeTarget = useAppStore((s) => s.activeTarget);
    const deepLink = useAppStore((s) => s.deepLink);
    const activePreset = resolveActivePreset(settings);

    const pipelinePhases = useMemo(() => getPipelinePhases(), [locale]);
    const triggerEventGroups = useMemo(() => getTriggerEventGroups(), [locale]);
    const allTriggerEventOrder = useMemo(
        () => triggerEventGroups.flatMap((group) => group.events),
        [triggerEventGroups],
    );
    const triggerEventMetaMap = useMemo(
        () => new Map<TriggerEventType, TriggerEventOptionMeta>(
            allTriggerEventOrder.map((ev) => [ev.id, ev] as const),
        ),
        [allTriggerEventOrder],
    );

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
            && activePreset.triggers.some((rule) => rule.id === deepLink.triggerId)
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
        : t('无楼层');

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
        const presetWithoutBarrierOverrides: Preset = activePreset.triggerBarrierOverrides
            ? { ...activePreset, triggerBarrierOverrides: undefined }
            : activePreset;
        return loreEntries
            .map((entry) => {
                const baseInferred = inferRuleFromLoreEntry(entry, presetWithoutBarrierOverrides);
                const effectiveBarrier = resolveEffectiveTriggerBarrier(baseInferred, activePreset);
                const inferred =
                    effectiveBarrier === baseInferred.barrier
                        ? baseInferred
                        : { ...baseInferred, barrier: effectiveBarrier };
                return {
                    lore: entry,
                    baseBarrier: baseInferred.barrier,
                    effectiveBarrier,
                    inferred,
                };
            })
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

    const handleToggleNonBlocking = (
        target:
            | { kind: 'preset_rule'; rule: TriggerRule }
            | { kind: 'scanned_wi'; rule: TriggerRule; baseBarrier: BarrierPolicy },
        nonBlocking: boolean,
    ) => {
        if (target.kind === 'preset_rule') {
            const nextBarrier: BarrierPolicy = nonBlocking ? 'self' : 'turn';
            mutatePreset((preset) => {
                const nextOverrides = preset.triggerBarrierOverrides
                    ? { ...preset.triggerBarrierOverrides }
                    : undefined;
                if (nextOverrides && Object.hasOwn(nextOverrides, target.rule.id)) {
                    delete nextOverrides[target.rule.id];
                }
                const nextPreset: Preset = {
                    ...preset,
                    triggers: withUpdatedTrigger(preset.triggers, target.rule.id, (item) => ({
                        ...item,
                        barrier: nextBarrier,
                    })),
                };
                if (nextOverrides && Object.keys(nextOverrides).length > 0) {
                    nextPreset.triggerBarrierOverrides = nextOverrides;
                } else {
                    delete nextPreset.triggerBarrierOverrides;
                }
                return nextPreset;
            });
        } else {
            mutatePreset((preset) => {
                const nextOverrides = { ...(preset.triggerBarrierOverrides ?? {}) };
                if (nonBlocking) {
                    if (isNonBlockingBarrier(target.baseBarrier)) {
                        delete nextOverrides[target.rule.id];
                    } else {
                        nextOverrides[target.rule.id] = 'self';
                    }
                } else if (target.baseBarrier === 'turn') {
                    delete nextOverrides[target.rule.id];
                } else {
                    nextOverrides[target.rule.id] = 'turn';
                }
                const nextPreset: Preset = { ...preset };
                if (Object.keys(nextOverrides).length > 0) {
                    nextPreset.triggerBarrierOverrides = nextOverrides;
                } else {
                    delete nextPreset.triggerBarrierOverrides;
                }
                return nextPreset;
            });
        }
        store.pushToast(
            nonBlocking
                ? t('已将「{label}」设为不阻塞主生成', { label: target.rule.label })
                : t('已将「{label}」设为阻塞主生成', { label: target.rule.label }),
            'primary',
        );
    };

    const handleSelectPresetBarrier = (ruleId: string, barrier: BarrierPolicy) => {
        mutatePreset((preset) => {
            const nextOverrides = preset.triggerBarrierOverrides
                ? { ...preset.triggerBarrierOverrides }
                : undefined;
            if (nextOverrides && Object.hasOwn(nextOverrides, ruleId)) {
                delete nextOverrides[ruleId];
            }
            const nextPreset: Preset = {
                ...preset,
                triggers: withUpdatedTrigger(preset.triggers, ruleId, (item) => ({
                    ...item,
                    barrier,
                })),
            };
            if (nextOverrides && Object.keys(nextOverrides).length > 0) {
                nextPreset.triggerBarrierOverrides = nextOverrides;
            } else {
                delete nextPreset.triggerBarrierOverrides;
            }
            return nextPreset;
        });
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
                label: t('{name}（{mode}）', {
                    name: ag.name,
                    mode: ag.sessionMode === 'persistent' ? t('连续记忆') : t('单次调用'),
                }),
            })),
        [activePreset.agents, locale],
    );

    const handleAddRule = (phase: PipelinePhase = 'after_turn') => {
        const id = allocateUniqueId(
            `trigger_${phase}`,
            activePreset.triggers.map((rule) => rule.id),
            'trigger',
        );
        const phaseRules = activePreset.triggers.filter((rule) => rule.phase === phase);
        const nextOrder =
            phaseRules.length > 0
                ? Math.max(...phaseRules.map((rule) => rule.order)) + 1
                : 1;
        const created: TriggerRule = {
            id,
            label: t('新自动任务 ({phase})', { phase: phaseDisplayTitle(phase) }),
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
        store.pushToast(t('已添加自动任务：{label}', { label: created.label }), 'success');
    };

    const handleImportScannedRule = (inferred: TriggerRule) => {
        mutatePreset((preset) => {
            const nextOverrides = preset.triggerBarrierOverrides
                ? { ...preset.triggerBarrierOverrides }
                : undefined;
            if (nextOverrides && Object.hasOwn(nextOverrides, inferred.id)) {
                delete nextOverrides[inferred.id];
            }
            const nextPreset: Preset = {
                ...preset,
                triggers: [...preset.triggers, inferred],
            };
            if (nextOverrides && Object.keys(nextOverrides).length > 0) {
                nextPreset.triggerBarrierOverrides = nextOverrides;
            } else {
                delete nextPreset.triggerBarrierOverrides;
            }
            return nextPreset;
        });
        setSelection({ kind: 'preset_rule', ruleId: inferred.id });
        store.pushToast(t('已将世界书条目「{label}」导入预设以便编辑', { label: inferred.label }), 'success');
    };

    const handleDeleteRule = (rule: TriggerRule) => {
        store.openModal({
            kind: 'confirm',
            title: t('删除自动任务确认'),
            message: t('确定从预设「{preset}」删除自动任务「{label}」吗？', {
                preset: activePreset.name,
                label: rule.label,
            }),
            confirmLabel: t('确认删除'),
            tone: 'danger',
            onConfirm: () => {
                mutatePreset((preset) => {
                    const nextOverrides = preset.triggerBarrierOverrides
                        ? { ...preset.triggerBarrierOverrides }
                        : undefined;
                    if (nextOverrides && Object.hasOwn(nextOverrides, rule.id)) {
                        delete nextOverrides[rule.id];
                    }
                    const nextPreset: Preset = {
                        ...preset,
                        triggers: preset.triggers.filter((item) => item.id !== rule.id),
                    };
                    if (nextOverrides && Object.keys(nextOverrides).length > 0) {
                        nextPreset.triggerBarrierOverrides = nextOverrides;
                    } else {
                        delete nextPreset.triggerBarrierOverrides;
                    }
                    return nextPreset;
                });
                setSelection(null);
                setDetailOpen(false);
                store.pushToast(t('已删除自动任务：{label}', { label: rule.label }), 'warning');
            },
        });
    };

    const handleRunRule = async (rule: TriggerRule) => {
        if (runningRuleId !== null || rule.phase !== 'after_turn' || !hasValidTarget) {
            return;
        }
        const target = { ...activeTarget };
        const prevRunIds = new Set(store.getSnapshot().traces.map((tr) => tr.runId));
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
                    (tr) =>
                        !prevRunIds.has(tr.runId)
                        && tr.target.messageId === target.messageId
                        && tr.target.swipeId === target.swipeId
                        && tr.phase === 'after_turn',
                );
            const action = {
                label: t('查看日志'),
                onClick: () =>
                    store.openConsole('logs', {
                        messageId: target.messageId,
                        swipeId: target.swipeId,
                        ...(newestTrace ? { logId: newestTrace.runId } : {}),
                    }),
            };
            if (newestTrace?.status === 'error') {
                store.pushToast(
                    t('触发器「{label}」在 {target} 执行失败：{error}', {
                        label: rule.label,
                        target: targetLabel,
                        error: newestTrace.error || t('请查看日志'),
                    }),
                    'error',
                    5000,
                    action,
                );
            } else if (newestTrace) {
                store.pushToast(
                    t('已在 {target} 运行触发器「{label}」', {
                        target: targetLabel,
                        label: rule.label,
                    }),
                    'success',
                    5000,
                    action,
                );
            } else {
                store.pushToast(
                    t('已派发 {target} 的后置触发：{label}', {
                        target: targetLabel,
                        label: rule.label,
                    }),
                    'primary',
                    5000,
                    action,
                );
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(t('运行触发器失败：{error}', { error: msg }), 'error');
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
        const presetItems: PipelineMasterEntry[] = activePreset.triggers.map((rule) => ({
            kind: 'preset_rule',
            key: rule.id,
            order: rule.order,
            rule,
            effectiveBarrier: resolveEffectiveTriggerBarrier(rule, activePreset),
        }));
        const wiItems: PipelineMasterEntry[] = scannedVirtualEntries.map(
            ({ lore, inferred, baseBarrier, effectiveBarrier }) => ({
                kind: 'scanned_wi',
                key: lore.vfsPath,
                order: inferred.order,
                lore,
                rule: inferred,
                baseBarrier,
                effectiveBarrier,
            }),
        );
        return [...presetItems, ...wiItems];
    }, [activePreset, scannedVirtualEntries]);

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
            const isNonBlocking = isNonBlockingBarrier(entry.effectiveBarrier);
            if (entry.kind === 'scanned_wi') {
                return {
                    ariaLabel: t('世界书任务 {label} 操作菜单', { label: r.label }),
                    headerLabel: r.label,
                    items: [
                        {
                            id: 'view-details',
                            label: t('查看识别详情'),
                            icon: <IconEdit size={15} />,
                            onSelect: selectEntry,
                        },
                        {
                            id: 'toggle-non-blocking',
                            label: t('不阻塞主生成'),
                            checked: isNonBlocking,
                            onSelect: () => {
                                handleToggleNonBlocking(
                                    {
                                        kind: 'scanned_wi',
                                        rule: r,
                                        baseBarrier: entry.baseBarrier,
                                    },
                                    !isNonBlocking,
                                );
                            },
                        },
                        {
                            id: 'import-preset',
                            label: t('导入到预设中编辑'),
                            icon: <IconPlus size={15} />,
                            onSelect: () => handleImportScannedRule(r),
                        },
                        {
                            id: 'copy-wi-path',
                            label: t('复制世界书路径'),
                            separatorBefore: true,
                            icon: <IconCopy size={15} />,
                            onSelect: () => {
                                void copyTextToClipboard(entry.key).then((ok) => {
                                    store.pushToast(
                                        ok ? t('已复制世界书虚拟路径') : t('复制失败，请手动复制'),
                                        ok ? 'success' : 'warning',
                                    );
                                });
                            },
                        },
                        {
                            id: 'open-wi-router',
                            label: t('打开世界书分类页'),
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
                ariaLabel: t('自动任务 {label} 操作菜单', { label: r.label }),
                headerLabel: r.label,
                items: [
                    {
                        id: 'edit',
                        label: t('编辑任务'),
                        icon: <IconEdit size={15} />,
                        onSelect: selectEntry,
                    },
                    ...(r.phase === 'after_turn'
                        ? [
                              {
                                  id: 'run-now',
                                  label: t('立即对 {target} 运行', { target: targetLabel }),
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
                        label: r.enabled ? t('停用任务') : t('启用任务'),
                        checked: r.enabled,
                        onSelect: () => {
                            mutatePreset((preset) => ({
                                ...preset,
                                triggers: withUpdatedTrigger(preset.triggers, r.id, (item) => ({
                                    ...item,
                                    enabled: !item.enabled,
                                })),
                            }));
                            store.pushToast(
                                r.enabled
                                    ? t('已停用自动任务：{label}', { label: r.label })
                                    : t('已启用自动任务：{label}', { label: r.label }),
                                'primary',
                            );
                        },
                    },
                    {
                        id: 'toggle-non-blocking',
                        label: t('不阻塞主生成'),
                        checked: isNonBlocking,
                        onSelect: () => {
                            handleToggleNonBlocking(
                                { kind: 'preset_rule', rule: r },
                                !isNonBlocking,
                            );
                        },
                    },
                    {
                        id: 'duplicate',
                        label: t('复制任务'),
                        icon: <IconCopy size={15} />,
                        onSelect: () => {
                            const nextId = allocateUniqueId(
                                `${r.id}_copy`,
                                activePreset.triggers.map((item) => item.id),
                                'trigger_copy',
                            );
                            const clone: TriggerRule = {
                                ...r,
                                id: nextId,
                                label: t('{name} (副本)', { name: r.label }),
                                source: 'preset',
                                ...(r.events ? { events: [...r.events] } : {}),
                            };
                            mutatePreset((preset) => ({
                                ...preset,
                                triggers: [...preset.triggers, clone],
                            }));
                            setSelection({ kind: 'preset_rule', ruleId: clone.id });
                            store.pushToast(t('已复制自动任务：{label}', { label: clone.label }), 'success');
                        },
                    },
                    ...pipelinePhases.map((phaseMeta, phaseIdx) => ({
                        id: `move-phase-${phaseMeta.id}`,
                        label: phaseMeta.title,
                        sectionLabel: phaseIdx === 0 ? t('移动到阶段') : undefined,
                        separatorBefore: phaseIdx === 0,
                        icon: <IconGitBranch size={15} />,
                        checked: r.phase === phaseMeta.id,
                        onSelect: () => {
                            mutatePreset((preset) => ({
                                ...preset,
                                triggers: withUpdatedTrigger(preset.triggers, r.id, (item) => ({
                                    ...item,
                                    phase: phaseMeta.id,
                                })),
                            }));
                            store.pushToast(
                                t('已将「{label}」移动至 {phase}', {
                                    label: r.label,
                                    phase: phaseMeta.title,
                                }),
                                'primary',
                            );
                        },
                    })),
                    {
                        id: 'copy-script-or-instruction',
                        label: r.kind === 'script' ? t('复制脚本代码') : t('复制任务指令'),
                        separatorBefore: true,
                        icon: <IconCopy size={15} />,
                        disabled: !copyText,
                        onSelect: () => {
                            void copyTextToClipboard(copyText).then((ok) => {
                                store.pushToast(
                                    ok ? t('已复制任务内容') : t('复制失败，请手动复制'),
                                    ok ? 'success' : 'warning',
                                );
                            });
                        },
                    },
                    {
                        id: 'delete',
                        label: t('删除自动任务'),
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
                eventMetaMap={triggerEventMetaMap}
            />
        );
    };

    const masterPane = (
        <div class="ag-stack-v" style={{ padding: '10px' }}>
            <div class="ag-row-wrap" style={{ justifyContent: 'space-between' }}>
                <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--muted-foreground)' }}>
                    {t('按执行时机分类')}
                </span>
                <div class="ag-row-wrap">
                    <SearchToggleButton
                        expanded={searchOpen || searchQuery.length > 0}
                        hasQuery={searchQuery.length > 0}
                        ariaLabel={t('搜索自动任务')}
                        onToggle={handleToggleSearch}
                    />
                    <Button
                        size="sm"
                        variant="secondary"
                        loading={scanningLore}
                        icon={<IconRefresh size={14} />}
                        onClick={() => void refreshLoreScan()}
                    >
                        {t('刷新世界书任务')}
                    </Button>
                    <Button
                        size="sm"
                        variant="primary"
                        icon={<IconPlus size={14} />}
                        onClick={() => handleAddRule('after_turn')}
                    >
                        {t('新增任务')}
                    </Button>
                </div>
            </div>

            <CollapsibleSearchBar
                value={searchQuery}
                onChange={setSearchQuery}
                expanded={searchOpen}
                onExpandedChange={setSearchOpen}
                hideToggle
                ariaLabel={t('搜索自动任务')}
                placeholder={t('按名称、ID、标签、合并组、装饰器、路径或脚本搜索...')}
            />

            <div class="ag-row-wrap" style={{ justifyContent: 'space-between', gap: '6px' }}>
                <SegmentedControl<PipelineListViewMode>
                    ariaLabel={t('自动任务筛选视图')}
                    value={listViewMode}
                    options={[
                        { value: 'all', label: t('按执行时机') },
                        {
                            value: 'events_only',
                            label: t('仅特定动作触发 ({count})', {
                                count: eventSubscribedEntries.length,
                            }),
                        },
                        { value: 'by_event', label: t('按触发动作分类') },
                    ]}
                    onChange={setListViewMode}
                />
            </div>

            {searchQuery.trim() && filteredMasterEntries.length === 0 ? (
                <EmptyState
                    icon={<IconGitBranch size={18} />}
                    title={t('没有匹配的自动任务')}
                    description={t('请尝试更换或清空搜索关键词。')}
                />
            ) : listViewMode === 'by_event' ? (
                eventSubscribedEntries.length === 0 ? (
                    <EmptyState
                        icon={<IconGitBranch size={18} />}
                        title={t('暂无特定动作触发的任务')}
                        description={t('在任意任务详情的「特定动作触发」中勾选动作（如生成错误），即可按触发动作分组查看。')}
                    />
                ) : (
                    allTriggerEventOrder.map((eventMeta) => {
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
                                    <Badge tone="neutral">{t('{count} 条', { count: grouped.length }, 'items')}</Badge>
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
                    title={t('当前没有配置特定动作触发的任务')}
                    description={t('切换到「按执行时机」选择任务，并在右侧「特定动作触发」中勾选动作。')}
                />
            ) : (
                pipelinePhases.map((phaseMeta) => {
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
                                    ariaLabel={t('在 {phase} 新增任务', { phase: phaseMeta.title })}
                                    icon={<IconPlus size={13} />}
                                    onClick={() => handleAddRule(phaseMeta.id)}
                                />
                            </div>

                            {combined.length === 0 ? (
                                <div class="ag-field-hint" style={{ padding: '4px 2px' }}>
                                    {listViewMode === 'events_only'
                                        ? t('该时机暂无特定动作任务')
                                        : t('该时机暂无任务')}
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

    const activePresetEffectiveBarrier: BarrierPolicy | undefined = activePresetRule
        ? resolveEffectiveTriggerBarrier(activePresetRule, activePreset)
        : undefined;

    const detailPane = activePresetRule && activePresetEffectiveBarrier ? (
        <div class="ag-view-scroll ag-thin-scroll">
            <div class="ag-stack-v">
                <Card
                    title={
                        <span class="ag-row-wrap">
                            <span>{activePresetRule.label}</span>
                            <Badge
                                tone={blockingStatusTone(activePresetEffectiveBarrier)}
                                title={`barrier: ${activePresetEffectiveBarrier} · ${barrierShortLabel(activePresetEffectiveBarrier)}`}
                            >
                                {blockingStatusLabel(activePresetEffectiveBarrier)}
                            </Badge>
                            {activePresetRule.decorator ? (
                                <Badge tone="primary" className="ag-mono">
                                    {activePresetRule.decorator}
                                </Badge>
                            ) : null}
                        </span>
                    }
                    subtitle={t('ID: {id} · 来源：{source}', {
                        id: activePresetRule.id,
                        source:
                            activePresetRule.source === 'worldinfo'
                                ? t('来自世界书（已导入）')
                                : t('预设自带任务'),
                    })}
                    actions={
                        <div class="ag-row-wrap">
                            <ToggleSwitch
                                checked={activePresetRule.enabled}
                                onChange={(enabled) =>
                                    mutateActiveRule((r) => ({ ...r, enabled }))
                                }
                                label={activePresetRule.enabled ? t('已启用') : t('已停用')}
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
                                        ? t('仅支持手动运行「生成回复后」的任务')
                                        : !hasValidTarget
                                            ? t('当前会话暂无可作用的楼层')
                                            : t('在当前楼层 {target} 手动强制运行一次此任务（忽略条件与停用状态）', {
                                                target: targetLabel,
                                            })
                                }
                                onClick={() => void handleRunRule(activePresetRule)}
                            >
                                {runningRuleId === activePresetRule.id
                                    ? t('运行中...')
                                    : t('立即运行 ({target})', { target: targetLabel })}
                            </Button>
                            <Button
                                size="sm"
                                variant="danger"
                                icon={<IconTrash size={14} />}
                                ariaLabel={t('删除任务 {label}', { label: activePresetRule.label })}
                                title={t('删除此自动任务')}
                                onClick={() => handleDeleteRule(activePresetRule)}
                            />
                        </div>
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-grid-2">
                            <FormField label={t('任务名称')} required>
                                <TextInput
                                    value={labelDraft.value}
                                    onInput={labelDraft.onInput}
                                    onChange={labelDraft.onChange}
                                />
                            </FormField>

                            <FormField label={t('执行时机')}>
                                <SelectInput<PipelinePhase>
                                    value={activePresetRule.phase}
                                    options={pipelinePhases.map((p) => ({
                                        value: p.id,
                                        label: t('{title}（{subtitle}）', {
                                            title: p.title,
                                            subtitle: p.subtitle,
                                        }),
                                    }))}
                                    onChange={(phase) =>
                                        mutateActiveRule((r) => ({ ...r, phase }))
                                    }
                                />
                            </FormField>

                            <FormField
                                label={t('执行顺序')}
                                hint={t('order · 数字越小越先执行；同时机、同顺序且同分组会合并运行')}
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
                                label={t('运行方式')}
                                hint={t('barrier · 控制是否等待跑完再继续聊天，以及重复触发时的排队方式')}
                            >
                                <SelectInput<BarrierPolicy>
                                    value={activePresetEffectiveBarrier}
                                    options={[
                                        { value: 'turn', label: t('等待跑完再继续（防止数据冲突）') },
                                        { value: 'self', label: t('后台排队运行（不卡聊天，按顺序跑）') },
                                        { value: 'none', label: t('后台同时运行（不卡聊天，各自独立跑）') },
                                    ]}
                                    onChange={(barrier) =>
                                        handleSelectPresetBarrier(activePresetRule.id, barrier)
                                    }
                                />
                            </FormField>

                            <FormField label={t('执行类型')}>
                                <SelectInput<'agent' | 'script'>
                                    value={activePresetRule.kind}
                                    options={[
                                        { value: 'agent', label: t('调用智能体（AI 分析并调用工具）') },
                                        { value: 'script', label: t('运行脚本（零消耗，直接执行 JS）') },
                                    ]}
                                    onChange={(kind) =>
                                        mutateActiveRule((r) => ({ ...r, kind }))
                                    }
                                />
                            </FormField>

                            <FormField label={t('负责执行的智能体')}>
                                <SelectInput
                                    value={activePresetRule.agentProfileId}
                                    options={agentOptions}
                                    onChange={(agentProfileId) =>
                                        mutateActiveRule((r) => ({ ...r, agentProfileId }))
                                    }
                                />
                            </FormField>

                            <FormField
                                label={t('任务标签（可选）')}
                                hint={t('tag · 对应世界书 @@ 装饰器后的匹配标识')}
                            >
                                <TextInput
                                    value={tagDraft.value}
                                    placeholder={t('例如：好感结算')}
                                    onInput={tagDraft.onInput}
                                    onChange={tagDraft.onChange}
                                />
                            </FormField>

                            <FormField
                                label={t('合并分组名（可选）')}
                                hint={t('groupName / @@group · 留空则独立运行；同组同顺序才会合并')}
                            >
                                <TextInput
                                    value={groupDraft.value}
                                    placeholder={t('留空则默认不合并')}
                                    onInput={groupDraft.onInput}
                                    onChange={groupDraft.onChange}
                                />
                            </FormField>
                        </div>

                        <div data-pipeline-nonblocking-control={activePresetRule.id}>
                            <ToggleSwitch
                                checked={isNonBlockingBarrier(activePresetEffectiveBarrier)}
                                onChange={(nonBlocking) =>
                                    handleToggleNonBlocking(
                                        { kind: 'preset_rule', rule: activePresetRule },
                                        nonBlocking,
                                    )
                                }
                                label={t('不阻塞主生成')}
                                description={t('开启后主回复生成无需等待此任务完成（也可在世界书中使用 @@nowait 标记）')}
                            />
                        </div>

                        <FormField
                            label={t('限定写入文件路径（可选）')}
                            hint={t('targetPath · 仅允许该任务修改指定文件（例如 /state/variables.json 或 /memory/outline.md）')}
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
                    title={t('特定动作触发（可选）')}
                    subtitle={t('勾选后会在对应动作发生时自动运行；都不勾选则按上方的「执行时机」常规运行。')}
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
                                {t('清空动作')}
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
                                    {t('未勾选特定动作（按上方执行时机常规运行）')}
                                </span>
                            )}
                        </div>

                        {triggerEventGroups.map((group) => (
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
                <Card title={t('运行条件')}>
                    <div class="ag-stack-v">
                        <FormField label={t('条件类型')}>
                            <SelectInput<TriggerCondition['type']>
                                value={activePresetRule.condition.type}
                                options={[
                                    { value: 'always', label: t('每轮都运行') },
                                    { value: 'interval', label: t('每隔 N 轮运行一次') },
                                    { value: 'regex', label: t('内容匹配正则时运行') },
                                    { value: 'keyword', label: t('出现关键词时运行') },
                                    { value: 'js_predicate', label: t('满足自定义脚本条件时运行') },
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
                            <FormField label={t('间隔轮数')} hint={t('interval · 每隔几轮运行一次')}>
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
                            <FormField label={t('匹配正则表达式')} hint={t('pattern · 匹配本轮输入或回复内容')}>
                                <TextInput
                                    className="ag-mono"
                                    value={regexPatternDraft.value}
                                    placeholder={t('/(战斗|突破|重要人物)/')}
                                    onInput={regexPatternDraft.onInput}
                                    onChange={regexPatternDraft.onChange}
                                />
                            </FormField>
                        ) : null}

                        {activePresetRule.condition.type === 'keyword' ? (
                            <FormField label={t('触发关键词列表（逗号分隔）')}>
                                <TextInput
                                    value={keysDraft.value}
                                    placeholder={t('银莲花, 玉佩, 密道')}
                                    onInput={keysDraft.onInput}
                                    onChange={keysDraft.onChange}
                                />
                            </FormField>
                        ) : null}

                        {activePresetRule.condition.type === 'js_predicate' ? (
                            <CodeEditor
                                label={t('自定义条件脚本（返回 true 时运行）')}
                                languageHint="javascript"
                                rows={4}
                                minHeight="100px"
                                value={predicateDraft.value}
                                placeholder={t("return ctx.vars.get('战斗中') === true;")}
                                onChange={predicateDraft.onInput}
                            />
                        ) : null}
                    </div>
                </Card>

                {/* Instruction / Script / Schema */}
                <Card
                    title={
                        activePresetRule.kind === 'script'
                            ? t('脚本代码与任务说明')
                            : t('任务指令与数据格式校验')
                    }
                >
                    <div class="ag-stack-v">
                        <CodeEditor
                            label={t('任务指令内容')}
                            languageHint="markdown"
                            rows={5}
                            minHeight="130px"
                            value={instructionDraft.value}
                            onChange={instructionDraft.onInput}
                        />

                        {activePresetRule.kind === 'script' ? (
                            <CodeEditor
                                label={t('自动化脚本代码')}
                                languageHint="javascript"
                                rows={6}
                                minHeight="150px"
                                value={scriptCodeDraft.value}
                                placeholder="await ctx.vars.patch({ round: (await ctx.vars.get('round') ?? 0) + 1 });"
                                onChange={scriptCodeDraft.onInput}
                            />
                        ) : null}

                        <FormField
                            label={t('变量格式校验（可选）')}
                            hint={t('schemaSource · 限制变量修改必须符合指定结构')}
                        >
                            <SelectInput<'none' | 'json' | 'zod'>
                                value={activePresetRule.schemaSource?.kind ?? 'none'}
                                options={[
                                    { value: 'none', label: t('不单独校验（使用全局规则或不校验）') },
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
                                        ? t('Zod Schema 表达式')
                                        : t('JSON Schema 对象')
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
                    title={
                        <span class="ag-row-wrap">
                            <span>{activeScannedItem.inferred.label}</span>
                            <Badge
                                tone={blockingStatusTone(activeScannedItem.effectiveBarrier)}
                                title={`barrier: ${activeScannedItem.effectiveBarrier} · ${barrierShortLabel(activeScannedItem.effectiveBarrier)}`}
                            >
                                {blockingStatusLabel(activeScannedItem.effectiveBarrier)}
                            </Badge>
                        </span>
                    }
                    subtitle={t('来自世界书：{path} (UID #{uid})', {
                        path: activeScannedItem.lore.vfsPath,
                        uid: activeScannedItem.lore.entry.uid,
                    })}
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
                                        ? t('仅支持手动运行「生成回复后」的任务')
                                        : !hasValidTarget
                                            ? t('当前会话暂无可作用的楼层')
                                            : t('无需导入预设，直接在当前楼层 {target} 强制运行一次此世界书任务', {
                                                target: targetLabel,
                                            })
                                }
                                onClick={() => void handleRunRule(activeScannedItem.inferred)}
                            >
                                {runningRuleId === activeScannedItem.inferred.id
                                    ? t('运行中...')
                                    : t('立即运行 ({target})', { target: targetLabel })}
                            </Button>
                            <Button
                                size="sm"
                                variant="primary"
                                icon={<IconPlus size={14} />}
                                onClick={() => handleImportScannedRule(activeScannedItem.inferred)}
                            >
                                {t('导入到预设以便编辑')}
                            </Button>
                        </div>
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-banner ag-banner-primary">
                            {t('此任务由当前世界书的')} <span class="ag-mono">@@</span>{' '}
                            {t('标记自动识别。点击右上角「导入到预设以便编辑」后，可在当前预设中调整其执行时机、运行方式、条件与智能体。')}
                        </div>

                        <div data-pipeline-nonblocking-control={activeScannedItem.inferred.id}>
                            <ToggleSwitch
                                checked={isNonBlockingBarrier(activeScannedItem.effectiveBarrier)}
                                onChange={(nonBlocking) =>
                                    handleToggleNonBlocking(
                                        {
                                            kind: 'scanned_wi',
                                            rule: activeScannedItem.inferred,
                                            baseBarrier: activeScannedItem.baseBarrier,
                                        },
                                        nonBlocking,
                                    )
                                }
                                label={t('不阻塞主生成')}
                                description={t('直接覆写当前预设中此世界书任务的阻塞行为，无需克隆世界书正文（也支持 @@nowait 标记）')}
                            />
                        </div>

                        <div class="ag-row-wrap">
                            <Badge tone="primary">
                                {t('时机：{phase}', {
                                    phase: phaseDisplayTitle(activeScannedItem.inferred.phase),
                                })}
                            </Badge>
                            <Badge
                                tone={blockingStatusTone(activeScannedItem.effectiveBarrier)}
                                title={`barrier: ${activeScannedItem.effectiveBarrier} · ${barrierShortLabel(activeScannedItem.effectiveBarrier)}`}
                            >
                                {blockingStatusLabel(activeScannedItem.effectiveBarrier)}
                            </Badge>
                            <Badge tone="neutral">
                                {t('顺序 #{order}', { order: activeScannedItem.inferred.order })}
                            </Badge>
                            {activeScannedItem.inferred.targetPath ? (
                                <Badge tone="neutral" className="ag-mono">
                                    {t('目标: {path}', { path: activeScannedItem.inferred.targetPath })}
                                </Badge>
                            ) : null}
                            {activeScannedItem.inferred.schemaSource ? (
                                <Badge tone="neutral" className="ag-mono">
                                    {t('校验: {kind}', {
                                        kind: activeScannedItem.inferred.schemaSource.kind,
                                    })}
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
                            label={t('世界书条目正文（去除 @@ 标记头）')}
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
            title={t('暂无选中的自动任务')}
            description={t('在左侧选择已有任务，或点击「新增任务」创建自动运行规则。')}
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
                        ?? t('自动任务详情')
                    }
                    isMobile={isMobile}
                    emptyDetailTitle={t('请选择左侧自动任务')}
                />
            </div>
        </div>
    );
}
