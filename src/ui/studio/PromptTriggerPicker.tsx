import { useMemo, useState } from 'preact/hooks';
import { BUILTIN_PROMPT_TRIGGER_GROUPS } from '@/core/config';
import type { PromptBlock, PromptTriggerType, TriggerRule } from '@/core/types';
import { Button } from '@/ui/components';
import { IconCheck, IconFilter } from '@/ui/components/Icons';
import { useI18n } from '@/ui/i18n';
import { getLocalizedPromptTriggerDisplay } from './studio-helpers';

export interface PromptTriggerPickerProps {
    value: readonly PromptTriggerType[];
    onChange: (next: PromptTriggerType[]) => void;
    placement?: PromptBlock['placement'];
    isMainAgent?: boolean;
    presetTriggers?: readonly TriggerRule[];
}

export function PromptTriggerPicker({
    value,
    onChange,
    placement,
    isMainAgent,
    presetTriggers,
}: PromptTriggerPickerProps) {
    const { t } = useI18n();
    const [expanded, setExpanded] = useState(false);

    const selectedSet = useMemo(() => new Set<string>(value), [value]);

    const agentTriggerRules = useMemo(
        () => (presetTriggers ?? []).filter((rule) => rule.kind === 'agent'),
        [presetTriggers],
    );

    const toggleTrigger = (triggerId: PromptTriggerType) => {
        if (selectedSet.has(triggerId)) {
            onChange(value.filter((item) => item !== triggerId));
        } else {
            onChange([...value, triggerId]);
        }
    };

    const hasMainSubAction = value.some(
        (tag) =>
            tag === 'main_normal'
            || tag === 'main_continue'
            || tag === 'main_regenerate'
            || tag === 'main_swipe',
    );
    const hasOffMainlineTag = value.some(
        (tag) => tag === 'assistant' || tag.startsWith('assistant_') || tag === 'sidegen',
    );

    return (
        <div class="ag-trigger-picker">
            <div class="ag-trigger-picker-bar">
                <div class="ag-trigger-picker-chips">
                    {value.length === 0 ? (
                        <span class="ag-trigger-picker-placeholder">
                            {t('未限定 (默认仅对当前智能体生效；选择后仅在匹配模式参与生成)')}
                        </span>
                    ) : (
                        value.map((tag) => {
                            const display = getLocalizedPromptTriggerDisplay(tag, presetTriggers);
                            return (
                                <button
                                    key={tag}
                                    type="button"
                                    class={`ag-trigger-chip ag-badge ag-badge-${display.tone}`}
                                    aria-label={t('移除触发器 {label}', { label: display.label })}
                                    title={t('点击移除：{label}', { label: display.label })}
                                    onClick={() =>
                                        onChange(value.filter((item) => item !== tag))
                                    }
                                >
                                    <span>{display.shortLabel}</span>
                                    <span class="ag-trigger-chip-x" aria-hidden="true">
                                        ×
                                    </span>
                                </button>
                            );
                        })
                    )}
                </div>

                <div class="ag-trigger-picker-actions">
                    {value.length > 0 ? (
                        <Button
                            size="sm"
                            variant="ghost"
                            ariaLabel={t('清空已选触发器')}
                            onClick={() => onChange([])}
                        >
                            {t('清空')}
                        </Button>
                    ) : null}
                    <Button
                        size="sm"
                        variant="secondary"
                        active={expanded}
                        icon={<IconFilter size={13} />}
                        ariaLabel={expanded ? t('收起触发器选择面板') : t('展开触发器选择面板')}
                        onClick={() => setExpanded((prev) => !prev)}
                    >
                        {expanded ? t('收起') : t('选择触发器')}
                    </Button>
                </div>
            </div>

            {expanded ? (
                <div class="ag-trigger-panel" role="group" aria-label={t('生成触发器筛选列表')}>
                    {BUILTIN_PROMPT_TRIGGER_GROUPS.map((group) => (
                        <div key={group.id} class="ag-trigger-group">
                            <div class="ag-trigger-group-title">{t(group.label)}</div>
                            <div class="ag-trigger-options">
                                {group.options.map((opt) => {
                                    const active = selectedSet.has(opt.id);
                                    const optLabel = t(opt.label);
                                    const optDesc = t(opt.desc);
                                    return (
                                        <button
                                            key={opt.id}
                                            type="button"
                                            aria-pressed={active}
                                            title={optDesc}
                                            class={
                                                active
                                                    ? 'ag-trigger-option ag-trigger-option-active'
                                                    : 'ag-trigger-option'
                                            }
                                            onClick={() => toggleTrigger(opt.id)}
                                        >
                                            <div class="ag-trigger-option-head">
                                                <span class="ag-trigger-option-label">
                                                    {optLabel}
                                                </span>
                                                {active ? (
                                                    <span class="ag-trigger-option-check">
                                                        <IconCheck size={13} />
                                                    </span>
                                                ) : null}
                                            </div>
                                            <div class="ag-trigger-option-desc">{optDesc}</div>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    ))}

                    {agentTriggerRules.length > 0 ? (
                        <div class="ag-trigger-group">
                            <div class="ag-trigger-group-title">{t('指定预设触发器')}</div>
                            <div class="ag-trigger-options">
                                {agentTriggerRules.map((rule) => {
                                    const triggerId: PromptTriggerType = `trigger_rule:${rule.id}`;
                                    const active = selectedSet.has(triggerId);
                                    const meta = `${rule.phase} · ${rule.agentProfileId}${rule.enabled ? '' : ` · ${t('已停用')}`}`;
                                    return (
                                        <button
                                            key={triggerId}
                                            type="button"
                                            aria-pressed={active}
                                            title={`${rule.label} (${meta})`}
                                            class={
                                                active
                                                    ? 'ag-trigger-option ag-trigger-option-active'
                                                    : 'ag-trigger-option'
                                            }
                                            onClick={() => toggleTrigger(triggerId)}
                                        >
                                            <div class="ag-trigger-option-head">
                                                <span class="ag-trigger-option-label">
                                                    {rule.label}
                                                </span>
                                                {active ? (
                                                    <span class="ag-trigger-option-check">
                                                        <IconCheck size={13} />
                                                    </span>
                                                ) : null}
                                            </div>
                                            <div class="ag-trigger-option-desc">{meta}</div>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    ) : null}
                </div>
            ) : null}

            {placement === 'prefix' && hasMainSubAction ? (
                <div class="ag-field-hint" style={{ color: 'var(--warning)' }}>
                    {t('提示：按主生成细分动作（普通/继续/重生成/Swipe）筛选时，建议将注入位置设为 Layer 2 Tail 以保持 Layer 0 静态前缀缓存不变。')}
                </div>
            ) : null}

            {isMainAgent === false && hasOffMainlineTag ? (
                <div class="ag-field-hint">
                    {t('提示：助手工作台与 SideGen 当前仅从预设的「主叙事 Agent」提示词列表读取匹配条目。')}
                </div>
            ) : null}
        </div>
    );
}
