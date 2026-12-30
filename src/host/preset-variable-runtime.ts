import { main_api } from '@st/script.js';
import { eventSource as defaultEventSource, event_types as defaultEventTypes } from '@st/scripts/events.js';
import { resolveActivePreset } from '@/core/config';
import {
    applyTemporaryLocalVariablesToMetadata,
    presetVariableValuesToLocalStrings,
    resolvePresetVariableValues,
    setPresetVariableHiddenNamesProvider,
} from '@/core/preset-variables';
import type { HostBridge } from '@/core/bridge';
import type { Settings } from '@/core/types';

interface EventSourceLike {
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
    off?(event: string, listener: (...args: unknown[]) => void): unknown;
    makeFirst?(event: string, listener: (...args: unknown[]) => void): unknown;
    makeLast?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface PresetVariableRuntimeOptions {
    getSettings: () => Settings;
    bridge: Pick<HostBridge, 'getMetadata'>;
    eventSource?: EventSourceLike;
    eventTypes?: Record<string, string | undefined>;
    /** Failsafe cleanup timeout for a stuck native generation window (default 120s). */
    safetyTimeoutMs?: number;
    /** Override host API detection (defaults to ST `main_api`). */
    getMainApi?: () => string | undefined;
}

export interface PresetVariableRuntimeHandle {
    dispose(): void;
}

/**
 * Host runtime for preset variables:
 * 1. Registers the active preset's declared variable names as hidden/protected in
 *    `read_variables` / `patch_variables` (via `VfsVarsAdapter` global provider).
 * 2. Keeps preset variables present as temporary ST local variables during native ST
 *    prompt builds (e.g. `runMode === 'off'` or quiet/native `generate()` calls, including
 *    ST-Prompt-Template's `GENERATION_AFTER_COMMANDS` and `CHAT_COMPLETION_SETTINGS_READY` /
 *    `GENERATE_AFTER_DATA` EJS passes) and removes/restores them right after prompt build
 *    without ever persisting `chat_metadata`.
 */
export function setupPresetVariableRuntime(
    options: PresetVariableRuntimeOptions,
): PresetVariableRuntimeHandle {
    const es = options.eventSource ?? (defaultEventSource as unknown as EventSourceLike);
    const et = options.eventTypes ?? defaultEventTypes;
    const safetyTimeoutMs = options.safetyTimeoutMs ?? 120_000;

    setPresetVariableHiddenNamesProvider(() => {
        const preset = resolveActivePreset(options.getSettings());
        return preset.presetVariables?.map((d) => d.name);
    });

    const openTokens = new Set<symbol>();
    let restoreOverlay: (() => void) | null = null;
    let safetyTimer: ReturnType<typeof setTimeout> | null = null;

    const clearSafetyTimer = (): void => {
        if (safetyTimer !== null) {
            clearTimeout(safetyTimer);
            safetyTimer = null;
        }
    };

    const closeAll = (): void => {
        openTokens.clear();
        clearSafetyTimer();
        if (restoreOverlay) {
            const restore = restoreOverlay;
            restoreOverlay = null;
            restore();
        }
    };

    const openToken = (dryRun?: unknown): void => {
        if (dryRun === true) {
            return;
        }
        const settings = options.getSettings();
        const preset = resolveActivePreset(settings);
        if (!preset.presetVariables || preset.presetVariables.length === 0) {
            closeAll();
            return;
        }
        const token = Symbol('native-pv-window');
        openTokens.add(token);
        if (!restoreOverlay) {
            const values = resolvePresetVariableValues(
                preset.presetVariables,
                settings.presetVariableValues?.[preset.id],
            );
            restoreOverlay = applyTemporaryLocalVariablesToMetadata(
                options.bridge.getMetadata(),
                presetVariableValuesToLocalStrings(values),
            );
        }
        clearSafetyTimer();
        safetyTimer = setTimeout(closeAll, safetyTimeoutMs);
    };

    const unbinders: Array<() => void> = [];
    const bind = (
        eventName: string | undefined,
        fn: (...args: unknown[]) => void,
        order: 'normal' | 'first' | 'last' = 'normal',
    ): void => {
        if (!eventName || typeof es?.on !== 'function') {
            return;
        }
        es.on(eventName, fn);
        if (order === 'first' && typeof es.makeFirst === 'function') {
            es.makeFirst(eventName, fn);
        } else if (order === 'last' && typeof es.makeLast === 'function') {
            es.makeLast(eventName, fn);
        }
        unbinders.push(() => {
            if (typeof es.removeListener === 'function') {
                es.removeListener(eventName, fn);
            } else if (typeof es.off === 'function') {
                es.off(eventName, fn);
            }
        });
    };

    // Open before ST-Prompt-Template's `GENERATION_AFTER_COMMANDS` precache and
    // `GENERATE_AFTER_DATA` non-openai EJS rendering.
    bind(et.GENERATION_AFTER_COMMANDS, (...args: unknown[]) => openToken(args[2]), 'first');
    bind(et.GENERATE_AFTER_DATA, (...args: unknown[]) => {
        const data = args[0] as { dryRun?: unknown } | undefined;
        openToken(args[1] ?? data?.dryRun);
    }, 'first');

    // Close AFTER ST-Prompt-Template has rendered EJS on both chat-completion and
    // text-completion paths (`makeLast`).
    bind(et.CHAT_COMPLETION_SETTINGS_READY, () => closeAll(), 'last');
    bind(et.GENERATE_AFTER_DATA, () => {
        // Non-openai text completion renders EJS inside `handleGenerateAfter` (which
        // runs between our `makeFirst` open and `makeLast` close). OpenAI keeps the
        // window open until `CHAT_COMPLETION_SETTINGS_READY` (before `fetch`).
        const getApi = options.getMainApi ?? (() => String(main_api ?? ''));
        if (getApi() !== 'openai') {
            closeAll();
        }
    }, 'last');

    bind(et.GENERATION_STOPPED, closeAll);
    bind(et.GENERATION_ENDED, closeAll, 'last');
    bind(et.MESSAGE_RECEIVED, closeAll, 'last');
    bind(et.CHAT_CHANGED, closeAll);

    let disposed = false;
    return {
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            closeAll();
            for (const unbind of unbinders.splice(0)) {
                try {
                    unbind();
                } catch {
                    // Ignore teardown errors on host emitter.
                }
            }
            setPresetVariableHiddenNamesProvider(undefined);
        },
    };
}
