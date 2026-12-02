import type { ComponentChildren, TargetedEvent } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
    createDefaultConnection,
    exportConnections,
    importConnections,
} from '@/core/config';
import type {
    ApiConnection,
    ApiProviderFormat,
    CachePolicy,
    Settings,
    SystemInstructionMode,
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
    ShadowModal,
    TextInput,
    ToggleSwitch,
    useContextMenuTrigger,
    useIsMobileViewport,
} from '@/ui/components';
import {
    IconCheck,
    IconChevronDown,
    IconChevronRight,
    IconCopy,
    IconEdit,
    IconExport,
    IconImport,
    IconPlay,
    IconPlug,
    IconPlus,
    IconRefresh,
    IconStar,
    IconTrash,
} from '@/ui/components/Icons';
import { t, useI18n } from '@/ui/i18n';
import {
    type ConnectionModelsResult,
    type ConnectionTestResult,
    type ConsoleViewProps,
    type DeepLinkState,
    type RemoteModelInfo,
    useAppStore,
    useAppStoreInstance,
} from '@/ui/store';
import {
    allocateUniqueId,
    copyTextToClipboard,
    downloadTextFile,
    parseYamlTextToRecord,
    recordToYamlText,
    useDraftNumber,
    useDraftString,
} from './studio-helpers';

interface FetchedModelsState {
    result: ConnectionModelsResult;
    pickerOpen: boolean;
    searchQuery: string;
}

const MAX_RENDERED_MODEL_OPTIONS = 200;

function formatModelContextLength(tokens?: number): string | null {
    if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) {
        return null;
    }
    if (tokens >= 1_000_000) {
        return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    }
    if (tokens >= 1000) {
        return `${Math.round(tokens / 1000)}K`;
    }
    return String(Math.floor(tokens));
}

function cachePolicyShortLabel(policy: CachePolicy): string {
    if (policy === 'anthropic_explicit') {
        return t('显式缓存');
    }
    if (policy === 'none') {
        return t('关闭缓存');
    }
    return t('自动缓存');
}

/**
 * Produce a strictly sanitized connections export JSON string delegating to
 * `@/core/config`'s `exportConnections` (`apiKey` strictly stripped).
 */
export function buildSanitizedConnectionsExportJson(settings: Settings): string {
    return JSON.stringify(exportConnections(settings), null, 2);
}

interface YamlRecordEditorProps {
    resetKey: string;
    label: string;
    hint: string;
    placeholder: string;
    record: Record<string, unknown>;
    onCommit: (next: Record<string, unknown>) => void;
}

function YamlRecordEditor({
    resetKey,
    label,
    hint,
    placeholder,
    record,
    onCommit,
}: YamlRecordEditorProps) {
    useI18n();
    const serialized = useMemo(() => recordToYamlText(record), [record]);
    const [text, setText] = useState(serialized);
    const [parseError, setParseError] = useState<string | null>(null);
    const prevKeyRef = useRef(resetKey);
    const prevSerializedRef = useRef(serialized);
    const lastCommittedRef = useRef(serialized);

    let effectiveText = text;
    if (prevKeyRef.current !== resetKey) {
        prevKeyRef.current = resetKey;
        prevSerializedRef.current = serialized;
        lastCommittedRef.current = serialized;
        effectiveText = serialized;
        if (text !== serialized) {
            setText(serialized);
        }
        if (parseError !== null) {
            setParseError(null);
        }
    } else if (prevSerializedRef.current !== serialized) {
        prevSerializedRef.current = serialized;
        if (serialized !== lastCommittedRef.current) {
            lastCommittedRef.current = serialized;
            effectiveText = serialized;
            if (text !== serialized) {
                setText(serialized);
            }
            if (parseError !== null) {
                setParseError(null);
            }
        }
    }

    const handleChange = (nextText: string) => {
        setText(nextText);
        const parsed = parseYamlTextToRecord(nextText);
        if (!parsed.ok) {
            setParseError(parsed.error);
            return;
        }
        setParseError(null);
        const nextSerialized = recordToYamlText(parsed.value);
        lastCommittedRef.current = nextSerialized;
        onCommit(parsed.value);
    };

    return (
        <div class="ag-stack-v" style={{ gap: '6px' }}>
            <CodeEditor
                label={label}
                languageHint="yaml"
                rows={4}
                minHeight="108px"
                showToolbar={false}
                placeholder={placeholder}
                value={effectiveText}
                onChange={handleChange}
            />
            {parseError ? (
                <div class="ag-banner ag-banner-warning">
                    {t('YAML 语法尚未完成或无效：{error}', { error: parseError })}
                </div>
            ) : (
                <div class="ag-field-hint">{hint}</div>
            )}
        </div>
    );
}

interface ConnectionListItemProps {
    connId: string;
    selected: boolean;
    isMobile: boolean;
    onSelect: () => void;
    getContextMenu: () => ContextMenuDescriptor;
    children: ComponentChildren;
}

function ConnectionListItem({
    connId,
    selected,
    isMobile,
    onSelect,
    getContextMenu,
    children,
}: ConnectionListItemProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <button
            type="button"
            data-connection-id={connId}
            class={
                selected && !isMobile
                    ? 'ag-list-item ag-list-item-active'
                    : 'ag-list-item'
            }
            onClick={onSelect}
            {...ctxProps}
        >
            {children}
        </button>
    );
}

/**
 * View ⑨: Multi-Connection API & Cache Policy Manager (`tabId: 'connections'`).
 * Manages `settings.connections`, OpenAI/Anthropic/Gemini formats, masked `apiKey`, sampling parameters,
 * concurrency limits, `cachePolicy`, YAML headers/body overrides, sanitized export, and live test.
 */
export function ConnectionsView(props: Partial<ConsoleViewProps> = {}) {
    const { locale } = useI18n();
    const ctxStore = useAppStoreInstance();
    const detectedMobile = useIsMobileViewport();
    const store = props.store ?? ctxStore;
    const isMobile = props.isMobile ?? detectedMobile;

    const settings = useAppStore((s) => s.settings);
    const deepLink = useAppStore((s) => s.deepLink);
    const connectionList = useMemo(
        () => Object.values(settings.connections),
        [settings.connections],
    );

    const [selectedConnId, setSelectedConnId] = useState<string>(
        settings.currentConnectionId || connectionList[0]?.id || '',
    );
    const [detailOpen, setDetailOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);
    const [showApiKey, setShowApiKey] = useState(false);
    const [testing, setTesting] = useState(false);
    const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
    const [fetchedModelsByConn, setFetchedModelsByConn] = useState<
        Record<string, FetchedModelsState>
    >({});
    const [fetchingModelsConnId, setFetchingModelsConnId] = useState<string | null>(null);
    const fetchModelsSeqRef = useRef(0);
    const lastDeepLinkRef = useRef<DeepLinkState | null>(null);

    const [importOpen, setImportOpen] = useState(false);
    const [importText, setImportText] = useState('');
    const [importError, setImportError] = useState<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    useEffect(() => {
        if (!deepLink || deepLink === lastDeepLinkRef.current) {
            return;
        }
        if (deepLink.connectionId && settings.connections[deepLink.connectionId]) {
            lastDeepLinkRef.current = deepLink;
            setSelectedConnId(deepLink.connectionId);
            setTestResult(null);
            if (isMobile) {
                setDetailOpen(true);
            }
        }
    }, [deepLink, settings.connections, isMobile]);

    useEffect(() => {
        if (!settings.connections[selectedConnId]) {
            setSelectedConnId(settings.currentConnectionId || connectionList[0]?.id || '');
        }
    }, [connectionList, selectedConnId, settings.connections, settings.currentConnectionId]);

    const activeConn: ApiConnection | undefined =
        settings.connections[selectedConnId]
        ?? settings.connections[settings.currentConnectionId]
        ?? connectionList[0];

    const mutateActiveConn = (updater: (conn: ApiConnection) => ApiConnection) => {
        if (!activeConn) {
            return;
        }
        void store.updateSettings((prev) => {
            const current = prev.connections[activeConn.id];
            if (!current) {
                return prev;
            }
            return {
                ...prev,
                connections: {
                    ...prev.connections,
                    [current.id]: updater(current),
                },
            };
        });
    };

    const resetKey = activeConn?.id ?? '';
    const nameDraft = useDraftString(
        resetKey,
        activeConn?.name ?? '',
        (name) => mutateActiveConn((c) => ({ ...c, name })),
        { allowEmpty: false },
    );
    const baseUrlDraft = useDraftString(
        resetKey,
        activeConn?.baseUrl ?? '',
        (baseUrl) => mutateActiveConn((c) => ({ ...c, baseUrl })),
        { allowEmpty: false },
    );
    const apiKeyDraft = useDraftString(
        resetKey,
        activeConn?.apiKey ?? '',
        (apiKey) => mutateActiveConn((c) => ({ ...c, apiKey })),
        { allowEmpty: true },
    );
    const modelDraft = useDraftString(
        resetKey,
        activeConn?.model ?? '',
        (model) => mutateActiveConn((c) => ({ ...c, model })),
        { allowEmpty: true },
    );
    const contextSizeDraft = useDraftNumber(
        resetKey,
        activeConn?.contextSize ?? 64000,
        (contextSize) => mutateActiveConn((c) => ({ ...c, contextSize })),
        { min: 1, max: 10_000_000, integer: true },
    );
    const maxTokensDraft = useDraftNumber(
        resetKey,
        activeConn?.maxTokens ?? 4096,
        (maxTokens) => mutateActiveConn((c) => ({ ...c, maxTokens })),
        { min: 1, max: 1_000_000, integer: true },
    );
    const temperatureDraft = useDraftNumber(
        resetKey,
        activeConn?.temperature ?? 0.8,
        (temperature) => mutateActiveConn((c) => ({ ...c, temperature })),
        { min: 0, max: 2, integer: false },
    );
    const topPDraft = useDraftNumber(
        resetKey,
        activeConn?.topP ?? 1,
        (topP) => mutateActiveConn((c) => ({ ...c, topP })),
        { min: 0, max: 1, integer: false },
    );
    const topKDraft = useDraftNumber(
        resetKey,
        activeConn?.topK ?? 0,
        (topK) => mutateActiveConn((c) => ({ ...c, topK })),
        { min: 0, max: 1_000_000, integer: true },
    );
    const freqPenaltyDraft = useDraftNumber(
        resetKey,
        activeConn?.frequencyPenalty ?? 0,
        (frequencyPenalty) => mutateActiveConn((c) => ({ ...c, frequencyPenalty })),
        { min: -2, max: 2, integer: false },
    );
    const presPenaltyDraft = useDraftNumber(
        resetKey,
        activeConn?.presencePenalty ?? 0,
        (presencePenalty) => mutateActiveConn((c) => ({ ...c, presencePenalty })),
        { min: -2, max: 2, integer: false },
    );
    const maxConcDraft = useDraftNumber(
        resetKey,
        activeConn?.maxConcurrency ?? 2,
        (maxConcurrency) => mutateActiveConn((c) => ({ ...c, maxConcurrency })),
        { min: 1, max: 100, integer: true },
    );
    const maxBreakpointsDraft = useDraftNumber(
        resetKey,
        activeConn?.maxCacheBreakpoints ?? 4,
        (maxCacheBreakpoints) => mutateActiveConn((c) => ({ ...c, maxCacheBreakpoints })),
        { min: 0, max: 4, integer: true },
    );
    const roundMaxRetriesDraft = useDraftNumber(
        resetKey,
        activeConn?.roundMaxRetries ?? 2,
        (roundMaxRetries) => mutateActiveConn((c) => ({ ...c, roundMaxRetries })),
        { min: 0, max: 10, integer: true },
    );

    const linkedPresetOptions = useMemo(
        () => [
            { value: '', label: t('不自动联动预设') },
            ...Object.values(settings.presets).map((p) => ({
                value: p.id,
                label: p.name,
            })),
        ],
        [settings.presets, locale],
    );

    const handleCreateConnection = () => {
        const id = allocateUniqueId('conn', Object.keys(settings.connections), 'conn');
        const created = createDefaultConnection({
            id,
            name: t('新连接 {index}', { index: connectionList.length + 1 }),
        });
        void store.updateSettings((prev) => ({
            ...prev,
            connections: {
                ...prev.connections,
                [created.id]: created,
            },
        }));
        setSelectedConnId(created.id);
        setTestResult(null);
        if (isMobile) {
            setDetailOpen(true);
        }
        store.pushToast(t('已新增 API 连接：{name}', { name: created.name }), 'success');
    };

    const duplicateConnection = (targetConn: ApiConnection) => {
        const id = allocateUniqueId(
            `${targetConn.id}_copy`,
            Object.keys(settings.connections),
            'conn_copy',
        );
        const clone = createDefaultConnection({
            ...targetConn,
            id,
            name: t('{name} (副本)', { name: targetConn.name }),
        });
        void store.updateSettings((prev) => ({
            ...prev,
            connections: {
                ...prev.connections,
                [clone.id]: clone,
            },
        }));
        setSelectedConnId(clone.id);
        setTestResult(null);
        store.pushToast(t('已复制 API 连接：{name}', { name: clone.name }), 'success');
    };

    const deleteConnection = (targetConn: ApiConnection) => {
        if (connectionList.length <= 1) {
            store.pushToast(t('至少需要保留一个 API 连接'), 'warning');
            return;
        }
        store.openModal({
            kind: 'confirm',
            title: t('删除 API 连接确认'),
            message: t('确定删除连接「{name}」吗？绑定到该连接的智能体将需要重新指定或回退主连接。', {
                name: targetConn.name,
            }),
            confirmLabel: t('确认删除'),
            tone: 'danger',
            onConfirm: async () => {
                const remaining = Object.keys(store.getSnapshot().settings.connections).filter(
                    (id) => id !== targetConn.id,
                );
                const nextPrimary = remaining[0] ?? '';
                await store.updateSettings((prev) => {
                    const nextConns = { ...prev.connections };
                    delete nextConns[targetConn.id];
                    return {
                        ...prev,
                        connections: nextConns,
                        currentConnectionId:
                            prev.currentConnectionId === targetConn.id
                                ? nextPrimary
                                : prev.currentConnectionId,
                    };
                });
                if (selectedConnId === targetConn.id) {
                    setSelectedConnId(nextPrimary);
                    setDetailOpen(false);
                }
                setFetchedModelsByConn((prev) => {
                    if (!(targetConn.id in prev)) {
                        return prev;
                    }
                    const next = { ...prev };
                    delete next[targetConn.id];
                    return next;
                });
                store.pushToast(t('已删除连接：{name}', { name: targetConn.name }), 'warning');
            },
        });
    };

    const handleDuplicateConnection = () => {
        if (activeConn) {
            duplicateConnection(activeConn);
        }
    };

    const handleDeleteConnection = () => {
        if (activeConn) {
            deleteConnection(activeConn);
        }
    };

    const buildEffectiveConnection = (conn: ApiConnection): ApiConnection =>
        conn.id === activeConn?.id
            ? {
                  ...conn,
                  baseUrl: baseUrlDraft.value.trim() || conn.baseUrl,
                  apiKey: apiKeyDraft.value,
                  model: modelDraft.value.trim(),
              }
            : conn;

    const activeFetchedModels = activeConn ? fetchedModelsByConn[activeConn.id] : undefined;
    const isFetchingModels = Boolean(activeConn && fetchingModelsConnId === activeConn.id);

    const filteredModels = useMemo(() => {
        if (!activeFetchedModels || !activeFetchedModels.result.ok) {
            return [];
        }
        const q = activeFetchedModels.searchQuery.trim().toLowerCase();
        const list = activeFetchedModels.result.models;
        if (!q) {
            return list;
        }
        return list.filter(
            (m) =>
                m.id.toLowerCase().includes(q)
                || (m.displayName?.toLowerCase().includes(q) ?? false)
                || (m.ownedBy?.toLowerCase().includes(q) ?? false),
        );
    }, [activeFetchedModels]);

    const updateActiveFetchedState = (
        updater: (prev: FetchedModelsState) => FetchedModelsState,
    ) => {
        if (!activeConn) {
            return;
        }
        const connId = activeConn.id;
        setFetchedModelsByConn((prev) => {
            const current = prev[connId];
            if (!current) {
                return prev;
            }
            return {
                ...prev,
                [connId]: updater(current),
            };
        });
    };

    const fetchModelsForConnection = async (targetConn: ApiConnection) => {
        const targetConnId = targetConn.id;
        const effectiveConn = buildEffectiveConnection(targetConn);
        if (!effectiveConn.baseUrl.trim()) {
            const message = t('获取模型列表失败：请先填写 Endpoint (Base URL)');
            setFetchedModelsByConn((prev) => ({
                ...prev,
                [targetConnId]: {
                    result: { ok: false, latencyMs: 0, models: [], message },
                    pickerOpen: false,
                    searchQuery: '',
                },
            }));
            store.pushToast(t('请先填写 Endpoint (Base URL)'), 'error');
            return;
        }

        const seq = fetchModelsSeqRef.current + 1;
        fetchModelsSeqRef.current = seq;
        try {
            setFetchingModelsConnId(targetConnId);
            const res = await store.services.fetchModels(effectiveConn);
            if (fetchModelsSeqRef.current !== seq) {
                return;
            }
            setFetchedModelsByConn((prev) => ({
                ...prev,
                [targetConnId]: {
                    result: res,
                    pickerOpen: res.ok && res.models.length > 0,
                    searchQuery: '',
                },
            }));
            const tone = !res.ok ? 'error' : res.models.length > 0 ? 'success' : 'warning';
            store.pushToast(res.message, tone);
        } catch (error) {
            if (fetchModelsSeqRef.current !== seq) {
                return;
            }
            const msg = error instanceof Error ? error.message : String(error);
            const message = t('获取模型列表失败：{error}', { error: msg });
            setFetchedModelsByConn((prev) => ({
                ...prev,
                [targetConnId]: {
                    result: { ok: false, latencyMs: 0, models: [], message },
                    pickerOpen: false,
                    searchQuery: '',
                },
            }));
            store.pushToast(message, 'error');
        } finally {
            if (fetchModelsSeqRef.current === seq) {
                setFetchingModelsConnId((curr) => (curr === targetConnId ? null : curr));
            }
        }
    };

    const handleFetchModels = async () => {
        if (activeConn) {
            await fetchModelsForConnection(activeConn);
        }
    };

    const handleSelectFetchedModel = (model: RemoteModelInfo) => {
        if (!activeConn) {
            return;
        }
        modelDraft.onChange(model.id);
        updateActiveFetchedState((prev) => ({ ...prev, pickerOpen: false }));
        store.pushToast(t('已选择模型：{model}', { model: model.id }), 'success');
    };

    const testConnectionTarget = async (targetConn: ApiConnection) => {
        const effectiveConn = buildEffectiveConnection(targetConn);
        try {
            setTesting(true);
            const res = await store.services.testConnection(effectiveConn);
            if (selectedConnId === targetConn.id || activeConn?.id === targetConn.id) {
                setTestResult(res);
            }
            store.pushToast(res.message, res.ok ? 'success' : 'error');
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (selectedConnId === targetConn.id || activeConn?.id === targetConn.id) {
                setTestResult({
                    ok: false,
                    latencyMs: 0,
                    message: t('连通测试失败：{error}', { error: msg }),
                });
            }
            store.pushToast(t('连通测试失败：{error}', { error: msg }), 'error');
        } finally {
            setTesting(false);
        }
    };

    const handleTestConnection = async () => {
        if (activeConn) {
            await testConnectionTarget(activeConn);
        }
    };

    const handleExportConnections = async (copyOnly: boolean) => {
        const json = buildSanitizedConnectionsExportJson(settings);
        if (copyOnly) {
            const ok = await copyTextToClipboard(json);
            store.pushToast(
                ok
                    ? t('已复制脱敏连接 JSON（apiKey 已强制剥离）')
                    : t('剪贴板不可用'),
                ok ? 'success' : 'warning',
            );
        } else {
            downloadTextFile('agentic-connections.json', json);
            store.pushToast(t('已导出脱敏连接 JSON 文件（apiKey 已强制剥离）'), 'success');
        }
    };

    const runImportConnections = (rawText: string) => {
        try {
            setImportError(null);
            const parsed: unknown = JSON.parse(rawText);
            const imported = importConnections(parsed);
            void store.updateSettings((prev) => ({
                ...prev,
                connections: {
                    ...prev.connections,
                    ...imported.connections,
                },
            }));
            setImportOpen(false);
            setImportText('');
            store.pushToast(
                t('已导入 {count} 个连接配置', {
                    count: Object.keys(imported.connections).length,
                }),
                'success',
            );
        } catch (error) {
            setImportError(error instanceof Error ? error.message : String(error));
        }
    };

    const handleImportFile = (event: TargetedEvent<HTMLInputElement, Event>) => {
        const file = event.currentTarget.files?.[0];
        if (!file) {
            return;
        }
        const reader = new FileReader();
        reader.onload = () => {
            const text = typeof reader.result === 'string' ? reader.result : '';
            setImportText(text);
            runImportConnections(text);
        };
        reader.readAsText(file);
        event.currentTarget.value = '';
    };

    const filteredConnections = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        if (!q) {
            return connectionList;
        }
        return connectionList.filter(
            (conn) =>
                conn.name.toLowerCase().includes(q)
                || conn.id.toLowerCase().includes(q)
                || conn.model.toLowerCase().includes(q)
                || conn.baseUrl.toLowerCase().includes(q)
                || conn.providerFormat.toLowerCase().includes(q),
        );
    }, [connectionList, searchQuery]);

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
                        ? t('API 连接列表 ({shown}/{total})', {
                            shown: filteredConnections.length,
                            total: connectionList.length,
                        })
                        : t('API 连接列表 ({count})', { count: connectionList.length })}
                </span>
                <div class="ag-row" style={{ gap: '6px' }}>
                    <SearchToggleButton
                        expanded={searchOpen || searchQuery.length > 0}
                        hasQuery={searchQuery.length > 0}
                        ariaLabel={t('搜索 API 连接')}
                        onToggle={handleToggleSearch}
                    />
                    <Button
                        size="sm"
                        variant="primary"
                        icon={<IconPlus size={14} />}
                        onClick={handleCreateConnection}
                    >
                        {t('新建连接')}
                    </Button>
                </div>
            </div>

            <CollapsibleSearchBar
                value={searchQuery}
                onChange={setSearchQuery}
                expanded={searchOpen}
                onExpandedChange={setSearchOpen}
                hideToggle
                ariaLabel={t('搜索 API 连接')}
                placeholder={t('按名称、模型、Endpoint 或协议格式搜索...')}
            />

            <div class="ag-row-wrap">
                <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconImport size={14} />}
                    onClick={() => {
                        setImportError(null);
                        setImportOpen(true);
                    }}
                >
                    {t('导入连接')}
                </Button>
                <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconExport size={14} />}
                    onClick={() => void handleExportConnections(false)}
                >
                    {t('导出脱敏')}
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    icon={<IconCopy size={14} />}
                    onClick={() => void handleExportConnections(true)}
                >
                    {t('复制')}
                </Button>
            </div>

            {filteredConnections.length === 0 ? (
                <EmptyState
                    icon={<IconPlug size={20} />}
                    title={t('没有匹配的 API 连接')}
                    description={t('请尝试更换或清空搜索关键词。')}
                />
            ) : (
            <div class="ag-list" style={{ padding: 0 }}>
                {filteredConnections.map((conn) => {
                    const isPrimary = conn.id === settings.currentConnectionId;
                    const isSelected = activeConn?.id === conn.id;
                    const selectConn = () => {
                        setSelectedConnId(conn.id);
                        setTestResult(null);
                        if (isMobile) {
                            setDetailOpen(true);
                        }
                    };
                    return (
                        <ConnectionListItem
                            key={conn.id}
                            connId={conn.id}
                            selected={isSelected}
                            isMobile={isMobile}
                            onSelect={selectConn}
                            getContextMenu={() => ({
                                ariaLabel: t('API 连接 {name} 操作菜单', { name: conn.name }),
                                headerLabel: conn.name,
                                items: [
                                    {
                                        id: 'edit',
                                        label: t('编辑连接'),
                                        icon: <IconEdit size={15} />,
                                        onSelect: selectConn,
                                    },
                                    {
                                        id: 'set-primary',
                                        label: t('设为主连接'),
                                        icon: <IconStar size={15} />,
                                        checked: isPrimary,
                                        disabled: isPrimary,
                                        onSelect: () => {
                                            void store.setCurrentConnection(conn.id);
                                            store.pushToast(
                                                t('已将「{name}」设为主连接', { name: conn.name }),
                                                'success',
                                            );
                                        },
                                    },
                                    {
                                        id: 'test-conn',
                                        label: t('测试连通性'),
                                        icon: <IconPlay size={15} />,
                                        disabled: testing,
                                        onSelect: () => {
                                            selectConn();
                                            void testConnectionTarget(conn);
                                        },
                                    },
                                    {
                                        id: 'fetch-models',
                                        label: t('拉取模型列表'),
                                        icon: <IconRefresh size={15} />,
                                        disabled: fetchingModelsConnId === conn.id,
                                        onSelect: () => {
                                            selectConn();
                                            void fetchModelsForConnection(conn);
                                        },
                                    },
                                    {
                                        id: 'duplicate',
                                        label: t('复制连接'),
                                        separatorBefore: true,
                                        icon: <IconCopy size={15} />,
                                        onSelect: () => duplicateConnection(conn),
                                    },
                                    {
                                        id: 'copy-model',
                                        label: t('复制模型名称'),
                                        icon: <IconCopy size={15} />,
                                        disabled: !conn.model,
                                        onSelect: () => {
                                            void copyTextToClipboard(conn.model).then((ok) => {
                                                store.pushToast(
                                                    ok
                                                        ? t('已复制模型：{model}', { model: conn.model })
                                                        : t('复制失败'),
                                                    ok ? 'success' : 'warning',
                                                );
                                            });
                                        },
                                    },
                                    {
                                        id: 'export-single',
                                        label: t('导出单条脱敏 JSON'),
                                        icon: <IconExport size={15} />,
                                        onSelect: () => {
                                            const safeName = (conn.name || conn.id).replace(
                                                /[^\w.-]+/g,
                                                '_',
                                            );
                                            const json = buildSanitizedConnectionsExportJson({
                                                ...settings,
                                                connections: { [conn.id]: conn },
                                                currentConnectionId: conn.id,
                                            });
                                            downloadTextFile(`${safeName}.connection.json`, json);
                                            store.pushToast(
                                                t('已导出连接 {name}（已脱敏）', { name: conn.name }),
                                                'success',
                                            );
                                        },
                                    },
                                    {
                                        id: 'delete',
                                        label: t('删除连接'),
                                        separatorBefore: true,
                                        danger: true,
                                        disabled: connectionList.length <= 1,
                                        icon: <IconTrash size={15} />,
                                        onSelect: () => deleteConnection(conn),
                                    },
                                ],
                            })}
                        >
                            <div class="ag-row-wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                                <span class="ag-list-item-title">{conn.name}</span>
                                <div class="ag-row-wrap">
                                    {isPrimary ? <Badge tone="success">{t('主连接')}</Badge> : null}
                                    <Badge
                                        tone={
                                            conn.providerFormat === 'anthropic'
                                                ? 'primary'
                                                : conn.providerFormat === 'gemini'
                                                    ? 'warning'
                                                    : 'neutral'
                                        }
                                    >
                                        {conn.providerFormat}
                                    </Badge>
                                </div>
                            </div>
                            <div class="ag-list-item-meta">
                                <span class="ag-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    {conn.model || t('(未配置 Model)')}
                                </span>
                                <span title={`cachePolicy: ${conn.cachePolicy}`}>
                                    {cachePolicyShortLabel(conn.cachePolicy)}
                                </span>
                            </div>
                        </ConnectionListItem>
                    );
                })}
            </div>
            )}
        </div>
    );

    const detailPane = activeConn ? (
        <div class="ag-view-scroll ag-thin-scroll">
            <div class="ag-stack-v">
                <Card
                    title={
                        <span class="ag-row-wrap">
                            <span>{activeConn.name}</span>
                            {activeConn.id === settings.currentConnectionId ? (
                                <Badge tone="success">{t('当前主连接')}</Badge>
                            ) : null}
                            <Badge tone="neutral" className="ag-mono">
                                {activeConn.id}
                            </Badge>
                        </span>
                    }
                    subtitle={t('配置模型接口地址、缓存策略、并发上限、采样参数与自定义请求扩展')}
                    actions={
                        <div class="ag-row-wrap">
                            {activeConn.id !== settings.currentConnectionId ? (
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => void store.setCurrentConnection(activeConn.id)}
                                >
                                    {t('设为主连接')}
                                </Button>
                            ) : null}
                            <Button
                                size="sm"
                                variant="secondary"
                                icon={<IconCopy size={14} />}
                                onClick={handleDuplicateConnection}
                            >
                                {t('复制', undefined, 'duplicate')}
                            </Button>
                            <Button
                                size="sm"
                                variant="danger"
                                icon={<IconTrash size={14} />}
                                disabled={connectionList.length <= 1}
                                onClick={handleDeleteConnection}
                            >
                                {t('删除')}
                            </Button>
                        </div>
                    }
                >
                    <div class="ag-stack-v">
                        <div class="ag-grid-2">
                            <FormField label={t('连接名称')} required>
                                <TextInput
                                    value={nameDraft.value}
                                    onInput={nameDraft.onInput}
                                    onChange={nameDraft.onChange}
                                />
                            </FormField>

                            <FormField label={t('接口协议格式')} hint="providerFormat">
                                <SelectInput<ApiProviderFormat>
                                    value={activeConn.providerFormat}
                                    options={[
                                        { value: 'openai', label: t('OpenAI 兼容格式 (/chat/completions)') },
                                        { value: 'anthropic', label: t('Anthropic Messages 格式 (/messages)') },
                                        { value: 'gemini', label: t('Google Gemini 原生格式 (:generateContent)') },
                                    ]}
                                    onChange={(providerFormat) =>
                                        mutateActiveConn((c) => ({ ...c, providerFormat }))
                                    }
                                />
                            </FormField>
                        </div>

                        <FormField label="Endpoint (Base URL)" required>
                            <TextInput
                                type="url"
                                className="ag-mono"
                                value={baseUrlDraft.value}
                                placeholder={
                                    activeConn.providerFormat === 'gemini'
                                        ? 'https://generativelanguage.googleapis.com/v1beta'
                                        : activeConn.providerFormat === 'anthropic'
                                            ? 'https://api.anthropic.com/v1'
                                            : 'https://api.openai.com/v1'
                                }
                                onInput={baseUrlDraft.onInput}
                                onChange={baseUrlDraft.onChange}
                            />
                        </FormField>

                        <FormField
                            label="API Key"
                            hint={t('仅保存在本地浏览器，导出预设或连接时会自动清除')}
                        >
                            <div class="ag-row">
                                <div style={{ flex: '1 1 auto', minWidth: 0 }}>
                                    <TextInput
                                        type={showApiKey ? 'text' : 'password'}
                                        className="ag-mono"
                                        value={apiKeyDraft.value}
                                        placeholder={
                                            activeConn.providerFormat === 'gemini'
                                                ? 'AIza...'
                                                : activeConn.providerFormat === 'anthropic'
                                                    ? 'sk-ant-...'
                                                    : 'sk-...'
                                        }
                                        onInput={apiKeyDraft.onInput}
                                        onChange={apiKeyDraft.onChange}
                                    />
                                </div>
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    onClick={() => setShowApiKey((v) => !v)}
                                >
                                    {showApiKey ? t('隐藏') : t('显示')}
                                </Button>
                            </div>
                        </FormField>

                        <FormField label="Model ID">
                            <div class="ag-row">
                                <div style={{ flex: '1 1 auto', minWidth: 0 }}>
                                    <TextInput
                                        className="ag-mono"
                                        value={modelDraft.value}
                                        placeholder={
                                            activeConn.providerFormat === 'gemini'
                                                ? 'gemini-2.5-pro / gemini-2.5-flash'
                                                : activeConn.providerFormat === 'anthropic'
                                                    ? 'claude-sonnet-4.5 / claude-opus-4'
                                                    : 'claude-sonnet-4.5 / gpt-4.1'
                                        }
                                        onInput={modelDraft.onInput}
                                        onChange={modelDraft.onChange}
                                    />
                                </div>
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    loading={isFetchingModels}
                                    icon={<IconRefresh size={14} />}
                                    title={t('从 API 的 /models 端点获取可用模型列表')}
                                    onClick={() => void handleFetchModels()}
                                >
                                    {isFetchingModels ? t('获取中...') : t('获取模型')}
                                </Button>
                            </div>
                        </FormField>

                        {activeFetchedModels ? (
                            !activeFetchedModels.result.ok ? (
                                <div class="ag-banner ag-banner-error">
                                    <div class="ag-row-wrap">
                                        <span>{activeFetchedModels.result.message}</span>
                                        <Badge tone="neutral" className="ag-mono">
                                            {activeFetchedModels.result.latencyMs} ms
                                        </Badge>
                                    </div>
                                </div>
                            ) : activeFetchedModels.result.models.length === 0 ? (
                                <div class="ag-banner ag-banner-warning">
                                    <div class="ag-row-wrap">
                                        <span>{activeFetchedModels.result.message}</span>
                                        <Badge tone="neutral" className="ag-mono">
                                            {activeFetchedModels.result.latencyMs} ms
                                        </Badge>
                                    </div>
                                </div>
                            ) : (
                                <div class="ag-model-picker">
                                    <div class="ag-model-picker-header">
                                        <div class="ag-row-wrap">
                                            <Badge tone="success">
                                                {t('已获取 {count} 个模型', {
                                                    count: activeFetchedModels.result.models.length,
                                                })}
                                            </Badge>
                                            <Badge tone="neutral" className="ag-mono">
                                                {activeFetchedModels.result.latencyMs} ms
                                            </Badge>
                                        </div>
                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            icon={
                                                activeFetchedModels.pickerOpen ? (
                                                    <IconChevronDown size={14} />
                                                ) : (
                                                    <IconChevronRight size={14} />
                                                )
                                            }
                                            onClick={() =>
                                                updateActiveFetchedState((prev) => ({
                                                    ...prev,
                                                    pickerOpen: !prev.pickerOpen,
                                                }))
                                            }
                                        >
                                            {activeFetchedModels.pickerOpen ? t('收起列表') : t('选择模型')}
                                        </Button>
                                    </div>

                                    {activeFetchedModels.pickerOpen ? (
                                        <>
                                            <TextInput
                                                type="search"
                                                ariaLabel={t('筛选模型')}
                                                placeholder={t('搜索模型 ID 或名称 (共 {count} 个)...', {
                                                    count: activeFetchedModels.result.models.length,
                                                })}
                                                value={activeFetchedModels.searchQuery}
                                                onInput={(val) =>
                                                    updateActiveFetchedState((prev) => ({
                                                        ...prev,
                                                        searchQuery: val,
                                                    }))
                                                }
                                                onChange={(val) =>
                                                    updateActiveFetchedState((prev) => ({
                                                        ...prev,
                                                        searchQuery: val,
                                                    }))
                                                }
                                            />
                                            {filteredModels.length === 0 ? (
                                                <div class="ag-model-picker-empty">
                                                    {t('未找到匹配「{query}」的模型，可直接在上方手动输入 Model ID', {
                                                        query: activeFetchedModels.searchQuery,
                                                    })}
                                                </div>
                                            ) : (
                                                <div class="ag-model-picker-list ag-thin-scroll">
                                                    {filteredModels
                                                        .slice(0, MAX_RENDERED_MODEL_OPTIONS)
                                                        .map((model) => {
                                                            const isSelected = model.id === activeConn.model;
                                                            const ctxLabel = formatModelContextLength(
                                                                model.contextLength,
                                                            );
                                                            return (
                                                                <button
                                                                    key={model.id}
                                                                    type="button"
                                                                    class={
                                                                        isSelected
                                                                            ? 'ag-model-option ag-model-option-active'
                                                                            : 'ag-model-option'
                                                                    }
                                                                    onClick={() =>
                                                                        handleSelectFetchedModel(model)
                                                                    }
                                                                >
                                                                    <div class="ag-model-option-main">
                                                                        <span class="ag-model-option-id ag-mono">
                                                                            {model.id}
                                                                        </span>
                                                                        {model.displayName ? (
                                                                            <span class="ag-model-option-sub">
                                                                                {model.displayName}
                                                                            </span>
                                                                        ) : null}
                                                                    </div>
                                                                    <div class="ag-model-option-meta">
                                                                        {model.ownedBy ? (
                                                                            <Badge tone="neutral">
                                                                                {model.ownedBy}
                                                                            </Badge>
                                                                        ) : null}
                                                                        {ctxLabel ? (
                                                                            <Badge
                                                                                tone="primary"
                                                                                className="ag-mono"
                                                                            >
                                                                                {ctxLabel}
                                                                            </Badge>
                                                                        ) : null}
                                                                        {isSelected ? (
                                                                            <span class="ag-model-option-check">
                                                                                <IconCheck size={14} />
                                                                            </span>
                                                                        ) : null}
                                                                    </div>
                                                                </button>
                                                            );
                                                        })}
                                                    {filteredModels.length > MAX_RENDERED_MODEL_OPTIONS ? (
                                                        <div class="ag-model-picker-more">
                                                            {t('已展示前 {shown} 项，共 {total} 项匹配；请输入关键词缩小范围', {
                                                                shown: MAX_RENDERED_MODEL_OPTIONS,
                                                                total: filteredModels.length,
                                                            })}
                                                        </div>
                                                    ) : null}
                                                </div>
                                            )}
                                        </>
                                    ) : null}
                                </div>
                            )
                        ) : null}

                        <div class="ag-row-wrap">
                            <Button
                                variant="primary"
                                loading={testing}
                                icon={<IconPlay size={14} />}
                                onClick={() => void handleTestConnection()}
                            >
                                {t('测试连通与缓存')}
                            </Button>
                            <ToggleSwitch
                                checked={activeConn.stream}
                                onChange={(stream) => mutateActiveConn((c) => ({ ...c, stream }))}
                                label={t('开启流式输出（打字机效果）')}
                            />
                        </div>

                        {testResult ? (
                            <div
                                class={
                                    testResult.ok
                                        ? 'ag-banner ag-banner-success'
                                        : 'ag-banner ag-banner-error'
                                }
                            >
                                <div class="ag-row-wrap">
                                    <span>{testResult.message}</span>
                                    <Badge tone="neutral" className="ag-mono">
                                        {testResult.latencyMs} ms
                                    </Badge>
                                    {testResult.cacheSupport ? (
                                        <Badge tone="primary">{testResult.cacheSupport}</Badge>
                                    ) : null}
                                </div>
                            </div>
                        ) : null}
                    </div>
                </Card>

                {/* Caching, Concurrency, Request Strategy & Preset Linking */}
                <Card title={t('缓存、并发与兼容性设置')}>
                    <div class="ag-stack-v">
                        <div class="ag-grid-2">
                            <FormField
                                label={t('提示词缓存策略')}
                                hint={t('cachePolicy · 自动缓存保持开头稳定；显式断点为 Claude 注入缓存标记')}
                            >
                                <SelectInput<CachePolicy>
                                    value={activeConn.cachePolicy}
                                    options={[
                                        { value: 'auto_prefix', label: t('自动前缀缓存（OpenAI / DeepSeek / Gemini）') },
                                        { value: 'anthropic_explicit', label: t('显式缓存断点（Anthropic Claude）') },
                                        { value: 'none', label: t('关闭缓存优化') },
                                    ]}
                                    onChange={(cachePolicy) =>
                                        mutateActiveConn((c) => ({ ...c, cachePolicy }))
                                    }
                                />
                            </FormField>

                            <FormField
                                label={t('最大缓存断点数')}
                                hint={t('maxCacheBreakpoints · 范围 0-4，仅显式缓存模式生效')}
                            >
                                <TextInput
                                    type="number"
                                    min={0}
                                    max={4}
                                    step={1}
                                    value={maxBreakpointsDraft.value}
                                    onInput={maxBreakpointsDraft.onInput}
                                    onChange={maxBreakpointsDraft.onChange}
                                />
                            </FormField>

                            <FormField
                                label={t('最大同时请求数')}
                                hint={t('maxConcurrency · 限制同时运行的后台任务与请求数 (1-100)')}
                            >
                                <TextInput
                                    type="number"
                                    min={1}
                                    max={100}
                                    step={1}
                                    value={maxConcDraft.value}
                                    onInput={maxConcDraft.onInput}
                                    onChange={maxConcDraft.onChange}
                                />
                            </FormField>

                            <FormField
                                label={t('出错自动重试次数')}
                                hint={t('roundMaxRetries · 遇到断流、空回复时自动重试的次数（0 表示关闭）')}
                            >
                                <TextInput
                                    type="number"
                                    ariaLabel={t('单拍自动重试次数')}
                                    min={0}
                                    max={10}
                                    step={1}
                                    value={roundMaxRetriesDraft.value}
                                    onInput={roundMaxRetriesDraft.onInput}
                                    onChange={roundMaxRetriesDraft.onChange}
                                />
                            </FormField>

                            <FormField
                                label={t('消息合并兼容模式')}
                                hint={t('promptPostProcessing · 当接口对消息角色顺序有严格要求时使用')}
                            >
                                <SelectInput<NonNullable<ApiConnection['promptPostProcessing']>>
                                    value={activeConn.promptPostProcessing ?? 'none'}
                                    options={[
                                        { value: 'none', label: t('不合并（保持默认结构）') },
                                        { value: 'merge', label: t('合并相邻同角色消息 (merge)') },
                                        { value: 'semi', label: t('半严格交替 (semi)') },
                                        { value: 'strict', label: t('严格 user / assistant 交替 (strict)') },
                                        { value: 'single', label: t('全部合并为单条消息 (single)') },
                                    ]}
                                    onChange={(promptPostProcessing) =>
                                        mutateActiveConn((c) => ({ ...c, promptPostProcessing }))
                                    }
                                />
                            </FormField>

                            <FormField
                                label={t('关联预设')}
                                hint={t('linkedPreset · 可选，记录与此模型搭配使用的推荐预设')}
                            >
                                <SelectInput
                                    value={activeConn.linkedPreset ?? ''}
                                    options={linkedPresetOptions}
                                    onChange={(linkedPreset) =>
                                        mutateActiveConn((c) => ({ ...c, linkedPreset }))
                                    }
                                />
                            </FormField>
                        </div>

                        <FormField
                            label={t('系统提示词兼容方式')}
                            hint={t('systemInstructionMode · 部分接口不支持 system 消息时，可转为 user 或 model 消息')}
                        >
                            <SelectInput<SystemInstructionMode>
                                ariaLabel={t('系统指令兼容模式')}
                                value={activeConn.systemInstructionMode ?? 'native'}
                                options={[
                                    { value: 'native', label: t('默认（保留原生系统提示词）') },
                                    { value: 'user', label: t('全部转换为 user 消息') },
                                    { value: 'model', label: t('全部转换为 model / assistant 消息') },
                                ]}
                                onChange={(systemInstructionMode) =>
                                    mutateActiveConn((c) => ({ ...c, systemInstructionMode }))
                                }
                            />
                        </FormField>

                        <ToggleSwitch
                            checked={Boolean(activeConn.strictToolLoop)}
                            onChange={(strictToolLoop) =>
                                mutateActiveConn((c) => ({ ...c, strictToolLoop }))
                            }
                            label={t('强约束工具闭环（防模型跳过工具或早停）')}
                            description={t('开启后强制模型按规范调用工具，并拦截重复空转，避免弱模型中途停笔')}
                        />
                    </div>
                </Card>

                {/* Sampling Parameters */}
                <Card title={t('上下文长度与采样参数')}>
                    <div class="ag-grid-3">
                        <FormField label={t('上下文长度上限')} hint="Context Size">
                            <TextInput
                                type="number"
                                min={1}
                                max={10000000}
                                step={1024}
                                value={contextSizeDraft.value}
                                onInput={contextSizeDraft.onInput}
                                onChange={contextSizeDraft.onChange}
                            />
                        </FormField>

                        <FormField label={t('单次最大回复字数')} hint="Max Tokens">
                            <TextInput
                                type="number"
                                min={1}
                                max={1000000}
                                step={256}
                                value={maxTokensDraft.value}
                                onInput={maxTokensDraft.onInput}
                                onChange={maxTokensDraft.onChange}
                            />
                        </FormField>

                        <FormField label={t('随机度 (Temperature)')} hint="0 - 2">
                            <TextInput
                                type="number"
                                min={0}
                                max={2}
                                step={0.05}
                                value={temperatureDraft.value}
                                onInput={temperatureDraft.onInput}
                                onChange={temperatureDraft.onChange}
                            />
                        </FormField>

                        <FormField label={t('核采样 (Top P)')} hint="0 - 1">
                            <TextInput
                                type="number"
                                min={0}
                                max={1}
                                step={0.05}
                                value={topPDraft.value}
                                onInput={topPDraft.onInput}
                                onChange={topPDraft.onChange}
                            />
                        </FormField>

                        <FormField label={t('候选词上限 (Top K)')} hint={t('0 = 关闭')}>
                            <TextInput
                                type="number"
                                min={0}
                                max={1000000}
                                step={1}
                                value={topKDraft.value}
                                onInput={topKDraft.onInput}
                                onChange={topKDraft.onChange}
                            />
                        </FormField>

                        <FormField label={t('频率惩罚 (Frequency Penalty)')} hint="-2 - 2">
                            <TextInput
                                type="number"
                                min={-2}
                                max={2}
                                step={0.05}
                                value={freqPenaltyDraft.value}
                                onInput={freqPenaltyDraft.onInput}
                                onChange={freqPenaltyDraft.onChange}
                            />
                        </FormField>

                        <FormField label={t('话题新颖度 (Presence Penalty)')} hint="-2 - 2">
                            <TextInput
                                type="number"
                                min={-2}
                                max={2}
                                step={0.05}
                                value={presPenaltyDraft.value}
                                onInput={presPenaltyDraft.onInput}
                                onChange={presPenaltyDraft.onChange}
                            />
                        </FormField>
                    </div>
                </Card>

                {/* Custom Headers / Body / Exclude YAML Editors */}
                <Card
                    title={t('高级请求参数扩展 (YAML / JSON)')}
                    subtitle={t('支持标准 YAML 或 JSON 键值对；留空则不附带')}
                >
                    <div class="ag-stack-v">
                        <YamlRecordEditor
                            resetKey={`${activeConn.id}:headers`}
                            label={t('自定义请求头 (includeHeaders)')}
                            hint={t('示例：HTTP-Referer: https://sillytavern.local')}
                            placeholder="HTTP-Referer: https://sillytavern.local"
                            record={activeConn.includeHeaders}
                            onCommit={(includeHeaders) =>
                                mutateActiveConn((c) => ({ ...c, includeHeaders }))
                            }
                        />
                        <YamlRecordEditor
                            resetKey={`${activeConn.id}:includeBody`}
                            label={t('附加请求参数 (includeBody)')}
                            hint={
                                activeConn.providerFormat === 'gemini'
                                    ? t('示例：generationConfig.thinkingConfig.includeThoughts: true')
                                    : t('示例：reasoning_effort: medium')
                            }
                            placeholder={
                                activeConn.providerFormat === 'gemini'
                                    ? 'generationConfig:\n  thinkingConfig:\n    includeThoughts: true'
                                    : 'reasoning_effort: medium'
                            }
                            record={activeConn.includeBody}
                            onCommit={(includeBody) =>
                                mutateActiveConn((c) => ({ ...c, includeBody }))
                            }
                        />
                        <YamlRecordEditor
                            resetKey={`${activeConn.id}:excludeBody`}
                            label={t('排除默认请求参数 (excludeBody)')}
                            hint={t('设为 true 的字段将从请求中移除（如 frequency_penalty: true）')}
                            placeholder="frequency_penalty: true"
                            record={activeConn.excludeBody}
                            onCommit={(excludeBody) =>
                                mutateActiveConn((c) => ({ ...c, excludeBody }))
                            }
                        />
                    </div>
                </Card>
            </div>
        </div>
    ) : (
        <EmptyState
            icon={<IconPlug size={22} />}
            title={t('请选择或创建 API 连接')}
        />
    );

    return (
        <>
            <MasterDetailLayout
                master={masterPane}
                detail={detailPane}
                detailOpen={detailOpen}
                onDetailOpenChange={setDetailOpen}
                detailTitle={activeConn?.name ?? t('API 连接配置')}
                isMobile={isMobile}
                emptyDetailTitle={t('请选择左侧 API 连接')}
            />

            <ShadowModal
                open={importOpen}
                title={t('导入 API 连接配置 JSON')}
                maxWidth="560px"
                onClose={() => setImportOpen(false)}
                footer={
                    <Button variant="secondary" onClick={() => setImportOpen(false)}>
                        {t('关闭弹窗')}
                    </Button>
                }
            >
                <div class="ag-stack-v">
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept=".json,application/json"
                        style={{ display: 'none' }}
                        onChange={handleImportFile}
                    />
                    <div class="ag-row-wrap">
                        <Button
                            size="sm"
                            variant="secondary"
                            icon={<IconImport size={14} />}
                            onClick={() => fileInputRef.current?.click()}
                        >
                            {t('选择 JSON 文件')}
                        </Button>
                        <Button
                            size="sm"
                            variant="primary"
                            disabled={!importText.trim()}
                            onClick={() => runImportConnections(importText)}
                        >
                            {t('解析并合并连接')}
                        </Button>
                    </div>
                    <CodeEditor
                        label={t('粘贴 st-agentic-connections JSON')}
                        languageHint="json"
                        rows={7}
                        minHeight="150px"
                        showToolbar={false}
                        placeholder='{"format":"st-agentic-connections","version":1,"connections":{...}}'
                        value={importText}
                        onChange={setImportText}
                    />
                    {importError ? <div class="ag-banner ag-banner-error">{importError}</div> : null}
                </div>
            </ShadowModal>
        </>
    );
}
