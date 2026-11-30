import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentRunner } from '@/core/agents';
import type { ToolSideGenApi } from '@/core/bridge';
import {
    createDefaultConnection,
    createDefaultMainAgent,
    createDefaultPreset,
    createDefaultSettings,
} from '@/core/config';
import { SideGenService } from '@/core/sidegen';
import { ChatDataStore } from '@/core/store';
import { createBuiltinToolRegistry, type ToolDefinition } from '@/core/tools';
import { PipelineOrchestrator } from '@/core/triggers';
import type { RawLoreEntry, Settings } from '@/core/types';
import { VirtualFileSystem } from '@/core/vfs';
import { IframeJsSandbox } from '@/sandbox';
import { MemoryHostBridge, ScriptedLLMTransport } from '../../mocks';

function makeLoreEntry(
    partial: Partial<RawLoreEntry> & { world: string; uid: number; content: string },
): RawLoreEntry {
    return {
        world: partial.world,
        uid: partial.uid,
        comment: partial.comment ?? `Entry ${partial.uid}`,
        content: partial.content,
        keys: partial.keys ?? [],
        keysecondary: partial.keysecondary ?? [],
        constant: partial.constant ?? true,
        selective: partial.selective ?? false,
        disable: partial.disable ?? false,
        position: partial.position ?? 1,
        depth: partial.depth ?? 4,
        order: partial.order ?? 1,
        role: partial.role ?? 0,
    };
}

function makeSimpleLoreToolCode(name: string, tag: string): string {
    return [
        'defineTool({',
        `    name: ${JSON.stringify(name)},`,
        `    description: ${JSON.stringify(`Tool ${name}`)},`,
        '    parameters: z.object({ msg: z.string().optional() }),',
        `    async execute(args) { return { ok: true, tag: ${JSON.stringify(tag)}, msg: args.msg || "" }; }`,
        '});',
    ].join('\n');
}

function makeSettings(): Settings {
    const conn = createDefaultConnection({
        id: 'default',
        model: 'test-model',
        stream: false,
        roundMaxRetries: 0,
    });
    const preset = createDefaultPreset({ id: 'default' });
    return createDefaultSettings({
        connections: { default: conn },
        currentConnectionId: 'default',
        presets: { default: preset },
        currentPresetId: 'default',
    });
}

describe('#10 @@tool private runtime isolation & writable @@file mount hook', () => {
    it('seals leak (a) & (b): private tools from global baseToolRegistry and rawLore never leak into main_turn or other lorebooks', async () => {
        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'hello', swipeId: 0 },
                { id: 1, name: 'Char', isUser: false, mes: '', swipeId: 0 },
            ],
        });
        const settings = makeSettings();
        const sandbox = new IframeJsSandbox();

        // Pre-populate baseToolRegistry with a private tool from WorldA (simulating global registry sync)
        const baseRegistry = createBuiltinToolRegistry();
        const globalPrivateTool: ToolDefinition & {
            visibility?: 'public' | 'lorebook';
            sourceWorld?: string;
        } = {
            name: 'global_secret_a',
            description: 'Global registry private tool belonging to WorldA',
            parameters: z.object({}),
            source: 'custom_js',
            visibility: 'lorebook',
            sourceWorld: 'WorldA',
            execute: () => ({ ok: true, secret: 'A' }),
        };
        baseRegistry.register(globalPrivateTool);

        const loreEntries: RawLoreEntry[] = [
            makeLoreEntry({
                world: 'WorldA',
                uid: 1,
                comment: 'Public Tool A',
                content: `@@tool public_a\n${makeSimpleLoreToolCode('public_a', 'pubA')}`,
            }),
            makeLoreEntry({
                world: 'WorldA',
                uid: 2,
                comment: 'Private Tool A1 (positional)',
                content: `@@tool secret_a1 private\n${makeSimpleLoreToolCode('secret_a1', 'secA1')}`,
            }),
            makeLoreEntry({
                world: 'WorldA',
                uid: 3,
                comment: 'Private Tool A2 (private=true)',
                content: `@@tool secret_a2 private=true\n${makeSimpleLoreToolCode('secret_a2', 'secA2')}`,
            }),
            makeLoreEntry({
                world: 'WorldA',
                uid: 4,
                comment: 'Private Tool A3 (visibility=private)',
                content: `@@tool secret_a3 visibility=private\n${makeSimpleLoreToolCode('secret_a3', 'secA3')}`,
            }),
            makeLoreEntry({
                world: 'WorldA',
                uid: 5,
                comment: 'Private Tool A4 (@@private)',
                content: `@@private\n@@tool secret_a4\n${makeSimpleLoreToolCode('secret_a4', 'secA4')}`,
            }),
            makeLoreEntry({
                world: 'WorldB',
                uid: 6,
                comment: 'Private Tool B',
                content: `@@tool secret_b private\n${makeSimpleLoreToolCode('secret_b', 'secB')}`,
            }),
        ];

        const transport = new ScriptedLLMTransport();
        const runner = new AgentRunner({
            bridge,
            transport,
            settings: () => settings,
            toolRegistry: baseRegistry,
            sandbox,
        });

        // 1. main_turn explicitly listing private tools in enabledTools must STILL NOT see them
        const mainAgent = createDefaultMainAgent({
            enabledTools: [
                ...createDefaultMainAgent().enabledTools,
                'global_secret_a',
                'secret_a1',
                'secret_a2',
                'secret_a3',
                'secret_a4',
                'secret_b',
            ],
        });
        transport.enqueue(
            {
                content: '',
                toolCalls: [
                    {
                        id: 'tc_out',
                        name: 'write_file',
                        arguments: JSON.stringify({ path: '/output.md', content: 'Main output' }),
                    },
                    {
                        id: 'tc_try_secret',
                        name: 'secret_a1',
                        arguments: '{}',
                    },
                ],
            },
            { content: 'Done', toolCalls: [] },
        );

        const mainRes = await runner.run({
            agent: mainAgent,
            target: { messageId: 1, swipeId: 0 },
            phase: 'main_turn',
            userInput: 'check tools',
            loreEntries,
            stream: false,
        });

        const mainToolNames = transport.requests[0].tools.map((t) => t.name);
        expect(mainToolNames).toContain('public_a');
        expect(mainToolNames).not.toContain('global_secret_a');
        expect(mainToolNames).not.toContain('secret_a1');
        expect(mainToolNames).not.toContain('secret_a2');
        expect(mainToolNames).not.toContain('secret_a3');
        expect(mainToolNames).not.toContain('secret_a4');
        expect(mainToolNames).not.toContain('secret_b');
        // Direct call attempt to private tool must fail cleanly
        const deniedStep = mainRes.toolSteps.find((s) => s.toolName === 'secret_a1');
        expect(deniedStep?.ok).toBe(false);

        // 2. WorldA trigger DOES see WorldA's private tools (and global_secret_a), NOT WorldB's
        transport.enqueue(
            {
                content: '',
                toolCalls: [
                    { id: 'tc_a1', name: 'secret_a1', arguments: JSON.stringify({ msg: 'ok' }) },
                    { id: 'tc_ga', name: 'global_secret_a', arguments: '{}' },
                ],
            },
            { content: 'WorldA done', toolCalls: [] },
        );

        const worldARes = await runner.run({
            agent: createDefaultMainAgent({
                id: 'trig_a',
                sessionMode: 'ephemeral',
                enabledTools: ['read_file', 'global_secret_a', 'secret_b'],
            }),
            target: { messageId: 1, swipeId: 0 },
            phase: 'after_turn',
            userInput: 'run world A trigger',
            loreEntries,
            lorebookNames: ['WorldA'],
            requireOutputFile: false,
            stream: false,
        });

        const worldAToolNames = transport.requests[2].tools.map((t) => t.name);
        expect(worldAToolNames).toContain('public_a');
        expect(worldAToolNames).toContain('global_secret_a');
        expect(worldAToolNames).toContain('secret_a1');
        expect(worldAToolNames).toContain('secret_a2');
        expect(worldAToolNames).toContain('secret_a3');
        expect(worldAToolNames).toContain('secret_a4');
        expect(worldAToolNames).not.toContain('secret_b');
        expect(worldARes.toolSteps.every((s) => s.ok)).toBe(true);

        // 3. WorldB trigger sees WorldB's private tool, NOT WorldA's
        transport.enqueue({ content: 'WorldB done', toolCalls: [] });
        await runner.run({
            agent: createDefaultMainAgent({
                id: 'trig_b',
                sessionMode: 'ephemeral',
                enabledTools: ['read_file', 'global_secret_a', 'secret_a1'],
            }),
            target: { messageId: 1, swipeId: 0 },
            phase: 'after_turn',
            userInput: 'run world B trigger',
            loreEntries,
            lorebookNames: ['WorldB'],
            requireOutputFile: false,
            stream: false,
        });

        const worldBToolNames = transport.requests[4].tools.map((t) => t.name);
        expect(worldBToolNames).toContain('secret_b');
        expect(worldBToolNames).not.toContain('global_secret_a');
        expect(worldBToolNames).not.toContain('secret_a1');
        expect(worldBToolNames).not.toContain('secret_a4');
    });

    it('seals leak (c): executeChildSubAgent does not inherit main_turn wildcard and scopes strictly to sourceEntry.world', async () => {
        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'delegate', swipeId: 0 },
                { id: 1, name: 'Char', isUser: false, mes: '', swipeId: 0 },
            ],
        });
        const settings = makeSettings();
        const sandbox = new IframeJsSandbox();

        const loreEntries: RawLoreEntry[] = [
            makeLoreEntry({
                world: 'WorldA',
                uid: 10,
                comment: 'Agent A',
                content: '@@agent helper_a\nUse WorldA tools only.',
            }),
            makeLoreEntry({
                world: 'WorldA',
                uid: 11,
                comment: 'Secret A',
                content: `@@tool secret_a private\n${makeSimpleLoreToolCode('secret_a', 'A')}`,
            }),
            makeLoreEntry({
                world: 'WorldB',
                uid: 12,
                comment: 'Public B',
                content: `@@tool public_b\n${makeSimpleLoreToolCode('public_b', 'Bpub')}`,
            }),
            makeLoreEntry({
                world: 'WorldB',
                uid: 13,
                comment: 'Secret B',
                content: `@@tool secret_b private\n${makeSimpleLoreToolCode('secret_b', 'Bsec')}`,
            }),
        ];

        const transport = new ScriptedLLMTransport();
        // Req 0 (main_turn): delegates to helper_a
        // Req 1 (child helper_a): returns summary
        // Req 2 (main_turn): writes /output.md
        // Req 3 (main_turn): finishes
        transport.enqueue(
            {
                content: '',
                toolCalls: [
                    {
                        id: 'tc_del',
                        name: 'delegate_agent_helper_a',
                        arguments: JSON.stringify({ task: 'inspect' }),
                    },
                ],
            },
            { content: 'Helper A summary', toolCalls: [] },
            {
                content: '',
                toolCalls: [
                    {
                        id: 'tc_out',
                        name: 'write_file',
                        arguments: JSON.stringify({ path: '/output.md', content: 'Delegated result' }),
                    },
                ],
            },
            { content: 'Finished', toolCalls: [] },
        );

        const runner = new AgentRunner({
            bridge,
            transport,
            settings: () => settings,
            sandbox,
        });

        await runner.run({
            agent: 'main',
            target: { messageId: 1, swipeId: 0 },
            phase: 'main_turn',
            userInput: 'please delegate',
            loreEntries,
            stream: false,
        });

        // Parent main_turn sees public_b, never secret_a or secret_b
        const parentTools = transport.requests[0].tools.map((t) => t.name);
        expect(parentTools).toContain('public_b');
        expect(parentTools).not.toContain('secret_a');
        expect(parentTools).not.toContain('secret_b');

        // Child sub-agent (WorldA) sees secret_a, does NOT inherit main_turn wildcard for public_b, never sees secret_b
        const childTools = transport.requests[1].tools.map((t) => t.name);
        expect(childTools).toContain('secret_a');
        expect(childTools).not.toContain('public_b');
        expect(childTools).not.toContain('secret_b');
    });

    it('merges vfs.getWritableFileMountPaths() into general agent write permissions but keeps read-only sub-agents read-only', async () => {
        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'write mount', swipeId: 0 },
                { id: 1, name: 'Char', isUser: false, mes: '', swipeId: 0 },
            ],
        });
        const store = new ChatDataStore(bridge);
        const vfs = new VirtualFileSystem({ bridge, store });

        // Stub optional getWritableFileMountPaths() provided by vfs-lore's @@file VFS extension
        (vfs as VirtualFileSystem & { getWritableFileMountPaths?: () => string[] }).getWritableFileMountPaths =
            () => ['/custom/alchemy.md'];
        const writtenPaths: string[] = [];
        const origWrite = vfs.writeFile.bind(vfs);
        vi.spyOn(vfs, 'writeFile').mockImplementation(async (path, content, opts) => {
            writtenPaths.push(path);
            if (path === '/custom/alchemy.md') {
                return;
            }
            return await origWrite(path, content, opts);
        });

        const settings = makeSettings();
        const transport = new ScriptedLLMTransport();
        const runner = new AgentRunner({
            bridge,
            transport,
            settings: () => settings,
            store,
            vfs,
        });

        // General main agent should be allowed to write /custom/alchemy.md
        transport.enqueue(
            {
                content: '',
                toolCalls: [
                    {
                        id: 'tc_w_mount',
                        name: 'write_file',
                        arguments: JSON.stringify({ path: '/custom/alchemy.md', content: 'potion=1' }),
                    },
                    {
                        id: 'tc_w_out',
                        name: 'write_file',
                        arguments: JSON.stringify({ path: '/output.md', content: 'Updated alchemy' }),
                    },
                ],
            },
            { content: 'Done', toolCalls: [] },
        );

        const mainRes = await runner.run({
            agent: 'main',
            target: { messageId: 1, swipeId: 0 },
            phase: 'main_turn',
            userInput: 'update alchemy',
            stream: false,
        });
        expect(mainRes.toolSteps.find((s) => s.toolCallId === 'tc_w_mount')?.ok).toBe(true);
        expect(writtenPaths).toContain('/custom/alchemy.md');

        // Read-only agent (`write: []`) must NOT gain write permission to /custom/alchemy.md
        transport.enqueue(
            {
                content: '',
                toolCalls: [
                    {
                        id: 'tc_ro_try',
                        name: 'write_file',
                        arguments: JSON.stringify({ path: '/custom/alchemy.md', content: 'denied' }),
                    },
                ],
            },
            { content: 'Blocked', toolCalls: [] },
        );

        const roRes = await runner.run({
            agent: createDefaultMainAgent({
                id: 'readonly_agent',
                sessionMode: 'ephemeral',
                permissions: { read: ['/**'], write: [] },
            }),
            target: { messageId: 1, swipeId: 0 },
            phase: 'after_turn',
            userInput: 'try writing',
            requireOutputFile: false,
            stream: false,
        });
        expect(roRes.toolSteps[0].ok).toBe(false);
    });

    it('prevents @@group cross-world merging when private tools exist, propagates sourceWorld in ctx.agent & ctx.sideGen', async () => {
        const bridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'trigger test', swipeId: 0 },
                { id: 1, name: 'Char', isUser: false, mes: 'reply', swipeId: 0 },
            ],
            lorebooks: {
                WorldA: [
                    makeLoreEntry({
                        world: 'WorldA',
                        uid: 1,
                        comment: 'Secret A',
                        content: `@@tool secret_a private\n${makeSimpleLoreToolCode('secret_a', 'A')}`,
                    }),
                    makeLoreEntry({
                        world: 'WorldA',
                        uid: 2,
                        comment: 'Grouped Trigger A',
                        content: '@@trigger phase=before order=1 group=shared_grp\nRun A task.',
                    }),
                    makeLoreEntry({
                        world: 'WorldA',
                        uid: 3,
                        comment: 'Script A calling agent and sideGen',
                        content: [
                            '@@script phase=before order=2',
                            'const r1 = await ctx.agent.run({ prompt: "from script A" });',
                            'const r2 = await ctx.agent.run({ agentId: "agent_b", prompt: "call B" });',
                            'await ctx.sideGen.runOnce({ prompt: "sidegen from A" });',
                            'return `${r1.content}|${r2.content}`;',
                        ].join('\n'),
                    }),
                ],
                WorldB: [
                    makeLoreEntry({
                        world: 'WorldB',
                        uid: 10,
                        comment: 'Grouped Trigger B',
                        content: '@@trigger phase=before order=1 group=shared_grp\nRun B task.',
                    }),
                    makeLoreEntry({
                        world: 'WorldB',
                        uid: 11,
                        comment: 'Agent B',
                        content: '@@agent agent_b\nSpecialist from WorldB.',
                    }),
                    makeLoreEntry({
                        world: 'WorldB',
                        uid: 12,
                        comment: 'Secret B',
                        content: `@@tool secret_b private\n${makeSimpleLoreToolCode('secret_b', 'B')}`,
                    }),
                ],
            },
        });

        const settings = makeSettings();
        const sandbox = new IframeJsSandbox();
        const transport = new ScriptedLLMTransport();

        // 4 LLM calls in before_turn:
        // 0: Grouped Trigger A (isolated from B!)
        // 1: Grouped Trigger B (isolated from A!)
        // 2: Script A -> ctx.agent.run({ prompt }) -> inherits WorldA
        // 3: Script A -> ctx.agent.run({ agentId: 'agent_b' }) -> scoped to WorldB
        transport.enqueue(
            { content: 'A-group-ok', toolCalls: [] },
            { content: 'B-group-ok', toolCalls: [] },
            { content: 'script-helper-A', toolCalls: [] },
            { content: 'subagent-B', toolCalls: [] },
        );

        const capturedSideGenOpts: Array<Record<string, unknown>> = [];
        const stubSideGen: ToolSideGenApi = {
            async runOnce(opts) {
                capturedSideGenOpts.push({ ...(opts as unknown as Record<string, unknown>) });
                return { text: 'side-ok', durationMs: 1 };
            },
            async createSession(opts) {
                return {
                    id: 's1',
                    title: opts.title,
                    scope: 'branch',
                    systemPrompt: opts.systemPrompt,
                    connectionId: 'default',
                    watermark: { high: 16000, low: 8000 },
                    anchor: { messageId: 1, swipeId: 0 },
                    turns: 0,
                    estimatedTokens: 0,
                    createdAt: 0,
                    updatedAt: 0,
                };
            },
            async send() {
                return { text: 'ok', durationMs: 1 };
            },
            async getSession() {
                return null;
            },
            async listSessions() {
                return [];
            },
            async getTranscript() {
                return [];
            },
            async compactSession() {
                return { compacted: false, estimatedTokens: 0 };
            },
            async deleteSession() {
                return false;
            },
            clues: {
                write: vi.fn(),
                read: vi.fn(),
                list: vi.fn(),
                updateDelivery: vi.fn(),
                updateStatus: vi.fn(),
                delete: vi.fn(),
                exportToWorldInfo: vi.fn(),
            },
        };

        const orchestrator = new PipelineOrchestrator({
            bridge,
            transport,
            settings: () => settings,
            sandbox,
            sideGen: stubSideGen,
        });

        const beforeRes = await orchestrator.runBeforeTurn({
            target: { messageId: 1, swipeId: 0 },
            userText: 'trigger test',
        });

        // Order 1 split into 2 separate units (WorldA and WorldB), plus order 2 script
        const order1Units = beforeRes.results.filter((r) => r.kind === 'agent');
        expect(order1Units).toHaveLength(2);

        // Request 0 & 1 are the two split order-1 triggers; neither leaks the other's private tool
        const req0Tools = transport.requests[0].tools.map((t) => t.name);
        const req1Tools = transport.requests[1].tools.map((t) => t.name);
        const worldAReqTools = req0Tools.includes('secret_a') ? req0Tools : req1Tools;
        const worldBReqTools = req0Tools.includes('secret_b') ? req0Tools : req1Tools;
        expect(worldAReqTools).toContain('secret_a');
        expect(worldAReqTools).not.toContain('secret_b');
        expect(worldBReqTools).toContain('secret_b');
        expect(worldBReqTools).not.toContain('secret_a');

        // Request 2: ctx.agent.run inside WorldA script sees secret_a, NOT secret_b
        const scriptHelperTools = transport.requests[2].tools.map((t) => t.name);
        expect(scriptHelperTools).toContain('secret_a');
        expect(scriptHelperTools).not.toContain('secret_b');

        // Request 3: ctx.agent.run({ agentId: 'agent_b' }) sees secret_b (target @@agent's world), NOT secret_a
        const targetSubTools = transport.requests[3].tools.map((t) => t.name);
        expect(targetSubTools).toContain('secret_b');
        expect(targetSubTools).not.toContain('secret_a');

        // ctx.sideGen inside WorldA script automatically received sourceWorld: 'WorldA'
        expect(capturedSideGenOpts).toHaveLength(1);
        expect(capturedSideGenOpts[0].sourceWorld).toBe('WorldA');
    });

    it('SideGenService loads and executes same-lorebook private tools when sourceWorld is provided and blocks other worlds', async () => {
        const bridge = new MemoryHostBridge({
            chat: [{ id: 0, name: 'User', isUser: true, mes: 'hi', swipeId: 0 }],
            lorebooks: {
                WorldA: [
                    makeLoreEntry({
                        world: 'WorldA',
                        uid: 1,
                        comment: 'Private Side Tool A',
                        content: `@@tool secret_lookup_a private\n${makeSimpleLoreToolCode('secret_lookup_a', 'lookupA')}`,
                    }),
                ],
                WorldB: [
                    makeLoreEntry({
                        world: 'WorldB',
                        uid: 2,
                        comment: 'Private Side Tool B',
                        content: `@@tool secret_lookup_b private\n${makeSimpleLoreToolCode('secret_lookup_b', 'lookupB')}`,
                    }),
                ],
            },
        });
        const settings = makeSettings();
        const transport = new ScriptedLLMTransport();
        const sandbox = new IframeJsSandbox();

        const service = new SideGenService({
            bridge,
            transport,
            sandbox,
            getDefaultConnectionId: () => 'default',
            getSettings: () => settings,
            resolveConnection: (id) => settings.connections[id],
        });

        // 1. Without sourceWorld -> no lorebook tools exposed
        transport.enqueue({ content: 'Plain sidegen', toolCalls: [] });
        const unscoped = await service.runOnce({ prompt: 'no scope' });
        expect(unscoped.text).toBe('Plain sidegen');
        expect(transport.requests[0].tools).toEqual([]);

        // 2. With sourceWorld: 'WorldA' -> exposes and executes secret_lookup_a, blocks secret_lookup_b
        transport.enqueue(
            {
                content: '',
                toolCalls: [
                    {
                        id: 'sg_t1',
                        name: 'secret_lookup_a',
                        arguments: JSON.stringify({ msg: 'clue' }),
                    },
                    {
                        id: 'sg_t2',
                        name: 'secret_lookup_b',
                        arguments: '{}',
                    },
                ],
            },
            { content: 'Found lookupA clue', toolCalls: [] },
        );

        const scopedOnce = await service.runOnce({
            prompt: 'use world A tool',
            sourceWorld: 'WorldA',
        });
        expect(scopedOnce.text).toBe('Found lookupA clue');
        expect(transport.requests[1].tools.map((t) => t.name)).toEqual(['secret_lookup_a']);

        const secondRoundMessages = transport.requests[2].messages;
        const toolMsgA = secondRoundMessages.find((m) => m.role === 'tool' && m.toolCallId === 'sg_t1');
        const toolMsgB = secondRoundMessages.find((m) => m.role === 'tool' && m.toolCallId === 'sg_t2');
        expect(String(toolMsgA?.content)).toContain('"tag":"lookupA"');
        expect(String(toolMsgB?.content)).toContain('"ok":false');

        // 3. Persistent SideSession created with sourceWorld: 'WorldA' retains scope across send()
        const session = await service.createSession({
            id: 'side_world_a',
            title: 'WorldA Side',
            systemPrompt: 'Sys',
            sourceWorld: 'WorldA',
        });
        expect((session as { sourceWorld?: string }).sourceWorld).toBe('WorldA');

        transport.enqueue(
            {
                content: '',
                toolCalls: [
                    {
                        id: 'sg_s1',
                        name: 'secret_lookup_a',
                        arguments: JSON.stringify({ msg: 'session' }),
                    },
                ],
            },
            { content: 'Session tool done', toolCalls: [] },
        );
        const sendRes = await service.send('side_world_a', 'run in session');
        expect(sendRes.text).toBe('Session tool done');
        expect(transport.requests[3].tools.map((t) => t.name)).toEqual(['secret_lookup_a']);
    });
});
