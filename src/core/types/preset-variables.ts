/**
 * Preset-scoped declarative variables (`extensions.presetVariables` on ST presets).
 *
 * Declarations travel with the preset; current values are local device/chat-user state
 * and never travel in preset exports unless explicitly requested. During prompt build
 * and pre/post-processing they are exposed as temporary ST local variables (and in
 * Agentic `vars` / pre/post hook payloads) and removed afterwards.
 */

export type PresetVariableType = 'boolean' | 'select' | 'multiselect' | 'number' | 'text' | 'textarea';

/** Effective value for a preset variable; `multiselect` values are string arrays. */
export type PresetVariableValue = boolean | number | string | string[];

export interface PresetVariableOption {
    value: string;
    label: string;
}

export interface PresetVariableDeclaration {
    /** ST local variable name (`[a-zA-Z][a-zA-Z0-9_-]*`), not auto-prefixed. */
    name: string;
    /** Human-readable label shown in the settings panel. */
    label: string;
    /** Group name shown in the group rail (optional; ungrouped when omitted). */
    group?: string;
    type: PresetVariableType;
    default: PresetVariableValue;
    description?: string;
    /** Options for `select` variables. */
    options?: PresetVariableOption[];
    /** For `select`, allow values outside `options`. */
    allowCustom?: boolean;
    /** For `number` variables. */
    min?: number;
    max?: number;
    step?: number;
    /** Display-only unit suffix (e.g. `字`, `楼`). */
    unit?: string;
    /** For `text` / `textarea` variables. */
    maxLength?: number;
    /** Optional JS RegExp source string for `text` / `textarea` validation. */
    pattern?: string;
}

/** Overrides keyed by preset variable name; stores only values differing from default. */
export type PresetVariableOverrides = Record<string, PresetVariableValue>;
