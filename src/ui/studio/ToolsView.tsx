import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { resolveActivePreset } from '@/core/config';
import {
    createBuiltinTools,
    interpolateSlashCommand,
    schemaToCanonicalJsonSchema,
} from '@/core/tools';
import type {
    ClassifiedLoreEntry,
    CustomToolConfig,
    PipelinePhase,
    SlashToolParamDef,
    SlashToolParamType,
    TriggerRule,
} from '@/core/types';
import {
    Badge,
    Button,
    Card,
    CodeEditor,
    type CodeSnippet,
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
    IconArrowDown,
    IconArrowUp,
    IconCode,
    IconCopy,
    IconEdit,
    IconLayers,
    IconPlay,
    IconPlus,
    IconRefresh,
    IconTrash,
    IconWrench,
} from '@/ui/components/Icons';
import { t, useI18n } from '@/ui/i18n';
import {
    type ConsoleViewProps,
    type ToolTestResult,
    useAppStore,
    useAppStoreInstance,
} from '@/ui/store';
import {
    allocateUniqueId,
    copyTextToClipboard,
    moveArrayItem,
    useDraftString,
    useDraftTagList,
    withUpdatedAgent,
    withUpdatedTrigger,
} from './studio-helpers';

const JS_TOOL_SNIPPETS: readonly CodeSnippet[] = [
    { label: 'defineTool', insertText: 'export default defineTool({\n  name: \'\',\n  description: \'\',\n  parameters: z.object({}),\n  async execute(args, ctx) {\n    return \'ok\';\n  },\n});' },
    { label: 'z.object', insertText: 'z.object({ })' },
    { label: 'ctx.fs', insertText: 'await ctx.fs.read(\'/lorebooks/\')' },
    { label: 'ctx.vars', insertText: 'await ctx.vars.patch({})' },
    { label: 'attachMedia', insertText: 'await ctx.message.attachMedia({ type: \'image\', url })' },
    { label: 'ctx.signal', insertText: 'signal: ctx.signal' },
];

const DEFAULT_JS_TOOL_TEMPLATE = `export default defineTool({
  name: 'custom_helper',
  description: '自定义 JS 工具说明',
  parameters: z.object({
    query: z.string().describe('输入参数'),
  }),
  async execute(args, ctx) {
    // 透传 ctx.signal 支持 Swipe/停止即时中断
    return \`已处理: \${args.query} (锚定 #\${ctx.target.messageId}#\${ctx.target.swipeId})\`;
  },
});`;

function getScriptPhaseLabel(phase: PipelinePhase): string {
    switch (phase) {
        case 'before_turn':
            return t('1. 生成回复前');
        case 'main_turn':
            return t('2. 生成主回复时');
        case 'after_turn':
            return t('3. 生成回复后');
        case 'maintenance':
            return t('4. 历史过长整理时');
        default:
            return phase;
    }
}

type ToolSelection =
    | { kind: 'custom'; id: string }
    | { kind: 'script'; triggerId: string }
    | { kind: 'builtin'; name: string }
    | { kind: 'wi_lore'; vfsPath: string };

type ToolFilterKind = 'all' | 'custom' | 'script' | 'builtin';

interface SlashParamRowProps {
    toolId: string;
    param: SlashToolParamDef;
    index: number;
    total: number;
    onUpdate: (patch: Partial<SlashToolParamDef>) => void;
    onMove: (toIndex: number) => void;
    onDelete: () => void;
}

function SlashParamRow({
    toolId,
    param,
    index,
    total,
    onUpdate,
    onMove,
    onDelete,
}: SlashParamRowProps) {
    useI18n();
    const resetKey = `${toolId}:param:${index}`;
    const nameDraft = useDraftString(
        resetKey,
        param.name,
        (name) => onUpdate({ name }),
        { allowEmpty: false },
    );
    const descDraft = useDraftString(
        resetKey,
        param.description,
        (description) => onUpdate({ description }),
        { allowEmpty: true },
    );
    const enumDraft = useDraftTagList(
        resetKey,
        param.enumValues ?? [],
        (enumValues) => onUpdate({ enumValues }),
    );

    return (
        <div
            style={{
                border: '1px solid var(--border)',
                borderRadius: '10px',
                background: 'var(--card)',
                padding: '10px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                minWidth: 0,
            }}
        >
            <div class="ag-row-wrap" style={{ justifyContent: 'space-between' }}>
                <Badge tone="primary">{t('参数 #{index}', { index: index + 1 })}</Badge>
                <div class="ag-row-wrap">
                    <ToggleSwitch
                        checked={param.required !== false}
                        onChange={(required) => onUpdate({ required })}
                        label={t('必填')}
                    />
                    <Button
                        size="sm"
                        variant="secondary"
                        ariaLabel={t('上移参数')}
                        disabled={index === 0}
                        icon={<IconArrowUp size={14} />}
                        onClick={() => onMove(index - 1)}
                    />
                    <Button
                        size="sm"
                        variant="secondary"
                        ariaLabel={t('下移参数')}
                        disabled={index >= total - 1}
                        icon={<IconArrowDown size={14} />}
                        onClick={() => onMove(index + 1)}
                    />
                    <Button
                        size="sm"
                        variant="danger"
                        ariaLabel={t('删除参数')}
                        icon={<IconTrash size={14} />}
                        onClick={onDelete}
                    />
                </div>
            </div>

            <div class="ag-grid-2">
                <FormField label={t('参数名称')} hint={t('在斜杠命令中用 {{名称}} 引用')} required>
                    <TextInput
                        className="ag-mono"
                        value={nameDraft.value}
                        placeholder={t('例如 prompt')}
                        onInput={nameDraft.onInput}
                        onChange={nameDraft.onChange}
                    />
                </FormField>

                <FormField label={t('参数类型')}>
                    <SelectInput<SlashToolParamType>
                        value={param.type}
                        options={[
                            { value: 'string', label: t('文本 (string)') },
                            { value: 'number', label: t('数字 (number)') },
                            { value: 'boolean', label: t('开关 (boolean)') },
                            { value: 'enum', label: t('下拉选项 (enum)') },
                        ]}
                        onChange={(type) => onUpdate({ type })}
                    />
                </FormField>
            </div>

            <FormField label={t('参数说明（给 AI 看）')}>
                <TextInput
                    value={descDraft.value}
                    placeholder={t('描述该参数用途')}
                    onInput={descDraft.onInput}
                    onChange={descDraft.onChange}
                />
            </FormField>

            {param.type === 'enum' ? (
                <FormField label={t('枚举候选值（逗号分隔）')}>
                    <TextInput
                        className="ag-mono"
                        value={enumDraft.value}
                        placeholder="portrait, landscape, square"
                        onInput={enumDraft.onInput}
                        onChange={enumDraft.onChange}
                    />
                </FormField>
            ) : null}
        </div>
    );
}

function buildSampleArgsForCustomTool(tool: CustomToolConfig): string {
    if (tool.kind === 'slash_bridge') {
        const obj: Record<string, unknown> = {};
        for (const p of tool.params ?? []) {
            if (p.defaultValue !== undefined) {
                obj[p.name] = p.defaultValue;
            } else if (p.type === 'number') {
                obj[p.name] = 1;
            } else if (p.type === 'boolean') {
                obj[p.name] = true;
            } else if (p.type === 'enum' && p.enumValues?.length) {
                obj[p.name] = p.enumValues[0];
            } else {
                obj[p.name] = `<${p.name}>`;
            }
        }
        return JSON.stringify(obj, null, 2);
    }
    return JSON.stringify({ sample: 'test_value' }, null, 2);
}

interface ToolListItemButtonProps {
    className: string;
    style?: Record<string, string | number>;
    toolKey: string;
    onClick: () => void;
    getContextMenu: () => ContextMenuDescriptor;
    children: ComponentChildren;
}

function ToolListItemButton({
    className,
    style,
    toolKey,
    onClick,
    getContextMenu,
    children,
}: ToolListItemButtonProps) {
    const ctxProps = useContextMenuTrigger(getContextMenu);
    return (
        <button
            type="button"
            class={className}
            style={style}
            data-tool-item-key={toolKey}
            onClick={onClick}
            {...ctxProps}
        >
            {children}
        </button>
    );
}

/**
 * View ⑥: Tools & Scripts (`tabId: 'tools'`).
 * Built-in tool reference, CRUD for JS `defineTool`, zero-code Slash Bridge builder,
 * `@@script` editors, scanned WI `@@tool`/`@@script` entries, and live sandbox test runner.
 */
export function ToolsView(props: Partial<ConsoleViewProps> = {}) {
    useI18n();
    const ctxStore = useAppStoreInstance();
    const detectedMobile = useIsMobileViewport();
    const store = props.store ?? ctxStore;
    const isMobile = props.isMobile ?? detectedMobile;

    const settings = useAppStore((s) => s.settings);
    const activeTarget = useAppStore((s) => s.activeTarget);
    const activePreset = resolveActivePreset(settings);

    const builtinTools = useMemo(() => createBuiltinTools(), []);
    const scriptRules = useMemo(
        () => activePreset.triggers.filter((t) => t.kind === 'script'),
        [activePreset.triggers],
    );

    const [filterKind, setFilterKind] = useState<ToolFilterKind>('all');
    const [searchQuery, setSearchQuery] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);
    const [wiToolEntries, setWiToolEntries] = useState<ClassifiedLoreEntry[]>([]);
    const [selection, setSelection] = useState<ToolSelection | null>(null);
    const [detailOpen, setDetailOpen] = useState(false);

    const [testArgsJson, setTestArgsJson] = useState('{\n  "positivePrompt": "1girl, ink wash bamboo courtyard",\n  "aspectRatio": "portrait"\n}');
    const [testResult, setTestResult] = useState<ToolTestResult | null>(null);
    const [testing, setTesting] = useState(false);

    const refreshWiTools = useCallback(async () => {
        try {
            const res = await store.services.listClassifiedLoreEntries(
                activePreset.wiRouterOverrides,
            );
            setWiToolEntries(
                res.entries.filter((e) =>
                    e.decorators.some((d) => d.name === '@@tool' || d.name === '@@script'),
                ),
            );
        } catch {
            setWiToolEntries([]);
        }
    }, [activePreset.wiRouterOverrides, store.services]);

    useEffect(() => {
        void refreshWiTools();
    }, [refreshWiTools]);

    useEffect(() => {
        if (!selection) {
            if (activePreset.customTools.length > 0) {
                setSelection({ kind: 'custom', id: activePreset.customTools[0].id });
            } else if (scriptRules.length > 0) {
                setSelection({ kind: 'script', triggerId: scriptRules[0].id });
            } else if (builtinTools.length > 0) {
                setSelection({ kind: 'builtin', name: builtinTools[0].name });
            }
            return;
        }
        if (
            selection.kind === 'custom'
            && !activePreset.customTools.some((t) => t.id === selection.id)
        ) {
            setSelection(
                activePreset.customTools[0]
                    ? { kind: 'custom', id: activePreset.customTools[0].id }
                    : { kind: 'builtin', name: builtinTools[0].name },
            );
        } else if (
            selection.kind === 'script'
            && !scriptRules.some((r) => r.id === selection.triggerId)
        ) {
            setSelection(
                scriptRules[0]
                    ? { kind: 'script', triggerId: scriptRules[0].id }
                    : activePreset.customTools[0]
                        ? { kind: 'custom', id: activePreset.customTools[0].id }
                        : { kind: 'builtin', name: builtinTools[0].name },
            );
        }
    }, [activePreset.customTools, builtinTools, scriptRules, selection]);

    const activeCustomTool =
        selection?.kind === 'custom'
            ? activePreset.customTools.find((t) => t.id === selection.id)
            : undefined;
    const activeScriptRule =
        selection?.kind === 'script'
            ? scriptRules.find((r) => r.id === selection.triggerId)
            : undefined;
    const activeBuiltinTool =
        selection?.kind === 'builtin'
            ? builtinTools.find((t) => t.name === selection.name)
            : undefined;
    const activeWiTool =
        selection?.kind === 'wi_lore'
            ? wiToolEntries.find((e) => e.vfsPath === selection.vfsPath)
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

    const mutateActiveCustom = (updater: (tool: CustomToolConfig) => CustomToolConfig) => {
        if (!activeCustomTool) {
            return;
        }
        mutatePreset((preset) => ({
            ...preset,
            customTools: preset.customTools.map((t) =>
                t.id === activeCustomTool.id ? updater(t) : t,
            ),
        }));
    };

    const mutateActiveScript = (updater: (rule: TriggerRule) => TriggerRule) => {
        if (!activeScriptRule) {
            return;
        }
        mutatePreset((preset) => ({
            ...preset,
            triggers: preset.triggers.map((t) =>
                t.id === activeScriptRule.id ? updater(t) : t,
            ),
        }));
    };

    const customResetKey = `${activePreset.id}:${activeCustomTool?.id ?? ''}`;
    const toolNameDraft = useDraftString(
        customResetKey,
        activeCustomTool?.name ?? '',
        (name) => mutateActiveCustom((t) => ({ ...t, name })),
        { allowEmpty: false },
    );
    const toolDescDraft = useDraftString(
        customResetKey,
        activeCustomTool?.description ?? '',
        (description) => mutateActiveCustom((t) => ({ ...t, description })),
        { allowEmpty: true },
    );
    const toolCodeDraft = useDraftString(
        customResetKey,
        activeCustomTool?.code ?? '',
        (code) => mutateActiveCustom((t) => ({ ...t, code })),
        { allowEmpty: true },
    );
    const commandTemplateDraft = useDraftString(
        customResetKey,
        activeCustomTool?.commandTemplate ?? '',
        (commandTemplate) => mutateActiveCustom((t) => ({ ...t, commandTemplate })),
        { allowEmpty: true },
    );

    const scriptResetKey = `${activePreset.id}:${activeScriptRule?.id ?? ''}`;
    const scriptLabelDraft = useDraftString(
        scriptResetKey,
        activeScriptRule?.label ?? '',
        (label) => mutateActiveScript((r) => ({ ...r, label })),
        { allowEmpty: false },
    );
    const scriptCodeDraft = useDraftString(
        scriptResetKey,
        activeScriptRule?.scriptCode ?? activeScriptRule?.instructionTemplate ?? '',
        (scriptCode) => mutateActiveScript((r) => ({ ...r, scriptCode })),
        { allowEmpty: true },
    );

    const handleAddCustomTool = (kind: 'js' | 'slash_bridge') => {
        const existingIds = activePreset.customTools.map((t) => t.id);
        const existingNames = activePreset.customTools.map((t) => t.name);
        const id = allocateUniqueId(
            kind === 'slash_bridge' ? 'slash_tool' : 'js_tool',
            existingIds,
            'tool',
        );
        const name = allocateUniqueId(
            kind === 'slash_bridge' ? 'slash_action' : 'custom_helper',
            existingNames,
            'custom_tool',
        );
        const created: CustomToolConfig =
            kind === 'slash_bridge'
                ? {
                    id,
                    name,
                    kind: 'slash_bridge',
                    description: t('执行酒馆斜杠命令并返回结果'),
                    enabled: true,
                    commandTemplate: '/echo {{text}}',
                    params: [
                        {
                            name: 'text',
                            type: 'string',
                            description: t('要发送的文本参数'),
                            required: true,
                        },
                    ],
                }
                : {
                    id,
                    name,
                    kind: 'js',
                    description: t('自定义 JS defineTool 工具'),
                    enabled: true,
                    allowNetwork: true,
                    code: DEFAULT_JS_TOOL_TEMPLATE.replace('custom_helper', name),
                };

        mutatePreset((preset) => ({
            ...preset,
            customTools: [...preset.customTools, created],
        }));
        setSelection({ kind: 'custom', id: created.id });
        setTestArgsJson(buildSampleArgsForCustomTool(created));
        setTestResult(null);
        if (isMobile) {
            setDetailOpen(true);
        }
        store.pushToast(t('已新增自定义工具：{name}', { name: created.name }), 'success');
    };

    const handleAddScriptRule = () => {
        const id = allocateUniqueId(
            'script_rule',
            activePreset.triggers.map((rule) => rule.id),
            'script',
        );
        const created: TriggerRule = {
            id,
            label: t('@@script 脚本 {index}', { index: scriptRules.length + 1 }),
            source: 'preset',
            phase: 'after_turn',
            order: 1,
            barrier: 'turn',
            agentProfileId: activePreset.mainAgentId,
            kind: 'script',
            decorator: '@@script',
            condition: { type: 'always' },
            instructionTemplate: t('确定性 JS 脚本任务（0 Token 消耗）'),
            scriptCode: `// 可用 ctx.fs / ctx.vars / ctx.message / ctx.st / ctx.target / ctx.signal
const prev = (await ctx.vars.get('turnCount')) ?? 0;
await ctx.vars.patch({ turnCount: Number(prev) + 1 });
return { ok: true, turnCount: Number(prev) + 1 };`,
            enabled: true,
        };
        mutatePreset((preset) => ({
            ...preset,
            triggers: [...preset.triggers, created],
        }));
        setSelection({ kind: 'script', triggerId: created.id });
        setTestArgsJson('{}');
        setTestResult(null);
        if (isMobile) {
            setDetailOpen(true);
        }
        store.pushToast(t('已新增脚本规则：{label}', { label: created.label }), 'success');
    };

    const runQuickSandboxTest = async (
        payload: CustomToolConfig | { name: string; code?: string; commandTemplate?: string },
        argsJson: string,
        label: string,
    ) => {
        if (testing) {
            return;
        }
        try {
            setTesting(true);
            const result = await store.services.testToolInSandbox(payload, argsJson, activeTarget);
            setTestResult(result);
            store.pushToast(
                result.ok
                    ? t('「{label}」沙箱测试通过', { label })
                    : t('「{label}」沙箱测试返回错误', { label }),
                result.ok ? 'success' : 'error',
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            setTestResult({
                ok: false,
                durationMs: 0,
                output: '',
                error: msg,
                target: activeTarget,
            });
            store.pushToast(t('测试执行异常：{error}', { error: msg }), 'error');
        } finally {
            setTesting(false);
        }
    };

    const toggleMainAgentTool = (toolName: string) => {
        const mainAgent = activePreset.agents[activePreset.mainAgentId];
        if (!mainAgent) {
            store.pushToast(t('当前预设缺少主智能体'), 'warning');
            return;
        }
        const enabledNow = mainAgent.enabledTools.includes(toolName);
        mutatePreset((preset) => ({
            ...preset,
            agents: withUpdatedAgent(preset.agents, preset.mainAgentId, (ag) => ({
                ...ag,
                enabledTools: enabledNow
                    ? ag.enabledTools.filter((name) => name !== toolName)
                    : [...ag.enabledTools, toolName],
            })),
        }));
        store.pushToast(
            enabledNow
                ? t('已为主智能体停用工具 {name}', { name: toolName })
                : t('已为主智能体启用工具 {name}', { name: toolName }),
            'primary',
        );
    };

    const handleDuplicateCustomTool = (tool: CustomToolConfig) => {
        const nextId = allocateUniqueId(
            `${tool.id}_copy`,
            activePreset.customTools.map((item) => item.id),
            'tool_copy',
        );
        const nextName = allocateUniqueId(
            `${tool.name}_copy`,
            activePreset.customTools.map((item) => item.name),
            'tool_copy',
        );
        const clone: CustomToolConfig = {
            ...tool,
            id: nextId,
            name: nextName,
            ...(tool.params ? { params: tool.params.map((p) => ({ ...p })) } : {}),
        };
        mutatePreset((preset) => ({
            ...preset,
            customTools: [...preset.customTools, clone],
        }));
        setSelection({ kind: 'custom', id: clone.id });
        setTestArgsJson(buildSampleArgsForCustomTool(clone));
        setTestResult(null);
        store.pushToast(t('已复制工具：{name}', { name: clone.name }), 'success');
    };

    const handleDuplicateScriptRule = (rule: TriggerRule) => {
        const nextId = allocateUniqueId(
            `${rule.id}_copy`,
            activePreset.triggers.map((item) => item.id),
            'script_copy',
        );
        const clone: TriggerRule = {
            ...rule,
            id: nextId,
            label: t('{name} (副本)', { name: rule.label }),
            source: 'preset',
            ...(rule.events ? { events: [...rule.events] } : {}),
        };
        mutatePreset((preset) => ({
            ...preset,
            triggers: [...preset.triggers, clone],
        }));
        setSelection({ kind: 'script', triggerId: clone.id });
        store.pushToast(t('已复制脚本：{label}', { label: clone.label }), 'success');
    };

    const handleImportWiTool = (item: ClassifiedLoreEntry) => {
        const nextId = allocateUniqueId(
            `wi_${item.slug}`,
            activePreset.customTools.map((tool) => tool.id),
            'wi_tool',
        );
        const nextName = allocateUniqueId(
            item.slug,
            activePreset.customTools.map((tool) => tool.name),
            'wi_tool',
        );
        const created: CustomToolConfig = {
            id: nextId,
            name: nextName,
            kind: 'js',
            description: item.entry.comment || t('导入自世界书 {path}', { path: item.vfsPath }),
            enabled: true,
            allowNetwork: true,
            code: item.cleanContent || DEFAULT_JS_TOOL_TEMPLATE,
        };
        mutatePreset((preset) => ({
            ...preset,
            customTools: [...preset.customTools, created],
        }));
        setSelection({ kind: 'custom', id: created.id });
        setTestArgsJson(buildSampleArgsForCustomTool(created));
        setTestResult(null);
        if (isMobile) {
            setDetailOpen(true);
        }
        store.pushToast(t('已导入为预设工具：{name}', { name: created.name }), 'success');
    };

    const handleDeleteCustomTool = (tool: CustomToolConfig) => {
        store.openModal({
            kind: 'confirm',
            title: t('删除工具确认'),
            message: t('确定删除自定义工具「{name}」吗？', { name: tool.name }),
            confirmLabel: t('确认删除'),
            tone: 'danger',
            onConfirm: () => {
                mutatePreset((preset) => ({
                    ...preset,
                    customTools: preset.customTools.filter((item) => item.id !== tool.id),
                }));
                setSelection(null);
                setDetailOpen(false);
                store.pushToast(t('已删除工具：{name}', { name: tool.name }), 'warning');
            },
        });
    };

    const handleDeleteScriptRule = (rule: TriggerRule) => {
        store.openModal({
            kind: 'confirm',
            title: t('删除脚本确认'),
            message: t('确定删除脚本规则「{label}」吗？', { label: rule.label }),
            confirmLabel: t('确认删除'),
            tone: 'danger',
            onConfirm: () => {
                mutatePreset((preset) => ({
                    ...preset,
                    triggers: preset.triggers.filter((item) => item.id !== rule.id),
                }));
                setSelection(null);
                setDetailOpen(false);
                store.pushToast(t('已删除脚本：{label}', { label: rule.label }), 'warning');
            },
        });
    };

    const handleRunSandboxTest = async () => {
        let payload: CustomToolConfig | { name: string; code?: string; commandTemplate?: string } | null =
            null;
        if (activeCustomTool) {
            payload = activeCustomTool;
        } else if (activeScriptRule) {
            payload = {
                name: activeScriptRule.label,
                code: activeScriptRule.scriptCode ?? activeScriptRule.instructionTemplate,
            };
        } else if (activeBuiltinTool) {
            payload = {
                name: activeBuiltinTool.name,
            };
        } else if (activeWiTool) {
            payload = {
                name: activeWiTool.slug,
                code: activeWiTool.cleanContent,
            };
        }
        if (!payload) {
            return;
        }
        try {
            setTesting(true);
            const result = await store.services.testToolInSandbox(
                payload,
                testArgsJson,
                activeTarget,
            );
            setTestResult(result);
            store.pushToast(
                result.ok ? t('沙箱模拟调用测试通过') : t('沙箱模拟调用返回错误'),
                result.ok ? 'success' : 'error',
            );
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            setTestResult({
                ok: false,
                durationMs: 0,
                output: '',
                error: msg,
                target: activeTarget,
            });
            store.pushToast(t('测试执行异常：{error}', { error: msg }), 'error');
        } finally {
            setTesting(false);
        }
    };

    const builtinSchemaJson = useMemo(() => {
        if (!activeBuiltinTool) {
            return '';
        }
        try {
            const override = activePreset.builtinToolSettings?.[activeBuiltinTool.name];
            return JSON.stringify(
                schemaToCanonicalJsonSchema(activeBuiltinTool.parameters, override?.parameters),
                null,
                2,
            );
        } catch {
            return '{}';
        }
    }, [activeBuiltinTool, activePreset.builtinToolSettings]);

    const slashCommandPreview = useMemo(() => {
        if (!activeCustomTool || activeCustomTool.kind !== 'slash_bridge') {
            return '';
        }
        let sampleObj: Record<string, unknown> = {};
        try {
            const parsed: unknown = JSON.parse(testArgsJson || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                sampleObj = parsed as Record<string, unknown>;
            }
        } catch {
            sampleObj = {};
        }
        return interpolateSlashCommand(
            activeCustomTool.commandTemplate ?? '',
            sampleObj,
            activeCustomTool.params ?? [],
        );
    }, [activeCustomTool, testArgsJson]);

    const agentIds = useMemo(
        () => Object.values(activePreset.agents),
        [activePreset.agents],
    );

    const trimmedToolsSearch = searchQuery.trim().toLowerCase();
    const filteredCustomTools = useMemo(() => {
        if (!trimmedToolsSearch) {
            return activePreset.customTools;
        }
        return activePreset.customTools.filter(
            (tool) =>
                tool.name.toLowerCase().includes(trimmedToolsSearch)
                || tool.id.toLowerCase().includes(trimmedToolsSearch)
                || tool.description.toLowerCase().includes(trimmedToolsSearch)
                || (tool.code?.toLowerCase().includes(trimmedToolsSearch) ?? false)
                || (tool.commandTemplate?.toLowerCase().includes(trimmedToolsSearch) ?? false),
        );
    }, [activePreset.customTools, trimmedToolsSearch]);

    const filteredScriptRules = useMemo(() => {
        if (!trimmedToolsSearch) {
            return scriptRules;
        }
        return scriptRules.filter(
            (rule) =>
                rule.label.toLowerCase().includes(trimmedToolsSearch)
                || rule.id.toLowerCase().includes(trimmedToolsSearch)
                || (rule.scriptCode?.toLowerCase().includes(trimmedToolsSearch) ?? false)
                || rule.instructionTemplate.toLowerCase().includes(trimmedToolsSearch),
        );
    }, [scriptRules, trimmedToolsSearch]);

    const filteredWiToolEntries = useMemo(() => {
        if (!trimmedToolsSearch) {
            return wiToolEntries;
        }
        return wiToolEntries.filter(
            (item) =>
                (item.entry.comment?.toLowerCase().includes(trimmedToolsSearch) ?? false)
                || item.slug.toLowerCase().includes(trimmedToolsSearch)
                || item.vfsPath.toLowerCase().includes(trimmedToolsSearch)
                || item.entry.world.toLowerCase().includes(trimmedToolsSearch)
                || item.cleanContent.toLowerCase().includes(trimmedToolsSearch),
        );
    }, [trimmedToolsSearch, wiToolEntries]);

    const filteredBuiltinTools = useMemo(() => {
        if (!trimmedToolsSearch) {
            return builtinTools;
        }
        return builtinTools.filter((tool) => {
            const overrideDesc = activePreset.builtinToolSettings?.[tool.name]?.description ?? '';
            return (
                tool.name.toLowerCase().includes(trimmedToolsSearch)
                || tool.description.toLowerCase().includes(trimmedToolsSearch)
                || overrideDesc.toLowerCase().includes(trimmedToolsSearch)
            );
        });
    }, [activePreset.builtinToolSettings, builtinTools, trimmedToolsSearch]);

    const hasVisibleSearchMatch =
        ((filterKind === 'all' || filterKind === 'custom') && filteredCustomTools.length > 0)
        || ((filterKind === 'all' || filterKind === 'script')
            && (filteredScriptRules.length > 0 || filteredWiToolEntries.length > 0))
        || ((filterKind === 'all' || filterKind === 'builtin') && filteredBuiltinTools.length > 0);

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
            <div class="ag-row" style={{ justifyContent: 'space-between', gap: '6px' }}>
                <div style={{ minWidth: 0, flex: '1 1 auto' }}>
                    <SegmentedControl<ToolFilterKind>
                        ariaLabel={t('工具分类筛选')}
                        value={filterKind}
                        options={[
                            { value: 'all', label: t('全部') },
                            { value: 'custom', label: t('自定义') },
                            { value: 'script', label: t('脚本', undefined, 'filter') },
                            { value: 'builtin', label: t('内置工具') },
                        ]}
                        onChange={setFilterKind}
                    />
                </div>
                <SearchToggleButton
                    expanded={searchOpen || searchQuery.length > 0}
                    hasQuery={searchQuery.length > 0}
                    ariaLabel={t('搜索工具与脚本')}
                    onToggle={handleToggleSearch}
                />
            </div>

            <CollapsibleSearchBar
                value={searchQuery}
                onChange={setSearchQuery}
                expanded={searchOpen}
                onExpandedChange={setSearchOpen}
                hideToggle
                ariaLabel={t('搜索工具与脚本')}
                placeholder={t('按工具名、脚本、世界书 @@tool 或说明搜索...')}
            />

            <div class="ag-row-wrap">
                <Button
                    size="sm"
                    variant="primary"
                    icon={<IconPlus size={14} />}
                    onClick={() => handleAddCustomTool('js')}
                >
                    {t('JS 工具')}
                </Button>
                <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconPlus size={14} />}
                    onClick={() => handleAddCustomTool('slash_bridge')}
                >
                    {t('斜杠命令')}
                </Button>
                <Button
                    size="sm"
                    variant="secondary"
                    icon={<IconPlus size={14} />}
                    onClick={handleAddScriptRule}
                >
                    {t('自动化脚本')}
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    icon={<IconRefresh size={14} />}
                    onClick={() => void refreshWiTools()}
                >
                    {t('刷新世界书')}
                </Button>
            </div>

            {trimmedToolsSearch && !hasVisibleSearchMatch ? (
                <EmptyState
                    icon={<IconWrench size={20} />}
                    title={t('没有匹配的工具或脚本')}
                    description={t('请尝试更换或清空搜索关键词。')}
                />
            ) : null}

            {(filterKind === 'all' || filterKind === 'custom')
            && (!trimmedToolsSearch || filteredCustomTools.length > 0) ? (
                <div class="ag-stack-v" style={{ gap: '6px' }}>
                    <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--muted-foreground)' }}>
                        {t('自定义工具 ({count})', { count: filteredCustomTools.length })}
                    </div>
                    {filteredCustomTools.map((tool) => {
                        const selected =
                            selection?.kind === 'custom' && selection.id === tool.id;
                        const mainAgent = activePreset.agents[activePreset.mainAgentId];
                        const enabledOnMain = Boolean(mainAgent?.enabledTools.includes(tool.name));
                        const selectCustom = () => {
                            setSelection({ kind: 'custom', id: tool.id });
                            setTestArgsJson(buildSampleArgsForCustomTool(tool));
                            setTestResult(null);
                            if (isMobile) {
                                setDetailOpen(true);
                            }
                        };
                        const sourceText =
                            tool.kind === 'slash_bridge'
                                ? (tool.commandTemplate ?? '')
                                : (tool.code ?? '');
                        return (
                            <ToolListItemButton
                                key={tool.id}
                                toolKey={`custom:${tool.id}`}
                                className={
                                    selected && !isMobile
                                        ? 'ag-list-item ag-list-item-active'
                                        : 'ag-list-item'
                                }
                                style={{ opacity: tool.enabled ? 1 : 0.6 }}
                                onClick={selectCustom}
                                getContextMenu={() => ({
                                    ariaLabel: t('自定义工具 {name} 操作菜单', { name: tool.name }),
                                    headerLabel: tool.name,
                                    items: [
                                        {
                                            id: 'edit',
                                            label: t('编辑工具'),
                                            icon: <IconEdit size={15} />,
                                            onSelect: selectCustom,
                                        },
                                        {
                                            id: 'toggle-main-agent',
                                            label: enabledOnMain
                                                ? t('为主智能体停用此工具')
                                                : t('为主智能体启用此工具'),
                                            checked: enabledOnMain,
                                            disabled: !mainAgent,
                                            onSelect: () => toggleMainAgentTool(tool.name),
                                        },
                                        {
                                            id: 'duplicate',
                                            label: t('复制工具'),
                                            icon: <IconCopy size={15} />,
                                            onSelect: () => handleDuplicateCustomTool(tool),
                                        },
                                        {
                                            id: 'sandbox-test',
                                            label: t('沙箱快速测试 ({})'),
                                            separatorBefore: true,
                                            icon: <IconPlay size={15} />,
                                            disabled: testing,
                                            onSelect: () => {
                                                selectCustom();
                                                void runQuickSandboxTest(
                                                    tool,
                                                    buildSampleArgsForCustomTool(tool),
                                                    tool.name,
                                                );
                                            },
                                        },
                                        {
                                            id: 'copy-code',
                                            label:
                                                tool.kind === 'slash_bridge'
                                                    ? t('复制斜杠命令模板')
                                                    : t('复制工具代码'),
                                            icon: <IconCode size={15} />,
                                            disabled: !sourceText,
                                            onSelect: () => {
                                                void copyTextToClipboard(sourceText).then((ok) => {
                                                    store.pushToast(
                                                        ok ? t('已复制工具源码') : t('复制失败，请手动复制'),
                                                        ok ? 'success' : 'warning',
                                                    );
                                                });
                                            },
                                        },
                                        {
                                            id: 'delete',
                                            label: t('删除工具'),
                                            separatorBefore: true,
                                            danger: true,
                                            icon: <IconTrash size={15} />,
                                            onSelect: () => handleDeleteCustomTool(tool),
                                        },
                                    ],
                                })}
                            >
                                <div class="ag-row-wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                                    <span class="ag-list-item-title ag-mono">{tool.name}</span>
                                    <Badge tone={tool.kind === 'slash_bridge' ? 'warning' : 'primary'}>
                                        {tool.kind === 'slash_bridge' ? t('斜杠命令') : t('JS 工具')}
                                    </Badge>
                                </div>
                                <div class="ag-list-item-meta">
                                    <span>{tool.description || t('无描述')}</span>
                                </div>
                            </ToolListItemButton>
                        );
                    })}
                </div>
            ) : null}

            {(filterKind === 'all' || filterKind === 'script')
            && (!trimmedToolsSearch
                || filteredScriptRules.length > 0
                || filteredWiToolEntries.length > 0) ? (
                <div class="ag-stack-v" style={{ gap: '6px' }}>
                    <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--muted-foreground)' }}>
                        {t('自动化脚本与世界书工具 ({count})', {
                            count: filteredScriptRules.length + filteredWiToolEntries.length,
                        })}
                    </div>
                    {filteredScriptRules.map((rule) => {
                        const selected =
                            selection?.kind === 'script' && selection.triggerId === rule.id;
                        const selectScript = () => {
                            setSelection({ kind: 'script', triggerId: rule.id });
                            setTestArgsJson('{}');
                            setTestResult(null);
                            if (isMobile) {
                                setDetailOpen(true);
                            }
                        };
                        const scriptCode = rule.scriptCode ?? '';
                        return (
                            <ToolListItemButton
                                key={rule.id}
                                toolKey={`script:${rule.id}`}
                                className={
                                    selected && !isMobile
                                        ? 'ag-list-item ag-list-item-active'
                                        : 'ag-list-item'
                                }
                                style={{ opacity: rule.enabled ? 1 : 0.6 }}
                                onClick={selectScript}
                                getContextMenu={() => ({
                                    ariaLabel: t('脚本 {label} 操作菜单', { label: rule.label }),
                                    headerLabel: rule.label,
                                    items: [
                                        {
                                            id: 'edit',
                                            label: t('编辑脚本'),
                                            icon: <IconEdit size={15} />,
                                            onSelect: selectScript,
                                        },
                                        {
                                            id: 'toggle-enabled',
                                            label: rule.enabled ? t('停用脚本') : t('启用脚本'),
                                            checked: rule.enabled,
                                            onSelect: () => {
                                                mutatePreset((preset) => ({
                                                    ...preset,
                                                    triggers: withUpdatedTrigger(
                                                        preset.triggers,
                                                        rule.id,
                                                        (item) => ({ ...item, enabled: !item.enabled }),
                                                    ),
                                                }));
                                                store.pushToast(
                                                    rule.enabled
                                                        ? t('已停用脚本：{label}', { label: rule.label })
                                                        : t('已启用脚本：{label}', { label: rule.label }),
                                                    'primary',
                                                );
                                            },
                                        },
                                        {
                                            id: 'duplicate',
                                            label: t('复制脚本'),
                                            icon: <IconCopy size={15} />,
                                            onSelect: () => handleDuplicateScriptRule(rule),
                                        },
                                        {
                                            id: 'copy-script',
                                            label: t('复制脚本源码'),
                                            separatorBefore: true,
                                            icon: <IconCode size={15} />,
                                            disabled: !scriptCode,
                                            onSelect: () => {
                                                void copyTextToClipboard(scriptCode).then((ok) => {
                                                    store.pushToast(
                                                        ok ? t('已复制脚本源码') : t('复制失败，请手动复制'),
                                                        ok ? 'success' : 'warning',
                                                    );
                                                });
                                            },
                                        },
                                        {
                                            id: 'delete',
                                            label: t('删除脚本'),
                                            separatorBefore: true,
                                            danger: true,
                                            icon: <IconTrash size={15} />,
                                            onSelect: () => handleDeleteScriptRule(rule),
                                        },
                                    ],
                                })}
                            >
                                <div class="ag-row-wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                                    <span class="ag-list-item-title">{rule.label}</span>
                                    <Badge tone="success">{t('脚本')}</Badge>
                                </div>
                                <div class="ag-list-item-meta">
                                    <span>{getScriptPhaseLabel(rule.phase)}</span>
                                    <span>#{rule.order}</span>
                                </div>
                            </ToolListItemButton>
                        );
                    })}
                    {filteredWiToolEntries.map((item) => {
                        const selected =
                            selection?.kind === 'wi_lore' && selection.vfsPath === item.vfsPath;
                        const selectWiTool = () => {
                            setSelection({ kind: 'wi_lore', vfsPath: item.vfsPath });
                            setTestArgsJson('{}');
                            setTestResult(null);
                            if (isMobile) {
                                setDetailOpen(true);
                            }
                        };
                        const wiEntryName = item.entry.comment || item.slug;
                        return (
                            <ToolListItemButton
                                key={item.vfsPath}
                                toolKey={`wi:${item.vfsPath}`}
                                className={
                                    selected && !isMobile
                                        ? 'ag-list-item ag-list-item-active'
                                        : 'ag-list-item'
                                }
                                onClick={selectWiTool}
                                getContextMenu={() => ({
                                    ariaLabel: t('世界书工具 {name} 操作菜单', { name: wiEntryName }),
                                    headerLabel: wiEntryName,
                                    items: [
                                        {
                                            id: 'view',
                                            label: t('查看源码与测试'),
                                            icon: <IconEdit size={15} />,
                                            onSelect: selectWiTool,
                                        },
                                        {
                                            id: 'import-custom',
                                            label: t('导入为预设自定义工具'),
                                            icon: <IconPlus size={15} />,
                                            onSelect: () => handleImportWiTool(item),
                                        },
                                        {
                                            id: 'copy-code',
                                            label: t('复制源码'),
                                            separatorBefore: true,
                                            icon: <IconCode size={15} />,
                                            disabled: !item.cleanContent,
                                            onSelect: () => {
                                                void copyTextToClipboard(item.cleanContent).then((ok) => {
                                                    store.pushToast(
                                                        ok ? t('已复制世界书工具源码') : t('复制失败，请手动复制'),
                                                        ok ? 'success' : 'warning',
                                                    );
                                                });
                                            },
                                        },
                                        {
                                            id: 'open-wi',
                                            label: t('打开世界书分类页'),
                                            icon: <IconLayers size={15} />,
                                            onSelect: () => store.openConsole('wi'),
                                        },
                                    ],
                                })}
                            >
                                <div class="ag-row-wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                                    <span class="ag-list-item-title">{wiEntryName}</span>
                                    <Badge tone="warning">{t('世界书')}</Badge>
                                </div>
                                <div class="ag-list-item-meta">
                                    <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                                        {item.vfsPath}
                                    </span>
                                </div>
                            </ToolListItemButton>
                        );
                    })}
                </div>
            ) : null}

            {(filterKind === 'all' || filterKind === 'builtin')
            && (!trimmedToolsSearch || filteredBuiltinTools.length > 0) ? (
                <div class="ag-stack-v" style={{ gap: '6px' }}>
                    <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--muted-foreground)' }}>
                        {t('内置工具参考 ({count})', { count: filteredBuiltinTools.length })}
                    </div>
                    {filteredBuiltinTools.map((tool) => {
                        const selected =
                            selection?.kind === 'builtin' && selection.name === tool.name;
                        const setting = activePreset.builtinToolSettings?.[tool.name];
                        const mainAgent = activePreset.agents[activePreset.mainAgentId];
                        const enabledOnMain = Boolean(mainAgent?.enabledTools.includes(tool.name));
                        const globalEnabled = setting?.enabled !== false;
                        const selectBuiltin = () => {
                            setSelection({ kind: 'builtin', name: tool.name });
                            setTestArgsJson('{}');
                            setTestResult(null);
                            if (isMobile) {
                                setDetailOpen(true);
                            }
                        };
                        return (
                            <ToolListItemButton
                                key={tool.name}
                                toolKey={`builtin:${tool.name}`}
                                className={
                                    selected && !isMobile
                                        ? 'ag-list-item ag-list-item-active'
                                        : 'ag-list-item'
                                }
                                style={{ opacity: setting?.enabled === false ? 0.55 : 1 }}
                                onClick={selectBuiltin}
                                getContextMenu={() => ({
                                    ariaLabel: t('内置工具 {name} 操作菜单', { name: tool.name }),
                                    headerLabel: tool.name,
                                    items: [
                                        {
                                            id: 'view',
                                            label: t('查看参数与设置'),
                                            icon: <IconEdit size={15} />,
                                            onSelect: selectBuiltin,
                                        },
                                        {
                                            id: 'toggle-global-enabled',
                                            label: globalEnabled
                                                ? t('全局禁用此内置工具')
                                                : t('全局允许此内置工具'),
                                            checked: globalEnabled,
                                            onSelect: () => {
                                                mutatePreset((preset) => ({
                                                    ...preset,
                                                    builtinToolSettings: {
                                                        ...(preset.builtinToolSettings ?? {}),
                                                        [tool.name]: {
                                                            ...(setting ?? {}),
                                                            enabled: !globalEnabled,
                                                        },
                                                    },
                                                }));
                                                store.pushToast(
                                                    globalEnabled
                                                        ? t('已全局禁用内置工具 {name}', { name: tool.name })
                                                        : t('已全局允许内置工具 {name}', { name: tool.name }),
                                                    'primary',
                                                );
                                            },
                                        },
                                        {
                                            id: 'toggle-main-agent',
                                            label: enabledOnMain
                                                ? t('为主智能体停用此工具')
                                                : t('为主智能体启用此工具'),
                                            checked: enabledOnMain,
                                            disabled: !mainAgent,
                                            onSelect: () => toggleMainAgentTool(tool.name),
                                        },
                                        {
                                            id: 'copy-name',
                                            label: t('复制工具名称'),
                                            separatorBefore: true,
                                            icon: <IconCopy size={15} />,
                                            onSelect: () => {
                                                void copyTextToClipboard(tool.name).then((ok) => {
                                                    store.pushToast(
                                                        ok
                                                            ? t('已复制 {name}', { name: tool.name })
                                                            : t('复制失败'),
                                                        ok ? 'success' : 'warning',
                                                    );
                                                });
                                            },
                                        },
                                        {
                                            id: 'copy-schema',
                                            label: t('复制 JSON Schema'),
                                            icon: <IconCode size={15} />,
                                            onSelect: () => {
                                                let schemaText = '{}';
                                                try {
                                                    schemaText = JSON.stringify(
                                                        schemaToCanonicalJsonSchema(
                                                            tool.parameters,
                                                            setting?.parameters,
                                                        ),
                                                        null,
                                                        2,
                                                    );
                                                } catch {
                                                    schemaText = '{}';
                                                }
                                                void copyTextToClipboard(schemaText).then((ok) => {
                                                    store.pushToast(
                                                        ok ? t('已复制工具 Schema') : t('复制失败'),
                                                        ok ? 'success' : 'warning',
                                                    );
                                                });
                                            },
                                        },
                                    ],
                                })}
                            >
                                <div class="ag-row-wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                                    <span class="ag-list-item-title ag-mono">{tool.name}</span>
                                    <Badge tone="neutral">{t('内置')}</Badge>
                                </div>
                                <div class="ag-list-item-meta">
                                    <span>{tool.description}</span>
                                </div>
                            </ToolListItemButton>
                        );
                    })}
                </div>
            ) : null}
        </div>
    );

    const sandboxTestCard = (
        <Card
            title={
                <span class="ag-row-wrap">
                    <span>{t('沙箱模拟测试')}</span>
                    <Badge tone="primary" className="ag-mono">
                        {t('进度 #{messageId}#{swipeId}', {
                            messageId: activeTarget.messageId,
                            swipeId: activeTarget.swipeId,
                        })}
                    </Badge>
                </span>
            }
            subtitle={t('不发送真实聊天消息，直接在安全沙箱中试跑并检查参数与结果')}
            actions={
                <div class="ag-row-wrap">
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                            if (activeCustomTool) {
                                setTestArgsJson(buildSampleArgsForCustomTool(activeCustomTool));
                            } else {
                                setTestArgsJson('{}');
                            }
                        }}
                    >
                        {t('填充示例参数')}
                    </Button>
                    <Button
                        variant="primary"
                        size="sm"
                        loading={testing}
                        icon={<IconPlay size={14} />}
                        onClick={() => void handleRunSandboxTest()}
                    >
                        {t('运行模拟测试')}
                    </Button>
                </div>
            }
        >
            <div class="ag-stack-v">
                <CodeEditor
                    label={t('测试参数 (JSON)')}
                    languageHint="json"
                    rows={4}
                    minHeight="110px"
                    showToolbar={false}
                    value={testArgsJson}
                    onChange={setTestArgsJson}
                />

                {testResult ? (
                    <div
                        style={{
                            border: '1px solid var(--border)',
                            borderRadius: '10px',
                            padding: '10px 12px',
                            background: 'var(--card)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '8px',
                        }}
                    >
                        <div class="ag-row-wrap" style={{ justifyContent: 'space-between' }}>
                            <div class="ag-row-wrap">
                                <Badge tone={testResult.ok ? 'success' : 'error'}>
                                    {testResult.ok ? t('执行成功') : t('执行失败')}
                                </Badge>
                                <Badge tone="neutral" className="ag-mono">
                                    {t('耗时 {ms} ms', { ms: testResult.durationMs })}
                                </Badge>
                                <Badge tone="neutral" className="ag-mono">
                                    {t('进度 #{messageId}#{swipeId}', {
                                        messageId: testResult.target.messageId,
                                        swipeId: testResult.target.swipeId,
                                    })}
                                </Badge>
                            </div>
                        </div>
                        {testResult.error ? (
                            <div class="ag-banner ag-banner-error">{testResult.error}</div>
                        ) : null}
                        {testResult.output ? (
                            <pre class="ag-pre">{testResult.output}</pre>
                        ) : null}
                    </div>
                ) : null}
            </div>
        </Card>
    );

    let detailPane;
    if (activeCustomTool) {
        const params = activeCustomTool.params ?? [];
        const allowedAgents = activeCustomTool.allowedAgents ?? [];
        detailPane = (
            <div class="ag-view-scroll ag-thin-scroll">
                <div class="ag-stack-v">
                    <Card
                        title={
                            <span class="ag-row-wrap">
                                <span class="ag-mono">{activeCustomTool.name}</span>
                                <Badge
                                    tone={
                                        activeCustomTool.kind === 'slash_bridge'
                                            ? 'warning'
                                            : 'primary'
                                    }
                                >
                                    {activeCustomTool.kind === 'slash_bridge'
                                        ? t('斜杠命令')
                                        : t('JS 工具')}
                                </Badge>
                            </span>
                        }
                        subtitle={
                            activeCustomTool.kind === 'slash_bridge'
                                ? t('无需写代码，将酒馆斜杠命令封装成 AI 可调用的工具')
                                : t('在隔离沙箱中运行的自定义 JavaScript 工具 (defineTool)')
                        }
                        actions={
                            <div class="ag-row-wrap">
                                <ToggleSwitch
                                    checked={activeCustomTool.enabled}
                                    onChange={(enabled) =>
                                        mutateActiveCustom((tool) => ({ ...tool, enabled }))
                                    }
                                    label={activeCustomTool.enabled ? t('已启用') : t('已停用')}
                                />
                                <Button
                                    size="sm"
                                    variant="danger"
                                    icon={<IconTrash size={14} />}
                                    onClick={() => handleDeleteCustomTool(activeCustomTool)}
                                >
                                    {t('删除')}
                                </Button>
                            </div>
                        }
                    >
                        <div class="ag-stack-v">
                            <div class="ag-grid-2">
                                <FormField label={t('工具名称')} required>
                                    <TextInput
                                        className="ag-mono"
                                        value={toolNameDraft.value}
                                        onInput={toolNameDraft.onInput}
                                        onChange={toolNameDraft.onChange}
                                    />
                                </FormField>
                                <FormField label={t('工具类型')}>
                                    <SelectInput<'js' | 'slash_bridge'>
                                        value={activeCustomTool.kind}
                                        options={[
                                            { value: 'js', label: t('JS 自定义工具 (defineTool)') },
                                            { value: 'slash_bridge', label: t('斜杠命令工具（免写代码）') },
                                        ]}
                                        onChange={(kind) =>
                                            mutateActiveCustom((tool) => ({
                                                ...tool,
                                                kind,
                                                ...(kind === 'js' && !tool.code
                                                    ? { code: DEFAULT_JS_TOOL_TEMPLATE }
                                                    : {}),
                                                ...(kind === 'slash_bridge' && !tool.commandTemplate
                                                    ? { commandTemplate: '/echo {{text}}', params: tool.params ?? [] }
                                                    : {}),
                                            }))
                                        }
                                    />
                                </FormField>
                            </div>

                            <FormField label={t('工具说明（给 AI 看）')}>
                                <TextInput
                                    value={toolDescDraft.value}
                                    onInput={toolDescDraft.onInput}
                                    onChange={toolDescDraft.onChange}
                                />
                            </FormField>

                            {activeCustomTool.kind === 'js' ? (
                                <>
                                    <ToggleSwitch
                                        checked={activeCustomTool.allowNetwork ?? true}
                                        onChange={(allowNetwork) =>
                                            mutateActiveCustom((tool) => ({ ...tool, allowNetwork }))
                                        }
                                        label={t('允许工具访问网络')}
                                        description={t('allowNetwork · 用于请求 ComfyUI / 生图 / 语音等外部服务；关闭则禁止联网')}
                                    />
                                    <CodeEditor
                                        label={t('JS 工具代码')}
                                        languageHint="javascript"
                                        snippets={JS_TOOL_SNIPPETS}
                                        rows={12}
                                        minHeight="240px"
                                        value={toolCodeDraft.value}
                                        onChange={toolCodeDraft.onInput}
                                    />
                                </>
                            ) : (
                                <div class="ag-stack-v">
                                    <FormField
                                        label={t('斜杠命令模板')}
                                        hint={t('commandTemplate · 用 {{参数名}} 插入参数，自动防注入转义')}
                                    >
                                        <TextInput
                                            className="ag-mono"
                                            value={commandTemplateDraft.value}
                                            placeholder="/sd {{prompt}}"
                                            onInput={commandTemplateDraft.onInput}
                                            onChange={commandTemplateDraft.onChange}
                                        />
                                    </FormField>

                                    <div class="ag-banner ag-banner-primary ag-mono">
                                        {t('命令编译预览：{preview}', {
                                            preview: slashCommandPreview || t('(空模板)'),
                                        })}
                                    </div>

                                    <div class="ag-row-wrap" style={{ justifyContent: 'space-between' }}>
                                        <span style={{ fontSize: '13px', fontWeight: 600 }}>
                                            {t('参数表单定义 ({count})', { count: params.length })}
                                        </span>
                                        <Button
                                            size="sm"
                                            variant="secondary"
                                            icon={<IconPlus size={14} />}
                                            onClick={() => {
                                                const pName = allocateUniqueId(
                                                    'param',
                                                    params.map((p) => p.name),
                                                    'param',
                                                );
                                                mutateActiveCustom((tool) => ({
                                                    ...tool,
                                                    params: [
                                                        ...(tool.params ?? []),
                                                        {
                                                            name: pName,
                                                            type: 'string',
                                                            description: '',
                                                            required: true,
                                                        },
                                                    ],
                                                }));
                                            }}
                                        >
                                            {t('添加参数')}
                                        </Button>
                                    </div>

                                    {params.length === 0 ? (
                                        <div class="ag-field-hint">
                                            {t('暂无参数定义；无参命令可直接执行模板。')}
                                        </div>
                                    ) : (
                                        <div class="ag-stack-v">
                                            {params.map((param, idx) => (
                                                <SlashParamRow
                                                    key={`${activeCustomTool.id}_p_${idx}`}
                                                    toolId={activeCustomTool.id}
                                                    param={param}
                                                    index={idx}
                                                    total={params.length}
                                                    onUpdate={(patch) =>
                                                        mutateActiveCustom((tool) => ({
                                                            ...tool,
                                                            params: (tool.params ?? []).map((p, i) =>
                                                                i === idx ? { ...p, ...patch } : p,
                                                            ),
                                                        }))
                                                    }
                                                    onMove={(toIndex) =>
                                                        mutateActiveCustom((tool) => ({
                                                            ...tool,
                                                            params: moveArrayItem(
                                                                tool.params ?? [],
                                                                idx,
                                                                toIndex,
                                                            ),
                                                        }))
                                                    }
                                                    onDelete={() =>
                                                        mutateActiveCustom((tool) => ({
                                                            ...tool,
                                                            params: (tool.params ?? []).filter(
                                                                (_, i) => i !== idx,
                                                            ),
                                                        }))
                                                    }
                                                />
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}

                            <div class="ag-stack-v">
                                <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--muted-foreground)' }}>
                                    {t('允许调用该工具的智能体（留空则对所有已勾选该工具的智能体开放）')}
                                </div>
                                <div class="ag-row-wrap">
                                    {agentIds.map((ag) => {
                                        const selected = allowedAgents.includes(ag.id);
                                        return (
                                            <Button
                                                key={ag.id}
                                                size="sm"
                                                variant={selected ? 'primary' : 'secondary'}
                                                active={selected}
                                                onClick={() => {
                                                    const next = selected
                                                        ? allowedAgents.filter((id) => id !== ag.id)
                                                        : [...allowedAgents, ag.id];
                                                    mutateActiveCustom((tool) => ({
                                                        ...tool,
                                                        allowedAgents: next,
                                                    }));
                                                }}
                                            >
                                                {ag.name}
                                            </Button>
                                        );
                                    })}
                                </div>
                            </div>
                        </div>
                    </Card>

                    {sandboxTestCard}
                </div>
            </div>
        );
    } else if (activeScriptRule) {
        detailPane = (
            <div class="ag-view-scroll ag-thin-scroll">
                <div class="ag-stack-v">
                    <Card
                        title={
                            <span class="ag-row-wrap">
                                <span>{activeScriptRule.label}</span>
                                <Badge tone="success">{t('自动化脚本 · 零消耗')}</Badge>
                            </span>
                        }
                        subtitle={t('按指定时机直接运行的 JavaScript 脚本，不调用大模型')}
                        actions={
                            <div class="ag-row-wrap">
                                <ToggleSwitch
                                    checked={activeScriptRule.enabled}
                                    onChange={(enabled) =>
                                        mutateActiveScript((r) => ({ ...r, enabled }))
                                    }
                                    label={activeScriptRule.enabled ? t('已启用') : t('已停用')}
                                />
                                <Button
                                    size="sm"
                                    variant="danger"
                                    icon={<IconTrash size={14} />}
                                    onClick={() => handleDeleteScriptRule(activeScriptRule)}
                                >
                                    {t('删除')}
                                </Button>
                            </div>
                        }
                    >
                        <div class="ag-stack-v">
                            <div class="ag-grid-2">
                                <FormField label={t('脚本名称')} required>
                                    <TextInput
                                        value={scriptLabelDraft.value}
                                        onInput={scriptLabelDraft.onInput}
                                        onChange={scriptLabelDraft.onChange}
                                    />
                                </FormField>
                                <FormField label={t('执行时机')}>
                                    <SelectInput<PipelinePhase>
                                        value={activeScriptRule.phase}
                                        options={[
                                            { value: 'before_turn', label: t('1. 生成回复前') },
                                            { value: 'main_turn', label: t('2. 生成主回复时') },
                                            { value: 'after_turn', label: t('3. 生成回复后') },
                                            { value: 'maintenance', label: t('4. 历史过长整理时') },
                                        ]}
                                        onChange={(phase) =>
                                            mutateActiveScript((r) => ({ ...r, phase }))
                                        }
                                    />
                                </FormField>
                            </div>
                            <CodeEditor
                                label={t('脚本代码')}
                                languageHint="javascript"
                                snippets={JS_TOOL_SNIPPETS}
                                rows={11}
                                minHeight="220px"
                                value={scriptCodeDraft.value}
                                onChange={scriptCodeDraft.onInput}
                            />
                        </div>
                    </Card>

                    {sandboxTestCard}
                </div>
            </div>
        );
    } else if (activeBuiltinTool) {
        const setting = activePreset.builtinToolSettings?.[activeBuiltinTool.name] ?? {
            enabled: true,
        };
        detailPane = (
            <div class="ag-view-scroll ag-thin-scroll">
                <div class="ag-stack-v">
                    <Card
                        title={
                            <span class="ag-row-wrap">
                                <span class="ag-mono">{activeBuiltinTool.name}</span>
                                <Badge tone="neutral">{t('内置核心工具')}</Badge>
                            </span>
                        }
                        subtitle={activeBuiltinTool.description}
                        actions={
                            <ToggleSwitch
                                checked={setting.enabled}
                                onChange={(enabled) =>
                                    mutatePreset((preset) => ({
                                        ...preset,
                                        builtinToolSettings: {
                                            ...(preset.builtinToolSettings ?? {}),
                                            [activeBuiltinTool.name]: {
                                                ...setting,
                                                enabled,
                                            },
                                        },
                                    }))
                                }
                                label={setting.enabled ? t('全局允许') : t('全局禁用')}
                            />
                        }
                    >
                        <div class="ag-stack-v">
                            <FormField label={t('自定义工具说明覆盖（留空则使用默认说明）')}>
                                <TextInput
                                    value={setting.description ?? ''}
                                    placeholder={activeBuiltinTool.description}
                                    onInput={(description) =>
                                        mutatePreset((preset) => ({
                                            ...preset,
                                            builtinToolSettings: {
                                                ...(preset.builtinToolSettings ?? {}),
                                                [activeBuiltinTool.name]: {
                                                    ...setting,
                                                    description: description || undefined,
                                                },
                                            },
                                        }))
                                    }
                                />
                            </FormField>

                            <div>
                                <div class="ag-field-label" style={{ marginBottom: '6px' }}>
                                    {t('标准化参数 Schema (Deterministic JSON Schema)')}
                                </div>
                                <pre class="ag-pre">{builtinSchemaJson}</pre>
                            </div>
                        </div>
                    </Card>

                    {sandboxTestCard}
                </div>
            </div>
        );
    } else if (activeWiTool) {
        detailPane = (
            <div class="ag-view-scroll ag-thin-scroll">
                <div class="ag-stack-v">
                    <Card
                        title={activeWiTool.entry.comment || activeWiTool.slug}
                        subtitle={t('世界书来源：{path}', { path: activeWiTool.vfsPath })}
                        actions={
                            <Button
                                size="sm"
                                variant="primary"
                                icon={<IconPlus size={14} />}
                                onClick={() => {
                                    const id = allocateUniqueId(
                                        `wi_${activeWiTool.slug}`,
                                        activePreset.customTools.map((tool) => tool.id),
                                        'wi_tool',
                                    );
                                    const created: CustomToolConfig = {
                                        id,
                                        name: activeWiTool.slug,
                                        kind: 'js',
                                        description: activeWiTool.entry.comment || activeWiTool.slug,
                                        enabled: true,
                                        allowNetwork: true,
                                        code: activeWiTool.cleanContent,
                                    };
                                    mutatePreset((preset) => ({
                                        ...preset,
                                        customTools: [...preset.customTools, created],
                                    }));
                                    setSelection({ kind: 'custom', id: created.id });
                                    store.pushToast(
                                        t('已导入工具「{name}」到当前预设', { name: created.name }),
                                        'success',
                                    );
                                }}
                            >
                                {t('复制到预设进行编辑')}
                            </Button>
                        }
                    >
                        <CodeEditor
                            label={t('世界书条目脚本源码')}
                            languageHint="javascript"
                            readOnly
                            rows={10}
                            minHeight="200px"
                            showToolbar={false}
                            value={activeWiTool.cleanContent}
                            onChange={() => {}}
                        />
                    </Card>
                    {sandboxTestCard}
                </div>
            </div>
        );
    } else {
        detailPane = (
            <EmptyState
                icon={<IconWrench size={22} />}
                title={t('请选择左侧工具或脚本')}
            />
        );
    }

    return (
        <MasterDetailLayout
            master={masterPane}
            detail={detailPane}
            detailOpen={detailOpen}
            onDetailOpenChange={setDetailOpen}
            detailTitle={
                activeCustomTool?.name
                ?? activeScriptRule?.label
                ?? activeBuiltinTool?.name
                ?? activeWiTool?.slug
                ?? t('工具与脚本详情')
            }
            isMobile={isMobile}
            emptyDetailTitle={t('请选择左侧工具')}
        />
    );
}
