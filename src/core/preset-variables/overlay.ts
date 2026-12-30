import type { HostBridge, ToolVarsApi, ToolVarsOptions } from '@/core/bridge';
import type { PresetVariableValue } from '@/core/types';
import { isPresetVariablesJsonPath } from './preset-variables';

interface KeyLayer {
    id: symbol;
    value: string;
}

interface KeyStack {
    hadOriginal: boolean;
    originalValue: unknown;
    layers: KeyLayer[];
}

interface ContainerState {
    keyStacks: Map<string, KeyStack>;
    createdContainer: boolean;
}

const overlayStates = new WeakMap<object, ContainerState>();

/**
 * Apply string values directly to a metadata object's `variables` record IN PLACE without
 * calling `saveMetadata` / `saveMetadataDebounced`. Returns an idempotent restore function
 * that is safe under nested or out-of-order overlays and chat switches (binds to the
 * original `variables` object reference).
 */
export function applyTemporaryLocalVariablesToMetadata(
    metadata: Record<string, unknown>,
    values: Record<string, string>,
): () => void {
    const keys = Object.keys(values);
    if (!metadata || typeof metadata !== 'object' || keys.length === 0) {
        return () => {};
    }

    let createdContainer = false;
    let vars = metadata.variables;
    if (!vars || typeof vars !== 'object' || Array.isArray(vars)) {
        vars = {};
        metadata.variables = vars;
        createdContainer = true;
    }
    const varsObj = vars as Record<string, unknown>;

    let state = overlayStates.get(varsObj);
    if (!state) {
        state = { keyStacks: new Map(), createdContainer: false };
        overlayStates.set(varsObj, state);
    }
    if (createdContainer) {
        state.createdContainer = true;
    }

    const token = Symbol('preset-variable-overlay');
    for (const key of keys) {
        let stack = state.keyStacks.get(key);
        if (!stack) {
            stack = {
                hadOriginal: Object.hasOwn(varsObj, key),
                originalValue: varsObj[key],
                layers: [],
            };
            state.keyStacks.set(key, stack);
        }
        stack.layers.push({ id: token, value: values[key] });
        varsObj[key] = values[key];
    }

    let restored = false;
    return () => {
        if (restored) {
            return;
        }
        restored = true;
        for (const key of keys) {
            const stack = state.keyStacks.get(key);
            if (!stack) {
                continue;
            }
            const idx = stack.layers.findIndex((l) => l.id === token);
            if (idx >= 0) {
                stack.layers.splice(idx, 1);
            }
            if (stack.layers.length > 0) {
                varsObj[key] = stack.layers[stack.layers.length - 1].value;
            } else {
                if (stack.hadOriginal) {
                    varsObj[key] = stack.originalValue;
                } else {
                    delete varsObj[key];
                }
                state.keyStacks.delete(key);
            }
        }
        if (state.keyStacks.size === 0) {
            overlayStates.delete(varsObj);
            if (state.createdContainer && metadata.variables === varsObj) {
                const remaining = Object.keys(varsObj);
                if (remaining.length === 0) {
                    delete metadata.variables;
                }
            }
        }
    };
}

export async function withTemporaryLocalVariables<T>(
    bridge: Pick<HostBridge, 'getMetadata'>,
    values: Record<string, string>,
    fn: () => Promise<T> | T,
): Promise<T> {
    if (Object.keys(values).length === 0) {
        return fn();
    }
    const restore = applyTemporaryLocalVariablesToMetadata(bridge.getMetadata(), values);
    try {
        return await fn();
    } finally {
        restore();
    }
}

export function withTemporaryLocalVariablesSync<T>(
    bridge: Pick<HostBridge, 'getMetadata'>,
    values: Record<string, string>,
    fn: () => T,
): T {
    if (Object.keys(values).length === 0) {
        return fn();
    }
    const restore = applyTemporaryLocalVariablesToMetadata(bridge.getMetadata(), values);
    try {
        return fn();
    } finally {
        restore();
    }
}

function firstPathSegment(path: string): string | undefined {
    const trimmed = path.trim();
    if (!trimmed) {
        return undefined;
    }
    const seg = trimmed.startsWith('/')
        ? trimmed.slice(1).split('/')[0]?.replace(/~1/g, '/').replace(/~0/g, '~')
        : trimmed.split(/[./]/)[0];
    return seg || undefined;
}

function readNestedFromValue(root: unknown, path: string): unknown {
    const trimmed = path.trim();
    if (!trimmed) {
        return root;
    }
    const segments = trimmed.startsWith('/')
        ? trimmed.slice(1).split('/').filter((s) => s.length > 0).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
        : trimmed.split(/[./]/).filter(Boolean);
    let curr: unknown = root;
    for (const seg of segments) {
        if (curr === null || curr === undefined) {
            return undefined;
        }
        if (Array.isArray(curr)) {
            const idx = Number(seg);
            curr = Number.isInteger(idx) ? curr[idx] : undefined;
        } else if (typeof curr === 'object') {
            curr = (curr as Record<string, unknown>)[seg];
        } else {
            return undefined;
        }
    }
    return curr;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function setNestedLocalValue(root: unknown, segments: string[], value: unknown): unknown {
    if (segments.length === 0) {
        return value;
    }
    const [head, ...rest] = segments;
    if (Array.isArray(root)) {
        const copy = [...root];
        const idx = Number(head);
        if (Number.isInteger(idx) && idx >= 0) {
            copy[idx] = setNestedLocalValue(copy[idx], rest, value);
        }
        return copy;
    }
    const base = isPlainObject(root) ? root : {};
    return { ...base, [head]: setNestedLocalValue(base[head], rest, value) };
}

function applyLocalMergePatch(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...target };
    for (const [key, value] of Object.entries(patch)) {
        if (value === null) {
            delete out[key];
        } else if (isPlainObject(value) && isPlainObject(out[key])) {
            out[key] = applyLocalMergePatch(out[key] as Record<string, unknown>, value);
        } else {
            out[key] = value;
        }
    }
    return out;
}

/**
 * `ToolVarsApi` overlay for preset pre/post-process scripts: reads see preset variables
 * (with script writes to preset keys kept in a local shadow map, never persisted to VFS);
 * non-preset variables delegate straight to the underlying adapter.
 */
export function createPresetVariableScriptVarsAdapter(
    base: ToolVarsApi,
    initialValues: Record<string, PresetVariableValue>,
): ToolVarsApi {
    const presetNames = new Set(Object.keys(initialValues));
    let shadow: Record<string, unknown> = { ...initialValues };

    if (presetNames.size === 0) {
        return base;
    }

    const readAll = async (opts?: ToolVarsOptions): Promise<Record<string, unknown>> => {
        const raw = await base.get(undefined, opts);
        return {
            ...(isPlainObject(raw) ? raw : {}),
            ...shadow,
        };
    };

    return {
        async get(path?: string, opts?: ToolVarsOptions): Promise<unknown> {
            if (!path || !path.trim()) {
                return readAll(opts);
            }
            const top = firstPathSegment(path);
            if (top && presetNames.has(top)) {
                return readNestedFromValue(shadow, path);
            }
            return base.get(path, opts);
        },
        async set(path: string, value: unknown, opts?: ToolVarsOptions): Promise<void> {
            const top = firstPathSegment(path);
            if (top && presetNames.has(top)) {
                const trimmed = path.trim();
                const segments = trimmed.startsWith('/')
                    ? trimmed.slice(1).split('/').filter(Boolean).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
                    : trimmed.split(/[./]/).filter(Boolean);
                shadow = setNestedLocalValue(shadow, segments.length > 0 ? segments : [top], value) as Record<string, unknown>;
                return;
            }
            return base.set(path, value, opts);
        },
        async patch(
            ops: Record<string, unknown> | Array<Record<string, unknown>>,
            opts?: ToolVarsOptions,
        ): Promise<Record<string, unknown>> {
            if (!Array.isArray(ops)) {
                const presetPatch: Record<string, unknown> = {};
                const restPatch: Record<string, unknown> = {};
                for (const [key, value] of Object.entries(ops)) {
                    if (presetNames.has(key)) {
                        presetPatch[key] = value;
                    } else {
                        restPatch[key] = value;
                    }
                }
                shadow = applyLocalMergePatch(shadow, presetPatch);
                if (Object.keys(restPatch).length > 0) {
                    await base.patch(restPatch, opts);
                }
            } else {
                const presetOps: Array<Record<string, unknown>> = [];
                const restOps: Array<Record<string, unknown>> = [];
                for (const op of ops) {
                    const opPath = typeof op.path === 'string' ? op.path : '';
                    const top = firstPathSegment(opPath);
                    if (top && presetNames.has(top)) {
                        presetOps.push(op);
                    } else {
                        restOps.push(op);
                    }
                }
                for (const op of presetOps) {
                    const opPath = String(op.path ?? '');
                    const key = firstPathSegment(opPath);
                    if (key) {
                        if (op.op === 'remove') {
                            const next = { ...shadow };
                            delete next[key];
                            shadow = next;
                        } else {
                            shadow = { ...shadow, [key]: op.value };
                        }
                    }
                }
                if (restOps.length > 0) {
                    await base.patch(restOps, opts);
                }
            }
            return readAll(opts);
        },
    };
}

export { isPresetVariablesJsonPath };
