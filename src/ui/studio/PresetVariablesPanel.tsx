import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { exportPreset, isPlainRecord, resolveActivePreset } from '@/core/config';
import {
    buildDeclarationFromDraft,
    buildPresetVariablePatchPayload,
    declarationToDraft,
    normalizePresetVariableDeclarations,
    normalizePresetVariableOverrides,
    resolvePresetVariableValues,
    validatePresetVariableValue,
    type PresetVariableDraft,
} from '@/core/preset-variables';
import type {
    PresetVariableDeclaration,
    PresetVariableOverrides,
    PresetVariableType,
    PresetVariableValue,
} from '@/core/types';
import {
    Badge,
    Button,
    FormField,
    SegmentedControl,
    SelectInput,
    ShadowModal,
    TextAreaInput,
    TextInput,
    ToggleSwitch,
} from '@/ui/components';
import {
    IconArrowLeft,
    IconCopy,
    IconDownload,
    IconEdit,
    IconImport,
    IconPlus,
    IconRefresh,
    IconTrash,
    IconUndo,
} from '@/ui/components/Icons';
import { t } from '@/ui/i18n';
import { useAppStore, type AppStore } from '@/ui/store';
import { copyTextToClipboard, downloadTextFile } from './studio-helpers';

const UNGROUPED_KEY = '__ungrouped__';
const ALL_GROUPS_KEY = '__all__';

const TYPE_LABELS: Record<PresetVariableType, string> = {
    boolean: '开关',
    select: '单选',
    number: '数字',
    text: '文本',
    textarea: '多行文本',
};

type FilterKind = 'all' | 'modified' | 'sameName';
type ExportKind = 'patch-decl' | 'patch-both' | 'values-only' | 'agentic-preset';

function groupKeyOf(decl: PresetVariableDeclaration): string {
    return decl.group?.trim() || UNGROUPED_KEY;
}

function groupLabelOf(key: string): string {
    return key === UNGROUPED_KEY ? t('未分组') : key;
}

function formatDefaultLabel(decl: PresetVariableDeclaration): string {
    if (decl.type === 'boolean') {
        return decl.default === true ? t('开启') : t('关闭');
    }
    if (decl.type === 'select') {
        const found = decl.options?.find((o) => o.value === decl.default);
        return found ? found.label : String(decl.default);
    }
    if (decl.type === 'number') {
        return `${String(decl.default)}${decl.unit ? ` ${decl.unit}` : ''}`;
    }
    const s = String(decl.default);
    return s.length > 0 ? (s.length > 24 ? `${s.slice(0, 24)}…` : s) : t('（空）');
}

function NumberValueControl({
    decl,
    value,
    onCommit,
}: {
    decl: PresetVariableDeclaration;
    value: number;
    onCommit: (next: PresetVariableValue) => void;
}) {
    const [draft, setDraft] = useState(String(value));
    const [error, setError] = useState('');
    const lastCommittedRef = useRef(value);

    useEffect(() => {
        if (lastCommittedRef.current !== value) {
            lastCommittedRef.current = value;
            setDraft(String(value));
            setError('');
        }
    }, [value]);

    const handleInput = (raw: string) => {
        setDraft(raw);
        const checked = validatePresetVariableValue(decl, raw);
        if (!checked.ok) {
            setError(checked.error);
            return;
        }
        setError('');
        const num = checked.value as number;
        lastCommittedRef.current = num;
        onCommit(num);
    };

    const min = decl.min ?? 0;
    const max = decl.max ?? 100;
    const step = decl.step ?? 1;

    return (
        <div class="pv-num-control">
            <div class="pv-num-inputs">
                {decl.min !== undefined && decl.max !== undefined && decl.max > decl.min ? (
                    <input
                        type="range"
                        class="pv-range"
                        min={min}
                        max={max}
                        step={step}
                        value={value}
                        aria-label={t('{name}滑块', { name: decl.label })}
                        onInput={(e) => handleInput(e.currentTarget.value)}
                    />
                ) : null}
                <input
                    type="number"
                    class="ag-input pv-num-box"
                    min={min}
                    max={max}
                    step={step}
                    value={draft}
                    aria-label={decl.label}
                    onInput={(e) => handleInput(e.currentTarget.value)}
                    onBlur={() => {
                        const checked = validatePresetVariableValue(decl, draft);
                        if (!checked.ok) {
                            setDraft(String(value));
                            setError('');
                        }
                    }}
                />
            </div>
            <div class={error ? 'pv-control-hint pv-error-text' : 'pv-control-hint'}>
                {error ||
                    t('范围 {min}–{max}{unit} · 步长 {step}', {
                        min,
                        max,
                        unit: decl.unit ? ` ${decl.unit}` : '',
                        step,
                    })}
            </div>
        </div>
    );
}

function TextValueControl({
    decl,
    value,
    multiline = false,
    onCommit,
}: {
    decl: PresetVariableDeclaration;
    value: string;
    multiline?: boolean;
    onCommit: (next: string) => void;
}) {
    const [draft, setDraft] = useState(value);
    const [error, setError] = useState('');
    const lastCommittedRef = useRef(value);

    useEffect(() => {
        if (lastCommittedRef.current !== value) {
            lastCommittedRef.current = value;
            setDraft(value);
            setError('');
        }
    }, [value]);

    const handleInput = (raw: string) => {
        setDraft(raw);
        const checked = validatePresetVariableValue(decl, raw);
        if (!checked.ok) {
            setError(checked.error);
            return;
        }
        setError('');
        lastCommittedRef.current = checked.value as string;
        onCommit(checked.value as string);
    };

    const revertOnBlur = () => {
        const checked = validatePresetVariableValue(decl, draft);
        if (!checked.ok) {
            setDraft(value);
            setError('');
        }
    };

    return (
        <div class="pv-text-control">
            {multiline ? (
                <TextAreaInput
                    value={draft}
                    rows={2}
                    ariaLabel={decl.label}
                    onInput={handleInput}
                    onChange={handleInput}
                    className="pv-textarea"
                />
            ) : (
                <input
                    type="text"
                    class="ag-input"
                    value={draft}
                    aria-label={decl.label}
                    onInput={(e) => handleInput(e.currentTarget.value)}
                    onBlur={revertOnBlur}
                />
            )}
            {error ? <div class="pv-control-hint pv-error-text">{error}</div> : null}
        </div>
    );
}

export function PresetVariablesPanel({
    store,
    isMobile = false,
}: {
    store: AppStore;
    isMobile?: boolean;
}) {
    const settings = useAppStore((s) => s.settings);
    const activePreset = useMemo(() => resolveActivePreset(settings), [settings]);
    const presetId = activePreset.id;
    const decls = useMemo(() => activePreset.presetVariables ?? [], [activePreset.presetVariables]);
    const overrides = useMemo<PresetVariableOverrides>(
        () => settings.presetVariableValues?.[presetId] ?? {},
        [settings.presetVariableValues, presetId],
    );
    const values = useMemo(() => resolvePresetVariableValues(decls, overrides), [decls, overrides]);

    const [mode, setMode] = useState<'list' | 'schema'>('list');
    const [selectedGroup, setSelectedGroup] = useState<string>(ALL_GROUPS_KEY);
    const [search, setSearch] = useState('');
    const [filter, setFilter] = useState<FilterKind>('all');
    const [usageOpen, setUsageOpen] = useState(false);
    const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
    const [exportOpen, setExportOpen] = useState(false);
    const [exportKind, setExportKind] = useState<ExportKind>('patch-decl');

    // Schema editor state
    const [draft, setDraft] = useState<PresetVariableDraft | null>(null);
    const [editingOriginalName, setEditingOriginalName] = useState<string | null>(null);
    const [schemaError, setSchemaError] = useState('');
    const [mobileSchemaPane, setMobileSchemaPane] = useState<'list' | 'detail'>('list');
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    // Same-name local chat variable hints (read-only snapshot, refreshed periodically).
    const [chatVars, setChatVars] = useState<Record<string, unknown>>({});
    useEffect(() => {
        const refresh = () => {
            try {
                const next = store.services.readChatVariables?.() ?? {};
                setChatVars(next);
            } catch {
                setChatVars({});
            }
        };
        refresh();
        const timer = setInterval(refresh, 2000);
        return () => clearInterval(timer);
    }, [store, presetId]);

    const sameNameSet = useMemo(() => new Set(Object.keys(chatVars)), [chatVars]);
    const modifiedNames = useMemo(
        () => new Set(decls.filter((d) => Object.hasOwn(overrides, d.name)).map((d) => d.name)),
        [decls, overrides],
    );
    const modifiedCount = modifiedNames.size;
    const sameNameCount = useMemo(
        () => decls.filter((d) => sameNameSet.has(d.name)).length,
        [decls, sameNameSet],
    );

    const commitOverrides = (next: PresetVariableOverrides): void => {
        void store.updateSettings((prev) => ({
            ...prev,
            presetVariableValues: {
                ...(prev.presetVariableValues ?? {}),
                [presetId]: next,
            },
        }));
    };

    const setValue = (decl: PresetVariableDeclaration, raw: PresetVariableValue): void => {
        const checked = validatePresetVariableValue(decl, raw);
        if (!checked.ok) {
            return;
        }
        const next: PresetVariableOverrides = { ...overrides };
        if (checked.value === decl.default) {
            delete next[decl.name];
        } else {
            next[decl.name] = checked.value;
        }
        commitOverrides(next);
    };

    const resetOne = (decl: PresetVariableDeclaration): void => {
        const next: PresetVariableOverrides = { ...overrides };
        delete next[decl.name];
        commitOverrides(next);
    };

    const resetAll = (): void => {
        commitOverrides({});
        store.pushToast(t('已恢复全部预设变量为默认值'), 'success');
    };

    const requestResetAll = (): void => {
        store.openModal({
            kind: 'confirm',
            title: t('恢复全部默认值'),
            message: t('确定将所有 {count} 个已修改的预设变量恢复为声明默认值吗？', {
                count: modifiedCount,
            }),
            confirmLabel: t('恢复默认'),
            onConfirm: resetAll,
        });
    };

    const groupList = useMemo(() => {
        const seen: string[] = [];
        for (const d of decls) {
            const key = groupKeyOf(d);
            if (!seen.includes(key)) {
                seen.push(key);
            }
        }
        return seen;
    }, [decls]);

    const filteredDecls = useMemo(() => {
        const q = search.trim().toLowerCase();
        return decls.filter((d) => {
            if (selectedGroup !== ALL_GROUPS_KEY && groupKeyOf(d) !== selectedGroup) {
                return false;
            }
            if (filter === 'modified' && !modifiedNames.has(d.name)) {
                return false;
            }
            if (filter === 'sameName' && !sameNameSet.has(d.name)) {
                return false;
            }
            if (q) {
                const hay = `${d.label} ${d.name} ${d.description ?? ''}`.toLowerCase();
                if (!hay.includes(q)) {
                    return false;
                }
            }
            return true;
        });
    }, [decls, selectedGroup, filter, search, modifiedNames, sameNameSet]);

    const visibleGroups = useMemo(
        () => groupList.filter((g) => filteredDecls.some((d) => groupKeyOf(d) === g)),
        [groupList, filteredDecls],
    );

    const sampleBool = decls.find((d) => d.type === 'boolean')?.name ?? 'my_flag';
    const sampleVar = decls.find((d) => d.type !== 'boolean')?.name ?? 'my_var';

    const renderControl = (decl: PresetVariableDeclaration) => {
        const current = values[decl.name];
        if (decl.type === 'boolean') {
            return (
                <ToggleSwitch
                    checked={current === true}
                    label={current === true ? t('开启') : t('关闭')}
                    onChange={(v) => setValue(decl, v)}
                />
            );
        }
        if (decl.type === 'select') {
            const options = decl.options ?? [];
            if (!decl.allowCustom) {
                return (
                    <SelectInput
                        value={String(current ?? '')}
                        options={options.map((o) => ({ value: o.value, label: o.label }))}
                        ariaLabel={decl.label}
                        onChange={(v) => setValue(decl, v)}
                    />
                );
            }
            const currentStr = String(current ?? '');
            return (
                <div class="pv-custom-select">
                    <input
                        type="text"
                        class="ag-input"
                        value={currentStr}
                        aria-label={decl.label}
                        onInput={(e) => setValue(decl, e.currentTarget.value)}
                    />
                    {options.length > 0 ? (
                        <div class="pv-chip-row">
                            {options.map((opt) => (
                                <button
                                    key={opt.value}
                                    type="button"
                                    class={
                                        opt.value === currentStr
                                            ? 'pv-chip pv-chip-active'
                                            : 'pv-chip'
                                    }
                                    onClick={() => setValue(decl, opt.value)}
                                >
                                    {opt.label}
                                </button>
                            ))}
                        </div>
                    ) : null}
                </div>
            );
        }
        if (decl.type === 'number') {
            return (
                <NumberValueControl
                    decl={decl}
                    value={typeof current === 'number' ? current : Number(current) || 0}
                    onCommit={(v) => setValue(decl, v)}
                />
            );
        }
        return (
            <TextValueControl
                decl={decl}
                value={typeof current === 'string' ? current : String(current ?? '')}
                multiline={decl.type === 'textarea'}
                onCommit={(v) => setValue(decl, v)}
            />
        );
    };

    // ----- Schema editor actions -----

    const openCreateDraft = () => {
        setDraft(declarationToDraft());
        setEditingOriginalName(null);
        setSchemaError('');
        setMobileSchemaPane('detail');
    };

    const openEditDraft = (decl: PresetVariableDeclaration) => {
        setDraft(declarationToDraft(decl));
        setEditingOriginalName(decl.name);
        setSchemaError('');
        setMobileSchemaPane('detail');
    };

    const openSchemaMode = () => {
        setMode('schema');
        setMobileSchemaPane('list');
        if (!draft && decls.length > 0) {
            openEditDraft(decls[0]);
            setMobileSchemaPane('list');
        }
    };

    const handleDraftTypeChange = (nextType: PresetVariableType) => {
        if (!draft) {
            return;
        }
        const base = declarationToDraft({
            name: 'tmp_var',
            label: 'tmp',
            type: nextType,
            default: nextType === 'boolean' ? true : nextType === 'number' ? 0 : '',
        });
        setDraft({
            ...base,
            name: draft.name,
            label: draft.label,
            group: draft.group,
            description: draft.description,
            defaultBool: nextType === 'boolean' ? draft.defaultBool : true,
            defaultStr:
                nextType === 'select'
                    ? (draft.defaultStr || draft.options[0]?.value || '')
                    : draft.defaultStr,
        });
        setSchemaError('');
    };

    const handleSaveDraft = () => {
        if (!draft) {
            return;
        }
        const result = buildDeclarationFromDraft(draft, {
            existingNames: decls.map((d) => d.name),
            selfOriginalName: editingOriginalName ?? undefined,
        });
        if (!result.ok) {
            setSchemaError(result.error);
            return;
        }
        const saved = result.declaration;
        void store.updateSettings((prev) => {
            const preset = prev.presets[presetId];
            if (!preset) {
                return prev;
            }
            const prevList = preset.presetVariables ?? [];
            const nextList = editingOriginalName
                ? prevList.map((d) => (d.name === editingOriginalName ? saved : d))
                : [...prevList, saved];
            const nextPVV = { ...(prev.presetVariableValues ?? {}) };
            const curOverrides = { ...(nextPVV[presetId] ?? {}) };
            if (editingOriginalName && editingOriginalName !== saved.name) {
                delete curOverrides[editingOriginalName];
            }
            if (Object.keys(curOverrides).length > 0) {
                nextPVV[presetId] = curOverrides;
            } else {
                delete nextPVV[presetId];
            }
            return {
                ...prev,
                presets: {
                    ...prev.presets,
                    [presetId]: { ...preset, presetVariables: nextList },
                },
                presetVariableValues: nextPVV,
            };
        });
        setDraft(declarationToDraft(saved));
        setEditingOriginalName(saved.name);
        setSchemaError('');
        store.pushToast(t('已保存变量声明：{name}', { name: saved.label }), 'success');
    };

    const handleDeleteDecl = (name: string) => {
        const target = decls.find((d) => d.name === name);
        store.openModal({
            kind: 'confirm',
            title: t('删除变量声明确认'),
            message: t('确定删除声明「{name}」吗？本机保存的对应当前值也会一并移除。', {
                name: target?.label ?? name,
            }),
            confirmLabel: t('确认删除'),
            tone: 'danger',
            onConfirm: () => {
                void store.updateSettings((prev) => {
                    const preset = prev.presets[presetId];
                    if (!preset) {
                        return prev;
                    }
                    const nextList = (preset.presetVariables ?? []).filter((d) => d.name !== name);
                    const nextPVV = { ...(prev.presetVariableValues ?? {}) };
                    const curOverrides = { ...(nextPVV[presetId] ?? {}) };
                    delete curOverrides[name];
                    if (Object.keys(curOverrides).length > 0) {
                        nextPVV[presetId] = curOverrides;
                    } else {
                        delete nextPVV[presetId];
                    }
                    return {
                        ...prev,
                        presets: {
                            ...prev.presets,
                            [presetId]: { ...preset, presetVariables: nextList },
                        },
                        presetVariableValues: nextPVV,
                    };
                });
                if (editingOriginalName === name) {
                    setDraft(null);
                    setEditingOriginalName(null);
                    setMobileSchemaPane('list');
                }
                store.pushToast(t('已删除变量声明：{name}', { name }), 'warning');
            },
        });
    };

    const handleImportDeclarations = (parsed: unknown) => {
        let rawList: unknown = undefined;
        let rawValues: unknown = undefined;
        if (Array.isArray(parsed)) {
            rawList = parsed;
        } else if (isPlainRecord(parsed)) {
            if (isPlainRecord(parsed.extensions)) {
                rawList = parsed.extensions.presetVariables;
                rawValues = parsed.extensions.presetVariableValues;
            }
            if (!rawList && Array.isArray(parsed.presetVariables)) {
                rawList = parsed.presetVariables;
                rawValues = parsed.presetVariableValues ?? rawValues;
            }
        }
        const imported = normalizePresetVariableDeclarations(rawList);
        if (imported.length === 0) {
            store.pushToast(
                t('未找到有效的 presetVariables 声明（支持 { extensions: { presetVariables: [...] } } 或数组）'),
                'error',
            );
            return;
        }
        void store.updateSettings((prev) => {
            const preset = prev.presets[presetId];
            if (!preset) {
                return prev;
            }
            const nextList = [...(preset.presetVariables ?? [])];
            for (const nd of imported) {
                const idx = nextList.findIndex((d) => d.name === nd.name);
                if (idx >= 0) {
                    nextList[idx] = nd;
                } else {
                    nextList.push(nd);
                }
            }
            const nextPVV = { ...(prev.presetVariableValues ?? {}) };
            const nextOverrides = normalizePresetVariableOverrides(
                {
                    ...resolvePresetVariableValues(nextList, nextPVV[presetId]),
                    ...(isPlainRecord(rawValues) ? rawValues : {}),
                },
                nextList,
            );
            if (Object.keys(nextOverrides).length > 0) {
                nextPVV[presetId] = nextOverrides;
            } else {
                delete nextPVV[presetId];
            }
            return {
                ...prev,
                presets: {
                    ...prev.presets,
                    [presetId]: { ...preset, presetVariables: nextList },
                },
                presetVariableValues: nextPVV,
            };
        });
        setDraft(null);
        setEditingOriginalName(null);
        store.pushToast(t('已导入 {count} 项变量声明', { count: imported.length }), 'success');
    };

    // ----- Export JSON -----

    const exportPayload = useMemo(() => {
        if (exportKind === 'agentic-preset') {
            return exportPreset(activePreset);
        }
        if (exportKind === 'values-only') {
            return values;
        }
        return buildPresetVariablePatchPayload(decls, {
            values,
            includeValues: exportKind === 'patch-both',
        });
    }, [exportKind, activePreset, values, decls]);
    const exportJson = useMemo(() => JSON.stringify(exportPayload, null, 2), [exportPayload]);

    const exportFilename = useMemo(() => {
        const safe = activePreset.id.replace(/[^a-zA-Z0-9_-]/g, '_');
        if (exportKind === 'agentic-preset') {
            return `${safe}-preset.json`;
        }
        if (exportKind === 'values-only') {
            return `${safe}-preset-variable-values.json`;
        }
        return `${safe}-presetVariables.json`;
    }, [activePreset.id, exportKind]);

    const patchDraftOption = (idx: number, patch: Partial<{ value: string; label: string }>) => {
        if (!draft) {
            return;
        }
        const nextOptions = draft.options.map((o, i) => (i === idx ? { ...o, ...patch } : o));
        setDraft({ ...draft, options: nextOptions });
    };

    const detailOpenMobile = mobileSchemaPane === 'detail' || !isMobile;

    return (
        <div class="pv-panel">
            {mode === 'list' ? (
                <>
                    <div class="pv-header-bar">
                        <div class="pv-title-wrap">
                            <span class="pv-title">{activePreset.name}</span>
                            <span class="pv-subtitle">
                                {decls.length > 0
                                    ? t('{count} 项声明 · 当前值仅保存在本机', { count: decls.length })
                                    : t('为现代预设的开关与选项提供统一设置面板')}
                            </span>
                            {modifiedCount > 0 ? (
                                <Badge tone="primary">{t('已修改 {count} 项', { count: modifiedCount })}</Badge>
                            ) : null}
                        </div>
                        <div class="pv-actions">
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<IconEdit size={14} />}
                                onClick={openSchemaMode}
                            >
                                {t('声明变量')}
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<IconDownload size={14} />}
                                onClick={() => setExportOpen(true)}
                            >
                                {t('导出')}
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<IconRefresh size={14} />}
                                disabled={modifiedCount === 0}
                                onClick={requestResetAll}
                            >
                                {t('恢复默认')}
                            </Button>
                        </div>
                    </div>

                    <div class="pv-banner">
                        <div class="pv-banner-row">
                            <div class="pv-banner-text">
                                {t(
                                    '临时变量：构建与提示词处理阶段写入变量系统，结束后自动删除（撞名时恢复原值）。当前值不随预设导出。',
                                )}
                            </div>
                            <button
                                type="button"
                                class="pv-text-btn"
                                onClick={() => setUsageOpen((v) => !v)}
                            >
                                {usageOpen ? t('收起读取说明') : t('模板中如何读取')}
                            </button>
                        </div>
                        {usageOpen ? (
                            <div class="pv-usage-grid">
                                <div class="pv-usage-card">
                                    <div class="pv-usage-title">{t('ST 原生宏（if / getvar）')}</div>
                                    <code class="pv-code">{`{{if .${sampleBool}}}…{{/if}}`}</code>
                                    <code class="pv-code">{`{{getvar::${sampleVar}}}`}</code>
                                </div>
                                <div class="pv-usage-card">
                                    <div class="pv-usage-title">ST-Prompt-Template EJS</div>
                                    <code class="pv-code">{`<%_ if (getvar('${sampleBool}', { scope: 'local' })) { _%>`}</code>
                                    <code class="pv-code">{`<%= getvar('${sampleVar}', { scope: 'local' }) %>`}</code>
                                </div>
                                <div class="pv-usage-card">
                                    <div class="pv-usage-title">{t('Agentic 预处理 / 后处理')}</div>
                                    <code class="pv-code">{`payload.meta.vars['${sampleVar}']`}</code>
                                    <code class="pv-code">{`await ctx.vars.get('${sampleVar}')`}</code>
                                </div>
                            </div>
                        ) : null}
                    </div>

                    {decls.length === 0 ? (
                        <div class="pv-empty">
                            <div class="pv-empty-title">{t('当前预设尚未声明预设变量')}</div>
                            <div class="pv-empty-desc">
                                {t(
                                    '可声明开关、单选、数字与文本变量替代散落的 setvar 开关；也可通过「导入声明」加载 ST 原生预设中的 extensions.presetVariables。',
                                )}
                            </div>
                            <div class="pv-actions">
                                <Button
                                    variant="primary"
                                    size="sm"
                                    icon={<IconPlus size={14} />}
                                    onClick={() => {
                                        setMode('schema');
                                        openCreateDraft();
                                    }}
                                >
                                    {t('新建变量声明')}
                                </Button>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    icon={<IconImport size={14} />}
                                    onClick={() => {
                                        setMode('schema');
                                        fileInputRef.current?.click();
                                    }}
                                >
                                    {t('导入声明')}
                                </Button>
                            </div>
                        </div>
                    ) : (
                        <>
                            <div class="pv-toolbar">
                                <div class="pv-search">
                                    <TextInput
                                        value={search}
                                        placeholder={t('搜索名称、变量名或说明…')}
                                        ariaLabel={t('搜索预设变量')}
                                        onInput={setSearch}
                                    />
                                </div>
                                <SegmentedControl
                                    value={filter}
                                    options={[
                                        { value: 'all', label: t('全部') },
                                        {
                                            value: 'modified',
                                            label: t('已修改 ({count})', { count: modifiedCount }),
                                        },
                                        {
                                            value: 'sameName',
                                            label: t('同名提示 ({count})', { count: sameNameCount }),
                                        },
                                    ]}
                                    onChange={(v) => setFilter(v as FilterKind)}
                                    ariaLabel={t('筛选预设变量')}
                                />
                            </div>

                            <div class="pv-body">
                                <div class="pv-group-rail ag-thin-scroll">
                                    <button
                                        type="button"
                                        class={
                                            selectedGroup === ALL_GROUPS_KEY
                                                ? 'pv-group-btn pv-group-btn-active'
                                                : 'pv-group-btn'
                                        }
                                        onClick={() => setSelectedGroup(ALL_GROUPS_KEY)}
                                    >
                                        <span class="pv-group-name">{t('全部变量')}</span>
                                        <span class="pv-group-count">{decls.length}</span>
                                    </button>
                                    {groupList.map((g) => {
                                        const groupDecls = decls.filter((d) => groupKeyOf(d) === g);
                                        const gMod = groupDecls.filter((d) =>
                                            modifiedNames.has(d.name),
                                        ).length;
                                        return (
                                            <button
                                                key={g}
                                                type="button"
                                                class={
                                                    selectedGroup === g
                                                        ? 'pv-group-btn pv-group-btn-active'
                                                        : 'pv-group-btn'
                                                }
                                                onClick={() => setSelectedGroup(g)}
                                            >
                                                <span class="pv-group-name">{groupLabelOf(g)}</span>
                                                <span class="pv-group-count">
                                                    {groupDecls.length}
                                                    {gMod > 0 ? ` · ${gMod}` : ''}
                                                </span>
                                            </button>
                                        );
                                    })}
                                </div>

                                <div class="pv-scroll ag-thin-scroll">
                                    {visibleGroups.length === 0 ? (
                                        <div class="pv-empty pv-empty-small">
                                            {t('没有符合当前筛选条件的变量。')}
                                        </div>
                                    ) : (
                                        visibleGroups.map((g) => {
                                            const items = filteredDecls.filter(
                                                (d) => groupKeyOf(d) === g,
                                            );
                                            const gMod = items.filter((d) =>
                                                modifiedNames.has(d.name),
                                            ).length;
                                            const collapsed = Boolean(collapsedGroups[g]) && filter === 'all' && !search.trim();
                                            return (
                                                <div key={g} class="pv-group-card">
                                                    <button
                                                        type="button"
                                                        class="pv-group-head"
                                                        aria-expanded={!collapsed}
                                                        onClick={() =>
                                                            setCollapsedGroups((prev) => ({
                                                                ...prev,
                                                                [g]: !prev[g],
                                                            }))
                                                        }
                                                    >
                                                        <span class="pv-group-head-title">
                                                            {groupLabelOf(g)}
                                                        </span>
                                                        <span class="pv-group-head-meta">
                                                            {t('{count} 项', { count: items.length })}
                                                            {gMod > 0
                                                                ? ` · ${t('{count} 项已修改', { count: gMod })}`
                                                                : ''}
                                                        </span>
                                                    </button>
                                                    {collapsed
                                                        ? null
                                                        : items.map((decl) => {
                                                              const modified = modifiedNames.has(decl.name);
                                                              const collided = sameNameSet.has(decl.name);
                                                              return (
                                                                  <div key={decl.name} class="pv-var-row">
                                                                      <div class="pv-var-info">
                                                                          <div class="pv-var-label-row">
                                                                              <span class="pv-var-label">{decl.label}</span>
                                                                              {modified ? (
                                                                                  <Badge tone="primary">{t('已修改')}</Badge>
                                                                              ) : null}
                                                                              {collided ? (
                                                                                  <Badge tone="warning">{t('同名提示')}</Badge>
                                                                              ) : null}
                                                                          </div>
                                                                          <div class="pv-var-meta">
                                                                              <code class="pv-mono">{decl.name}</code>
                                                                              {' · '}
                                                                              {t(TYPE_LABELS[decl.type])}
                                                                              {' · '}
                                                                              {t('默认：{value}', {
                                                                                  value: formatDefaultLabel(decl),
                                                                              })}
                                                                          </div>
                                                                          {decl.description ? (
                                                                              <div class="pv-var-desc">{decl.description}</div>
                                                                          ) : null}
                                                                          {collided ? (
                                                                              <div class="pv-var-collide-hint">
                                                                                  {t(
                                                                                      '当前聊天已有同名变量，构建结束后会自动恢复原同名值。',
                                                                                  )}
                                                                              </div>
                                                                          ) : null}
                                                                      </div>
                                                                      <div class="pv-var-control">{renderControl(decl)}</div>
                                                                      <div class="pv-var-reset">
                                                                          <button
                                                                              type="button"
                                                                              class="pv-icon-btn"
                                                                              disabled={!modified}
                                                                              title={t('恢复默认值')}
                                                                              aria-label={t('恢复 {name} 默认值', {
                                                                                  name: decl.label,
                                                                              })}
                                                                              onClick={() => resetOne(decl)}
                                                                          >
                                                                              <IconUndo size={15} />
                                                                          </button>
                                                                      </div>
                                                                  </div>
                                                              );
                                                          })}
                                                </div>
                                            );
                                        })
                                    )}
                                </div>
                            </div>
                        </>
                    )}
                </>
            ) : (
                <div class="pv-schema">
                    <div class="pv-header-bar">
                        <div class="pv-title-wrap">
                            {isMobile && mobileSchemaPane === 'detail' ? (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    icon={<IconArrowLeft size={14} />}
                                    onClick={() => setMobileSchemaPane('list')}
                                >
                                    {t('列表')}
                                </Button>
                            ) : null}
                            <Button
                                variant="ghost"
                                size="sm"
                                icon={<IconArrowLeft size={14} />}
                                onClick={() => setMode('list')}
                            >
                                {t('返回设置')}
                            </Button>
                            <span class="pv-title">{t('声明预设变量')}</span>
                            <span class="pv-subtitle">
                                {t('{count} 项 · 写入 preset.presetVariables', { count: decls.length })}
                            </span>
                        </div>
                        <div class="pv-actions">
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<IconImport size={14} />}
                                onClick={() => fileInputRef.current?.click()}
                            >
                                {t('导入声明')}
                            </Button>
                            <Button
                                variant="primary"
                                size="sm"
                                icon={<IconPlus size={14} />}
                                onClick={openCreateDraft}
                            >
                                {t('新建变量')}
                            </Button>
                        </div>
                    </div>

                    <div class="pv-schema-body">
                        <div
                            class={`pv-schema-list ag-thin-scroll${isMobile && mobileSchemaPane === 'detail' ? ' pv-hidden-mobile' : ''}`}
                        >
                            {decls.length === 0 ? (
                                <div class="pv-empty pv-empty-small">{t('暂无声明')}</div>
                            ) : (
                                decls.map((d) => {
                                    const active = editingOriginalName === d.name;
                                    return (
                                        <button
                                            key={d.name}
                                            type="button"
                                            class={
                                                active
                                                    ? 'pv-schema-item pv-schema-item-active'
                                                    : 'pv-schema-item'
                                            }
                                            onClick={() => openEditDraft(d)}
                                        >
                                            <div class="pv-schema-item-top">
                                                <span class="pv-schema-item-label">{d.label}</span>
                                                <Badge tone="neutral">{t(TYPE_LABELS[d.type])}</Badge>
                                            </div>
                                            <code class="pv-mono">{d.name}</code>
                                        </button>
                                    );
                                })
                            )}
                        </div>

                        {draft && detailOpenMobile ? (
                            <div class="pv-schema-detail ag-thin-scroll">
                                <div class="pv-schema-form-card">
                                    <div class="pv-form-head">
                                        <span class="pv-form-title">{t('编辑变量声明')}</span>
                                        <Badge tone="success">{t('随预设导出')}</Badge>
                                    </div>

                                    <div class="pv-form-grid">
                                        <FormField
                                            label={t('变量名')}
                                            required
                                            hint={t(
                                                '实际写入的 ST local variable 名，不自动加前缀；构建结束后删除。',
                                            )}
                                        >
                                            <TextInput
                                                value={draft.name}
                                                placeholder="ta-player-autowrite"
                                                onInput={(v) =>
                                                    setDraft({ ...draft, name: v })
                                                }
                                            />
                                        </FormField>
                                        <FormField label={t('显示名称')} required>
                                            <TextInput
                                                value={draft.label}
                                                placeholder={t('显示名称')}
                                                onInput={(v) =>
                                                    setDraft({ ...draft, label: v })
                                                }
                                            />
                                        </FormField>
                                        <FormField label={t('变量类型')}>
                                            <SelectInput
                                                value={draft.type}
                                                options={(
                                                    ['boolean', 'select', 'number', 'text', 'textarea'] as PresetVariableType[]
                                                ).map((tp) => ({
                                                    value: tp,
                                                    label: t(TYPE_LABELS[tp]),
                                                }))}
                                                onChange={(v) =>
                                                    handleDraftTypeChange(v as PresetVariableType)
                                                }
                                            />
                                        </FormField>
                                        <FormField
                                            label={t('所属分组')}
                                            hint={t('输入分组名称（留空归入「未分组」）')}
                                        >
                                            <TextInput
                                                value={draft.group}
                                                placeholder={t('核心开关')}
                                                onInput={(v) =>
                                                    setDraft({ ...draft, group: v })
                                                }
                                            />
                                        </FormField>
                                    </div>

                                    {draft.type === 'boolean' ? (
                                        <FormField label={t('默认值')} required>
                                            <SelectInput
                                                value={draft.defaultBool ? 'true' : 'false'}
                                                options={[
                                                    { value: 'true', label: t('开启 (true)') },
                                                    { value: 'false', label: t('关闭 (false)') },
                                                ]}
                                                onChange={(v) =>
                                                    setDraft({
                                                        ...draft,
                                                        defaultBool: v === 'true',
                                                    })
                                                }
                                            />
                                        </FormField>
                                    ) : draft.type === 'number' ? (
                                        <>
                                            <div class="pv-form-grid">
                                                <FormField label={t('最小值')}>
                                                    <TextInput
                                                        type="number"
                                                        value={draft.min}
                                                        onInput={(v) =>
                                                            setDraft({ ...draft, min: v })
                                                        }
                                                    />
                                                </FormField>
                                                <FormField label={t('最大值')}>
                                                    <TextInput
                                                        type="number"
                                                        value={draft.max}
                                                        onInput={(v) =>
                                                            setDraft({ ...draft, max: v })
                                                        }
                                                    />
                                                </FormField>
                                                <FormField label={t('步长')}>
                                                    <TextInput
                                                        type="number"
                                                        value={draft.step}
                                                        onInput={(v) =>
                                                            setDraft({ ...draft, step: v })
                                                        }
                                                    />
                                                </FormField>
                                                <FormField label={t('单位后缀（可选）')}>
                                                    <TextInput
                                                        value={draft.unit}
                                                        placeholder={t('字')}
                                                        onInput={(v) =>
                                                            setDraft({ ...draft, unit: v })
                                                        }
                                                    />
                                                </FormField>
                                            </div>
                                            <FormField label={t('默认值')} required>
                                                <TextInput
                                                    type="number"
                                                    value={draft.defaultNum}
                                                    onInput={(v) =>
                                                        setDraft({ ...draft, defaultNum: v })
                                                    }
                                                />
                                            </FormField>
                                        </>
                                    ) : draft.type === 'select' ? (
                                        <>
                                            <div class="pv-form-options-head">
                                                <span class="pv-form-sub-label">{t('选项列表')}</span>
                                                <Button
                                                    variant="secondary"
                                                    size="sm"
                                                    icon={<IconPlus size={13} />}
                                                    onClick={() =>
                                                        setDraft({
                                                            ...draft,
                                                            options: [
                                                                ...draft.options,
                                                                {
                                                                    value: `option_${draft.options.length + 1}`,
                                                                    label: `选项 ${draft.options.length + 1}`,
                                                                },
                                                            ],
                                                        })
                                                    }
                                                >
                                                    {t('添加选项')}
                                                </Button>
                                            </div>
                                            {draft.options.map((opt, idx) => (
                                                <div key={idx} class="pv-opt-row">
                                                    <input
                                                        type="text"
                                                        class="ag-input"
                                                        value={opt.value}
                                                        placeholder={t('选项值')}
                                                        aria-label={t('选项 {n} 值', { n: idx + 1 })}
                                                        onInput={(e) =>
                                                            patchDraftOption(idx, {
                                                                value: e.currentTarget.value,
                                                            })
                                                        }
                                                    />
                                                    <input
                                                        type="text"
                                                        class="ag-input"
                                                        value={opt.label}
                                                        placeholder={t('显示标签')}
                                                        aria-label={t('选项 {n} 标签', { n: idx + 1 })}
                                                        onInput={(e) =>
                                                            patchDraftOption(idx, {
                                                                label: e.currentTarget.value,
                                                            })
                                                        }
                                                    />
                                                    <button
                                                        type="button"
                                                        class="pv-icon-btn"
                                                        aria-label={t('删除该选项')}
                                                        onClick={() =>
                                                            setDraft({
                                                                ...draft,
                                                                options: draft.options.filter(
                                                                    (_, i) => i !== idx,
                                                                ),
                                                            })
                                                        }
                                                    >
                                                        <IconTrash size={15} />
                                                    </button>
                                                </div>
                                            ))}
                                            <div class="pv-mt-8">
                                                <ToggleSwitch
                                                    checked={draft.allowCustom}
                                                    label={t('允许自定义值')}
                                                    onChange={(v) =>
                                                        setDraft({ ...draft, allowCustom: v })
                                                    }
                                                />
                                            </div>
                                            <FormField label={t('默认值')} required>
                                                {draft.allowCustom || draft.options.length === 0 ? (
                                                    <TextInput
                                                        value={draft.defaultStr}
                                                        onInput={(v) =>
                                                            setDraft({ ...draft, defaultStr: v })
                                                        }
                                                    />
                                                ) : (
                                                    <SelectInput
                                                        value={
                                                            draft.options.some(
                                                                (o) => o.value === draft.defaultStr,
                                                            )
                                                                ? draft.defaultStr
                                                                : draft.options[0]?.value || ''
                                                        }
                                                        options={draft.options.map((o) => ({
                                                            value: o.value,
                                                            label: o.label || o.value,
                                                        }))}
                                                        onChange={(v) =>
                                                            setDraft({ ...draft, defaultStr: v })
                                                        }
                                                    />
                                                )}
                                            </FormField>
                                        </>
                                    ) : (
                                        <>
                                            <div class="pv-form-grid">
                                                <FormField label={t('最大长度（可选）')}>
                                                    <TextInput
                                                        type="number"
                                                        value={draft.maxLength}
                                                        onInput={(v) =>
                                                            setDraft({ ...draft, maxLength: v })
                                                        }
                                                    />
                                                </FormField>
                                                <FormField label={t('校验正则（可选）')}>
                                                    <TextInput
                                                        value={draft.pattern}
                                                        placeholder="^[^\n]+$"
                                                        onInput={(v) =>
                                                            setDraft({ ...draft, pattern: v })
                                                        }
                                                    />
                                                </FormField>
                                            </div>
                                            <FormField label={t('默认值')}>
                                                {draft.type === 'textarea' ? (
                                                    <TextAreaInput
                                                        value={draft.defaultStr}
                                                        rows={2}
                                                        onInput={(v) =>
                                                            setDraft({ ...draft, defaultStr: v })
                                                        }
                                                    />
                                                ) : (
                                                    <TextInput
                                                        value={draft.defaultStr}
                                                        onInput={(v) =>
                                                            setDraft({ ...draft, defaultStr: v })
                                                        }
                                                    />
                                                )}
                                            </FormField>
                                        </>
                                    )}

                                    <FormField label={t('变量说明')}>
                                        <TextAreaInput
                                            value={draft.description}
                                            rows={2}
                                            placeholder={t('向使用者说明该变量的作用')}
                                            onInput={(v) =>
                                                setDraft({ ...draft, description: v })
                                            }
                                        />
                                    </FormField>

                                    <div class="pv-preview-box">
                                        <div class="pv-form-sub-label">{t('构建期模板读取预览')}</div>
                                        <code class="pv-code">
                                            {draft.type === 'boolean'
                                                ? `{{if .${draft.name || 'name'}}}…{{/if}}`
                                                : `{{getvar::${draft.name || 'name'}}}`}
                                        </code>
                                    </div>

                                    {schemaError ? <div class="pv-error-banner">{schemaError}</div> : null}

                                    <div class="pv-form-footer">
                                        {editingOriginalName !== null ? (
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                icon={<IconTrash size={14} />}
                                                className="pv-danger-btn"
                                                onClick={() => handleDeleteDecl(editingOriginalName)}
                                            >
                                                {t('删除声明')}
                                            </Button>
                                        ) : (
                                            <span />
                                        )}
                                        <div class="pv-actions">
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                onClick={() => {
                                                    setDraft(null);
                                                    setEditingOriginalName(null);
                                                    setMobileSchemaPane('list');
                                                }}
                                            >
                                                {t('取消')}
                                            </Button>
                                            <Button variant="primary" size="sm" onClick={handleSaveDraft}>
                                                {t('保存声明')}
                                            </Button>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        ) : (
                            <div class="pv-schema-detail pv-empty">
                                {t('选择左侧声明进行编辑，或点击「新建变量」创建声明。')}
                            </div>
                        )}
                    </div>
                </div>
            )}

            <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                style={{ display: 'none' }}
                onChange={(e) => {
                    const file = e.currentTarget.files?.[0];
                    e.currentTarget.value = '';
                    if (!file) {
                        return;
                    }
                    void file.text().then((text) => {
                        try {
                            handleImportDeclarations(JSON.parse(text));
                        } catch {
                            store.pushToast(t('导入失败：不是有效的 JSON 文件'), 'error');
                        }
                    });
                }}
            />

            <ShadowModal
                open={exportOpen}
                title={t('导出预设变量')}
                onClose={() => setExportOpen(false)}
                maxWidth="640px"
                footer={
                    <div class="pv-actions pv-export-footer">
                        <Button
                            variant="secondary"
                            size="sm"
                            icon={<IconCopy size={14} />}
                            onClick={() => {
                                void copyTextToClipboard(exportJson).then((ok) => {
                                    store.pushToast(
                                        ok ? t('已复制导出 JSON') : t('复制失败，请手动复制'),
                                        ok ? 'success' : 'warning',
                                    );
                                });
                            }}
                        >
                            {t('复制 JSON')}
                        </Button>
                        <Button
                            variant="primary"
                            size="sm"
                            icon={<IconDownload size={14} />}
                            onClick={() => {
                                downloadTextFile(exportFilename, exportJson);
                                store.pushToast(t('已开始下载 {name}', { name: exportFilename }), 'success');
                            }}
                        >
                            {t('下载 JSON')}
                        </Button>
                    </div>
                }
            >
                <div class="pv-export-body">
                    <FormField
                        label={t('导出内容')}
                        hint={t(
                            '默认不包含当前值；如需分享给他人当前配置，可选择「声明 + 当前值」或「仅当前值」。',
                        )}
                    >
                        <SelectInput
                            value={exportKind}
                            options={[
                                {
                                    value: 'patch-decl',
                                    label: t('预设变量声明片段（不含当前值）— extensions.presetVariables'),
                                },
                                {
                                    value: 'patch-both',
                                    label: t('预设变量声明 + 当前变量值（片段）'),
                                },
                                {
                                    value: 'values-only',
                                    label: t('仅导出当前变量值 JSON（不含声明）'),
                                },
                                {
                                    value: 'agentic-preset',
                                    label: t('完整 ST-Agentic 预设 JSON（含声明，不含当前值）'),
                                },
                            ]}
                            onChange={(v) => setExportKind(v as ExportKind)}
                        />
                    </FormField>
                    <pre class="pv-export-preview ag-thin-scroll">{exportJson}</pre>
                </div>
            </ShadowModal>
        </div>
    );
}
