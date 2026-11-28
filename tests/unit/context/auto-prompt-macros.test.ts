import { describe, expect, it } from 'vitest';
import type { HostBridge } from '@/core/bridge';
import { createDefaultConnection, createDefaultMainAgent } from '@/core/config';
import { ContextAssembler, TrajectoryStore } from '@/core/context';
import { PayloadCompiler } from '@/core/llm';
import { TailRadar } from '@/core/lore';
import type { RawLoreEntry, SideClueDoc } from '@/core/types';
import hollowChineseCard from '../../fixtures/hollow-chinese-card.json';
import { MemoryHostBridge } from '../../mocks';

function countOccurrences(haystack: string, needle: string): number {
    if (!needle) {
        return 0;
    }
    return haystack.split(needle).length - 1;
}

describe('Auto-injected prompt macros ({{coreManifest}}, {{systemRules}}, Layer 2 tail macros)', () => {
    it('places <core-manifest> into a role=user prefix block and omits it from Layer 0 system & Gemini systemInstruction', () => {
        const bridge = new MemoryHostBridge({
            identity: hollowChineseCard.identity,
            characterFields: hollowChineseCard.characterFields,
            personaDescription: hollowChineseCard.personaDescription,
            lorebooks: hollowChineseCard.lorebooks as Record<string, RawLoreEntry[]>,
        });

        const agent = createDefaultMainAgent({
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'System Base Rules.',
                    enabled: true,
                },
                {
                    id: 'user_manifest_slot',
                    name: 'User Manifest Slot',
                    role: 'user',
                    placement: 'prefix',
                    content: '角色卡与索引：\n{{coreManifest}}',
                    enabled: true,
                },
            ],
        });

        const assembler = new ContextAssembler();
        const loreEntries = hollowChineseCard.lorebooks['霜烬纪元'] as RawLoreEntry[];

        const assembled = assembler.assemble({
            agent,
            loreEntries,
            presetFiles: { 'world-guide.md': '世界设定指南' },
            userInput: '开始探索',
            hostBridge: bridge,
        });

        // Layer 0 messages: [0] system_base, [1] <system-rules> (unclaimed), [2] user_manifest_slot (no separate <core-manifest> system msg)
        expect(assembled.layer0Messages).toHaveLength(3);
        expect(assembled.layer0Messages[0]).toEqual({ role: 'system', content: 'System Base Rules.' });
        expect(assembled.layer0Messages[1].role).toBe('system');
        expect(assembled.layer0Messages[1].content).toContain('<system-rules>');
        expect(assembled.layer0Messages[2].role).toBe('user');
        const userSlotText = assembled.layer0Messages[2].content as string;
        expect(userSlotText).toContain('角色卡与索引：');
        expect(userSlotText).toContain('<core-manifest>');
        expect(userSlotText).toContain('世界书驱动型卡片');
        expect(userSlotText).toContain('/character/description.md');
        expect(userSlotText).toContain('/lorebooks/霜烬纪元/核心人物林晚-3.md');
        expect(userSlotText).toContain('/preset/world-guide.md');
        expect(userSlotText).toContain('</core-manifest>');

        // Compile for Gemini: systemInstruction MUST NOT contain <core-manifest>, contents MUST contain it
        const compiler = new PayloadCompiler();
        const geminiConn = createDefaultConnection({
            providerFormat: 'gemini',
            model: 'gemini-2.5-pro',
        });
        const compiled = compiler.compile(assembled.request, geminiConn);
        const sysInstText = JSON.stringify(compiled.body.systemInstruction ?? {});
        const contentsText = JSON.stringify(compiled.body.contents ?? []);

        expect(sysInstText).toContain('System Base Rules.');
        expect(sysInstText).toContain('<system-rules>');
        expect(sysInstText).not.toContain('<core-manifest>');
        expect(contentsText).toContain('<core-manifest>');
        expect(contentsText).toContain('/preset/world-guide.md');
    });

    it('supports snake_case, kebab-case, and whitespace-padded aliases for {{coreManifest}} and {{systemRules}}', () => {
        const bridge = new MemoryHostBridge({
            identity: hollowChineseCard.identity,
            characterFields: hollowChineseCard.characterFields,
            personaDescription: hollowChineseCard.personaDescription,
            lorebooks: hollowChineseCard.lorebooks as Record<string, RawLoreEntry[]>,
        });
        const loreEntries = hollowChineseCard.lorebooks['霜烬纪元'] as RawLoreEntry[];
        const assembler = new ContextAssembler();

        for (const macroPair of [
            ['{{core_manifest}}', '{{system_rules}}'],
            ['{{core-manifest}}', '{{system-rules}}'],
            ['{{ coreManifest }}', '{{ systemRules }}'],
        ] as const) {
            const agent = createDefaultMainAgent({
                promptBlocks: [
                    {
                        id: 'system_base',
                        name: 'Base',
                        role: 'system',
                        placement: 'prefix',
                        content: 'Static Base',
                        enabled: true,
                    },
                    {
                        id: 'user_bundle',
                        name: 'Bundle',
                        role: 'user',
                        placement: 'prefix',
                        content: `${macroPair[1]}\n\n${macroPair[0]}`,
                        enabled: true,
                    },
                ],
            });

            const assembled = assembler.assemble({
                agent,
                loreEntries,
                userInput: '测试别名',
                hostBridge: bridge,
            });

            expect(assembled.layer0Messages).toHaveLength(2);
            expect(assembled.layer0Messages[0]).toEqual({ role: 'system', content: 'Static Base' });
            expect(assembled.layer0Messages[1].role).toBe('user');
            const body = assembled.layer0Messages[1].content as string;
            expect(body).toContain('<system-rules>');
            expect(body).toContain('<core-manifest>');
            expect(countOccurrences(body, '<core-manifest>')).toBe(1);
            expect(countOccurrences(body, '<system-rules>')).toBe(1);
        }
    });

    it('expands {{systemRules}} to empty string and omits block when no Category ① system rules exist', () => {
        const bridge = new MemoryHostBridge({
            identity: { userName: '用户', charName: '助手' },
            characterFields: {
                description:
                    '一段足够长的角色设定文本，超过八十个字符以确保不会触发空壳角色卡提示，用于测试无系统规则时的展开行为。',
            },
        });

        const agent = createDefaultMainAgent({
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'Base Only',
                    enabled: true,
                },
                {
                    id: 'rules_only_slot',
                    name: 'Rules Slot',
                    role: 'user',
                    placement: 'prefix',
                    content: '  {{systemRules}}  ',
                    enabled: true,
                },
            ],
        });

        const assembler = new ContextAssembler();
        const assembled = assembler.assemble({
            agent,
            userInput: '你好',
            hostBridge: bridge,
        });

        // rules_only_slot trimmed to empty -> omitted; <core-manifest> still auto-injected
        expect(assembled.layer0Messages).toHaveLength(2);
        expect(assembled.layer0Messages[0]).toEqual({ role: 'system', content: 'Base Only' });
        expect(assembled.layer0Messages[1].role).toBe('system');
        expect(assembled.layer0Messages[1].content).toContain('<core-manifest>');
    });

    it('expands {{coreManifest}} inside system_base and explicit systemBasePrompt without duplication', () => {
        const bridge = new MemoryHostBridge({
            identity: hollowChineseCard.identity,
            characterFields: hollowChineseCard.characterFields,
            personaDescription: hollowChineseCard.personaDescription,
            lorebooks: hollowChineseCard.lorebooks as Record<string, RawLoreEntry[]>,
        });
        const loreEntries = hollowChineseCard.lorebooks['霜烬纪元'] as RawLoreEntry[];
        const assembler = new ContextAssembler();

        const agent = createDefaultMainAgent({
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'BEFORE\n{{coreManifest}}\nAFTER',
                    enabled: true,
                },
            ],
        });

        const fromBlock = assembler.assemble({
            agent,
            loreEntries,
            userInput: 'hi',
            hostBridge: bridge,
        });
        expect(fromBlock.layer0Messages).toHaveLength(2); // system_base (with inline manifest) + <system-rules>
        const baseText = fromBlock.layer0Messages[0].content as string;
        expect(baseText).toMatch(/^BEFORE\n<core-manifest>[\s\S]*<\/core-manifest>\nAFTER$/);
        expect(countOccurrences(JSON.stringify(fromBlock.layer0Messages), '<core-manifest>')).toBe(1);

        const fromExplicit = assembler.assemble({
            agent,
            loreEntries,
            systemBasePrompt: 'EXPLICIT\n{{core-manifest}}',
            userInput: 'hi',
            hostBridge: bridge,
        });
        expect(fromExplicit.layer0Messages).toHaveLength(2);
        expect(fromExplicit.layer0Messages[0].content).toContain('EXPLICIT\n<core-manifest>');
        expect(countOccurrences(JSON.stringify(fromExplicit.layer0Messages), '<core-manifest>')).toBe(1);
    });

    it('suppresses Layer 0 auto-injection when {{coreManifest}} is placed in tail, across frozen Turn 2 and prefix invalidation', async () => {
        const bridge = new MemoryHostBridge({
            identity: hollowChineseCard.identity,
            characterFields: hollowChineseCard.characterFields,
            personaDescription: hollowChineseCard.personaDescription,
            lorebooks: hollowChineseCard.lorebooks as Record<string, RawLoreEntry[]>,
        });
        const loreEntries = hollowChineseCard.lorebooks['霜烬纪元'] as RawLoreEntry[];
        const store = new TrajectoryStore();
        const assembler = new ContextAssembler();

        const tailAgent = createDefaultMainAgent({
            sessionMode: 'persistent',
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'System Base',
                    enabled: true,
                },
                {
                    id: 'tail_manifest',
                    name: 'Tail Manifest',
                    role: 'user',
                    placement: 'tail',
                    content: '尾部注入清单：\n{{coreManifest}}\n{{systemRules}}',
                    enabled: true,
                },
            ],
        });

        const turn1 = await assembler.assembleWithHost({
            agent: tailAgent,
            trajectoryStore: store,
            hostBridge: bridge,
            loreEntries,
            userInput: '第一回合',
        });

        expect(turn1.layer0Messages).toEqual([{ role: 'system', content: 'System Base' }]);
        expect(turn1.floatingTailMessages).toHaveLength(1);
        expect(turn1.floatingTailMessages[0].role).toBe('user');
        expect(turn1.floatingTailMessages[0].content).toContain('<core-manifest>');
        expect(turn1.floatingTailMessages[0].content).toContain('<system-rules>');

        assembler.finalizeTurn({
            trajectoryStore: store,
            agentId: tailAgent.id,
            target: { messageId: 1, swipeId: 0 },
            turnMessages: turn1.layer2Messages,
            finalAssistantMessage: { role: 'assistant', content: '收到。' },
        });

        // Turn 2: frozen prefix hits, Layer 0 still omits <core-manifest>/<system-rules>, floating tail still expands both
        const turn2 = await assembler.assembleWithHost({
            agent: tailAgent,
            trajectoryStore: store,
            hostBridge: bridge,
            loreEntries,
            userInput: '第二回合',
        });

        expect(turn2.layer0Messages).toEqual([{ role: 'system', content: 'System Base' }]);
        expect(turn2.floatingTailMessages[0].content).toContain('<core-manifest>');
        expect(turn2.floatingTailMessages[0].content).toContain('<system-rules>');

        // Now test invalidation: start with a default agent (no macro -> Layer 0 frozen with <core-manifest>),
        // then add {{coreManifest}} into a tail block -> fingerprint MUST invalidate stale Layer 0 prefix!
        const store2 = new TrajectoryStore();
        const unconfiguredAgent = createDefaultMainAgent({
            sessionMode: 'persistent',
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'System Base',
                    enabled: true,
                },
            ],
        });
        const t1 = assembler.assemble({
            agent: unconfiguredAgent,
            trajectoryStore: store2,
            hostBridge: bridge,
            loreEntries,
            userInput: '回合一',
        });
        expect(t1.layer0Messages.some((m) => String(m.content).includes('<core-manifest>'))).toBe(true);

        const updatedAgent = createDefaultMainAgent({
            sessionMode: 'persistent',
            promptBlocks: [
                ...unconfiguredAgent.promptBlocks,
                {
                    id: 'new_tail_manifest',
                    name: 'New Tail Manifest',
                    role: 'user',
                    placement: 'tail',
                    content: '{{coreManifest}}',
                    enabled: true,
                },
            ],
        });
        const t2 = assembler.assemble({
            agent: updatedAgent,
            trajectoryStore: store2,
            hostBridge: bridge,
            loreEntries,
            userInput: '回合二',
        });
        expect(t2.layer0Messages.some((m) => String(m.content).includes('<core-manifest>'))).toBe(false);
        expect(t2.floatingTailMessages[0].content).toContain('<core-manifest>');
    });

    it('does not suppress auto-injection when block is disabled or trigger does not match, and suppresses when trigger matches', () => {
        const bridge = new MemoryHostBridge({
            identity: hollowChineseCard.identity,
            characterFields: hollowChineseCard.characterFields,
            personaDescription: hollowChineseCard.personaDescription,
            lorebooks: hollowChineseCard.lorebooks as Record<string, RawLoreEntry[]>,
        });
        const loreEntries = hollowChineseCard.lorebooks['霜烬纪元'] as RawLoreEntry[];
        const assembler = new ContextAssembler();

        const agent = createDefaultMainAgent({
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'System Base',
                    enabled: true,
                },
                {
                    id: 'disabled_manifest',
                    name: 'Disabled',
                    role: 'user',
                    placement: 'prefix',
                    content: '{{coreManifest}}',
                    enabled: false,
                },
                {
                    id: 'trigger_only_manifest',
                    name: 'Trigger Scoped',
                    role: 'user',
                    placement: 'prefix',
                    content: 'TRIGGER_SLOT:\n{{coreManifest}}',
                    enabled: true,
                    triggers: ['trigger'],
                },
            ],
        });

        const mainRun = assembler.assemble({
            agent,
            loreEntries,
            userInput: '主线请求',
            promptTriggerContext: { kind: 'main', action: 'normal' },
            hostBridge: bridge,
        });
        expect(mainRun.layer0Messages.some((m) => m.role === 'system' && String(m.content).includes('<core-manifest>'))).toBe(true);
        expect(mainRun.layer0Messages.some((m) => String(m.content).includes('TRIGGER_SLOT:'))).toBe(false);

        const triggerRun = assembler.assemble({
            agent,
            loreEntries,
            userInput: '触发器请求',
            promptTriggerContext: { kind: 'trigger', phase: 'after_turn' },
            hostBridge: bridge,
        });
        expect(triggerRun.layer0Messages.some((m) => m.role === 'system' && String(m.content).includes('<core-manifest>'))).toBe(false);
        const triggerSlot = triggerRun.layer0Messages.find((m) => String(m.content).includes('TRIGGER_SLOT:'));
        expect(triggerSlot?.role).toBe('user');
        expect(triggerSlot?.content).toContain('<core-manifest>');
    });

    it('controls Layer 2 auto-injected XML blocks via tail macros across assemble(), assembleWithHost(), and inFlight rounds', async () => {
        const bridge = new MemoryHostBridge({
            identity: { userName: '沈默', charName: '剧场' },
            characterFields: {
                description:
                    '这是一段超过八十个字符的背景设定描述，包含都市街道、秘密档案室、线外联络通道与调查规则等完整细节。',
            },
        });
        bridge.setVariable('phase', '保持低调');

        const sideClues: SideClueDoc[] = [
            {
                path: '/side/comms/linwan-1.md',
                meta: {
                    id: 'linwan-1',
                    title: '林晚加密来信',
                    keywords: ['码头'],
                    delivery: 'next_turn_brief',
                    status: 'dormant',
                    anchor: '0:0',
                    summary: '码头三号仓库今晚有动静。',
                    createdAt: 1,
                    updatedAt: 1,
                },
                body: '正文详情',
                contentHash: 'hash-linwan-1',
            },
        ];

        const agent = createDefaultMainAgent({
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'System Base',
                    enabled: true,
                },
                {
                    id: 'tail_router',
                    name: 'Tail Router',
                    role: 'system',
                    placement: 'tail',
                    content: [
                        '[BRIEF]',
                        '{{turnBrief}}',
                        '[SIDE_BRIEF]',
                        '{{sideBrief}}',
                        '[NOTICE]',
                        '{{workspaceNotice}}',
                        '[REMINDERS]',
                        '{{dynamicReminders}}',
                        '[LORE]',
                        '{{loreHint}}',
                        '[SIDE_HINT]',
                        '{{sideHint}}',
                    ].join('\n'),
                    enabled: true,
                },
            ],
        });

        const loreEntries: RawLoreEntry[] = [
            {
                world: 'W',
                uid: 10,
                comment: 'Dynamic Rule',
                content: '当前阶段：{{getvar::phase}}。',
                keys: [],
                keysecondary: [],
                constant: true,
                selective: false,
                disable: false,
                position: 4,
                depth: 2,
                order: 50,
                role: 0,
            },
        ];

        const assembler = new ContextAssembler();
        const assembled = await assembler.assembleWithHost({
            agent,
            hostBridge: bridge,
            loreEntries,
            sideClues,
            userInput: '推开档案室门',
            turnBrief: '前置检查：门锁已松动。',
            workspaceNotice: '<workspace-instructions-notice>\n- /workspace/AGENTS.md (未读)\n</workspace-instructions-notice>',
            loreHint: '<lore-hint>\n- [未读] /lorebooks/W/dock-1.md\n</lore-hint>',
            sideHint: '<side-hint>\n- [未读] /side/notes/clue-1.md\n</side-hint>',
        });

        // Layer 2 user message MUST contain ONLY userInput (all 6 tail XML blocks claimed by tail_router)
        expect(assembled.layer2Messages).toHaveLength(1);
        expect(assembled.layer2Messages[0]).toEqual({
            role: 'user',
            content: '推开档案室门',
        });

        // Floating tail MUST contain all 6 expanded blocks
        expect(assembled.floatingTailMessages).toHaveLength(1);
        const tailText = assembled.floatingTailMessages[0].content as string;
        expect(tailText).toContain('<turn-brief>\n前置检查：门锁已松动。\n</turn-brief>');
        expect(tailText).toContain('<side-brief>');
        expect(tailText).toContain('林晚加密来信');
        expect(tailText).toContain('<workspace-instructions-notice>');
        expect(tailText).toContain('<dynamic-reminders>\n当前阶段：保持低调。\n</dynamic-reminders>');
        expect(tailText).toContain('<lore-hint>');
        expect(tailText).toContain('<side-hint>');

        // consumedSideBriefPaths is still preserved
        expect(assembled.consumedSideBriefPaths).toEqual(['/side/comms/linwan-1.md']);

        // Round 2 in-flight re-assembly preserves Round 1 Layer 2 macro values
        const round2 = assembler.assemble({
            agent,
            hostBridge: bridge,
            loreEntries,
            inFlightMessages: [
                ...assembled.layer2Messages,
                { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"/lorebooks/W/dock-1.md"}' }] },
                { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: '内容' },
            ],
            macroOverrides: assembled.effectiveMacroOverrides,
        });
        expect(round2.floatingTailMessages[0].content).toContain('<lore-hint>');
        expect(round2.floatingTailMessages[0].content).toContain('<turn-brief>');

        // Absent Layer 2 macro values expand cleanly to '' (never raw {{loreHint}})
        const emptyTurn = await assembler.assembleWithHost({
            agent,
            hostBridge: bridge,
            userInput: '纯粹对话',
        });
        const emptyTailText = emptyTurn.floatingTailMessages[0].content as string;
        expect(emptyTailText).not.toContain('{{loreHint}}');
        expect(emptyTailText).not.toContain('{{turnBrief}}');
        expect(emptyTailText).toContain('[BRIEF]\n\n[SIDE_BRIEF]');
    });

    it('keeps unclaimed Layer 2 blocks in Layer 2 user message while suppressing only claimed ones', () => {
        const bridge = new MemoryHostBridge({
            identity: { userName: 'User', charName: 'Char' },
            characterFields: {
                description:
                    'Sufficiently long character description over eighty characters so hollow-card notice is not emitted.',
            },
        });
        const agent = createDefaultMainAgent({
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'System Base',
                    enabled: true,
                },
                {
                    id: 'claim_lore_only',
                    name: 'Claim Lore Only',
                    role: 'system',
                    placement: 'tail',
                    content: '按需参考：{{loreHint}}',
                    enabled: true,
                },
            ],
        });

        const assembler = new ContextAssembler();
        const assembled = assembler.assemble({
            agent,
            hostBridge: bridge,
            userInput: '继续调查',
            turnBrief: '保持状态',
            loreHint: '<lore-hint>\n- [未读] /lorebooks/W/entry-1.md\n</lore-hint>',
        });

        const userMsgText = assembled.layer2Messages[0].content as string;
        expect(userMsgText).toContain('继续调查');
        expect(userMsgText).toContain('<turn-brief>');
        expect(userMsgText).not.toContain('<lore-hint>');
        expect(assembled.floatingTailMessages[0].content).toContain('<lore-hint>');
    });

    it('expands {{coreManifest}} safely inside role=custom JSON tool-response blocks and without hostBridge', () => {
        const bridge = new MemoryHostBridge({
            identity: hollowChineseCard.identity,
            characterFields: hollowChineseCard.characterFields,
            personaDescription: hollowChineseCard.personaDescription,
            lorebooks: hollowChineseCard.lorebooks as Record<string, RawLoreEntry[]>,
        });
        const loreEntries = hollowChineseCard.lorebooks['霜烬纪元'] as RawLoreEntry[];

        const customAgent = createDefaultMainAgent({
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'System Base',
                    enabled: true,
                },
                {
                    id: 'custom_manifest_tool',
                    name: 'Simulated Manifest Read',
                    role: 'custom',
                    placement: 'prefix',
                    content: JSON.stringify([
                        {
                            role: 'user',
                            content: '请读取角色与核心设定清单。',
                        },
                        {
                            role: 'assistant',
                            content: '',
                            tool_calls: [
                                {
                                    id: 'call_manifest_1',
                                    type: 'function',
                                    function: {
                                        name: 'read_file',
                                        arguments: '{"path":"/character/manifest"}',
                                    },
                                },
                            ],
                        },
                        {
                            role: 'tool',
                            tool_call_id: 'call_manifest_1',
                            name: 'read_file',
                            content: '{{coreManifest}}',
                        },
                    ]),
                    enabled: true,
                },
            ],
        });

        const assembler = new ContextAssembler();
        const assembled = assembler.assemble({
            agent: customAgent,
            loreEntries,
            userInput: '你好',
            hostBridge: bridge,
        });

        const toolMsg = assembled.layer0Messages.find((m) => m.role === 'tool');
        expect(toolMsg).toBeDefined();
        expect(toolMsg?.content).toContain('<core-manifest>');
        expect(toolMsg?.content).toContain('世界书驱动型卡片');

        const compiler = new PayloadCompiler();
        const compiled = compiler.compile(
            assembled.request,
            createDefaultConnection({ providerFormat: 'gemini', model: 'gemini-2.5-pro' }),
        );
        expect(JSON.stringify(compiled.body.systemInstruction ?? {})).not.toContain('<core-manifest>');

        // Also works without hostBridge via substituteAutoPromptMacrosFallback
        const noBridgeAgent = createDefaultMainAgent({
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'System Base',
                    enabled: true,
                },
                {
                    id: 'user_manifest',
                    name: 'User Manifest',
                    role: 'user',
                    placement: 'prefix',
                    content: '清单：\n{{coreManifest}}',
                    enabled: true,
                },
            ],
        });
        const noBridgeRes = assembler.assemble({
            agent: noBridgeAgent,
            characterFields: hollowChineseCard.characterFields,
            personaDescription: hollowChineseCard.personaDescription,
            loreEntries,
            userInput: 'hi',
        });
        expect(noBridgeRes.layer0Messages).toHaveLength(3);
        expect(noBridgeRes.layer0Messages[2].role).toBe('user');
        expect(noBridgeRes.layer0Messages[2].content).toContain('<core-manifest>');
        expect(noBridgeRes.layer0Messages[0].content).not.toContain('<core-manifest>');
        expect(noBridgeRes.layer0Messages[1].content).toContain('<system-rules>');
    });

    it('takes over DEFAULT_SYSTEM_BASE_PROMPT via {{systemBase}} / {{system_base}} / {{system-base}} when id=system_base is absent and excludes it from Gemini systemInstruction', () => {
        const bridge = new MemoryHostBridge({
            identity: hollowChineseCard.identity,
            characterFields: hollowChineseCard.characterFields,
            personaDescription: hollowChineseCard.personaDescription,
            lorebooks: hollowChineseCard.lorebooks as Record<string, RawLoreEntry[]>,
        });
        const loreEntries = hollowChineseCard.lorebooks['霜烬纪元'] as RawLoreEntry[];
        const assembler = new ContextAssembler();
        const compiler = new PayloadCompiler();
        const geminiConn = createDefaultConnection({
            providerFormat: 'gemini',
            model: 'gemini-2.5-pro',
        });

        for (const alias of ['{{systemBase}}', '{{system_base}}', '{{system-base}}'] as const) {
            // Preset has NO id='system_base' block (e.g. replaced by imported preset)
            const agent = createDefaultMainAgent({
                promptBlocks: [
                    {
                        id: 'imported_user_wrapper',
                        name: 'Imported User Wrapper',
                        role: 'user',
                        placement: 'prefix',
                        content: `预设接管：\n${alias}\n{{systemRules}}\n{{coreManifest}}`,
                        enabled: true,
                    },
                ],
            });

            const assembled = assembler.assemble({
                agent,
                loreEntries,
                userInput: '开始行动',
                hostBridge: bridge,
            });

            // Only the user wrapper is in Layer 0 — NO default system_base system message!
            expect(assembled.layer0Messages).toHaveLength(1);
            expect(assembled.layer0Messages[0].role).toBe('user');
            const wrapperText = assembled.layer0Messages[0].content as string;
            expect(wrapperText).toContain('You operate on top of a Virtual File System (VFS)');
            expect(wrapperText).toContain('<system-rules>');
            expect(wrapperText).toContain('<core-manifest>');

            const compiled = compiler.compile(assembled.request, geminiConn);
            expect(compiled.body.systemInstruction).toBeUndefined();
            const contentsText = JSON.stringify(compiled.body.contents ?? []);
            expect(contentsText).toContain('You operate on top of a Virtual File System (VFS)');
        }
    });

    it('suppresses active id=system_base from Layer 0 system when another block claims {{systemBase}} and expands system_base inline without duplication', () => {
        const bridge = new MemoryHostBridge({
            identity: { userName: 'User', charName: 'Char' },
            characterFields: {
                description:
                    'Sufficiently long character description over eighty characters so hollow-card notice is not emitted.',
            },
        });
        const assembler = new ContextAssembler();

        // Case A: system_base exists and is enabled, and a user block claims {{systemBase}}
        const takeoverAgent = createDefaultMainAgent({
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Custom Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'CUSTOM_BASE_CONTENT for {{user}}',
                    enabled: true,
                },
                {
                    id: 'user_takeover',
                    name: 'User Takeover',
                    role: 'user',
                    placement: 'prefix',
                    content: 'USER_SLOT:\n{{systemBase}}',
                    enabled: true,
                },
            ],
        });

        const resA = assembler.assemble({
            agent: takeoverAgent,
            userInput: 'hi',
            hostBridge: bridge,
        });
        expect(resA.layer0Messages.some((m) => m.role === 'system' && String(m.content).includes('CUSTOM_BASE_CONTENT'))).toBe(false);
        const userSlot = resA.layer0Messages.find((m) => m.role === 'user');
        expect(userSlot?.content).toBe('USER_SLOT:\nCUSTOM_BASE_CONTENT for User');
        expect(countOccurrences(JSON.stringify(resA.layer0Messages), 'CUSTOM_BASE_CONTENT')).toBe(1);

        // Case B: system_base itself references {{systemBase}} (self-claim -> expands DEFAULT_SYSTEM_BASE_PROMPT inline without recursion)
        const selfClaimAgent = createDefaultMainAgent({
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Self Claim Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'HEADER\n{{systemBase}}\nFOOTER',
                    enabled: true,
                },
            ],
        });
        const resB = assembler.assemble({
            agent: selfClaimAgent,
            userInput: 'hi',
            hostBridge: bridge,
        });
        expect(resB.layer0Messages[0].role).toBe('system');
        expect(resB.layer0Messages[0].content).toMatch(
            /^HEADER\nYou operate on top of a Virtual File System \(VFS\)[\s\S]*\nFOOTER$/,
        );
        expect(countOccurrences(JSON.stringify(resB.layer0Messages), 'You operate on top of a Virtual File System')).toBe(1);
    });

    it('suppresses system_base across frozen Turn 2 when {{systemBase}} is in tail and invalidates stale Turn 1 prefix when added later', async () => {
        const bridge = new MemoryHostBridge({
            identity: hollowChineseCard.identity,
            characterFields: hollowChineseCard.characterFields,
            personaDescription: hollowChineseCard.personaDescription,
            lorebooks: hollowChineseCard.lorebooks as Record<string, RawLoreEntry[]>,
        });
        const loreEntries = hollowChineseCard.lorebooks['霜烬纪元'] as RawLoreEntry[];
        const assembler = new ContextAssembler();
        const store = new TrajectoryStore();

        const tailTakeoverAgent = createDefaultMainAgent({
            sessionMode: 'persistent',
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'DEFAULT_BASE_SENTINEL',
                    enabled: true,
                },
                {
                    id: 'tail_base',
                    name: 'Tail Base',
                    role: 'user',
                    placement: 'tail',
                    content: '尾部指令：\n{{systemBase}}',
                    enabled: true,
                },
            ],
        });

        const turn1 = await assembler.assembleWithHost({
            agent: tailTakeoverAgent,
            trajectoryStore: store,
            hostBridge: bridge,
            loreEntries,
            userInput: '第一回合',
        });
        expect(turn1.layer0Messages.some((m) => String(m.content).includes('DEFAULT_BASE_SENTINEL'))).toBe(false);
        expect(turn1.floatingTailMessages[0]).toEqual({
            role: 'user',
            content: '尾部指令：\nDEFAULT_BASE_SENTINEL',
        });

        assembler.finalizeTurn({
            trajectoryStore: store,
            agentId: tailTakeoverAgent.id,
            target: { messageId: 1, swipeId: 0 },
            turnMessages: turn1.layer2Messages,
            finalAssistantMessage: { role: 'assistant', content: '好。' },
        });

        const turn2 = await assembler.assembleWithHost({
            agent: tailTakeoverAgent,
            trajectoryStore: store,
            hostBridge: bridge,
            loreEntries,
            userInput: '第二回合',
        });
        expect(turn2.layer0Messages.some((m) => String(m.content).includes('DEFAULT_BASE_SENTINEL'))).toBe(false);
        expect(turn2.floatingTailMessages[0]).toEqual({
            role: 'user',
            content: '尾部指令：\nDEFAULT_BASE_SENTINEL',
        });

        // Invalidation check: Turn 1 without {{systemBase}}, then Turn 2 adds {{systemBase}} into tail
        const store2 = new TrajectoryStore();
        const plainAgent = createDefaultMainAgent({
            sessionMode: 'persistent',
            promptBlocks: [
                {
                    id: 'only_prefix',
                    name: 'Only Prefix',
                    role: 'user',
                    placement: 'prefix',
                    content: 'Prefix Note',
                    enabled: true,
                },
            ],
        });
        const t1 = assembler.assemble({
            agent: plainAgent,
            trajectoryStore: store2,
            hostBridge: bridge,
            loreEntries,
            userInput: '一',
        });
        expect(t1.layer0Messages.some((m) => String(m.content).includes('You operate on top of a Virtual File System'))).toBe(true);

        const updatedAgent = createDefaultMainAgent({
            sessionMode: 'persistent',
            promptBlocks: [
                ...plainAgent.promptBlocks,
                {
                    id: 'tail_takeover',
                    name: 'Tail Takeover',
                    role: 'user',
                    placement: 'tail',
                    content: '{{systemBase}}',
                    enabled: true,
                },
            ],
        });
        const t2 = assembler.assemble({
            agent: updatedAgent,
            trajectoryStore: store2,
            hostBridge: bridge,
            loreEntries,
            userInput: '二',
        });
        expect(t2.layer0Messages.some((m) => String(m.content).includes('You operate on top of a Virtual File System'))).toBe(false);
        expect(t2.floatingTailMessages[0].content).toContain('You operate on top of a Virtual File System');
    });

    it('does not suppress default systemBase when block referencing {{systemBase}} is disabled or trigger-mismatched', () => {
        const bridge = new MemoryHostBridge({
            identity: { userName: 'User', charName: 'Char' },
            characterFields: {
                description:
                    'Sufficiently long character description over eighty characters so hollow-card notice is not emitted.',
            },
        });
        const assembler = new ContextAssembler();
        const agent = createDefaultMainAgent({
            promptBlocks: [
                {
                    id: 'disabled_base_macro',
                    name: 'Disabled',
                    role: 'user',
                    placement: 'prefix',
                    content: '{{systemBase}}',
                    enabled: false,
                },
                {
                    id: 'trigger_base_macro',
                    name: 'Trigger Scoped',
                    role: 'user',
                    placement: 'prefix',
                    content: 'TRIGGER_BASE:\n{{systemBase}}',
                    enabled: true,
                    triggers: ['trigger'],
                },
            ],
        });

        const mainRun = assembler.assemble({
            agent,
            userInput: '主线',
            promptTriggerContext: { kind: 'main', action: 'normal' },
            hostBridge: bridge,
        });
        expect(
            mainRun.layer0Messages.some(
                (m) => m.role === 'system' && String(m.content).includes('You operate on top of a Virtual File System'),
            ),
        ).toBe(true);

        const triggerRun = assembler.assemble({
            agent,
            userInput: '触发',
            promptTriggerContext: { kind: 'trigger', phase: 'after_turn' },
            hostBridge: bridge,
        });
        expect(
            triggerRun.layer0Messages.some(
                (m) => m.role === 'system' && String(m.content).includes('You operate on top of a Virtual File System'),
            ),
        ).toBe(false);
        const triggerUser = triggerRun.layer0Messages.find((m) => String(m.content).includes('TRIGGER_BASE:'));
        expect(triggerUser?.content).toContain('You operate on top of a Virtual File System');
    });

    it('supports chat-level Author\'s Note via {{authorsNote}} aliases, unclaimed Layer 2 floating injection, interval/role/position semantics, and Layer 0/1 KV invariance', async () => {
        const bridge = new MemoryHostBridge({
            identity: { userName: '沈默', charName: '林晚' },
            characterFields: {
                description:
                    '这是一段超过八十个字符的背景设定文本，用于确保不会触发空壳角色卡提示，专注于验证作者注释宏与 Layer 2 注入。',
            },
            ejsEvaluator: async (text, vars) =>
                text.replace(/<%=\s*vars\.mood\s*%>/g, String(vars.mood ?? '')),
        });
        bridge.pushMessage({ name: '沈默', isUser: true, mes: '第一轮' });
        bridge.pushMessage({ name: '林晚', isUser: false, mes: '回复一' });
        bridge.setVariable('mood', '冷峻');

        let noteState = {
            prompt: '作者注释：{{user}} 在场，基调=<%= vars.mood %>。',
            interval: 1,
            depth: 2,
            position: 1,
            role: 1, // user
        };
        (bridge as HostBridge).readAuthorsNote = () => ({ ...noteState });

        const assembler = new ContextAssembler();
        const store = new TrajectoryStore();

        // 1. Unclaimed: auto-injected into Layer 2 floatingTailMessages honoring role=1 (user) & depth>0 (prepended before tail blocks)
        const baseAgent = createDefaultMainAgent({
            sessionMode: 'persistent',
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'Static System Base',
                    enabled: true,
                },
                {
                    id: 'tail_guard',
                    name: 'Tail Guard',
                    role: 'system',
                    placement: 'tail',
                    content: 'TAIL_SENTINEL',
                    enabled: true,
                },
            ],
        });

        const turn1 = await assembler.assembleWithHost({
            agent: baseAgent,
            trajectoryStore: store,
            hostBridge: bridge,
            userInput: '推进剧情',
        });
        expect(turn1.layer0Messages.some((m) => String(m.content).includes('作者注释'))).toBe(false);
        expect(turn1.floatingTailMessages).toEqual([
            { role: 'user', content: '作者注释：沈默 在场，基调=冷峻。' },
            { role: 'system', content: 'TAIL_SENTINEL' },
        ]);

        assembler.finalizeTurn({
            trajectoryStore: store,
            agentId: baseAgent.id,
            target: { messageId: 1, swipeId: 0 },
            turnMessages: turn1.layer2Messages,
            finalAssistantMessage: { role: 'assistant', content: '好的。' },
        });

        // 2. Changing Author's Note (role=2 assistant, position=1 depth=0 -> appended at end) MUST NOT mutate Layer 0 or Layer 1!
        noteState = {
            prompt: '新的作者注释：节奏加快。',
            interval: 1,
            depth: 0,
            position: 1,
            role: 2, // assistant
        };
        const turn2 = await assembler.assembleWithHost({
            agent: baseAgent,
            trajectoryStore: store,
            hostBridge: bridge,
            userInput: '第二回合',
        });
        expect(turn2.layer0Messages).toEqual(turn1.layer0Messages);
        expect(turn2.layer1Messages).toEqual([
            { role: 'user', content: '推进剧情' },
            { role: 'assistant', content: '好的。' },
        ]);
        expect(turn2.floatingTailMessages).toEqual([
            { role: 'system', content: 'TAIL_SENTINEL' },
            { role: 'assistant', content: '新的作者注释：节奏加快。' },
        ]);

        // 3. Interval gating: interval <= 0 disabled; interval = 3 with 2 messages skipped, with 3 messages injected
        noteState = { prompt: '间隔注释', interval: 0, depth: 0, position: 1, role: 0 };
        const disabledRes = await assembler.assembleWithHost({
            agent: baseAgent,
            hostBridge: bridge,
            userInput: '测试禁用',
        });
        expect(disabledRes.floatingTailMessages).toEqual([{ role: 'system', content: 'TAIL_SENTINEL' }]);

        noteState = { prompt: '每三轮一次', interval: 3, depth: 0, position: 1, role: 0 };
        const skippedRes = await assembler.assembleWithHost({
            agent: baseAgent,
            hostBridge: bridge,
            userInput: '第2条消息跳过',
        });
        expect(skippedRes.floatingTailMessages).toEqual([{ role: 'system', content: 'TAIL_SENTINEL' }]);

        bridge.pushMessage({ name: '沈默', isUser: true, mes: '第三条消息' });
        const matchedRes = await assembler.assembleWithHost({
            agent: baseAgent,
            hostBridge: bridge,
            userInput: '第3条消息触发',
        });
        expect(matchedRes.floatingTailMessages).toEqual([
            { role: 'system', content: 'TAIL_SENTINEL' },
            { role: 'system', content: '每三轮一次' },
        ]);

        // 4. Claiming via {{authorsNote}}, {{authors_note}}, {{authors-note}} suppresses auto-injection and works across inFlight rounds
        noteState = { prompt: '接管注释：{{char}}', interval: 1, depth: 0, position: 1, role: 0 };
        for (const alias of ['{{authorsNote}}', '{{authors_note}}', '{{authors-note}}'] as const) {
            const claimingAgent = createDefaultMainAgent({
                promptBlocks: [
                    {
                        id: 'system_base',
                        name: 'Base',
                        role: 'system',
                        placement: 'prefix',
                        content: 'Static System Base',
                        enabled: true,
                    },
                    {
                        id: 'tail_note_slot',
                        name: 'Tail Note Slot',
                        role: 'user',
                        placement: 'tail',
                        content: `[AN] ${alias}`,
                        enabled: true,
                    },
                ],
            });
            const claimed = await assembler.assembleWithHost({
                agent: claimingAgent,
                hostBridge: bridge,
                userInput: '测试接管',
            });
            expect(claimed.floatingTailMessages).toEqual([{ role: 'user', content: '[AN] 接管注释：林晚' }]);

            // In-flight round preserves preRenderedAuthorsNote / effectiveMacroOverrides cleanly
            const round2 = assembler.assemble({
                agent: claimingAgent,
                hostBridge: bridge,
                inFlightMessages: [...claimed.layer2Messages],
                macroOverrides: claimed.effectiveMacroOverrides,
                preRenderedAuthorsNote: claimed.preRenderedAuthorsNote,
            });
            expect(round2.floatingTailMessages).toEqual([{ role: 'user', content: '[AN] 接管注释：林晚' }]);
        }
    });

    it('supports {{loreHint}}, {{sideHint}}, and {{authorsNote}} inside prefix blocks across persistent turns and in-flight tool rounds in both assemble() and assembleWithHost()', async () => {
        const bridge = new MemoryHostBridge({
            identity: { userName: '沈默', charName: '林晚' },
            characterFields: {
                description:
                    '这是一段超过八十个字符的背景设定描述，包含港城码头、密道档案与线外线索说明，确保不会触发空壳角色卡提示。',
            },
        });
        bridge.pushMessage({ name: '沈默', isUser: true, mes: '开局消息' });

        let noteText = '前缀作者注释-第一回合';
        (bridge as HostBridge).readAuthorsNote = () => ({
            prompt: noteText,
            interval: 1,
            depth: 2,
            position: 1,
            role: 0,
        });

        const prefixHintAgent = createDefaultMainAgent({
            sessionMode: 'persistent',
            promptBlocks: [
                {
                    id: 'system_base',
                    name: 'Base',
                    role: 'system',
                    placement: 'prefix',
                    content: 'Static System Base\n[NOTE]\n{{authorsNote}}',
                    enabled: true,
                },
                {
                    id: 'prefix_hints',
                    name: 'Prefix Hints',
                    role: 'system',
                    placement: 'prefix',
                    content: '[PREFIX_LORE]\n{{loreHint}}\n[PREFIX_SIDE]\n{{sideHint}}',
                    enabled: true,
                },
            ],
        });

        const assembler = new ContextAssembler();

        // === Part A: Direct synchronous assemble() in persistent mode ===
        const syncStore = new TrajectoryStore();
        const syncT1 = assembler.assemble({
            agent: prefixHintAgent,
            trajectoryStore: syncStore,
            hostBridge: bridge,
            userInput: '第一轮同步输入',
            loreHint: '<lore-hint>\n- [未读] 档案A (/lorebooks/W/a-1.md)\n</lore-hint>',
            sideHint: '<side-hint>\n- [未读] 线索A (/side/a.md)\n</side-hint>',
        });

        // Claimed in prefix -> suppressed in Layer 2 & floating tail!
        const syncT1Prefix = syncT1.layer0Messages.map((m) => String(m.content)).join('\n');
        expect(syncT1Prefix).toContain('前缀作者注释-第一回合');
        expect(syncT1Prefix).toContain('档案A (/lorebooks/W/a-1.md)');
        expect(syncT1Prefix).toContain('线索A (/side/a.md)');
        expect(syncT1.layer2Messages).toEqual([{ role: 'user', content: '第一轮同步输入' }]);
        expect(syncT1.floatingTailMessages).toEqual([]);

        // Round 2 in-flight tool round stays 100% byte-for-byte identical in Layer 0
        const syncT1Round2 = assembler.assemble({
            agent: prefixHintAgent,
            trajectoryStore: syncStore,
            hostBridge: bridge,
            inFlightMessages: [
                ...syncT1.layer2Messages,
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [{ id: 'tc1', name: 'read_file', arguments: '{"path":"/lorebooks/W/a-1.md"}' }],
                },
                { role: 'tool', toolCallId: 'tc1', toolName: 'read_file', content: '内容A' },
            ],
            macroOverrides: syncT1.effectiveMacroOverrides,
            preRenderedAuthorsNote: syncT1.preRenderedAuthorsNote,
        });
        expect(syncT1Round2.layer0Messages).toEqual(syncT1.layer0Messages);
        expect(syncT1Round2.floatingTailMessages).toEqual([]);

        assembler.finalizeTurn({
            trajectoryStore: syncStore,
            agentId: prefixHintAgent.id,
            target: { messageId: 1, swipeId: 0 },
            turnMessages: syncT1Round2.layer2Messages,
            finalAssistantMessage: { role: 'assistant', content: '同步回复一' },
        });

        // Turn 2: fresh loreHint, sideHint, authorsNote MUST invalidate stale Layer 0 prefix and refresh cleanly!
        noteText = '前缀作者注释-第二回合';
        const syncT2 = assembler.assemble({
            agent: prefixHintAgent,
            trajectoryStore: syncStore,
            hostBridge: bridge,
            userInput: '第二轮同步输入',
            loreHint: '<lore-hint>\n- [未读] 档案B (/lorebooks/W/b-2.md)\n</lore-hint>',
            sideHint: '<side-hint>\n- [未读] 线索B (/side/b.md)\n</side-hint>',
        });
        const syncT2Prefix = syncT2.layer0Messages.map((m) => String(m.content)).join('\n');
        expect(syncT2Prefix).toContain('前缀作者注释-第二回合');
        expect(syncT2Prefix).toContain('档案B (/lorebooks/W/b-2.md)');
        expect(syncT2Prefix).toContain('线索B (/side/b.md)');
        expect(syncT2Prefix).not.toContain('档案A (/lorebooks/W/a-1.md)');
        expect(syncT2Prefix).not.toContain('线索A (/side/a.md)');
        expect(syncT2.layer2Messages).toEqual([{ role: 'user', content: '第二轮同步输入' }]);

        // === Part B: Async assembleWithHost() with real TailRadar + sideClues across persistent turns & in-flight rounds ===
        const loreEntries: RawLoreEntry[] = [
            {
                world: 'W',
                uid: 1,
                comment: '旧灯塔密档',
                content: '旧灯塔下方藏着备用发电机。',
                keys: ['灯塔'],
                keysecondary: [],
                constant: false,
                selective: false,
                disable: false,
                position: 1,
                depth: 4,
                order: 100,
                role: 0,
                scanDepth: 1,
            },
            {
                world: 'W',
                uid: 2,
                comment: '黑市船坞档案',
                content: '三号泊位每逢涨潮开放。',
                keys: ['船坞'],
                keysecondary: [],
                constant: false,
                selective: false,
                disable: false,
                position: 1,
                depth: 4,
                order: 100,
                role: 0,
                scanDepth: 1,
            },
        ];
        const sideClues: SideClueDoc[] = [
            {
                path: '/side/lantern.md',
                meta: {
                    id: 'lantern',
                    title: '灯塔暗号便签',
                    keywords: ['灯塔'],
                    scanDepth: 1,
                    delivery: 'radar_hint',
                    status: 'dormant',
                    anchor: '0#0',
                    summary: '灯塔信号为三短一长。',
                    createdAt: 1,
                    updatedAt: 1,
                },
                body: '便签正文。',
                contentHash: 'hash-lantern',
            },
            {
                path: '/side/dock.md',
                meta: {
                    id: 'dock',
                    title: '船坞接头时间',
                    keywords: ['船坞'],
                    scanDepth: 1,
                    delivery: 'radar_hint',
                    status: 'dormant',
                    anchor: '0#0',
                    summary: '子夜两点在三号泊位接头。',
                    createdAt: 2,
                    updatedAt: 2,
                },
                body: '船坞正文。',
                contentHash: 'hash-dock',
            },
        ];

        const hostStore = new TrajectoryStore();
        const radar = TailRadar.fromBridge(bridge);
        noteText = '主机前缀注释-回合一';

        const hostT1 = await assembler.assembleWithHost({
            agent: prefixHintAgent,
            trajectoryStore: hostStore,
            hostBridge: bridge,
            tailRadar: radar,
            loreEntries,
            sideClues,
            userInput: '去灯塔看看情况。',
        });

        const hostT1Prefix = hostT1.layer0Messages.map((m) => String(m.content)).join('\n');
        expect(hostT1Prefix).toContain('主机前缀注释-回合一');
        expect(hostT1Prefix).toContain('旧灯塔密档 (/lorebooks/W/旧灯塔密档-1.md)');
        expect(hostT1Prefix).toContain('灯塔暗号便签 (/side/lantern.md)');
        expect(hostT1.layer2Messages).toEqual([{ role: 'user', content: '去灯塔看看情况。' }]);
        expect(hostT1.floatingTailMessages).toEqual([]);

        // Round 2 in-flight re-assembly via assemble() (AgentRunner pattern) keeps Layer 0 byte-for-byte stable
        const hostT1Round2 = assembler.assemble({
            agent: prefixHintAgent,
            trajectoryStore: hostStore,
            hostBridge: bridge,
            loreEntries,
            inFlightMessages: [
                ...hostT1.layer2Messages,
                {
                    role: 'assistant',
                    content: '',
                    toolCalls: [{ id: 'tc_h1', name: 'read_file', arguments: '{"path":"/side/lantern.md"}' }],
                },
                { role: 'tool', toolCallId: 'tc_h1', toolName: 'read_file', content: '便签正文。' },
            ],
            preRenderedBlocks: hostT1.preRenderedBlocks,
            preRenderedAuthorsNote: hostT1.preRenderedAuthorsNote,
            macroOverrides: hostT1.effectiveMacroOverrides,
        });
        expect(hostT1Round2.layer0Messages).toEqual(hostT1.layer0Messages);
        expect(hostT1Round2.floatingTailMessages).toEqual([]);

        assembler.finalizeTurn({
            trajectoryStore: hostStore,
            agentId: prefixHintAgent.id,
            target: { messageId: 1, swipeId: 0 },
            turnMessages: hostT1Round2.layer2Messages,
            finalAssistantMessage: { role: 'assistant', content: '灯塔检查完毕。' },
        });

        // Turn 2: switch topic to 船坞 -> Layer 0 prefix updates cleanly with new radar hits while Layer 1 stays intact
        noteText = '主机前缀注释-回合二';
        const hostT2 = await assembler.assembleWithHost({
            agent: prefixHintAgent,
            trajectoryStore: hostStore,
            hostBridge: bridge,
            tailRadar: radar,
            loreEntries,
            sideClues,
            userInput: '前往黑市船坞接头。',
        });

        const hostT2Prefix = hostT2.layer0Messages.map((m) => String(m.content)).join('\n');
        expect(hostT2Prefix).toContain('主机前缀注释-回合二');
        expect(hostT2Prefix).toContain('黑市船坞档案 (/lorebooks/W/黑市船坞档案-2.md)');
        expect(hostT2Prefix).toContain('船坞接头时间 (/side/dock.md)');
        expect(hostT2Prefix).not.toContain('旧灯塔密档 (/lorebooks/W/旧灯塔密档-1.md)');
        expect(hostT2Prefix).not.toContain('灯塔暗号便签 (/side/lantern.md)');
        expect(hostT2.layer2Messages).toEqual([{ role: 'user', content: '前往黑市船坞接头。' }]);
        expect(hostT2.layer1Messages[0]).toEqual({ role: 'user', content: '去灯塔看看情况。' });

        // Turn 3: no keywords matched -> prefix expands macros to '' with zero raw {{loreHint}}/{{sideHint}} tokens
        const hostT3 = await assembler.assembleWithHost({
            agent: prefixHintAgent,
            trajectoryStore: hostStore,
            hostBridge: bridge,
            tailRadar: radar,
            loreEntries,
            sideClues,
            userInput: '先回旅馆休息。',
        });
        const hostT3Prefix = hostT3.layer0Messages.map((m) => String(m.content)).join('\n');
        expect(hostT3Prefix).not.toContain('{{loreHint}}');
        expect(hostT3Prefix).not.toContain('{{sideHint}}');
        expect(hostT3Prefix).not.toContain('<lore-hint>');
        expect(hostT3Prefix).not.toContain('<side-hint>');
    });
});
