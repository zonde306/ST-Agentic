import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { CompactionReport, StorageSettings } from '@/core/types';
import {
    Badge,
    Button,
    Card,
    type ContextMenuDescriptor,
    EmptyState,
    FormField,
    TextInput,
    ToggleSwitch,
    useContextMenuTrigger,
} from '@/ui/components';
import {
    IconBot,
    IconCheck,
    IconCopy,
    IconDatabase,
    IconPlay,
    IconRefresh,
    IconTerminal,
    IconTrash,
} from '@/ui/components/Icons';
import { t, useI18n } from '@/ui/i18n';
import type {
    AgentWatermarkStatus,
    ConsoleViewProps,
    StorageOverview,
} from '@/ui/store';
import {
    copyTextToClipboard,
    formatBytes,
    formatCompactTokens,
    formatTokenCount,
    useStoreSlice,
} from './shared';

function getSummaryModeLabel(mode: string): string {
    if (mode === 'llm_summary') {
        return t('AI 摘要归档');
    }
    if (mode === 'truncate') {
        return t('截断归档');
    }
    return mode;
}

function WatermarkStatusCard({
    item,
    compactingAgentId,
    onCompact,
    getContextMenu,
}: {
    item: AgentWatermarkStatus;
    compactingAgentId: string | null;
    onCompact: (item: AgentWatermarkStatus) => void;
    getContextMenu: (item: AgentWatermarkStatus) => ContextMenuDescriptor;
}) {
    const ctxProps = useContextMenuTrigger(() => getContextMenu(item));
    const high = Math.max(1, item.highWatermark);
    const pct = Math.max(
        0,
        Math.min(100, Math.round((item.currentTokens / high) * 100)),
    );
    const lowPct = Math.max(
        0,
        Math.min(100, Math.round((item.lowWatermark / high) * 100)),
    );
    const isOverHigh = item.currentTokens >= item.highWatermark;
    const isNearHigh = !isOverHigh && pct >= 80;
    const fillColor = isOverHigh
        ? 'var(--error)'
        : isNearHigh
            ? 'var(--warning)'
            : 'var(--primary)';

    return (
        <div class="ag-card" data-watermark-agent-id={item.agentId} {...ctxProps}>
            <div class="ag-card-body ag-stack-v" style={{ gap: '10px' }}>
                <div
                    class="ag-row"
                    style={{ justifyContent: 'space-between' }}
                >
                    <span style={{ fontWeight: 700, fontSize: '13px' }}>
                        {item.agentName}
                    </span>
                    <Badge
                        tone={
                            isOverHigh
                                ? 'error'
                                : isNearHigh
                                    ? 'warning'
                                    : 'primary'
                        }
                    >
                        {pct}%
                    </Badge>
                </div>

                <div
                    class="ag-row ag-mono"
                    style={{
                        justifyContent: 'space-between',
                        fontSize: '12px',
                    }}
                >
                    <span>{formatTokenCount(item.currentTokens)} tokens</span>
                    <span
                        style={{ color: 'var(--muted-foreground)' }}
                        title={t('自动归档上限 (highWatermark = {value})', {
                            value: item.highWatermark,
                        })}
                    >
                        {t('上限 {value}', { value: formatCompactTokens(item.highWatermark) })}
                    </span>
                </div>

                <div
                    class="ag-progress-track"
                    role="progressbar"
                    aria-label={t('{name} 对话长度进度', { name: item.agentName })}
                    aria-valuenow={item.currentTokens}
                    aria-valuemin={0}
                    aria-valuemax={item.highWatermark}
                >
                    <div
                        class="ag-progress-fill"
                        style={{
                            width: `${pct}%`,
                            background: fillColor,
                        }}
                    />
                    <div
                        class="ag-progress-marker"
                        title={t('归档后保留目标：{value} tokens (lowWatermark)', {
                            value: item.lowWatermark,
                        })}
                        style={{ left: `${lowPct}%` }}
                    />
                </div>

                <div
                    class="ag-row-wrap"
                    style={{
                        justifyContent: 'space-between',
                        fontSize: '11px',
                        color: 'var(--muted-foreground)',
                    }}
                >
                    <span>
                        {t('保留 {low} · 已归档 {chunks} 块', {
                            low: formatCompactTokens(item.lowWatermark),
                            chunks: item.archivedChunks,
                        })}
                    </span>
                    <span title={item.summaryMode}>
                        {getSummaryModeLabel(item.summaryMode)}
                    </span>
                </div>

                <Button
                    size="sm"
                    variant="secondary"
                    loading={compactingAgentId === item.agentId}
                    disabled={Boolean(compactingAgentId)}
                    onClick={() => onCompact(item)}
                >
                    {t('立即归档旧历史')}
                </Button>
            </div>
        </div>
    );
}

export function CacheStorageView({ store }: ConsoleViewProps) {
    useI18n();
    const storageSettings = useStoreSlice(store, (s) => s.settings.storage);

    const [watermarks, setWatermarks] = useState<AgentWatermarkStatus[]>([]);
    const [overview, setOverview] = useState<StorageOverview | null>(null);
    const [loading, setLoading] = useState(true);
    const [clearingCaches, setClearingCaches] = useState(false);
    const [compactingAgentId, setCompactingAgentId] = useState<string | null>(null);
    const [compactionBusy, setCompactionBusy] = useState(false);
    const [lastReport, setLastReport] = useState<CompactionReport | null>(null);
    const [errorText, setErrorText] = useState<string | null>(null);

    const [keepDepthDraft, setKeepDepthDraft] = useState<string>(() =>
        String(storageSettings.keepDepth),
    );
    const prevKeepDepthRef = useRef(storageSettings.keepDepth);
    const lastCommittedKeepDepthRef = useRef(storageSettings.keepDepth);
    let effectiveKeepDepthDraft = keepDepthDraft;
    if (!Object.is(prevKeepDepthRef.current, storageSettings.keepDepth)) {
        prevKeepDepthRef.current = storageSettings.keepDepth;
        if (!Object.is(storageSettings.keepDepth, lastCommittedKeepDepthRef.current)) {
            lastCommittedKeepDepthRef.current = storageSettings.keepDepth;
            const formatted = String(storageSettings.keepDepth);
            effectiveKeepDepthDraft = formatted;
            if (keepDepthDraft !== formatted) {
                setKeepDepthDraft(formatted);
            }
        }
    }

    const externalThresholdKb = Math.max(1, Math.round(storageSettings.sizeThreshold / 1024));
    const [thresholdKbDraft, setThresholdKbDraft] = useState<string>(() =>
        String(externalThresholdKb),
    );
    const prevThresholdBytesRef = useRef(storageSettings.sizeThreshold);
    const lastCommittedThresholdBytesRef = useRef(storageSettings.sizeThreshold);
    let effectiveThresholdKbDraft = thresholdKbDraft;
    if (!Object.is(prevThresholdBytesRef.current, storageSettings.sizeThreshold)) {
        prevThresholdBytesRef.current = storageSettings.sizeThreshold;
        if (!Object.is(storageSettings.sizeThreshold, lastCommittedThresholdBytesRef.current)) {
            lastCommittedThresholdBytesRef.current = storageSettings.sizeThreshold;
            const formatted = String(externalThresholdKb);
            effectiveThresholdKbDraft = formatted;
            if (thresholdKbDraft !== formatted) {
                setThresholdKbDraft(formatted);
            }
        }
    }

    const loadTelemetry = useCallback(async () => {
        setLoading(true);
        setErrorText(null);
        try {
            const [wmList, storageData] = await Promise.all([
                store.services.getWatermarkStatuses(),
                store.services.getStorageOverview(),
            ]);
            setWatermarks(wmList);
            setOverview(storageData);
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            setErrorText(t('读取历史归档与上下文状态失败：{error}', { error: msg }));
        } finally {
            setLoading(false);
        }
    }, [store]);

    useEffect(() => {
        void loadTelemetry();
    }, [loadTelemetry]);

    const updateStoragePatch = async (patch: Partial<StorageSettings>, toastMessage?: string) => {
        await store.updateSettings((prev) => ({
            ...prev,
            storage: {
                ...prev.storage,
                ...patch,
            },
        }));
        if (toastMessage) {
            store.pushToast(toastMessage, 'success');
        }
    };

    const handleKeepDepthCommit = (rawValue: string) => {
        setKeepDepthDraft(rawValue);
        const parsed = Number(rawValue);
        if (Number.isFinite(parsed) && parsed >= 1) {
            const nextDepth = Math.round(parsed);
            if (nextDepth !== storageSettings.keepDepth) {
                lastCommittedKeepDepthRef.current = nextDepth;
                void updateStoragePatch({ keepDepth: nextDepth });
            }
        }
    };

    const handleThresholdKbCommit = (rawValue: string) => {
        setThresholdKbDraft(rawValue);
        const parsed = Number(rawValue);
        if (Number.isFinite(parsed) && parsed >= 16) {
            const nextBytes = Math.round(parsed) * 1024;
            if (nextBytes !== storageSettings.sizeThreshold) {
                lastCommittedThresholdBytesRef.current = nextBytes;
                void updateStoragePatch({ sizeThreshold: nextBytes });
            }
        }
    };

    const handleClearPromptCaches = async () => {
        if (clearingCaches) {
            return;
        }
        if (!store.services.clearAllPromptCaches) {
            store.pushToast(t('当前运行时不支持清除提示词缓存'), 'warning');
            return;
        }
        setClearingCaches(true);
        try {
            const result = await store.services.clearAllPromptCaches();
            await loadTelemetry();
            store.pushToast(
                t(
                    '已清除所有提示词缓存（未删除聊天历史）：前缀缓存 {prefixes} 条 · 消息/历史缓存 {messages} 条 · VFS 缓存 {vfs} 条 · 世界书缓存 {lorebooks} 条',
                    {
                        prefixes: result.clearedPrefixes,
                        messages: result.clearedMessageCaches ?? 0,
                        vfs: result.clearedVfsCache,
                        lorebooks: result.clearedLorebooks,
                    },
                ),
                'success',
                4500,
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(t('清除提示词缓存失败：{error}', { error: msg }), 'error');
        } finally {
            setClearingCaches(false);
        }
    };

    const handleCompactAgent = async (item: AgentWatermarkStatus) => {
        if (compactingAgentId) {
            return;
        }
        setCompactingAgentId(item.agentId);
        try {
            const updated = await store.services.compactAgentContext(item.agentId);
            setWatermarks((prev) =>
                prev.map((w) => (w.agentId === item.agentId ? updated : w)),
            );
            store.pushToast(
                t('{name} 已完成旧历史归档（已归档 {chunks} 块，回落至 {tokens} tokens）', {
                    name: updated.agentName,
                    chunks: updated.archivedChunks,
                    tokens: formatCompactTokens(updated.currentTokens),
                }),
                'success',
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(t('历史归档失败：{error}', { error: msg }), 'error');
        } finally {
            setCompactingAgentId(null);
        }
    };

    const handlePreviewCompaction = async () => {
        if (compactionBusy) {
            return;
        }
        setCompactionBusy(true);
        try {
            const report = await store.services.previewColdCompaction(storageSettings.keepDepth);
            setLastReport(report);
            store.pushToast(
                t('预览完成：可合并清理 {entries} 条旧记录，预计释放 {bytes}', {
                    entries: report.flattenedEntries,
                    bytes: formatBytes(report.freedBytes),
                }),
                'primary',
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(t('预览清理失败：{error}', { error: msg }), 'error');
        } finally {
            setCompactionBusy(false);
        }
    };

    const handleRunCompaction = async () => {
        if (compactionBusy) {
            return;
        }
        setCompactionBusy(true);
        try {
            const report = await store.services.runColdCompaction(storageSettings.keepDepth);
            setLastReport(report);
            const nextOverview = await store.services.getStorageOverview();
            setOverview(nextOverview);
            store.pushToast(
                t('存档体积清理完成：已回收 {layers} 个旧记录层，释放 {bytes}', {
                    layers: report.removedLayers,
                    bytes: formatBytes(report.freedBytes),
                }),
                'success',
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(t('存档清理失败：{error}', { error: msg }), 'error');
        } finally {
            setCompactionBusy(false);
        }
    };

    return (
        <div class="ag-view-scroll ag-thin-scroll">
            <div class="ag-stack-v">
                {errorText ? <div class="ag-banner ag-banner-error">{errorText}</div> : null}

                {/* Top Section: Persistent Agent Context Watermarks */}
                <Card
                    title={t('对话长度与历史分块归档')}
                    subtitle={t('为了保住 AI 缓存命中率，对话未超出上限前不会改动旧记录；到达上限后会自动将较早的历史总结归档，回落到安全长度。')}
                    actions={
                        <div class="ag-row-wrap">
                            <Button
                                size="sm"
                                variant="secondary"
                                icon={<IconTrash size={14} />}
                                loading={clearingCaches}
                                disabled={clearingCaches}
                                className="ag-cache-clear-prompts-btn"
                                title={t('仅清除前缀缓存、消息/历史处理缓存、VFS 缓存与世界书缓存，不会删除聊天历史')}
                                onClick={() => void handleClearPromptCaches()}
                            >
                                {t('清除所有提示词缓存')}
                            </Button>
                            <Button
                                size="sm"
                                variant="secondary"
                                icon={<IconRefresh size={14} />}
                                loading={loading}
                                onClick={() => void loadTelemetry()}
                            >
                                {t('刷新状态')}
                            </Button>
                        </div>
                    }
                >
                    {loading && watermarks.length === 0 ? (
                        <EmptyState
                            icon={<IconDatabase size={20} />}
                            title={t('正在加载上下文与归档状态...')}
                        />
                    ) : watermarks.length === 0 ? (
                        <EmptyState
                            icon={<IconDatabase size={20} />}
                            title={t('暂无连续记忆对话记录')}
                            description={t('主对话或开启了「连续记忆」的后台智能体运行后，这里会展示各自的上下文长度与历史归档进度。')}
                        />
                    ) : (
                        <div class="ag-grid-3">
                            {watermarks.map((w) => (
                                <WatermarkStatusCard
                                    key={w.agentId}
                                    item={w}
                                    compactingAgentId={compactingAgentId}
                                    onCompact={(targetItem) => void handleCompactAgent(targetItem)}
                                    getContextMenu={(targetItem) => ({
                                        ariaLabel: t('{name} 历史归档菜单', {
                                            name: targetItem.agentName,
                                        }),
                                        headerLabel: targetItem.agentName,
                                        items: [
                                            {
                                                id: 'compact_now',
                                                label: t('立即归档旧历史'),
                                                icon: <IconDatabase size={14} />,
                                                disabled: Boolean(compactingAgentId),
                                                onSelect: () => void handleCompactAgent(targetItem),
                                            },
                                            {
                                                id: 'goto_agent',
                                                label: t('跳转到该智能体水位配置'),
                                                icon: <IconBot size={14} />,
                                                onSelect: () =>
                                                    store.openConsole('agents', {
                                                        agentId: targetItem.agentId,
                                                    }),
                                            },
                                            {
                                                id: 'search_logs',
                                                label: t('在运行日志中搜索该智能体'),
                                                icon: <IconTerminal size={14} />,
                                                onSelect: () =>
                                                    store.openConsole('logs', {
                                                        searchQuery: targetItem.agentName,
                                                    }),
                                            },
                                            {
                                                id: 'copy_agent_id',
                                                label: t('复制智能体 ID'),
                                                icon: <IconCopy size={14} />,
                                                separatorBefore: true,
                                                onSelect: () => {
                                                    void copyTextToClipboard(targetItem.agentId).then(
                                                        (ok) => {
                                                            store.pushToast(
                                                                ok
                                                                    ? t('已复制智能体 ID：{id}', {
                                                                          id: targetItem.agentId,
                                                                      })
                                                                    : t('剪贴板不可用'),
                                                                ok ? 'success' : 'warning',
                                                            );
                                                        },
                                                    );
                                                },
                                            },
                                        ],
                                    })}
                                />
                            ))}
                        </div>
                    )}
                </Card>

                {/* Bottom Section: ChatDataStore Cold-Layer Telemetry & Compaction */}
                <Card
                    title={t('旧聊天存档体积清理')}
                    subtitle={t('将较早楼层的零散改动与旧版重生成分支合并清理，防止聊天记录文件越变越大。')}
                    actions={
                        <ToggleSwitch
                            checked={storageSettings.autoCompact}
                            label={t('自动清理')}
                            onChange={(checked) =>
                                void updateStoragePatch(
                                    { autoCompact: checked },
                                    checked
                                        ? t('自动存档清理已开启')
                                        : t('自动存档清理已关闭'),
                                )
                            }
                        />
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-grid-4">
                            <div class="ag-card">
                                <div class="ag-card-body">
                                    <div class="ag-field-label">{t('估算占用体积')}</div>
                                    <div
                                        class="ag-mono"
                                        style={{ fontSize: '16px', fontWeight: 700, marginTop: '4px' }}
                                    >
                                        {overview ? formatBytes(overview.estimatedBytes) : '-'}
                                    </div>
                                    {overview && overview.trajectoryBytes !== undefined ? (
                                        <div class="ag-field-hint">
                                            {t('对话记忆快照体积：{size}', {
                                                size: formatBytes(overview.trajectoryBytes),
                                            })}
                                        </div>
                                    ) : null}
                                </div>
                            </div>

                            <div class="ag-card">
                                <div class="ag-card-body">
                                    <div class="ag-field-label">{t('待合并的历史层数')}</div>
                                    <div
                                        class="ag-mono"
                                        style={{ fontSize: '16px', fontWeight: 700, marginTop: '4px' }}
                                    >
                                        {overview
                                            ? t('{count} 层', { count: overview.activeLayers })
                                            : '-'}
                                    </div>
                                    {overview && overview.trajectoryCheckpoints !== undefined ? (
                                        <div class="ag-field-hint">
                                            {t('记忆检查点：{count} 个', {
                                                count: overview.trajectoryCheckpoints,
                                            })}
                                        </div>
                                    ) : null}
                                </div>
                            </div>

                            <div class="ag-card">
                                <div class="ag-card-body">
                                    <div class="ag-field-label">{t('保留最近楼层数')}</div>
                                    <div
                                        class="ag-mono"
                                        style={{ fontSize: '16px', fontWeight: 700, marginTop: '4px' }}
                                    >
                                        {t('{count} 轮', { count: storageSettings.keepDepth }, 'turns')}
                                    </div>
                                    {overview ? (
                                        <div class="ag-field-hint">
                                            {t('已清理至：第 #{floor} 楼', {
                                                floor: overview.compactedWatermark,
                                            })}
                                        </div>
                                    ) : null}
                                </div>
                            </div>

                            <div class="ag-card">
                                <div class="ag-card-body">
                                    <div class="ag-field-label">{t('自动清理阈值')}</div>
                                    <div
                                        class="ag-mono"
                                        style={{ fontSize: '16px', fontWeight: 700, marginTop: '4px' }}
                                    >
                                        {formatBytes(storageSettings.sizeThreshold)}
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div class="ag-grid-2">
                            <FormField
                                label={t('保留最近完整分支的楼层数')}
                                hint={t('keepDepth · 最近 N 条消息保留完整的重生成与切换版本记录，不会被合并清理。')}
                            >
                                <TextInput
                                    type="number"
                                    min={1}
                                    step={1}
                                    value={effectiveKeepDepthDraft}
                                    ariaLabel={t('保留最近完整分支的楼层数')}
                                    onInput={handleKeepDepthCommit}
                                    onChange={handleKeepDepthCommit}
                                />
                            </FormField>

                            <FormField
                                label={t('自动清理体积阈值 (KiB)')}
                                hint={t('sizeThreshold · 超过此大小时自动触发清理。当前等价：{size}（{bytes} bytes）', {
                                    size: formatBytes(storageSettings.sizeThreshold),
                                    bytes: storageSettings.sizeThreshold.toLocaleString(),
                                })}
                            >
                                <TextInput
                                    type="number"
                                    min={16}
                                    step={16}
                                    value={effectiveThresholdKbDraft}
                                    ariaLabel={t('自动清理体积阈值 KiB')}
                                    onInput={handleThresholdKbCommit}
                                    onChange={handleThresholdKbCommit}
                                />
                            </FormField>
                        </div>

                        <ToggleSwitch
                            checked={storageSettings.pruneLegacy}
                            label={t('清理时顺便移除旧版冗余数据')}
                            description={t('pruneLegacy · 清理完成后删掉已合并的旧版残留快照（cg_data / wi_overrides），进一步瘦身')}
                            onChange={(checked) =>
                                void updateStoragePatch({ pruneLegacy: checked })
                            }
                        />

                        {lastReport ? (
                            <div
                                class={
                                    lastReport.dryRun
                                        ? 'ag-banner ag-banner-primary'
                                        : 'ag-banner ag-banner-success'
                                }
                            >
                                <div
                                    class="ag-row-wrap"
                                    style={{ justifyContent: 'space-between', marginBottom: '6px' }}
                                >
                                    <strong>
                                        {lastReport.dryRun
                                            ? t('清理效果预览（试算 · 未实际修改）')
                                            : t('存档体积清理执行报告')}
                                    </strong>
                                    <Badge tone={lastReport.dryRun ? 'primary' : 'success'}>
                                        {t('释放 {size}', { size: formatBytes(lastReport.freedBytes) })}
                                    </Badge>
                                </div>
                                <div class="ag-row-wrap" style={{ gap: '10px', fontSize: '12px' }}>
                                    <span>
                                        {t('合并楼层：{count} 条', {
                                            count: lastReport.compactedMessages,
                                        })}
                                    </span>
                                    <span>
                                        {t('回收旧层：{count} 个', {
                                            count: lastReport.removedLayers,
                                        })}
                                    </span>
                                    <span>
                                        {t('合并条目：{count} 条', {
                                            count: lastReport.flattenedEntries,
                                        })}
                                    </span>
                                    {lastReport.prunedScratchFiles !== undefined ? (
                                        <span>
                                            {t('清理旧草稿：{count} 个', {
                                                count: lastReport.prunedScratchFiles,
                                            })}
                                        </span>
                                    ) : null}
                                    {lastReport.prunedCheckpoints !== undefined ? (
                                        <span>
                                            {t('精简检查点：{count} 个', {
                                                count: lastReport.prunedCheckpoints,
                                            })}
                                        </span>
                                    ) : null}
                                    <span>
                                        {t('体积：{before} → {after}', {
                                            before: formatBytes(lastReport.estimatedBytesBefore),
                                            after: formatBytes(lastReport.estimatedBytesAfter),
                                        })}
                                    </span>
                                    {lastReport.trajectoryBytesBefore !== undefined
                                        && lastReport.trajectoryBytesAfter !== undefined ? (
                                            <span>
                                                {t('记忆快照：{before} → {after}', {
                                                    before: formatBytes(lastReport.trajectoryBytesBefore),
                                                    after: formatBytes(lastReport.trajectoryBytesAfter),
                                                })}
                                            </span>
                                        ) : null}
                                    <span>
                                        {t('清理进度：第 #{before} 楼 → 第 #{after} 楼', {
                                            before: lastReport.previousWatermark,
                                            after: lastReport.newWatermark,
                                        })}
                                    </span>
                                </div>
                            </div>
                        ) : null}

                        <div class="ag-row-wrap">
                            <Button
                                variant="secondary"
                                icon={<IconPlay size={14} />}
                                loading={compactionBusy}
                                onClick={() => void handlePreviewCompaction()}
                            >
                                {t('预览清理效果')}
                            </Button>
                            <Button
                                variant="primary"
                                icon={<IconCheck size={14} />}
                                loading={compactionBusy}
                                onClick={() => void handleRunCompaction()}
                            >
                                {t('立即清理存档')}
                            </Button>
                        </div>
                    </div>
                </Card>
            </div>
        </div>
    );
}
