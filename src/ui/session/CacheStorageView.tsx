import { useCallback, useEffect, useState } from 'preact/hooks';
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
        return 'AI 摘要归档';
    }
    if (mode === 'truncate') {
        return '截断归档';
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
                        title={`自动归档上限 (highWatermark = ${item.highWatermark})`}
                    >
                        上限 {formatCompactTokens(item.highWatermark)}
                    </span>
                </div>

                <div
                    class="ag-progress-track"
                    role="progressbar"
                    aria-label={`${item.agentName} 对话长度进度`}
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
                        title={`归档后保留目标：${item.lowWatermark} tokens (lowWatermark)`}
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
                        保留 {formatCompactTokens(item.lowWatermark)} · 已归档{' '}
                        {item.archivedChunks} 块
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
                    立即归档旧历史
                </Button>
            </div>
        </div>
    );
}

export function CacheStorageView({ store }: ConsoleViewProps) {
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
    const [thresholdKbDraft, setThresholdKbDraft] = useState<string>(() =>
        String(Math.max(1, Math.round(storageSettings.sizeThreshold / 1024))),
    );

    useEffect(() => {
        setKeepDepthDraft(String(storageSettings.keepDepth));
    }, [storageSettings.keepDepth]);

    useEffect(() => {
        setThresholdKbDraft(String(Math.max(1, Math.round(storageSettings.sizeThreshold / 1024))));
    }, [storageSettings.sizeThreshold]);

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
            setErrorText(`读取历史归档与上下文状态失败：${msg}`);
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
                void updateStoragePatch({ sizeThreshold: nextBytes });
            }
        }
    };

    const handleClearPromptCaches = async () => {
        if (clearingCaches) {
            return;
        }
        if (!store.services.clearAllPromptCaches) {
            store.pushToast('当前运行时不支持清除提示词缓存', 'warning');
            return;
        }
        setClearingCaches(true);
        try {
            const result = await store.services.clearAllPromptCaches();
            await loadTelemetry();
            store.pushToast(
                `已清除所有提示词缓存（未删除聊天历史）：前缀缓存 ${result.clearedPrefixes} 条 · 消息/历史缓存 ${result.clearedMessageCaches ?? 0} 条 · VFS 缓存 ${result.clearedVfsCache} 条 · 世界书缓存 ${result.clearedLorebooks} 条`,
                'success',
                4500,
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(`清除提示词缓存失败：${msg}`, 'error');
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
                `${updated.agentName} 已完成旧历史归档（已归档 ${updated.archivedChunks} 块，回落至 ${formatCompactTokens(updated.currentTokens)} tokens）`,
                'success',
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(`历史归档失败：${msg}`, 'error');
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
                `预览完成：可合并清理 ${report.flattenedEntries} 条旧记录，预计释放 ${formatBytes(report.freedBytes)}`,
                'primary',
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(`预览清理失败：${msg}`, 'error');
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
                `存档体积清理完成：已回收 ${report.removedLayers} 个旧记录层，释放 ${formatBytes(report.freedBytes)}`,
                'success',
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            store.pushToast(`存档清理失败：${msg}`, 'error');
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
                    title="对话长度与历史分块归档"
                    subtitle="为了保住 AI 缓存命中率，对话未超出上限前不会改动旧记录；到达上限后会自动将较早的历史总结归档，回落到安全长度。"
                    actions={
                        <div class="ag-row-wrap">
                            <Button
                                size="sm"
                                variant="secondary"
                                icon={<IconTrash size={14} />}
                                loading={clearingCaches}
                                disabled={clearingCaches}
                                className="ag-cache-clear-prompts-btn"
                                title="仅清除前缀缓存、消息/历史处理缓存、VFS 缓存与世界书缓存，不会删除聊天历史"
                                onClick={() => void handleClearPromptCaches()}
                            >
                                清除所有提示词缓存
                            </Button>
                            <Button
                                size="sm"
                                variant="secondary"
                                icon={<IconRefresh size={14} />}
                                loading={loading}
                                onClick={() => void loadTelemetry()}
                            >
                                刷新状态
                            </Button>
                        </div>
                    }
                >
                    {loading && watermarks.length === 0 ? (
                        <EmptyState
                            icon={<IconDatabase size={20} />}
                            title="正在加载上下文与归档状态..."
                        />
                    ) : watermarks.length === 0 ? (
                        <EmptyState
                            icon={<IconDatabase size={20} />}
                            title="暂无连续记忆对话记录"
                            description="主对话或开启了「连续记忆」的后台智能体运行后，这里会展示各自的上下文长度与历史归档进度。"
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
                                        ariaLabel: `${targetItem.agentName} 历史归档菜单`,
                                        headerLabel: targetItem.agentName,
                                        items: [
                                            {
                                                id: 'compact_now',
                                                label: '立即归档旧历史',
                                                icon: <IconDatabase size={14} />,
                                                disabled: Boolean(compactingAgentId),
                                                onSelect: () => void handleCompactAgent(targetItem),
                                            },
                                            {
                                                id: 'goto_agent',
                                                label: '跳转到该智能体水位配置',
                                                icon: <IconBot size={14} />,
                                                onSelect: () =>
                                                    store.openConsole('agents', {
                                                        agentId: targetItem.agentId,
                                                    }),
                                            },
                                            {
                                                id: 'search_logs',
                                                label: '在运行日志中搜索该智能体',
                                                icon: <IconTerminal size={14} />,
                                                onSelect: () =>
                                                    store.openConsole('logs', {
                                                        searchQuery: targetItem.agentName,
                                                    }),
                                            },
                                            {
                                                id: 'copy_agent_id',
                                                label: '复制智能体 ID',
                                                icon: <IconCopy size={14} />,
                                                separatorBefore: true,
                                                onSelect: () => {
                                                    void copyTextToClipboard(targetItem.agentId).then(
                                                        (ok) => {
                                                            store.pushToast(
                                                                ok
                                                                    ? `已复制智能体 ID：${targetItem.agentId}`
                                                                    : '剪贴板不可用',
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
                    title="旧聊天存档体积清理"
                    subtitle="将较早楼层的零散改动与旧版重生成分支合并清理，防止聊天记录文件越变越大。"
                    actions={
                        <ToggleSwitch
                            checked={storageSettings.autoCompact}
                            label="自动清理"
                            onChange={(checked) =>
                                void updateStoragePatch(
                                    { autoCompact: checked },
                                    `自动存档清理已${checked ? '开启' : '关闭'}`,
                                )
                            }
                        />
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-grid-4">
                            <div class="ag-card">
                                <div class="ag-card-body">
                                    <div class="ag-field-label">估算占用体积</div>
                                    <div
                                        class="ag-mono"
                                        style={{ fontSize: '16px', fontWeight: 700, marginTop: '4px' }}
                                    >
                                        {overview ? formatBytes(overview.estimatedBytes) : '-'}
                                    </div>
                                    {overview && overview.trajectoryBytes !== undefined ? (
                                        <div class="ag-field-hint">
                                            对话记忆快照体积：{formatBytes(overview.trajectoryBytes)}
                                        </div>
                                    ) : null}
                                </div>
                            </div>

                            <div class="ag-card">
                                <div class="ag-card-body">
                                    <div class="ag-field-label">待合并的历史层数</div>
                                    <div
                                        class="ag-mono"
                                        style={{ fontSize: '16px', fontWeight: 700, marginTop: '4px' }}
                                    >
                                        {overview ? `${overview.activeLayers} 层` : '-'}
                                    </div>
                                    {overview && overview.trajectoryCheckpoints !== undefined ? (
                                        <div class="ag-field-hint">
                                            记忆检查点：{overview.trajectoryCheckpoints} 个
                                        </div>
                                    ) : null}
                                </div>
                            </div>

                            <div class="ag-card">
                                <div class="ag-card-body">
                                    <div class="ag-field-label">保留最近楼层数</div>
                                    <div
                                        class="ag-mono"
                                        style={{ fontSize: '16px', fontWeight: 700, marginTop: '4px' }}
                                    >
                                        {storageSettings.keepDepth} 轮
                                    </div>
                                    {overview ? (
                                        <div class="ag-field-hint">
                                            已清理至：第 #{overview.compactedWatermark} 楼
                                        </div>
                                    ) : null}
                                </div>
                            </div>

                            <div class="ag-card">
                                <div class="ag-card-body">
                                    <div class="ag-field-label">自动清理阈值</div>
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
                                label="保留最近完整分支的楼层数"
                                hint="keepDepth · 最近 N 条消息保留完整的重生成与切换版本记录，不会被合并清理。"
                            >
                                <TextInput
                                    type="number"
                                    min={1}
                                    step={1}
                                    value={keepDepthDraft}
                                    ariaLabel="保留最近完整分支的楼层数"
                                    onInput={handleKeepDepthCommit}
                                    onChange={handleKeepDepthCommit}
                                />
                            </FormField>

                            <FormField
                                label="自动清理体积阈值 (KiB)"
                                hint={`sizeThreshold · 超过此大小时自动触发清理。当前等价：${formatBytes(storageSettings.sizeThreshold)}（${storageSettings.sizeThreshold.toLocaleString()} bytes）`}
                            >
                                <TextInput
                                    type="number"
                                    min={16}
                                    step={16}
                                    value={thresholdKbDraft}
                                    ariaLabel="自动清理体积阈值 KiB"
                                    onInput={handleThresholdKbCommit}
                                    onChange={handleThresholdKbCommit}
                                />
                            </FormField>
                        </div>

                        <ToggleSwitch
                            checked={storageSettings.pruneLegacy}
                            label="清理时顺便移除旧版冗余数据"
                            description="pruneLegacy · 清理完成后删掉已合并的旧版残留快照（cg_data / wi_overrides），进一步瘦身"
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
                                            ? '清理效果预览（试算 · 未实际修改）'
                                            : '存档体积清理执行报告'}
                                    </strong>
                                    <Badge tone={lastReport.dryRun ? 'primary' : 'success'}>
                                        释放 {formatBytes(lastReport.freedBytes)}
                                    </Badge>
                                </div>
                                <div class="ag-row-wrap" style={{ gap: '10px', fontSize: '12px' }}>
                                    <span>合并楼层：{lastReport.compactedMessages} 条</span>
                                    <span>回收旧层：{lastReport.removedLayers} 个</span>
                                    <span>合并条目：{lastReport.flattenedEntries} 条</span>
                                    {lastReport.prunedScratchFiles !== undefined ? (
                                        <span>清理旧草稿：{lastReport.prunedScratchFiles} 个</span>
                                    ) : null}
                                    {lastReport.prunedCheckpoints !== undefined ? (
                                        <span>精简检查点：{lastReport.prunedCheckpoints} 个</span>
                                    ) : null}
                                    <span>
                                        体积：{formatBytes(lastReport.estimatedBytesBefore)} →{' '}
                                        {formatBytes(lastReport.estimatedBytesAfter)}
                                    </span>
                                    {lastReport.trajectoryBytesBefore !== undefined
                                        && lastReport.trajectoryBytesAfter !== undefined ? (
                                            <span>
                                                记忆快照：{formatBytes(lastReport.trajectoryBytesBefore)} →{' '}
                                                {formatBytes(lastReport.trajectoryBytesAfter)}
                                            </span>
                                        ) : null}
                                    <span>
                                        清理进度：第 #{lastReport.previousWatermark} 楼 → 第 #
                                        {lastReport.newWatermark} 楼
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
                                预览清理效果
                            </Button>
                            <Button
                                variant="primary"
                                icon={<IconCheck size={14} />}
                                loading={compactionBusy}
                                onClick={() => void handleRunCompaction()}
                            >
                                立即清理存档
                            </Button>
                        </div>
                    </div>
                </Card>
            </div>
        </div>
    );
}
