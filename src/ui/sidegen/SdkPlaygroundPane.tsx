import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
    SideClueDelivery,
    SideGenOnceOptions,
    SideGenResult,
    SideGenSendOptions,
} from '@/core/types';
import {
    Badge,
    Button,
    FormField,
    SelectInput,
    TextAreaInput,
    TextInput,
    ToggleSwitch,
} from '@/ui/components';
import {
    IconClose,
    IconCode,
    IconCopy,
    IconPlay,
} from '@/ui/components/Icons';
import type { AppStore } from '@/ui/store';
import {
    DELIVERY_SELECT_OPTIONS,
    copyTextSafe,
    formatDurationMs,
    formatErrorMessage,
    formatTokenCount,
    parseKeywordsInput,
    useSideGenStoreSlice,
} from './sidegen-helpers';

export interface SdkPlaygroundPaneProps {
    store: AppStore;
    isMobile: boolean;
}

type SdkMode = 'send' | 'runOnce';

const SDK_MODE_OPTIONS: readonly { value: SdkMode; label: string }[] = [
    { value: 'send', label: '向已有支线对话发消息 (send)' },
    { value: 'runOnce', label: '单次临时调用，不留记录 (runOnce)' },
];

const CUSTOM_SESSION_SENTINEL = '__custom__';

function computeCacheRateLabel(usage: SideGenResult['usage']): string | null {
    if (!usage || !Number.isFinite(usage.inputTokens) || usage.inputTokens <= 0) {
        return null;
    }
    const pct = Math.max(0, Math.min(100, (usage.cachedTokens / usage.inputTokens) * 100));
    return `${pct.toFixed(1)}%`;
}

export function SdkPlaygroundPane({ store, isMobile }: SdkPlaygroundPaneProps) {
    const sideSessions = useSideGenStoreSlice(store, (s) => s.sideSessions);
    const settings = useSideGenStoreSlice(store, (s) => s.settings);
    const activeTarget = useSideGenStoreSlice(store, (s) => s.activeTarget);
    const deepLink = useSideGenStoreSlice(store, (s) => s.deepLink);
    const defaultDelivery = settings.offMainline?.defaultDelivery ?? 'radar_hint';

    const [mode, setMode] = useState<SdkMode>(() =>
        sideSessions.length > 0 ? 'send' : 'runOnce',
    );
    const [selectedSessionId, setSelectedSessionId] = useState<string>(
        () => sideSessions[0]?.id ?? CUSTOM_SESSION_SENTINEL,
    );
    const [customSessionId, setCustomSessionId] = useState<string>('phone:linwan');
    const lastDeepLinkRef = useRef<typeof deepLink>(null);

    useEffect(() => {
        if (!deepLink || deepLink === lastDeepLinkRef.current) {
            return;
        }
        if (deepLink.sideSessionId) {
            lastDeepLinkRef.current = deepLink;
            setMode('send');
            if (sideSessions.some((s) => s.id === deepLink.sideSessionId)) {
                setSelectedSessionId(deepLink.sideSessionId);
            } else {
                setSelectedSessionId(CUSTOM_SESSION_SENTINEL);
                setCustomSessionId(deepLink.sideSessionId);
            }
        }
    }, [deepLink, sideSessions]);
    const [systemPrompt, setSystemPrompt] = useState<string>(
        '你是不在主线现场的线外 NPC，仅基于已知信息简洁回复，不泄露未告知主线的私密设定。',
    );
    const [prompt, setPrompt] = useState<string>(
        '今晚十点老码头灯塔下见，把备用门禁卡带上。',
    );
    const [mainChatDepthText, setMainChatDepthText] = useState<string>('4');
    const [includeVars, setIncludeVars] = useState<boolean>(false);
    const [connectionId, setConnectionId] = useState<string>('inherit');

    // Optional `/side/*` bridge configuration for `runOnce()`.
    const [enableBridge, setEnableBridge] = useState<boolean>(false);
    const [bridgePath, setBridgePath] = useState<string>('/side/playground-note.md');
    const [bridgeDelivery, setBridgeDelivery] = useState<SideClueDelivery>(defaultDelivery);
    const [bridgeTitle, setBridgeTitle] = useState<string>('调试生成笔记');
    const [bridgeKeywordsText, setBridgeKeywordsText] = useState<string>('老码头, 灯塔');

    // Live execution state.
    const [running, setRunning] = useState<boolean>(false);
    const [lastResult, setLastResult] = useState<SideGenResult | null>(null);
    const [lastError, setLastError] = useState<string | null>(null);
    const abortControllerRef = useRef<AbortController | null>(null);

    // Abort in-flight request on unmount.
    useEffect(() => {
        return () => {
            abortControllerRef.current?.abort('unmount');
            abortControllerRef.current = null;
        };
    }, []);

    // Keep session selection synced when sessions list changes.
    useEffect(() => {
        if (sideSessions.length === 0) {
            return;
        }
        if (
            selectedSessionId !== CUSTOM_SESSION_SENTINEL
            && !sideSessions.some((s) => s.id === selectedSessionId)
        ) {
            setSelectedSessionId(sideSessions[0].id);
        }
    }, [selectedSessionId, sideSessions]);

    const effectiveSessionId = useMemo(() => {
        if (selectedSessionId === CUSTOM_SESSION_SENTINEL || sideSessions.length === 0) {
            return customSessionId.trim();
        }
        return selectedSessionId;
    }, [customSessionId, selectedSessionId, sideSessions.length]);

    const parsedDepth = useMemo(() => {
        const trimmed = mainChatDepthText.trim();
        if (!trimmed) {
            return 0;
        }
        const n = Number(trimmed);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    }, [mainChatDepthText]);

    const parsedBridgeKeywords = useMemo(
        () => parseKeywordsInput(bridgeKeywordsText),
        [bridgeKeywordsText],
    );

    const sessionOptions = useMemo(() => {
        const opts = sideSessions.map((ss) => ({
            value: ss.id,
            label: `${ss.id} (${ss.title})`,
        }));
        opts.push({
            value: CUSTOM_SESSION_SENTINEL,
            label: sideSessions.length === 0
                ? '手动输入对话 ID（当前暂无支线对话）'
                : '手动输入其他对话 ID…',
        });
        return opts;
    }, [sideSessions]);

    const connectionOptions = useMemo(
        () => [
            { value: 'inherit', label: '跟随主连接' },
            ...Object.values(settings.connections).map((conn) => ({
                value: conn.id,
                label: `${conn.name}${conn.model ? ` (${conn.model})` : ''}`,
            })),
        ],
        [settings.connections],
    );

    const generatedSnippet = useMemo(() => {
        if (mode === 'runOnce') {
            const lines: string[] = ['const res = await Agentic.sideGen.runOnce({'];
            if (systemPrompt.trim()) {
                lines.push(`  systemPrompt: ${JSON.stringify(systemPrompt.trim())},`);
            }
            lines.push(`  prompt: ${JSON.stringify(prompt)},`);
            if (parsedDepth > 0) {
                lines.push(`  mainChatDepth: ${parsedDepth},`);
            }
            if (includeVars) {
                lines.push('  includeVars: true,');
            }
            if (connectionId && connectionId !== 'inherit') {
                lines.push(`  connectionId: ${JSON.stringify(connectionId)},`);
            }
            if (enableBridge && bridgePath.trim()) {
                lines.push('  bridge: {');
                lines.push(`    path: ${JSON.stringify(bridgePath.trim())},`);
                lines.push(`    delivery: ${JSON.stringify(bridgeDelivery)},`);
                if (bridgeTitle.trim()) {
                    lines.push(`    title: ${JSON.stringify(bridgeTitle.trim())},`);
                }
                if (parsedBridgeKeywords.length > 0) {
                    lines.push(`    keywords: ${JSON.stringify(parsedBridgeKeywords)},`);
                }
                lines.push('  },');
            }
            lines.push('});');
            return lines.join('\n');
        }

        const targetId = effectiveSessionId || 'phone:linwan';
        const optLines: string[] = [];
        if (parsedDepth > 0) {
            optLines.push(`  mainChatDepth: ${parsedDepth},`);
        }
        if (includeVars) {
            optLines.push('  includeVars: true,');
        }
        if (connectionId && connectionId !== 'inherit') {
            optLines.push(`  connectionId: ${JSON.stringify(connectionId)},`);
        }

        if (optLines.length === 0) {
            return `const res = await Agentic.sideGen.send(${JSON.stringify(targetId)}, ${JSON.stringify(prompt)});`;
        }

        return [
            `const res = await Agentic.sideGen.send(${JSON.stringify(targetId)}, ${JSON.stringify(prompt)}, {`,
            ...optLines,
            '});',
        ].join('\n');
    }, [
        bridgeDelivery,
        bridgePath,
        bridgeTitle,
        connectionId,
        effectiveSessionId,
        enableBridge,
        includeVars,
        mode,
        parsedBridgeKeywords,
        parsedDepth,
        prompt,
        systemPrompt,
    ]);

    const runtime = store.getSideGenRuntime();
    const hasConfiguredConnection = Object.keys(settings.connections).length > 0;

    const handleCopySnippet = async () => {
        const ok = await copyTextSafe(generatedSnippet);
        store.pushToast(
            ok ? '已复制调用代码' : '复制失败，请手动选中复制',
            ok ? 'success' : 'warning',
        );
    };

    const handleAbort = () => {
        abortControllerRef.current?.abort('user_cancelled');
    };

    const handleRun = async () => {
        if (running) {
            return;
        }
        const activeRuntime = store.getSideGenRuntime();
        if (!activeRuntime) {
            setLastError(
                '支线运行时尚未接入当前控制台（如预览状态）。你仍可调整参数并点击「复制调用代码」粘贴到角色卡脚本中使用。',
            );
            store.pushToast('支线运行时未就绪', 'warning');
            return;
        }

        if (!prompt.trim()) {
            setLastError('请输入消息内容后再运行。');
            return;
        }

        if (mode === 'send' && !effectiveSessionId) {
            setLastError('请先选择或输入目标支线对话 ID，或切换为单次临时调用模式。');
            return;
        }

        if (mode === 'runOnce' && enableBridge && !bridgePath.trim().startsWith('/side/')) {
            setLastError('暗线笔记路径必须以 /side/ 开头（例如 /side/note.md）。');
            return;
        }

        const controller = new AbortController();
        abortControllerRef.current = controller;
        setRunning(true);
        setLastError(null);

        try {
            let result: SideGenResult;
            if (mode === 'runOnce') {
                const opts: SideGenOnceOptions = {
                    prompt,
                    ...(systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
                    ...(connectionId !== 'inherit' ? { connectionId } : {}),
                    ...(parsedDepth > 0 ? { mainChatDepth: parsedDepth } : {}),
                    ...(includeVars ? { includeVars: true } : {}),
                    ...(enableBridge && bridgePath.trim()
                        ? {
                            bridge: {
                                path: bridgePath.trim(),
                                delivery: bridgeDelivery,
                                ...(bridgeTitle.trim() ? { title: bridgeTitle.trim() } : {}),
                                ...(parsedBridgeKeywords.length > 0
                                    ? { keywords: parsedBridgeKeywords }
                                    : {}),
                            },
                        }
                        : {}),
                    signal: controller.signal,
                };
                result = await activeRuntime.runOnce(opts);
            } else {
                const sendOpts: SideGenSendOptions = {
                    ...(connectionId !== 'inherit' ? { connectionId } : {}),
                    ...(parsedDepth > 0 ? { mainChatDepth: parsedDepth } : {}),
                    ...(includeVars ? { includeVars: true } : {}),
                    signal: controller.signal,
                };
                result = await activeRuntime.send(effectiveSessionId, prompt, sendOpts);
            }

            setLastResult(result);
            await store.refreshSideGenState(activeTarget);
            store.pushToast(
                mode === 'runOnce'
                    ? `runOnce() 执行完成 (${formatDurationMs(result.durationMs)})`
                    : `send("${effectiveSessionId}") 执行完成 (${formatDurationMs(result.durationMs)})`,
                'success',
            );
        } catch (err) {
            const msg = formatErrorMessage(err);
            setLastError(msg);
            store.pushToast(`接口调试失败：${msg}`, 'error');
        } finally {
            abortControllerRef.current = null;
            setRunning(false);
        }
    };

    const handleJumpToBridgedClue = (path: string) => {
        store.setSideGenSubTab('clues');
        if (isMobile) {
            store.openSideClue(path);
        } else {
            store.setSelectedSideCluePath(path);
        }
    };

    const resultCacheRate = computeCacheRateLabel(lastResult?.usage);

    return (
        <div class="ag-view-scroll ag-thin-scroll">
            <div class="ag-stack-v">
                {!runtime ? (
                    <div class="ag-banner ag-banner-warning">
                        当前尚未连接支线运行时（如独立 UI 预览）。你可以先调整参数并一键复制{' '}
                        <code class="ag-mono">Agentic.sideGen.*</code> 代码；实际运行需先连接运行时并配置 API。
                    </div>
                ) : !hasConfiguredConnection ? (
                    <div class="ag-banner ag-banner-warning">
                        尚未检测到可用的 API 连接，请先在「API 连接」页签配置模型连接后再调试。
                    </div>
                ) : null}

                <div class="ag-grid-2">
                    <FormField label="调用方式">
                        <SelectInput<SdkMode>
                            ariaLabel="调用方式"
                            value={mode}
                            options={SDK_MODE_OPTIONS}
                            disabled={running}
                            onChange={(nextMode) => {
                                setMode(nextMode);
                                setLastError(null);
                            }}
                        />
                    </FormField>

                    <FormField label="API 连接">
                        <SelectInput
                            ariaLabel="调试 API 连接"
                            value={connectionId}
                            options={connectionOptions}
                            disabled={running}
                            onChange={setConnectionId}
                        />
                    </FormField>
                </div>

                {mode === 'send' ? (
                    <div class="ag-stack-v">
                        <FormField
                            label="目标支线对话"
                            hint="在独立支线对话中交流，不占用主聊天上下文"
                        >
                            <SelectInput
                                ariaLabel="目标支线对话"
                                value={
                                    sideSessions.length === 0
                                        ? CUSTOM_SESSION_SENTINEL
                                        : selectedSessionId
                                }
                                options={sessionOptions}
                                disabled={running}
                                onChange={setSelectedSessionId}
                            />
                        </FormField>

                        {(selectedSessionId === CUSTOM_SESSION_SENTINEL
                            || sideSessions.length === 0) ? (
                            <FormField
                                label="手动指定对话 ID"
                                hint={
                                    sideSessions.length === 0
                                        ? '提示：请先在「支线对话」页签新建对话，或切换为单次临时调用。'
                                        : '输入已有的支线对话 ID'
                                }
                            >
                                <TextInput
                                    ariaLabel="手动指定对话 ID"
                                    value={customSessionId}
                                    placeholder="例如：phone:linwan"
                                    disabled={running}
                                    onInput={setCustomSessionId}
                                />
                            </FormField>
                        ) : null}
                    </div>
                ) : (
                    <FormField
                        label="系统设定"
                        hint="仅本次临时调用生效，不留历史记录"
                    >
                        <TextAreaInput
                            ariaLabel="系统设定"
                            value={systemPrompt}
                            rows={3}
                            placeholder="描述支线角色设定与信息隔离要求…"
                            disabled={running}
                            onInput={setSystemPrompt}
                        />
                    </FormField>
                )}

                <FormField label="输入内容" required>
                    <TextAreaInput
                        ariaLabel="输入内容"
                        value={prompt}
                        rows={3}
                        placeholder="输入发给 AI 的消息内容…"
                        disabled={running}
                        onInput={setPrompt}
                    />
                </FormField>

                <div class="ag-grid-2">
                    <FormField
                        label="附带主聊天最近几条消息"
                        hint="mainChatDepth · 设为 0 表示完全不附带主聊天内容"
                    >
                        <TextInput
                            ariaLabel="附带主聊天消息条数"
                            type="number"
                            min={0}
                            max={50}
                            value={mainChatDepthText}
                            disabled={running}
                            onInput={setMainChatDepthText}
                        />
                    </FormField>

                    <div style={{ display: 'flex', alignItems: 'center' }}>
                        <ToggleSwitch
                            checked={includeVars}
                            disabled={running}
                            label="附带当前变量数据"
                            description="includeVars · 只读附带当前分支的变量快照 (/state/variables.json)"
                            onChange={setIncludeVars}
                        />
                    </div>
                </div>

                {mode === 'runOnce' ? (
                    <div class="ag-stack-v">
                        <ToggleSwitch
                            checked={enableBridge}
                            disabled={running}
                            label="将本次结果自动存为暗线笔记"
                            description="开启后按所选可见方式写入当前分支的 /side/* 笔记"
                            onChange={setEnableBridge}
                        />

                        {enableBridge ? (
                            <div
                                class="ag-stack-v"
                                style={{
                                    padding: '12px',
                                    borderRadius: '10px',
                                    border: '1px solid var(--border)',
                                    background: 'var(--content)',
                                }}
                            >
                                <div class="ag-grid-2">
                                    <FormField label="暗线笔记路径 (/side/*)" required>
                                        <TextInput
                                            ariaLabel="暗线笔记路径"
                                            value={bridgePath}
                                            placeholder="/side/playground-note.md"
                                            disabled={running}
                                            onInput={setBridgePath}
                                        />
                                    </FormField>
                                    <FormField label="AI 如何看到这条笔记">
                                        <SelectInput<SideClueDelivery>
                                            ariaLabel="暗线笔记可见方式"
                                            value={bridgeDelivery}
                                            options={DELIVERY_SELECT_OPTIONS}
                                            disabled={running}
                                            onChange={setBridgeDelivery}
                                        />
                                    </FormField>
                                </div>
                                <div class="ag-grid-2">
                                    <FormField label="笔记标题">
                                        <TextInput
                                            ariaLabel="暗线笔记标题"
                                            value={bridgeTitle}
                                            placeholder="可选"
                                            disabled={running}
                                            onInput={setBridgeTitle}
                                        />
                                    </FormField>
                                    <FormField label="触发关键词" hint="逗号分隔">
                                        <TextInput
                                            ariaLabel="暗线笔记关键词"
                                            value={bridgeKeywordsText}
                                            placeholder="例如：老码头, 灯塔"
                                            disabled={running}
                                            onInput={setBridgeKeywordsText}
                                        />
                                    </FormField>
                                </div>
                            </div>
                        ) : null}
                    </div>
                ) : null}

                <div class="ag-row-wrap">
                    {running ? (
                        <Button
                            variant="danger"
                            size="sm"
                            icon={<IconClose size={14} />}
                            onClick={handleAbort}
                        >
                            停止调试
                        </Button>
                    ) : (
                        <Button
                            variant="primary"
                            size="sm"
                            icon={<IconPlay size={14} />}
                            onClick={() => {
                                void handleRun();
                            }}
                        >
                            运行调试
                        </Button>
                    )}

                    <Button
                        variant="secondary"
                        size="sm"
                        icon={<IconCopy size={14} />}
                        onClick={() => {
                            void handleCopySnippet();
                        }}
                    >
                        复制调用代码
                    </Button>
                </div>

                {/* Generated Author SDK Snippet */}
                <div class="ag-stack-v" style={{ gap: '6px' }}>
                    <div
                        class="ag-row"
                        style={{
                            justifyContent: 'space-between',
                            fontSize: '12px',
                            color: 'var(--muted-foreground)',
                        }}
                    >
                        <span class="ag-row" style={{ gap: '6px', fontWeight: 600 }}>
                            <IconCode size={14} />
                            <span>角色卡脚本调用代码（可直接粘贴使用）</span>
                        </span>
                    </div>
                    <pre class="ag-pre" style={{ color: 'var(--primary)' }}>
                        {generatedSnippet}
                    </pre>
                </div>

                {/* Error Feedback */}
                {lastError ? (
                    <div class="ag-banner ag-banner-error" role="alert">
                        {lastError}
                    </div>
                ) : null}

                {/* Live Execution Output */}
                {lastResult ? (
                    <div class="ag-stack-v" style={{ gap: '8px' }}>
                        <div class="ag-row-wrap" style={{ gap: '6px' }}>
                            <Badge tone="success">
                                耗时 {formatDurationMs(lastResult.durationMs)}
                            </Badge>
                            {lastResult.sessionId ? (
                                <Badge tone="primary">支线 {lastResult.sessionId}</Badge>
                            ) : (
                                <Badge tone="neutral">单次调用 · 不留记录</Badge>
                            )}
                            {lastResult.usage ? (
                                <Badge tone="neutral">
                                    输入 {formatTokenCount(lastResult.usage.inputTokens)} / 缓存{' '}
                                    {formatTokenCount(lastResult.usage.cachedTokens)} / 输出{' '}
                                    {formatTokenCount(lastResult.usage.outputTokens)} tok
                                    {resultCacheRate ? ` (${resultCacheRate})` : ''}
                                </Badge>
                            ) : null}
                            {lastResult.bridgedPath ? (
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => handleJumpToBridgedClue(lastResult.bridgedPath!)}
                                >
                                    已保存：{lastResult.bridgedPath} →
                                </Button>
                            ) : null}
                        </div>

                        <div class="ag-side-sdk-output" data-sdk-output="true">
                            {lastResult.text || '(空输出)'}
                        </div>
                    </div>
                ) : null}
            </div>
        </div>
    );
}
