import type { PresetVariableDeclaration, PresetVariableOption, PresetVariableType } from '@/core/types';
import {
    isValidPresetVariableName,
    normalizePresetVariableDeclaration,
} from './preset-variables';

/** UI-friendly editable draft of a `PresetVariableDeclaration` (numeric fields held as strings). */
export interface PresetVariableDraft {
    name: string;
    label: string;
    group: string;
    type: PresetVariableType;
    defaultBool: boolean;
    defaultStr: string;
    defaultNum: string;
    defaultMulti: string[];
    description: string;
    options: PresetVariableOption[];
    allowCustom: boolean;
    min: string;
    max: string;
    step: string;
    unit: string;
    maxLength: string;
    pattern: string;
}

export function declarationToDraft(decl?: PresetVariableDeclaration): PresetVariableDraft {
    return {
        name: decl?.name ?? '',
        label: decl?.label ?? '',
        group: decl?.group ?? '',
        type: decl?.type ?? 'boolean',
        defaultBool: decl?.type === 'boolean' ? decl.default === true : true,
        defaultStr:
            decl && (decl.type === 'select' || decl.type === 'text' || decl.type === 'textarea')
                ? String(decl.default)
                : '',
        defaultNum: decl?.type === 'number' ? String(decl.default) : '800',
        defaultMulti:
            decl?.type === 'multiselect' && Array.isArray(decl.default)
                ? [...decl.default]
                : [],
        description: decl?.description ?? '',
        options:
            decl?.options?.map((o) => ({ value: o.value, label: o.label }))
            ?? [
                { value: 'option_a', label: '选项 A' },
                { value: 'option_b', label: '选项 B' },
            ],
        allowCustom: decl?.allowCustom ?? false,
        min: decl?.min !== undefined ? String(decl.min) : '0',
        max: decl?.max !== undefined ? String(decl.max) : '100',
        step: decl?.step !== undefined ? String(decl.step) : '1',
        unit: decl?.unit ?? '',
        maxLength: decl?.maxLength !== undefined ? String(decl.maxLength) : '',
        pattern: decl?.pattern ?? '',
    };
}

export type DraftBuildResult =
    | { ok: true; declaration: PresetVariableDeclaration }
    | { ok: false; error: string };

/** Validate a schema editor draft and convert to a clean `PresetVariableDeclaration`. */
export function buildDeclarationFromDraft(
    draft: PresetVariableDraft,
    options: { existingNames?: readonly string[]; selfOriginalName?: string } = {},
): DraftBuildResult {
    const name = draft.name.trim();
    if (!isValidPresetVariableName(name)) {
        return {
            ok: false,
            error: '变量名需以英文字母开头，仅含字母/数字/下划线/连字符（最长 64 字符），不支持点号。',
        };
    }
    if (
        options.existingNames
        && name !== options.selfOriginalName
        && options.existingNames.includes(name)
    ) {
        return { ok: false, error: `变量名 "${name}" 已被其他声明使用。` };
    }
    const label = draft.label.trim();
    if (!label) {
        return { ok: false, error: '请填写显示名称。' };
    }

    const raw: Record<string, unknown> = {
        name,
        label,
        group: draft.group.trim() || undefined,
        type: draft.type,
        description: draft.description.trim() || undefined,
    };

    if (draft.type === 'boolean') {
        raw.default = draft.defaultBool;
    } else if (draft.type === 'number') {
        const min = draft.min.trim() === '' ? undefined : Number(draft.min);
        const max = draft.max.trim() === '' ? undefined : Number(draft.max);
        const step = draft.step.trim() === '' ? undefined : Number(draft.step);
        const def = Number(draft.defaultNum);
        if (min !== undefined && (!Number.isFinite(min) || min < -1e12)) {
            return { ok: false, error: '最小值无效。' };
        }
        if (max !== undefined && (!Number.isFinite(max) || max > 1e12)) {
            return { ok: false, error: '最大值无效。' };
        }
        if (min !== undefined && max !== undefined && min > max) {
            return { ok: false, error: '最小值不能大于最大值。' };
        }
        if (step !== undefined && (!Number.isFinite(step) || step <= 0)) {
            return { ok: false, error: '步长必须是大于 0 的数字。' };
        }
        if (!Number.isFinite(def)) {
            return { ok: false, error: '数字默认值无效。' };
        }
        if ((min !== undefined && def < min) || (max !== undefined && def > max)) {
            return { ok: false, error: `数字默认值需位于 ${min ?? '-∞'}–${max ?? '+∞'} 之间。` };
        }
        raw.min = min;
        raw.max = max;
        raw.step = step;
        raw.default = def;
        raw.unit = draft.unit.trim() || undefined;
    } else if (draft.type === 'select' || draft.type === 'multiselect') {
        const seen = new Set<string>();
        const opts: PresetVariableOption[] = [];
        for (const o of draft.options) {
            const value = o.value.trim();
            if (!value || seen.has(value)) {
                continue;
            }
            seen.add(value);
            opts.push({ value, label: o.label.trim() || value });
        }
        if (opts.length === 0 && !draft.allowCustom) {
            return { ok: false, error: '选项变量至少需要一个有效选项，或开启「允许自定义值」。' };
        }
        raw.options = opts.length > 0 ? opts : undefined;
        raw.allowCustom = draft.allowCustom;
        if (draft.type === 'select') {
            let def = draft.defaultStr;
            if (opts.length > 0 && !draft.allowCustom && !opts.some((o) => o.value === def)) {
                def = opts[0].value;
            }
            raw.default = def;
        } else {
            const def: string[] = [];
            for (const item of draft.defaultMulti) {
                const s = String(item).trim();
                if (!s || def.includes(s)) {
                    continue;
                }
                if (!draft.allowCustom && opts.length > 0 && !opts.some((o) => o.value === s)) {
                    return { ok: false, error: `多选默认值 "${s}" 不在选项列表中。` };
                }
                def.push(s);
            }
            raw.default = def;
        }
    } else {
        const maxLength = draft.maxLength.trim() === '' ? undefined : Number(draft.maxLength);
        if (maxLength !== undefined && (!Number.isFinite(maxLength) || maxLength <= 0)) {
            return { ok: false, error: '最大长度必须是大于 0 的整数。' };
        }
        const pattern = draft.pattern.trim();
        if (pattern) {
            try {
                // eslint-disable-next-line no-new
                new RegExp(pattern);
            } catch {
                return { ok: false, error: '校验正则语法无效。' };
            }
        }
        if (maxLength !== undefined && draft.defaultStr.length > maxLength) {
            return { ok: false, error: `默认值长度超过最大长度 ${maxLength}。` };
        }
        raw.maxLength = maxLength !== undefined ? Math.floor(maxLength) : undefined;
        raw.pattern = pattern || undefined;
        raw.default = draft.defaultStr;
    }

    const decl = normalizePresetVariableDeclaration(raw);
    if (!decl) {
        return { ok: false, error: '声明无效。' };
    }
    return { ok: true, declaration: decl };
}
