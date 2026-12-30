import { describe, expect, it } from 'vitest';
import {
    createDefaultConnection,
    createDefaultMainAgent,
    createDefaultPreset,
    createDefaultSettings,
} from '@/core/config';
import { AgentRunner } from '@/core/agents';
import { ContextAssembler } from '@/core/context';
import { TraceLogger } from '@/core/logger';
import type { PresetVariableDeclaration } from '@/core/types';
import { MemoryHostBridge, ScriptedLLMTransport } from '../../mocks';

describe('AgentRunner preset variable injection lifecycle', () => {
    it('exposes values during prompt assembly & pre-process and removes temp locals afterwards', async () => {
        const bridge = new MemoryHostBridge({
            identity: { userName: 'User', charName: 'Char' },
        });
        bridge.pushMessage({ id: 0, name: 'User', isUser: true, mes: '你好' });
        bridge.pushMessage({ id: 1, name: 'Char', isUser: false, mes: '' });
        bridge.getMetadata().variables = { pre_existing: 'keep' };
        const varsRef = bridge.getMetadata().variables as Record<string, unknown>;

        const decls: PresetVariableDeclaration[] = [
            { name: 'pv-flag', label: '开关', type: 'boolean', default: false },
            { name: 'pv-mode', label: '文风', type: 'text', default: 'default_style' },
        ];
        const conn = createDefaultConnection({ id: 'conn_1', model: 'm1', stream: false });
        const mainAgent = createDefaultMainAgent({
            id: 'main',
            connectionId: 'conn_1',
            maxToolRounds: 4,
            enabledTools: ['write_file'],
            permissions: { read: ['/**'], write: ['/output.md'] },
            promptBlocks: [
                {
                    id: 'pv_block',
                    name: 'PV Block',
                    role: 'system',
                    placement: 'prefix',
                    content: 'PV_MODE={{getvar::pv-mode}}',
                    enabled: true,
                },
            ],
        });
        const preset = createDefaultPreset({
            id: 'preset_pv',
            mainAgentId: 'main',
            agents: { main: mainAgent },
            presetVariables: decls,
        });
        const settings = createDefaultSettings({
            connections: { [conn.id]: conn },
            currentConnectionId: conn.id,
            presets: { [preset.id]: preset },
            currentPresetId: preset.id,
            presetVariableValues: { [preset.id]: { 'pv-flag': true, 'pv-mode': 'custom_deep' } },
        });

        let localVarDuringAssembly: unknown;
        let varsDuringAssembly: Record<string, unknown> | undefined;
        const contextAssembler = new ContextAssembler();
        const originalAssembleWithHost = contextAssembler.assembleWithHost.bind(contextAssembler);
        contextAssembler.assembleWithHost = (input) => {
            localVarDuringAssembly = varsRef['pv-flag'];
            varsDuringAssembly = input.vars;
            return originalAssembleWithHost(input);
        };
        const originalAssemble = contextAssembler.assemble.bind(contextAssembler);
        contextAssembler.assemble = (input) => {
            localVarDuringAssembly = varsRef['pv-flag'];
            varsDuringAssembly = input.vars;
            return originalAssemble(input);
        };

        let preprocessVars: Record<string, unknown> | undefined;
        const transport = new ScriptedLLMTransport([
            {
                content: '',
                toolCalls: [
                    {
                        id: 'pv_write_out',
                        name: 'write_file',
                        arguments: JSON.stringify({ path: '/output.md', content: '回复完成' }),
                    },
                ],
                usage: { inputTokens: 10, outputTokens: 5 },
            },
            { content: '收尾完成', usage: { inputTokens: 12, outputTokens: 5 } },
        ]);
        const runner = new AgentRunner({
            bridge,
            transport,
            settings,
            traceLogger: new TraceLogger({ maxTraces: 10 }),
            contextAssembler,
            onPreprocessMessages: (ctx) => {
                preprocessVars = ctx.vars;
            },
        });

        const result = await runner.run({
            agent: 'main',
            target: { messageId: 1, swipeId: 0 },
            phase: 'main_turn',
            userInput: '测试预设变量',
        });

        expect(result.content).toBe('回复完成');
        expect(localVarDuringAssembly).toBe('true');
        expect(varsDuringAssembly?.['pv-flag']).toBe(true);
        expect(varsDuringAssembly?.['pv-mode']).toBe('custom_deep');
        expect(preprocessVars?.['pv-flag']).toBe(true);
        expect(preprocessVars?.['pv-mode']).toBe('custom_deep');

        const serializedRequests = JSON.stringify(transport.requests);
        expect(serializedRequests).toContain('PV_MODE=custom_deep');

        // After build + pre/post process: temp variables deleted and pre-existing vars preserved.
        expect(varsRef).toEqual({ pre_existing: 'keep' });
    });
});
