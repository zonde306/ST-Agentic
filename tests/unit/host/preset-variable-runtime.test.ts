import { afterEach, describe, expect, it, vi } from 'vitest';

const stMocks = vi.hoisted(() => {
    const saveMetadataDebounced = vi.fn();
    return {
        saveMetadataDebounced,
        main_api: 'openai',
        metadata: {} as Record<string, unknown>,
        eventSource: {
            on: vi.fn(),
            removeListener: vi.fn(),
            makeFirst: vi.fn(),
            makeLast: vi.fn(),
        },
        event_types: {
            GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
            GENERATE_AFTER_DATA: 'GENERATE_AFTER_DATA',
            CHAT_COMPLETION_SETTINGS_READY: 'CHAT_COMPLETION_SETTINGS_READY',
            GENERATION_STOPPED: 'generation_stopped',
            GENERATION_ENDED: 'generation_ended',
            MESSAGE_RECEIVED: 'message_received',
            CHAT_CHANGED: 'chat_changed',
        },
    };
});

vi.mock('@st/script.js', () => ({
    main_api: stMocks.main_api,
    chat_metadata: stMocks.metadata,
    saveMetadataDebounced: stMocks.saveMetadataDebounced,
}));

vi.mock('@st/scripts/events.js', () => ({
    eventSource: stMocks.eventSource,
    event_types: stMocks.event_types,
}));

import { createDefaultSettings, normalizePreset } from '@/core/config';
import {
    getHiddenPresetVariableNames,
    setPresetVariableHiddenNamesProvider,
} from '@/core/preset-variables';
import type { PresetVariableDeclaration } from '@/core/types';
import { setupPresetVariableRuntime } from '@/host/preset-variable-runtime';

interface MockEmitter {
    on: (event: string, fn: (...args: unknown[]) => void) => void;
    makeFirst: (event: string, fn: (...args: unknown[]) => void) => void;
    makeLast: (event: string, fn: (...args: unknown[]) => void) => void;
    removeListener: (event: string, fn: (...args: unknown[]) => void) => void;
    emit: (event: string, ...args: unknown[]) => void;
}

function makeEmitter(): { emitter: MockEmitter; listeners: Record<string, Array<(...args: unknown[]) => void>> } {
    const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
    return {
        listeners,
        emitter: {
            on(event, fn) {
                (listeners[event] ??= []).push(fn);
            },
            makeFirst(event, fn) {
                const list = listeners[event] ?? [];
                const idx = list.indexOf(fn);
                if (idx > 0) {
                    list.splice(idx, 1);
                    list.unshift(fn);
                }
            },
            makeLast(event, fn) {
                const list = listeners[event] ?? [];
                const idx = list.indexOf(fn);
                if (idx >= 0 && idx < list.length - 1) {
                    list.splice(idx, 1);
                    list.push(fn);
                }
            },
            removeListener(event, fn) {
                const list = listeners[event];
                if (!list) return;
                const idx = list.indexOf(fn);
                if (idx >= 0) list.splice(idx, 1);
            },
            emit(event, ...args) {
                for (const fn of [...(listeners[event] ?? [])]) {
                    fn(...args);
                }
            },
        },
    };
}

const DECLS: PresetVariableDeclaration[] = [
    { name: 'pv-flag', label: '开关', type: 'boolean', default: false },
    { name: 'pv-mode', label: '模式', type: 'text', default: 'normal' },
];

function makeSettings() {
    const preset = normalizePreset(
        {
            id: 'pv_preset',
            name: 'PV',
            presetVariables: DECLS,
            mainAgentId: 'main',
            agents: {},
            triggers: [],
            regexRules: [],
            customTools: [],
            files: {},
            wiRouterOverrides: {},
        },
        'pv_preset',
    );
    return createDefaultSettings({
        presets: { [preset.id]: preset },
        currentPresetId: preset.id,
        presetVariableValues: { [preset.id]: { 'pv-flag': true, 'pv-mode': 'deep' } },
    });
}

afterEach(() => {
    setPresetVariableHiddenNamesProvider(undefined);
    stMocks.saveMetadataDebounced.mockClear();
    stMocks.main_api = 'openai';
});

describe('setupPresetVariableRuntime (native ST build window)', () => {
    it('injects variables before prompt macros/ST-PT precache and removes them after EJS before fetch', () => {
        const settings = makeSettings();
        const metadata: Record<string, unknown> = { variables: { pv_flag_old: 'keep' } };
        const bridge = { getMetadata: () => metadata };
        const { emitter } = makeEmitter();

        // Simulate ST-Prompt-Template listeners registered before us via normal `.on`.
        let precachedVars: Record<string, unknown> | undefined;
        let ejsVarsAtRender: Record<string, unknown> | undefined;
        emitter.on('GENERATION_AFTER_COMMANDS', () => {
            precachedVars = { ...(metadata.variables as Record<string, unknown>) };
        });
        emitter.on('CHAT_COMPLETION_SETTINGS_READY', () => {
            ejsVarsAtRender = { ...(metadata.variables as Record<string, unknown>) };
        });

        const handle = setupPresetVariableRuntime({
            getSettings: () => settings,
            bridge,
            eventSource: emitter,
            eventTypes: stMocks.event_types,
        });

        expect(getHiddenPresetVariableNames()).toEqual(new Set(['pv-flag', 'pv-mode']));
        expect(metadata.variables).toEqual({ pv_flag_old: 'keep' });

        emitter.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
        // Overlay registered with makeFirst runs before precache listener.
        expect(precachedVars).toMatchObject({ 'pv-flag': 'true', 'pv-mode': 'deep', pv_flag_old: 'keep' });
        expect(metadata.variables).toMatchObject({ 'pv-flag': 'true', 'pv-mode': 'deep' });

        emitter.emit('CHAT_COMPLETION_SETTINGS_READY', { messages: [] });
        expect(ejsVarsAtRender).toMatchObject({ 'pv-flag': 'true', 'pv-mode': 'deep' });
        expect(metadata.variables).toEqual({ pv_flag_old: 'keep' });
        expect(stMocks.saveMetadataDebounced).not.toHaveBeenCalled();

        handle.dispose();
        expect(getHiddenPresetVariableNames().size).toBe(0);
        emitter.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
        expect(metadata.variables).toEqual({ pv_flag_old: 'keep' });
    });

    it('skips dryRun and cleans up on stop / chat change and after non-openai GENERATE_AFTER_DATA', () => {
        stMocks.main_api = 'textgenerationwebui';
        const settings = makeSettings();
        const metadata: Record<string, unknown> = {};
        const bridge = { getMetadata: () => metadata };
        const { emitter } = makeEmitter();

        // Simulate pre-existing ST-Prompt-Template listener on GENERATE_AFTER_DATA.
        let midEventValue: unknown;
        emitter.on('GENERATE_AFTER_DATA', () => {
            midEventValue = (metadata.variables as Record<string, unknown> | undefined)?.['pv-flag'];
        });

        const handle = setupPresetVariableRuntime({
            getSettings: () => settings,
            bridge,
            eventSource: emitter,
            eventTypes: stMocks.event_types,
            getMainApi: () => stMocks.main_api,
        });

        emitter.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, true);
        expect(metadata.variables).toBeUndefined();

        // Non-openai path: window opens at makeFirst, pre-existing EJS listener reads mid-event, makeLast closes immediately.
        emitter.emit('GENERATE_AFTER_DATA', { prompt: [] }, false);
        expect(midEventValue).toBe('true');
        expect(metadata.variables ?? {}).not.toHaveProperty('pv-flag');

        emitter.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
        expect(metadata.variables).toHaveProperty('pv-flag', 'true');
        emitter.emit('generation_stopped');
        expect(metadata.variables ?? {}).not.toHaveProperty('pv-flag');

        emitter.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
        emitter.emit('chat_changed');
        expect(metadata.variables ?? {}).not.toHaveProperty('pv-flag');

        handle.dispose();
    });
});
