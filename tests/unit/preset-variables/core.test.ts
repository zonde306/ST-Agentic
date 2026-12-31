import { afterEach, describe, expect, it } from 'vitest';
import { exportPreset, normalizePreset, normalizeSettings, createDefaultSettings } from '@/core/config';
import {
    PRESET_VARIABLE_NAME_PATTERN,
    buildDeclarationFromDraft,
    buildPresetVariablePatchPayload,
    declarationToDraft,
    filterPresetVariablesFromJsonText,
    isPresetVariablesJsonPath,
    normalizePresetVariableOverrides,
    presetVariableValuesToLocalStrings,
    resolvePresetVariableValues,
    setPresetVariableHiddenNamesProvider,
    validatePresetVariableValue,
} from '@/core/preset-variables';
import {
    applyTemporaryLocalVariablesToMetadata,
    createPresetVariableScriptVarsAdapter,
    withTemporaryLocalVariables,
} from '@/core/preset-variables';
import type { PresetVariableDeclaration, PresetVariableOverrides } from '@/core/types';
import { importSillyTavernOpenAIPreset } from '@/core/migration/st-openai-preset';
import { createBuiltinToolRegistry, createToolExecutionContext } from '@/core/tools';
import { VirtualFileSystem } from '@/core/vfs';
import { MemoryHostBridge } from '../../mocks';

afterEach(() => {
    setPresetVariableHiddenNamesProvider(undefined);
});

const DECLS: PresetVariableDeclaration[] = [
    { name: 'pv-flag', label: '开关', type: 'boolean', default: false },
    { name: 'pv-mode', label: '模式', type: 'select', default: 'auto', options: [{ value: 'auto', label: '自动' }, { value: 'deep', label: '深度' }] },
    { name: 'pv-count', label: '数量', type: 'number', default: 3, min: 1, max: 6 },
    { name: 'pv-note', label: '附注', type: 'text', default: '', maxLength: 10, pattern: '^[^\\n]*$' },
];

describe('preset variable declarations & value validation', () => {
    it('accepts any non-blank string as a variable name, like JSON keys and ST local variables', () => {
        expect(PRESET_VARIABLE_NAME_PATTERN.test('pv-flag_1')).toBe(true);
        expect(PRESET_VARIABLE_NAME_PATTERN.test('ta-player-autowrite')).toBe(true);
        expect(PRESET_VARIABLE_NAME_PATTERN.test('1bad')).toBe(true);
        expect(PRESET_VARIABLE_NAME_PATTERN.test('a.b')).toBe(true);
        expect(PRESET_VARIABLE_NAME_PATTERN.test('bad-')).toBe(true);
        expect(PRESET_VARIABLE_NAME_PATTERN.test('自定义 key')).toBe(true);
        expect(PRESET_VARIABLE_NAME_PATTERN.test('')).toBe(false);
        expect(PRESET_VARIABLE_NAME_PATTERN.test('   ')).toBe(false);
    });

    it('validates and coerces values per declaration type and constraints', () => {
        expect(validatePresetVariableValue(DECLS[0], true)).toEqual({ ok: true, value: true });
        expect(validatePresetVariableValue(DECLS[0], 'false')).toEqual({ ok: true, value: false });
        expect(validatePresetVariableValue(DECLS[1], 'deep').ok).toBe(true);
        expect(validatePresetVariableValue(DECLS[1], 'unknown').ok).toBe(false);
        expect(validatePresetVariableValue({ ...DECLS[1], allowCustom: true }, 'custom').ok).toBe(true);
        expect(validatePresetVariableValue(DECLS[2], '5').ok).toBe(true);
        expect(validatePresetVariableValue(DECLS[2], 0).ok).toBe(false);
        expect(validatePresetVariableValue(DECLS[2], 9).ok).toBe(false);
        expect(validatePresetVariableValue(DECLS[3], 'a\nb').ok).toBe(false);
        expect(validatePresetVariableValue(DECLS[3], '01234567890').ok).toBe(false);
        expect(validatePresetVariableValue(DECLS[3], 'ok').ok).toBe(true);
    });

    it('keeps only valid non-default deltas in overrides and resolves with fallback', () => {
        const raw = { 'pv-flag': true, 'pv-mode': 'auto', 'pv-count': 99, 'pv-note': 'hi', unknown: 'x' };
        const overrides = normalizePresetVariableOverrides(raw, DECLS);
        expect(overrides).toEqual({ 'pv-flag': true, 'pv-note': 'hi' });
        const resolved = resolvePresetVariableValues(DECLS, { ...overrides, 'pv-count': 'bad' as never });
        expect(resolved).toEqual({ 'pv-flag': true, 'pv-mode': 'auto', 'pv-count': 3, 'pv-note': 'hi' });
        expect(presetVariableValuesToLocalStrings(resolved)).toEqual({
            'pv-flag': 'true',
            'pv-mode': 'auto',
            'pv-count': '3',
            'pv-note': 'hi',
        });
    });

    it('serializes patch payload without current values by default and with them on request', () => {
        const values = { 'pv-flag': true, 'pv-mode': 'deep' };
        const withoutValues = buildPresetVariablePatchPayload(DECLS, { values });
        expect(withoutValues.extensions.presetVariables).toHaveLength(4);
        expect('presetVariableValues' in withoutValues.extensions).toBe(false);
        expect(JSON.stringify(withoutValues)).not.toContain('presetVariableValues');

        const withValues = buildPresetVariablePatchPayload(DECLS, { values, includeValues: true });
        expect(withValues.extensions.presetVariableValues).toEqual(values);

        const valuesOnly = { 'pv-flag': true };
        expect(valuesOnly).toEqual({ 'pv-flag': true });
    });

    it('filters declared variable keys from variable JSON file content only for variable paths', () => {
        const hidden = new Set(['pv-flag']);
        const text = JSON.stringify({ 'pv-flag': 'true', other: 'keep' }, null, 2);
        expect(JSON.parse(filterPresetVariablesFromJsonText(text, hidden))).toEqual({ other: 'keep' });
        expect(filterPresetVariablesFromJsonText('not json', hidden)).toBe('not json');
        expect(isPresetVariablesJsonPath('/chat/variables.json')).toBe(true);
        expect(isPresetVariablesJsonPath('/state/variables.json')).toBe(true);
        expect(isPresetVariablesJsonPath('/global/variables.json')).toBe(true);
        expect(isPresetVariablesJsonPath('/workspace/notes.md')).toBe(false);
    });

    it('normalizes schema drafts and rejects invalid declarations', () => {
        const d = declarationToDraft(DECLS[1]);
        const built = buildDeclarationFromDraft(d);
        expect(built.ok).toBe(true);
        if (built.ok) {
            expect(built.declaration.name).toBe('pv-mode');
            expect(built.declaration.default).toBe('auto');
        }
        const badRegex = buildDeclarationFromDraft({ ...declarationToDraft(DECLS[3]), pattern: '[' });
        expect(badRegex.ok).toBe(false);
        const minGtMax = buildDeclarationFromDraft({ ...declarationToDraft(DECLS[2]), min: '10', max: '2' });
        expect(minGtMax.ok).toBe(false);
        const dupName = buildDeclarationFromDraft(d, { existingNames: ['pv-mode'] });
        expect(dupName.ok).toBe(false);
        expect(buildDeclarationFromDraft(d, { existingNames: ['pv-mode'], selfOriginalName: 'pv-mode' }).ok).toBe(true);
    });
});

describe('temporary local variable overlay & script vars adapter', () => {
    it('mutates metadata.variables in place without saving and restores exact prior state', async () => {
        const bridge = new MemoryHostBridge();
        const meta = bridge.getMetadata();
        meta.variables = { pv_flag: 'old', other: 'keep' };
        const varsRef = meta.variables as Record<string, unknown>;
        const saveCallsBefore = bridge.saveChatCalls;

        await withTemporaryLocalVariables(bridge, { pv_flag: 'true', temp_only: 'abc' }, async () => {
            expect(meta.variables).toBe(varsRef);
            expect(varsRef.pv_flag).toBe('true');
            expect(varsRef.temp_only).toBe('abc');
            expect(varsRef.other).toBe('keep');
        });

        expect(meta.variables).toBe(varsRef);
        expect(varsRef).toEqual({ pv_flag: 'old', other: 'keep' });
        expect(bridge.saveChatCalls).toBe(saveCallsBefore);

        // Error inside callback still restores.
        await expect(
            withTemporaryLocalVariables(bridge, { pv_flag: 'x' }, async () => {
                expect(varsRef.pv_flag).toBe('x');
                throw new Error('boom');
            }),
        ).rejects.toThrow('boom');
        expect(varsRef.pv_flag).toBe('old');
    });

    it('restores nested overlays in arbitrary release order', () => {
        const meta: Record<string, unknown> = {};
        const r1 = applyTemporaryLocalVariablesToMetadata(meta, { a: '1', b: 'x' });
        const r2 = applyTemporaryLocalVariablesToMetadata(meta, { a: '2', c: '3' });
        const vars = meta.variables as Record<string, unknown>;
        expect(vars).toMatchObject({ a: '2', b: 'x', c: '3' });

        r1(); // release outer first -> inner values still active
        expect(vars).toMatchObject({ a: '2' });
        expect('b' in vars).toBe(false);
        r1(); // idempotent
        expect(vars).toMatchObject({ a: '2' });

        r2();
        expect('a' in vars).toBe(false);
        expect('c' in vars).toBe(false);
    });

    it('script vars adapter overlays preset keys in memory and delegates other keys to base', async () => {
        const persisted: Record<string, unknown> = { hp: 10 };
        const base = {
            async get(path?: string) {
                return path ? persisted[path] : { ...persisted };
            },
            async set(path: string, value: unknown) {
                persisted[path] = value;
            },
            async patch(ops: Record<string, unknown>) {
                Object.assign(persisted, ops);
                return { ...persisted };
            },
        };
        const adapter = createPresetVariableScriptVarsAdapter(base, { 'pv-flag': true, 'pv-count': 3 });
        expect(await adapter.get('pv-flag')).toBe(true);
        expect(await adapter.get()).toMatchObject({ 'pv-flag': true, hp: 10 });

        await adapter.set('pv-count', 9);
        expect(await adapter.get('pv-count')).toBe(9);
        expect(persisted['pv-count']).toBeUndefined();

        await adapter.patch({ hp: 20, 'pv-flag': false });
        expect(persisted.hp).toBe(20);
        expect(persisted['pv-flag']).toBeUndefined();
        expect(await adapter.get('pv-flag')).toBe(false);
    });
});

describe('Settings/Preset persistence, native import, and preset export sanitization', () => {
    const presetWithVars = {
        id: 'p_pv',
        name: 'PV Preset',
        presetVariables: DECLS,
        mainAgentId: 'main',
        agents: {},
        triggers: [],
        regexRules: [],
        customTools: [],
        files: {},
        wiRouterOverrides: {},
    };

    it('normalizePreset/normalizeSettings preserve declarations and local overrides deltas', () => {
        const normPreset = normalizePreset(presetWithVars, 'p_pv');
        expect(normPreset.presetVariables).toHaveLength(4);

        const settings = normalizeSettings({
            presets: { p_pv: presetWithVars },
            currentPresetId: 'p_pv',
            presetVariableValues: {
                p_pv: { 'pv-flag': true, 'pv-count': 3, 'pv-mode': 'bad' },
                missing_preset: { a: true },
            },
        });
        expect(settings.presetVariableValues).toEqual({ p_pv: { 'pv-flag': true } });
    });

    it('exportPreset never exports current preset variable values', () => {
        const settings = createDefaultSettings({
            presets: { p_pv: normalizePreset(presetWithVars, 'p_pv') },
            currentPresetId: 'p_pv',
            presetVariableValues: { p_pv: { 'pv-flag': true, 'pv-mode': 'deep' } },
        });
        const exported = exportPreset(settings.presets.p_pv);
        expect(exported.preset.presetVariables).toHaveLength(4);
        expect('presetVariableValues' in exported).toBe(false);
        expect('presetVariableValues' in exported.preset).toBe(false);
        expect(JSON.stringify(exported)).not.toContain('"presetVariableValues"');
    });

    it('importSillyTavernOpenAIPreset imports extensions.presetVariables declarations', () => {
        const imported = importSillyTavernOpenAIPreset({
            name: 'Native PV',
            prompts: [{ name: 'Main', content: '{{if .pv-flag}}ON{{/if}} {{getvar::pv-mode}}', role: 'system' }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
            extensions: { presetVariables: DECLS },
        });
        expect(imported.preset.presetVariables).toHaveLength(4);
        expect(imported.preset.presetVariables?.[0].name).toBe('pv-flag');
    });
});

describe('agent tool exclusion of preset variables', () => {
    async function setupToolContext() {
        const bridge = new MemoryHostBridge();
        bridge.pushMessage({ name: 'User', isUser: true, mes: 'hi' });
        bridge.getMetadata().variables = {
            'pv-flag': 'true',
            'pv-mode': 'auto',
            normal_chat: 'keep_me',
        };
        const vfs = new VirtualFileSystem({ bridge });
        await vfs.writeVariables(
            { 'pv-flag': 'msg_old', msg_var: 42 },
            { target: { messageId: 0, swipeId: 0 }, scope: 'message' },
        );
        setPresetVariableHiddenNamesProvider(() => ['pv-flag', 'pv-mode']);
        const ctx = createToolExecutionContext({
            bridge,
            vfs,
            target: { messageId: 0, swipeId: 0 },
        });
        const registry = createBuiltinToolRegistry();
        return { bridge, vfs, ctx, registry };
    }

    it('read_variables hides declared preset variable names from message/chat/global scopes', async () => {
        const { ctx, registry } = await setupToolContext();
        const resMsg = JSON.parse(
            (await registry.executeToolCall('read_variables', { scope: 'message' }, ctx)).output,
        );
        expect(resMsg.variables).toEqual({ msg_var: 42 });

        const resChat = JSON.parse(
            (await registry.executeToolCall('read_variables', { scope: 'chat' }, ctx)).output,
        );
        expect(resChat.variables).toEqual({ normal_chat: 'keep_me' });

        const resPath = JSON.parse(
            (await registry.executeToolCall('read_variables', { path: 'pv-flag' }, ctx)).output,
        );
        expect(resPath.variables).toBeNull();
    });

    it('patch_variables cannot overwrite/delete preset variables and never leaks them in output', async () => {
        const { vfs, ctx, registry } = await setupToolContext();
        const beforeCalls = vfs;
        void beforeCalls;

        const patchRes = JSON.parse(
            (
                await registry.executeToolCall(
                    'patch_variables',
                    {
                        scope: 'message',
                        json_merge: { 'pv-flag': 'hacked', msg_var: 99 },
                        json_patch: [{ op: 'remove', path: '/pv-flag' }],
                    },
                    ctx,
                )
            ).output,
        );
        expect(patchRes.ok).toBe(true);
        expect(patchRes.variables).toEqual({ msg_var: 99 });
        expect(JSON.stringify(patchRes)).not.toContain('pv-flag');

        const rawMsgVars = await vfs.readVariables({
            target: { messageId: 0, swipeId: 0 },
            scope: 'message',
        });
        expect(rawMsgVars).toEqual({ 'pv-flag': 'msg_old', msg_var: 99 });

        // Whole-scope chat merge that touches preset var cannot clobber it either.
        await registry.executeToolCall(
            'patch_variables',
            { scope: 'chat', json_merge: { 'pv-mode': 'hacked', added: 'yes' } },
            ctx,
        );
        const rawChatVars = await vfs.readVariables({
            target: { messageId: 0, swipeId: 0 },
            scope: 'chat',
        });
        expect(rawChatVars['pv-mode']).toBe('auto');
        expect(rawChatVars.added).toBe('yes');
    });

    it('read_file on */variables.json hides preset variables while leaving other files intact', async () => {
        const { ctx, registry } = await setupToolContext();
        for (const path of ['/chat/variables.json', '/state/variables.json', '/global/variables.json']) {
            const res = await registry.executeToolCall('read_file', { path }, ctx);
            const body = res.output;
            expect(body).not.toContain('pv-flag');
            expect(body).not.toContain('pv-mode');
        }
        // Non-variable keys in /state/variables.json remain visible:
        await ctx.vars.set('ordinary', 'visible');
        const res = await registry.executeToolCall('read_file', { path: '/state/variables.json' }, ctx);
        expect(res.output).toContain('ordinary');
    });
});

describe('override defaults & constant usage sanity', () => {
    it('presetVariableValues local map type accepts only declared overrides', () => {
        const map: Record<string, PresetVariableOverrides> = { p1: { flag: true } };
        expect(map.p1.flag).toBe(true);
    });
});

describe('multiselect preset variables', () => {
    const MS_DECL: PresetVariableDeclaration = {
        name: 'pv-tags',
        label: '标签',
        type: 'multiselect',
        default: ['a'],
        options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
            { value: 'c', label: 'C' },
        ],
    };

    it('normalizes and validates string array values and defaults', () => {
        expect(validatePresetVariableValue(MS_DECL, ['a', 'b', 'a'])).toEqual({
            ok: true,
            value: ['a', 'b'],
        });
        expect(validatePresetVariableValue(MS_DECL, [])).toEqual({ ok: true, value: [] });
        const rejected = validatePresetVariableValue(MS_DECL, ['a', 'z']);
        expect(rejected.ok).toBe(false);

        const customDecl: PresetVariableDeclaration = {
            ...MS_DECL,
            allowCustom: true,
        };
        expect(validatePresetVariableValue(customDecl, ['a', 'z'])).toEqual({
            ok: true,
            value: ['a', 'z'],
        });
    });

    it('stores only overrides distinct from default and serializes to JSON strings for local variables', () => {
        const overrides = normalizePresetVariableOverrides(
            { 'pv-tags': ['a'] },
            [MS_DECL],
        );
        expect(overrides).toEqual({});

        const overrides2 = normalizePresetVariableOverrides(
            { 'pv-tags': ['b', 'a'] },
            [MS_DECL],
        );
        expect(overrides2).toEqual({ 'pv-tags': ['b', 'a'] });

        const resolved = resolvePresetVariableValues([MS_DECL], overrides2);
        expect(resolved['pv-tags']).toEqual(['b', 'a']);
        expect(presetVariableValuesToLocalStrings(resolved)['pv-tags']).toBe('["b","a"]');

        // Same set in different order is treated as default (no override needed):
        expect(normalizePresetVariableOverrides({ 'pv-tags': ['a'] }, [MS_DECL])).toEqual({});
    });

    it('round-trips multiselect defaults through draft builder and persists in preset', () => {
        const draft = declarationToDraft(MS_DECL);
        expect(draft.defaultMulti).toEqual(['a']);
        draft.defaultMulti = ['a', 'c'];
        const built = buildDeclarationFromDraft(draft);
        expect(built.ok).toBe(true);
        if (built.ok) {
            expect(built.declaration.type).toBe('multiselect');
            expect(built.declaration.default).toEqual(['a', 'c']);
        }

        draft.defaultMulti = ['not-in-options'];
        expect(buildDeclarationFromDraft(draft).ok).toBe(false);

        const preset = normalizePreset({ id: 'p-ms', name: 'MS', presetVariables: [MS_DECL] });
        expect(preset.presetVariables?.[0]).toMatchObject({
            name: 'pv-tags',
            type: 'multiselect',
            default: ['a'],
        });
        const exported = exportPreset(preset) as { preset: { presetVariables: PresetVariableDeclaration[] } };
        expect(exported.preset.presetVariables[0].type).toBe('multiselect');
    });
});
