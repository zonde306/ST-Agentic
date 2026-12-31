import type {
    PresetVariableDeclaration,
    PresetVariableOption,
    PresetVariableOverrides,
    PresetVariableType,
    PresetVariableValue,
} from '@/core/types';

/**
 * Any non-blank string is accepted, matching JSON keys and ST local variable names.
 * ST `{{if .name}}` shorthand additionally needs an identifier-like name; use `{{getvar::name}}` otherwise.
 */
export const PRESET_VARIABLE_NAME_PATTERN = /^(?=.*\S)[\s\S]*$/;

const PRESET_VARIABLE_TYPES = new Set<PresetVariableType>([
    'boolean',
    'select',
    'multiselect',
    'number',
    'text',
    'textarea',
]);

/** Value equality (string arrays compared order-insensitively for default delta detection). */
export function isEqualPresetVariableValue(
    a: PresetVariableValue,
    b: PresetVariableValue,
): boolean {
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b)) {
            return false;
        }
        if (a.length !== b.length) {
            return false;
        }
        const sa = [...a].sort();
        const sb = [...b].sort();
        return sa.every((v, i) => v === sb[i]);
    }
    return Object.is(a, b);
}

const VARIABLE_JSON_VFS_PATHS = new Set([
    '/state/variables.json',
    '/chat/variables.json',
    '/global/variables.json',
    '/state/chat_variables.json',
    '/state/global_variables.json',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isValidPresetVariableName(name: unknown): name is string {
    return typeof name === 'string' && PRESET_VARIABLE_NAME_PATTERN.test(name);
}

export function isPresetVariablesJsonPath(path: string): boolean {
    if (typeof path !== 'string') {
        return false;
    }
    let norm = path.trim().replace(/\\/g, '/');
    if (!norm.startsWith('/')) {
        norm = `/${norm}`;
    }
    norm = norm.replace(/\/+/g, '/').replace(/\/$/, '');
    return VARIABLE_JSON_VFS_PATHS.has(norm);
}

function toFiniteNumber(value: unknown): number | undefined {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value === 'string' && value.trim() !== '') {
        const n = Number(value.trim());
        return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
}

function toBooleanValue(value: unknown): boolean {
    if (typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'string') {
        const s = value.trim().toLowerCase();
        return s === 'true' || s === '1' || s === 'on' || s === 'yes';
    }
    return value !== null && value !== undefined && value !== 0;
}

function isSafeRegExpSource(pattern: string): boolean {
    try {
        // eslint-disable-next-line no-new
        new RegExp(pattern);
        return true;
    } catch {
        return false;
    }
}

function normalizeOptions(raw: unknown): PresetVariableOption[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const out: PresetVariableOption[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        const value = typeof item === 'string'
            ? item
            : isPlainRecord(item) && typeof item.value === 'string'
                ? item.value
                : undefined;
        if (value === undefined || seen.has(value)) {
            continue;
        }
        const label = isPlainRecord(item) && typeof item.label === 'string' && item.label.trim()
            ? item.label.trim()
            : value;
        seen.add(value);
        out.push({ value, label });
    }
    return out;
}

export function normalizePresetVariableDeclaration(
    raw: unknown,
): PresetVariableDeclaration | undefined {
    if (!isPlainRecord(raw)) {
        return undefined;
    }
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!isValidPresetVariableName(name)) {
        return undefined;
    }

    const type: PresetVariableType = PRESET_VARIABLE_TYPES.has(raw.type as PresetVariableType)
        ? (raw.type as PresetVariableType)
        : 'text';
    const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : name;
    const group = typeof raw.group === 'string' && raw.group.trim() ? raw.group.trim() : undefined;
    const description =
        typeof raw.description === 'string' && raw.description.trim()
            ? raw.description.trim()
            : undefined;

    const decl: PresetVariableDeclaration = {
        name,
        label,
        ...(group ? { group } : {}),
        type,
        default: '',
    };
    if (description) {
        decl.description = description;
    }

    if (type === 'boolean') {
        decl.default = toBooleanValue(raw.default);
    } else if (type === 'number') {
        let min = toFiniteNumber(raw.min);
        let max = toFiniteNumber(raw.max);
        if (min !== undefined && max !== undefined && min > max) {
            const tmp = min;
            min = max;
            max = tmp;
        }
        if (min !== undefined) {
            decl.min = min;
        }
        if (max !== undefined) {
            decl.max = max;
        }
        const step = toFiniteNumber(raw.step);
        if (step !== undefined && step > 0) {
            decl.step = step;
        }
        if (typeof raw.unit === 'string' && raw.unit.trim()) {
            decl.unit = raw.unit.trim();
        }
        let def = toFiniteNumber(raw.default) ?? min ?? 0;
        if (min !== undefined) {
            def = Math.max(min, def);
        }
        if (max !== undefined) {
            def = Math.min(max, def);
        }
        decl.default = def;
    } else if (type === 'select') {
        const options = normalizeOptions(raw.options);
        if (options.length > 0) {
            decl.options = options;
        }
        const allowCustom = raw.allowCustom === true || options.length === 0;
        if (allowCustom) {
            decl.allowCustom = true;
        }
        let def = raw.default !== undefined && raw.default !== null
            ? String(raw.default)
            : (options[0]?.value ?? '');
        if (!allowCustom && options.length > 0 && !options.some((o) => o.value === def)) {
            def = options[0].value;
        }
        decl.default = def;
    } else if (type === 'multiselect') {
        const options = normalizeOptions(raw.options);
        if (options.length > 0) {
            decl.options = options;
        }
        const allowCustom = raw.allowCustom === true;
        if (allowCustom) {
            decl.allowCustom = true;
        }
        const rawDefaults = Array.isArray(raw.default)
            ? raw.default
            : raw.default === undefined || raw.default === null || raw.default === ''
                ? []
                : [String(raw.default)];
        const def: string[] = [];
        for (const item of rawDefaults) {
            const s = String(item);
            if (!s || def.includes(s)) {
                continue;
            }
            if (!allowCustom && options.length > 0 && !options.some((o) => o.value === s)) {
                continue;
            }
            def.push(s);
        }
        decl.default = def;
    } else {
        const maxLengthRaw = toFiniteNumber(raw.maxLength);
        if (maxLengthRaw !== undefined && maxLengthRaw > 0) {
            decl.maxLength = Math.floor(maxLengthRaw);
        }
        if (typeof raw.pattern === 'string' && raw.pattern && isSafeRegExpSource(raw.pattern)) {
            decl.pattern = raw.pattern;
        }
        let def = typeof raw.default === 'string'
            ? raw.default
            : raw.default === undefined || raw.default === null
                ? ''
                : String(raw.default);
        if (decl.maxLength !== undefined && def.length > decl.maxLength) {
            def = def.slice(0, decl.maxLength);
        }
        decl.default = def;
    }

    return decl;
}

/** Normalize an array (or record map) of declarations, de-duplicating by `name` (first wins). */
export function normalizePresetVariableDeclarations(
    raw: unknown,
): PresetVariableDeclaration[] {
    let list: unknown[] = [];
    if (Array.isArray(raw)) {
        list = raw;
    } else if (isPlainRecord(raw)) {
        list = Object.entries(raw).map(([name, val]) =>
            isPlainRecord(val) && val.name === undefined ? { ...val, name } : val,
        );
    }
    const seen = new Set<string>();
    const out: PresetVariableDeclaration[] = [];
    for (const item of list) {
        const decl = normalizePresetVariableDeclaration(item);
        if (!decl || seen.has(decl.name)) {
            continue;
        }
        seen.add(decl.name);
        out.push(decl);
    }
    return out;
}

export type PresetVariableValidationResult =
    | { ok: true; value: PresetVariableValue }
    | { ok: false; error: string };

/** Validate and coerce an untrusted value against a declaration (used for UI edits and overrides). */
export function validatePresetVariableValue(
    decl: PresetVariableDeclaration,
    raw: unknown,
): PresetVariableValidationResult {
    if (decl.type === 'boolean') {
        if (typeof raw === 'boolean') {
            return { ok: true, value: raw };
        }
        if (raw === 'true' || raw === 'false') {
            return { ok: true, value: raw === 'true' };
        }
        return { ok: false, error: '开关值必须为 true 或 false。' };
    }
    if (decl.type === 'number') {
        const n = toFiniteNumber(raw);
        if (n === undefined) {
            return { ok: false, error: '请输入有效数字。' };
        }
        if (decl.min !== undefined && n < decl.min) {
            return { ok: false, error: `数值不能小于 ${decl.min}。` };
        }
        if (decl.max !== undefined && n > decl.max) {
            return { ok: false, error: `数值不能大于 ${decl.max}。` };
        }
        return { ok: true, value: n };
    }
    const text = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : String(raw);
    if (decl.type === 'select') {
        const options = decl.options ?? [];
        if (!decl.allowCustom && options.length > 0 && !options.some((o) => o.value === text)) {
            return { ok: false, error: '请选择预设选项之一。' };
        }
        return { ok: true, value: text };
    }
    if (decl.type === 'multiselect') {
        const rawItems = Array.isArray(raw)
            ? raw
            : raw === undefined || raw === null || raw === ''
                ? []
                : [raw];
        const options = decl.options ?? [];
        const clean: string[] = [];
        for (const item of rawItems) {
            if (typeof item !== 'string' || item.length === 0 || clean.includes(item)) {
                continue;
            }
            if (!decl.allowCustom && options.length > 0 && !options.some((o) => o.value === item)) {
                return { ok: false, error: `多选值 "${item}" 不在预设选项中。` };
            }
            clean.push(item);
        }
        return { ok: true, value: clean };
    }
    if (decl.maxLength !== undefined && text.length > decl.maxLength) {
        return { ok: false, error: `长度不能超过 ${decl.maxLength} 个字符。` };
    }
    if (decl.pattern && isSafeRegExpSource(decl.pattern)) {
        let matches = false;
        try {
            matches = new RegExp(decl.pattern).test(text);
        } catch {
            matches = true;
        }
        if (!matches) {
            return { ok: false, error: '输入不符合声明的校验正则。' };
        }
    }
    return { ok: true, value: text };
}

/** Normalize overrides for one preset; when `declarations` is supplied, drop invalid or non-delta entries. */
export function normalizePresetVariableOverrides(
    raw: unknown,
    declarations?: readonly PresetVariableDeclaration[],
): PresetVariableOverrides {
    if (!isPlainRecord(raw)) {
        return {};
    }
    if (!declarations) {
        const out: PresetVariableOverrides = {};
        for (const [key, val] of Object.entries(raw)) {
            if (!isValidPresetVariableName(key)) {
                continue;
            }
            if (typeof val === 'string' || typeof val === 'boolean') {
                out[key] = val;
            } else if (typeof val === 'number' && Number.isFinite(val)) {
                out[key] = val;
            } else if (Array.isArray(val)) {
                out[key] = val.filter((v): v is string => typeof v === 'string');
            }
        }
        return out;
    }

    const out: PresetVariableOverrides = {};
    for (const decl of declarations) {
        if (!Object.hasOwn(raw, decl.name)) {
            continue;
        }
        const validated = validatePresetVariableValue(decl, raw[decl.name]);
        if (validated.ok && !isEqualPresetVariableValue(validated.value, decl.default)) {
            out[decl.name] = validated.value;
        }
    }
    return out;
}

/** Resolve effective values: valid override wins; otherwise declaration default. */
export function resolvePresetVariableValues(
    declarations: readonly PresetVariableDeclaration[] | undefined,
    overrides?: PresetVariableOverrides,
): Record<string, PresetVariableValue> {
    const out: Record<string, PresetVariableValue> = {};
    if (!declarations || declarations.length === 0) {
        return out;
    }
    for (const decl of declarations) {
        const hasOverride = Boolean(overrides) && Object.hasOwn(overrides as object, decl.name);
        if (hasOverride) {
            const validated = validatePresetVariableValue(decl, (overrides as PresetVariableOverrides)[decl.name]);
            if (validated.ok) {
                out[decl.name] = validated.value;
                continue;
            }
        }
        out[decl.name] = Array.isArray(decl.default) ? [...decl.default] : decl.default;
    }
    return out;
}

/** Convert effective values to ST local variable string values (`false` -> `'false'`, numbers -> decimal string). */
export function presetVariableValuesToLocalStrings(
    values: Record<string, PresetVariableValue>,
): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(values)) {
        out[key] = Array.isArray(value)
            ? JSON.stringify(value)
            : typeof value === 'string'
                ? value
                : String(value);
    }
    return out;
}

/** Return clean JSON-safe declaration objects for export into `extensions.presetVariables`. */
export function serializePresetVariableDeclarations(
    declarations: readonly PresetVariableDeclaration[],
): PresetVariableDeclaration[] {
    const out: PresetVariableDeclaration[] = [];
    for (const raw of declarations) {
        const decl = normalizePresetVariableDeclaration(raw);
        if (!decl) {
            continue;
        }
        const item: PresetVariableDeclaration = {
            name: decl.name,
            label: decl.label,
            type: decl.type,
            default: decl.default,
        };
        if (decl.group) {
            item.group = decl.group;
        }
        if (decl.description) {
            item.description = decl.description;
        }
        if (decl.options && decl.options.length > 0) {
            item.options = decl.options.map((o) => ({ value: o.value, label: o.label }));
        }
        if (decl.allowCustom) {
            item.allowCustom = true;
        }
        if (decl.min !== undefined) {
            item.min = decl.min;
        }
        if (decl.max !== undefined) {
            item.max = decl.max;
        }
        if (decl.step !== undefined) {
            item.step = decl.step;
        }
        if (decl.unit) {
            item.unit = decl.unit;
        }
        if (decl.maxLength !== undefined) {
            item.maxLength = decl.maxLength;
        }
        if (decl.pattern) {
            item.pattern = decl.pattern;
        }
        out.push(item);
    }
    return out;
}

/** Build a mergeable ST-native preset patch `{ extensions: { presetVariables, presetVariableValues? } }`. */
export function buildPresetVariablePatchPayload(
    declarations: readonly PresetVariableDeclaration[],
    options: { values?: Record<string, PresetVariableValue>; includeValues?: boolean } = {},
): {
    extensions: {
        presetVariables: PresetVariableDeclaration[];
        presetVariableValues?: Record<string, PresetVariableValue>;
    };
} {
    const extensions: {
        presetVariables: PresetVariableDeclaration[];
        presetVariableValues?: Record<string, PresetVariableValue>;
    } = {
        presetVariables: serializePresetVariableDeclarations(declarations),
    };
    if (options.includeValues && options.values) {
        const clean: Record<string, PresetVariableValue> = {};
        const allowed = new Set(declarations.map((d) => d.name));
        for (const [key, val] of Object.entries(options.values)) {
            if (allowed.has(key)) {
                clean[key] = val;
            }
        }
        extensions.presetVariableValues = clean;
    }
    return { extensions };
}

export function filterHiddenVariablesFromRecord(
    vars: Record<string, unknown>,
    hiddenNames: ReadonlySet<string>,
): Record<string, unknown> {
    if (hiddenNames.size === 0) {
        return vars;
    }
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(vars)) {
        if (!hiddenNames.has(key)) {
            out[key] = value;
        }
    }
    return out;
}

/** Filter declared preset variable names from a `/variables.json` JSON string (no-op on non-object JSON). */
export function filterPresetVariablesFromJsonText(
    text: string,
    hiddenNames: ReadonlySet<string>,
): string {
    if (hiddenNames.size === 0 || typeof text !== 'string' || !text.includes('"')) {
        return text;
    }
    try {
        const parsed: unknown = JSON.parse(text);
        if (!isPlainRecord(parsed)) {
            return text;
        }
        let changed = false;
        for (const key of Object.keys(parsed)) {
            if (hiddenNames.has(key)) {
                changed = true;
                break;
            }
        }
        if (!changed) {
            return text;
        }
        const filtered = filterHiddenVariablesFromRecord(parsed, hiddenNames);
        return JSON.stringify(filtered, null, text.includes('\n') ? 2 : undefined);
    } catch {
        return text;
    }
}

/**
 * Global provider used by `VfsVarsAdapter` (agent `ctx.vars` and assistant variable adapters)
 * to hide and protect active preset variable names in `read_variables` / `patch_variables`.
 */
let hiddenNamesProvider: (() => Iterable<string> | ReadonlySet<string> | undefined) | undefined;

export function setPresetVariableHiddenNamesProvider(
    provider: (() => Iterable<string> | ReadonlySet<string> | undefined) | undefined,
): void {
    hiddenNamesProvider = provider;
}

export function getHiddenPresetVariableNames(): ReadonlySet<string> {
    if (!hiddenNamesProvider) {
        return new Set();
    }
    try {
        const result = hiddenNamesProvider();
        if (!result) {
            return new Set();
        }
        return result instanceof Set ? result : new Set(result);
    } catch {
        return new Set();
    }
}
