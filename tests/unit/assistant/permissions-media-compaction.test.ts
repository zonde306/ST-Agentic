import { describe, expect, it } from 'vitest';
import {
    AssistantRunner,
    AssistantSessionStore,
    UndoStore,
    buildDeterministicSummary,
    createChatReadOnlyTools,
    executeAssistantTool,
    toAssistantThreadId,
} from '@/core/assistant';
import { ChatDataStore } from '@/core/store';
import { VirtualFileSystem } from '@/core/vfs';
import type {
    HostBridge,
    LLMRequest,
    LLMResponse,
    LLMStreamChunk,
    LLMTransport,
} from '@/core/bridge';
import { createDefaultSettings } from '@/core/config';
import { TrajectoryStore } from '@/core/context';
import { TraceLogger } from '@/core/logger';
import type {
    BindLorebookInput,
    BindLorebookResult,
    CanonicalContentPart,
    ChatAuthorsNote,
    ChatCharacterOverrides,
    HostPersonaEntry,
    HostPersonaPatch,
    LorebookReferences,
    MediaAttachment,
    RegexRule,
} from '@/core/types';
import { createOffMainlineTestBridge } from '../../fixtures/off-mainline-fixtures';
import type { MemoryHostBridge } from '../../mocks/memory-host-bridge';
import { ScriptedLLMTransport, type ScriptedTurnInput } from '../../mocks/scripted-llm';

interface Wave0TestState {
    authorsNote: ChatAuthorsNote;
    charOverrides: ChatCharacterOverrides;
    chatWorldName: string | null;
    extraCardBooks: Set<string>;
    globalBooks: Set<string>;
    activePersona: HostPersonaEntry;
    bindChatCalls: BindLorebookInput[];
    bindPrimaryCalls: BindLorebookInput[];
}

/**
 * Attaches Wave 0 HostBridge & HostAuthorBridge optional contract methods onto
 * a test MemoryHostBridge instance without touching shared mock files.
 */
function attachWave0BridgeCapabilities(
    bridge: MemoryHostBridge,
    overrides?: Partial<{
        authorsNote: ChatAuthorsNote;
        charOverrides: ChatCharacterOverrides;
        chatWorldName: string | null;
        extraCardBooks: string[];
        globalBooks: string[];
        activePersona: HostPersonaEntry;
    }>,
): Wave0TestState {
    const state: Wave0TestState = {
        authorsNote: structuredClone(
            overrides?.authorsNote ?? {
                prompt: '原始作者注释：保持雨夜雾港氛围。',
                interval: 1,
                depth: 4,
                position: 1,
                role: 0,
            },
        ),
        charOverrides: structuredClone(
            overrides?.charOverrides ?? {
                system_prompt: '原始本局系统提示词',
                scenario: '原始本局场景：雾港老码头',
                mes_example: '{{char}}: 原始对白示例。',
            },
        ),
        chatWorldName: overrides?.chatWorldName !== undefined ? overrides.chatWorldName : null,
        extraCardBooks: new Set(overrides?.extraCardBooks ?? []),
        globalBooks: new Set(overrides?.globalBooks ?? []),
        activePersona: structuredClone(
            overrides?.activePersona ?? {
                key: bridge.identity.personaAvatar || 'detective.png',
                name: bridge.identity.userName || '调查员',
                title: '私家侦探',
                description: '身穿风衣、随身携带怀表的私家侦探。',
                active: true,
            },
        ),
        bindChatCalls: [],
        bindPrimaryCalls: [],
    };

    const hostBridge = bridge as HostBridge;

    hostBridge.readAuthorsNote = () => structuredClone(state.authorsNote);
    hostBridge.writeAuthorsNote = async (patch: Partial<ChatAuthorsNote>) => {
        state.authorsNote = {
            ...state.authorsNote,
            ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
            ...(patch.interval !== undefined ? { interval: patch.interval } : {}),
            ...(patch.depth !== undefined ? { depth: patch.depth } : {}),
            ...(patch.position !== undefined ? { position: patch.position } : {}),
            ...(patch.role !== undefined ? { role: patch.role } : {}),
        };
        bridge.metadata.note_prompt = state.authorsNote.prompt;
        bridge.metadata.note_interval = state.authorsNote.interval;
        bridge.metadata.note_depth = state.authorsNote.depth;
        bridge.metadata.note_position = state.authorsNote.position;
        bridge.metadata.note_role = state.authorsNote.role;
        bridge.saveChatDebounced();
    };

    hostBridge.readChatCharacterOverrides = () => structuredClone(state.charOverrides);
    hostBridge.writeChatCharacterOverrides = async (patch: Partial<ChatCharacterOverrides>) => {
        state.charOverrides = {
            ...state.charOverrides,
            ...(patch.system_prompt !== undefined ? { system_prompt: patch.system_prompt } : {}),
            ...(patch.scenario !== undefined ? { scenario: patch.scenario } : {}),
            ...(patch.mes_example !== undefined ? { mes_example: patch.mes_example } : {}),
        };
        bridge.saveChatDebounced();
    };

    hostBridge.getChatWorldName = () => state.chatWorldName;
    hostBridge.setChatWorldName = async (bookName: string | null) => {
        state.chatWorldName = bookName && bookName.trim() ? bookName.trim() : null;
        if (state.chatWorldName) {
            bridge.metadata.world_info = state.chatWorldName;
        } else {
            delete bridge.metadata.world_info;
        }
        bridge.saveChatDebounced();
    };

    if (bridge.author) {
        bridge.author.getChatWorldName = async () => state.chatWorldName;

        bridge.author.bindChatLorebook = async (
            input: BindLorebookInput,
        ): Promise<BindLorebookResult> => {
            state.bindChatCalls.push(structuredClone(input));
            const previousBookName = state.chatWorldName;
            if (input.bookName === null || !input.bookName.trim()) {
                state.chatWorldName = null;
                delete bridge.metadata.world_info;
                bridge.saveChatDebounced();
                return {
                    previousBookName,
                    bookName: null,
                    created: false,
                };
            }
            const normalized = input.bookName.trim();
            let created = false;
            if (!bridge.lorebooks.has(normalized) && !bridge.disabledLorebooks.has(normalized)) {
                if (!input.createIfMissing) {
                    throw new Error(`Lorebook "${normalized}" does not exist.`);
                }
                bridge.lorebooks.set(normalized, []);
                created = true;
            }
            state.chatWorldName = normalized;
            bridge.metadata.world_info = normalized;
            bridge.saveChatDebounced();
            return {
                previousBookName,
                bookName: normalized,
                created,
            };
        };

        bridge.author.bindPrimaryLorebook = async (
            input: BindLorebookInput,
        ): Promise<BindLorebookResult> => {
            state.bindPrimaryCalls.push(structuredClone(input));
            const previousBookName = await bridge.author!.getPrimaryWorldName();
            const active = bridge.characters.find((c) => c.chid === bridge.activeCharacterId);
            if (input.bookName === null || !input.bookName.trim()) {
                bridge.primaryWorldName = null;
                if (active) {
                    delete active.primaryWorld;
                    if (active.extensions) {
                        delete active.extensions.world;
                    }
                    const dataExt = active.data?.extensions as Record<string, unknown> | undefined;
                    if (dataExt) {
                        delete dataExt.world;
                    }
                }
                return {
                    previousBookName,
                    bookName: null,
                    created: false,
                };
            }
            const normalized = input.bookName.trim();
            let created = false;
            if (!bridge.lorebooks.has(normalized) && !bridge.disabledLorebooks.has(normalized)) {
                if (!input.createIfMissing) {
                    throw new Error(`Lorebook "${normalized}" does not exist.`);
                }
                bridge.lorebooks.set(normalized, []);
                created = true;
            }
            bridge.primaryWorldName = normalized;
            if (active) {
                active.primaryWorld = normalized;
                active.extensions = { ...(active.extensions ?? {}), world: normalized };
                const existingDataExt =
                    (active.data?.extensions as Record<string, unknown> | undefined) ?? {};
                active.data = {
                    ...(active.data ?? {}),
                    extensions: {
                        ...existingDataExt,
                        world: normalized,
                    },
                };
            }
            return {
                previousBookName,
                bookName: normalized,
                created,
            };
        };

        bridge.author.getLorebookReferences = async (
            bookName: string,
        ): Promise<LorebookReferences> => {
            const primary = await bridge.author!.getPrimaryWorldName();
            return {
                isChatBook: state.chatWorldName === bookName,
                isPrimaryBook: primary === bookName,
                isExtraCardBook: state.extraCardBooks.has(bookName),
                isGlobalBook: state.globalBooks.has(bookName),
            };
        };

        bridge.author.getActivePersona = async (): Promise<HostPersonaEntry | null> => {
            return structuredClone(state.activePersona);
        };

        bridge.author.updateActivePersona = async (
            patch: HostPersonaPatch,
        ): Promise<HostPersonaEntry> => {
            state.activePersona = {
                ...state.activePersona,
                ...(patch.name !== undefined ? { name: patch.name } : {}),
                ...(patch.title !== undefined ? { title: patch.title } : {}),
                ...(patch.description !== undefined ? { description: patch.description } : {}),
            };
            bridge.personaDescription = state.activePersona.description;
            bridge.identity.userName = state.activePersona.name;
            return structuredClone(state.activePersona);
        };
    }

    return state;
}

function getPendingApprovals(runner: AssistantRunner, sessionId: string) {
    return runner.listApprovals(sessionId).filter((a) => a.status === 'pending');
}

function createHarness(
    turns: ScriptedTurnInput[],
    options?: {
        stream?: boolean;
        wave0?: Parameters<typeof attachWave0BridgeCapabilities>[1];
        regexRules?: RegexRule[];
    },
) {
    const bridge = createOffMainlineTestBridge();
    const wave0State = attachWave0BridgeCapabilities(bridge, options?.wave0);
    const transport = new ScriptedLLMTransport(turns);
    const trajectoryStore = new TrajectoryStore();
    const traceLogger = new TraceLogger();
    const settings = createDefaultSettings();
    if (options?.regexRules) {
        const presetId = settings.currentPresetId;
        if (settings.presets[presetId]) {
            settings.presets[presetId] = {
                ...settings.presets[presetId],
                regexRules: structuredClone(options.regexRules),
            };
        }
    }

    const runner = new AssistantRunner({
        bridge,
        transport,
        trajectoryStore,
        traceLogger,
        settings,
        stream: options?.stream ?? true,
    });

    return { bridge, wave0State, transport, trajectoryStore, traceLogger, settings, runner };
}

// ============================================================================
// 1. Adjust Mode — Full Chat Scope Write Access & Undo
// ============================================================================

describe('Adjust Mode — Chat Scope Tools, Lorebook Binding & Shared-Book Escalation', () => {
    it('reads, updates, and undoes Chat Authors Note and Chat Character Overrides in adjust mode without approval', async () => {
        const { wave0State, runner, transport } = createHarness([
            {
                toolCalls: [
                    { id: 'c_an_read', name: 'chat_read_authors_note', arguments: '{}' },
                    {
                        id: 'c_an_write',
                        name: 'chat_update_authors_note',
                        arguments: JSON.stringify({
                            prompt: '新作者注释：加快案件节奏并突出雨声。',
                            depth: 2,
                            interval: 2,
                            position: 0,
                            role: 1,
                        }),
                    },
                    { id: 'c_co_read', name: 'chat_read_character_overrides', arguments: '{}' },
                    {
                        id: 'c_co_write',
                        name: 'chat_update_character_overrides',
                        arguments: JSON.stringify({
                            system_prompt: '本局临时指令：禁止剧透真凶。',
                            scenario: '雾港钟楼暴雨夜',
                            mes_example: '{{char}}: 钟声敲响了十二下。',
                        }),
                    },
                ],
            },
            {
                content: '已为你更新本局作者注释与角色临时覆盖。',
            },
        ]);

        const session = await runner.createSession({ title: '调整模式本局覆盖', mode: 'adjust' });
        const reply = await runner.sendPrompt(session.id, '帮我修改本局作者注释和角色场景覆盖');

        expect(reply.content).toContain('已为你更新');
        expect(getPendingApprovals(runner, session.id)).toHaveLength(0);
        expect(reply.toolCalls?.every((tc) => tc.status === 'ok')).toBe(true);

        expect(wave0State.authorsNote).toEqual({
            prompt: '新作者注释：加快案件节奏并突出雨声。',
            depth: 2,
            interval: 2,
            position: 0,
            role: 1,
        });
        expect(wave0State.charOverrides).toEqual({
            system_prompt: '本局临时指令：禁止剧透真凶。',
            scenario: '雾港钟楼暴雨夜',
            mes_example: '{{char}}: 钟声敲响了十二下。',
        });

        // Verify system prompt includes scope-aligned VFS paths and chat binding guidance
        const sysMsg = String(transport.requests[0].messages[0].content);
        expect(sysMsg).toContain('/state/variables.json');
        expect(sysMsg).toContain('/state/last_user.md');
        expect(sysMsg).toContain('/state/last_assistant.md');
        expect(sysMsg).toContain('/chat/variables.json');
        expect(sysMsg).toContain('/chat/authors_note.md');
        expect(sysMsg).toContain('/chat/character/');
        expect(sysMsg).toContain('/global/variables.json');
        expect(sysMsg).toContain('wi_bind_chat_book');

        // Undo both mutations and verify exact pre-write restoration
        const undoRecords = runner.listUndoRecords(session.id);
        const anUndo = undoRecords.find((r) => r.snapshot.action === 'chat_authors_note');
        const coUndo = undoRecords.find((r) => r.snapshot.action === 'chat_char_override');
        expect(anUndo).toBeDefined();
        expect(coUndo).toBeDefined();

        expect((await runner.undo(anUndo!.id)).ok).toBe(true);
        expect(wave0State.authorsNote).toEqual({
            prompt: '原始作者注释：保持雨夜雾港氛围。',
            interval: 1,
            depth: 4,
            position: 1,
            role: 0,
        });

        expect((await runner.undo(coUndo!.id)).ok).toBe(true);
        expect(wave0State.charOverrides).toEqual({
            system_prompt: '原始本局系统提示词',
            scenario: '原始本局场景：雾港老码头',
            mes_example: '{{char}}: 原始对白示例。',
        });
    });

    it('rejects unbound chat lorebook access without auto-creating and instructs calling wi_bind_chat_book', async () => {
        const { wave0State, runner, transport } = createHarness(
            [
                {
                    toolCalls: [
                        { id: 'c_read_unbound', name: 'wi_read_chat_book', arguments: '{}' },
                        {
                            id: 'c_upsert_unbound',
                            name: 'wi_upsert_chat_entry',
                            arguments: JSON.stringify({
                                keys: ['灯塔'],
                                content: '老码头灯塔临时警戒状态',
                            }),
                        },
                        {
                            id: 'c_delete_unbound',
                            name: 'wi_delete_chat_entry',
                            arguments: JSON.stringify({ uid: 1 }),
                        },
                    ],
                },
                {
                    content: '当前未绑定聊天世界书，请先确认是否要绑定。',
                },
            ],
            { wave0: { chatWorldName: null } },
        );

        const session = await runner.createSession({ title: '未绑定聊天世界书检查', mode: 'adjust' });
        const reply = await runner.sendPrompt(session.id, '帮我往聊天世界书加个条目');

        // None of the three calls should stall on approval or auto-create a book
        expect(getPendingApprovals(runner, session.id)).toHaveLength(0);
        expect(wave0State.chatWorldName).toBeNull();
        expect(wave0State.bindChatCalls).toHaveLength(0);
        expect(reply.toolCalls).toHaveLength(3);

        // Inspect tool responses returned to the model in Turn 2 request
        const toolResults = transport.requests[1].messages.filter((m) => m.role === 'tool');
        expect(toolResults).toHaveLength(3);
        for (const msg of toolResults) {
            const parsed = JSON.parse(String(msg.content)) as {
                ok: boolean;
                code?: string;
                error?: string;
            };
            expect(parsed.ok).toBe(false);
            expect(parsed.code).toBe('CHAT_LOREBOOK_UNBOUND');
            expect(parsed.error).toContain('wi_bind_chat_book');
        }
    });

    it('enforces mandatory manual approval on wi_bind_chat_book (bind + create + unbind) and reverts via undo', async () => {
        const { wave0State, bridge, runner } = createHarness(
            [
                {
                    toolCalls: [
                        {
                            id: 'c_bind_chat',
                            name: 'wi_bind_chat_book',
                            arguments: JSON.stringify({
                                bookName: '本局专属设定集',
                                createIfMissing: true,
                            }),
                        },
                    ],
                },
                {
                    content: '已创建并绑定聊天世界书「本局专属设定集」。',
                },
                {
                    toolCalls: [
                        {
                            id: 'c_unbind_chat',
                            name: 'wi_bind_chat_book',
                            arguments: JSON.stringify({ unbind: true }),
                        },
                    ],
                },
                {
                    content: '已解绑本局聊天世界书。',
                },
            ],
            { wave0: { chatWorldName: null } },
        );

        const session = await runner.createSession({ title: '聊天世界书绑定审批', mode: 'adjust' });
        await runner.updateSessionConfig(session.id, {
            autoApproveChatDelete: true,
            autoApproveAuthor: true,
        });

        // Bind must still require manual approval despite auto-approve toggles
        await runner.sendPrompt(session.id, '绑定一个新的聊天世界书叫本局专属设定集');
        const pendingBind = getPendingApprovals(runner, session.id);
        expect(pendingBind).toHaveLength(1);
        expect(pendingBind[0].toolName).toBe('wi_bind_chat_book');
        expect(pendingBind[0].mandatoryConfirm).toBe(true);
        expect(pendingBind[0].riskLevel).toBe('high');
        expect(wave0State.chatWorldName).toBeNull();

        await runner.decideApproval(pendingBind[0].id, 'approve');
        expect(wave0State.chatWorldName).toBe('本局专属设定集');
        expect(bridge.lorebooks.has('本局专属设定集')).toBe(true);

        const resumedAfterBind = await runner.continueLastMessage(session.id);
        expect(resumedAfterBind.content).toContain('本局专属设定集');

        const bindUndo = runner
            .listUndoRecords(session.id)
            .find((r) => r.snapshot.action === 'wi_bind_chat_book');
        expect(bindUndo).toBeDefined();
        expect(bindUndo!.kind).toBe('worldinfo');

        // Unbind also requires mandatory confirmation
        await runner.sendPrompt(session.id, '解绑聊天世界书');
        const pendingUnbind = getPendingApprovals(runner, session.id);
        expect(pendingUnbind).toHaveLength(1);
        expect(pendingUnbind[0].mandatoryConfirm).toBe(true);

        await runner.decideApproval(pendingUnbind[0].id, 'approve');
        expect(wave0State.chatWorldName).toBeNull();

        // Undo unbind -> restores '本局专属设定集'
        const unbindUndo = runner.listUndoRecords(session.id)[0];
        expect((await runner.undo(unbindUndo.id)).ok).toBe(true);
        expect(wave0State.chatWorldName).toBe('本局专属设定集');

        // Undo initial bind -> restores null
        expect((await runner.undo(bindUndo!.id)).ok).toBe(true);
        expect(wave0State.chatWorldName).toBeNull();
    });

    it('allows direct upsert on chat-only lorebook in adjust mode and supports undo for upsert + approved delete', async () => {
        const { bridge, runner } = createHarness(
            [
                {
                    toolCalls: [
                        {
                            id: 'c_chat_upsert',
                            name: 'wi_upsert_chat_entry',
                            arguments: JSON.stringify({
                                comment: '本局港口封锁',
                                keys: ['港口', '封锁'],
                                content: '今晚十点后港口进入封锁状态。',
                                sticky: 3,
                                cooldown: 1,
                                outletName: 'port_status',
                            }),
                        },
                    ],
                },
                {
                    content: '已写入本局专属世界书条目。',
                },
                {
                    toolCalls: [
                        {
                            id: 'c_chat_delete',
                            name: 'wi_delete_chat_entry',
                            arguments: JSON.stringify({ uid: 0 }),
                        },
                    ],
                },
                {
                    content: '已删除本局世界书条目 #0。',
                },
            ],
            { wave0: { chatWorldName: '本局专属世界书' } },
        );

        bridge.lorebooks.set('本局专属世界书', []);

        const session = await runner.createSession({ title: '专属聊天世界书写入', mode: 'adjust' });
        await runner.sendPrompt(session.id, '往本局世界书写入港口封锁状态');

        // No approval required because it is a chat-only lorebook
        expect(getPendingApprovals(runner, session.id)).toHaveLength(0);
        const bookEntries = bridge.lorebooks.get('本局专属世界书') ?? [];
        expect(bookEntries).toHaveLength(1);
        expect(bookEntries[0].comment).toBe('本局港口封锁');

        // Delete requires mandatory approval
        await runner.sendPrompt(session.id, '删除条目 #0');
        const pendingDel = getPendingApprovals(runner, session.id);
        expect(pendingDel).toHaveLength(1);
        expect(pendingDel[0].toolName).toBe('wi_delete_chat_entry');
        expect(pendingDel[0].mandatoryConfirm).toBe(true);

        await runner.decideApproval(pendingDel[0].id, 'approve');
        expect(bridge.lorebooks.get('本局专属世界书')).toHaveLength(0);

        // Undo delete -> restores entry #0
        const delUndo = runner.listUndoRecords(session.id)[0];
        expect((await runner.undo(delUndo.id)).ok).toBe(true);
        expect(bridge.lorebooks.get('本局专属世界书')).toHaveLength(1);

        // Undo upsert -> deletes newly created entry #0
        const upsertUndo = runner
            .listUndoRecords(session.id)
            .find((r) => r.snapshot.action === 'create_entry');
        expect(upsertUndo).toBeDefined();
        expect((await runner.undo(upsertUndo!.id)).ok).toBe(true);
        expect(bridge.lorebooks.get('本局专属世界书')).toHaveLength(0);
    });

    it('escalates wi_upsert_chat_entry to mandatory manual approval with Chinese warning when chat lorebook is shared with primary/global/extra books', async () => {
        const { bridge, runner } = createHarness(
            [
                {
                    toolCalls: [
                        {
                            id: 'c_shared_upsert',
                            name: 'wi_upsert_chat_entry',
                            arguments: JSON.stringify({
                                uid: 7,
                                comment: '修改后的共享规则',
                                keys: ['规则'],
                                content: '新共享规则正文',
                            }),
                        },
                    ],
                },
                {
                    content: '已在确认后更新共享世界书条目 #7。',
                },
            ],
            {
                wave0: {
                    chatWorldName: '雾港侦探录', // Also the primary lorebook of the active card!
                    globalBooks: ['雾港侦探录'],
                },
            },
        );

        const beforeContent = bridge.lorebooks.get('雾港侦探录')?.find((e) => e.uid === 7)?.content;
        expect(beforeContent).toBeTruthy();

        const session = await runner.createSession({ title: '共享世界书安全拦截', mode: 'adjust' });
        await runner.updateSessionConfig(session.id, {
            autoApproveChatDelete: true,
            autoApproveAuthor: true,
        });

        await runner.sendPrompt(session.id, '帮我修改当前聊天世界书的 #7 条目');

        // Must escalate to mandatory approval with clear Chinese warning
        const pending = getPendingApprovals(runner, session.id);
        expect(pending).toHaveLength(1);
        expect(pending[0].toolName).toBe('wi_upsert_chat_entry');
        expect(pending[0].mandatoryConfirm).toBe(true);
        expect(pending[0].riskLevel).toBe('high');
        expect(pending[0].summary).toContain('雾港侦探录');
        expect(pending[0].summary).toContain('角色主世界书');
        expect(pending[0].summary).toContain('全局世界书');

        // Entry must remain unchanged prior to approval
        expect(bridge.lorebooks.get('雾港侦探录')?.find((e) => e.uid === 7)?.content).toBe(
            beforeContent,
        );

        // Approving executes the write and records an undo snapshot
        await runner.decideApproval(pending[0].id, 'approve');
        expect(bridge.lorebooks.get('雾港侦探录')?.find((e) => e.uid === 7)?.content).toBe(
            '新共享规则正文',
        );

        // Undo restores the original entry content
        const undoRec = runner.listUndoRecords(session.id)[0];
        expect((await runner.undo(undoRec.id)).ok).toBe(true);
        expect(bridge.lorebooks.get('雾港侦探录')?.find((e) => e.uid === 7)?.content).toBe(
            beforeContent,
        );
    });
});

// ============================================================================
// 2. Author Mode — Primary Lorebook Bind, Persona Tools & Deduplication
// ============================================================================

describe('Author Mode — Primary Lorebook Bind Approval, Persona Scope & Inheritance', () => {
    it('requires mandatory confirmation for wi_bind_primary_book even with autoApproveAuthor and reverts via undo', async () => {
        const { bridge, runner, transport } = createHarness([
            {
                toolCalls: [
                    {
                        id: 'c_bind_primary',
                        name: 'wi_bind_primary_book',
                        arguments: JSON.stringify({
                            bookName: '雾港终章主设定',
                            createIfMissing: true,
                        }),
                    },
                ],
            },
            {
                content: '已创建并绑定角色主世界书「雾港终章主设定」。',
            },
        ]);

        const originalPrimary = await bridge.author!.getPrimaryWorldName();
        expect(originalPrimary).toBe('雾港侦探录');

        const session = await runner.createSession({ title: '写卡主世界书绑定', mode: 'author' });
        await runner.updateSessionConfig(session.id, { autoApproveAuthor: true });

        await runner.sendPrompt(session.id, '帮我新建并绑定主世界书 雾港终章主设定');

        // System prompt in author mode explains wi_bind_primary_book and persona tools
        const sysMsg = String(transport.requests[0].messages[0].content);
        expect(sysMsg).toContain('wi_bind_primary_book');
        expect(sysMsg).toContain('persona_read');
        expect(sysMsg).toContain('persona_update');

        // Author mode inherits adjust tools AND includes author tools without duplicates
        const exposedToolNames = transport.requests[0].tools.map((t) => t.name);
        expect(exposedToolNames).toContain('chat_update_authors_note');
        expect(exposedToolNames).toContain('chat_update_character_overrides');
        expect(exposedToolNames).toContain('wi_bind_chat_book');
        expect(exposedToolNames).toContain('wi_bind_primary_book');
        expect(exposedToolNames).toContain('persona_read');
        expect(exposedToolNames).toContain('persona_update');
        expect(new Set(exposedToolNames).size).toBe(exposedToolNames.length);

        const pending = getPendingApprovals(runner, session.id);
        expect(pending).toHaveLength(1);
        expect(pending[0].toolName).toBe('wi_bind_primary_book');
        expect(pending[0].mandatoryConfirm).toBe(true);
        expect(pending[0].riskLevel).toBe('high');
        expect(await bridge.author!.getPrimaryWorldName()).toBe(originalPrimary);

        await runner.decideApproval(pending[0].id, 'approve');
        expect(await bridge.author!.getPrimaryWorldName()).toBe('雾港终章主设定');
        expect(bridge.lorebooks.has('雾港终章主设定')).toBe(true);

        const undoRec = runner
            .listUndoRecords(session.id)
            .find((r) => r.snapshot.action === 'wi_bind_primary_book');
        expect(undoRec).toBeDefined();
        expect(undoRec!.kind).toBe('worldinfo');

        expect((await runner.undo(undoRec!.id)).ok).toBe(true);
        expect(await bridge.author!.getPrimaryWorldName()).toBe(originalPrimary);
    });

    it('supports persona_read and persona_update in author mode (without stAdminEnabled) with approval and undo, and has zero duplicate tools in full+admin', async () => {
        const { wave0State, runner, transport } = createHarness([
            {
                toolCalls: [
                    { id: 'c_p_read', name: 'persona_read', arguments: '{}' },
                    {
                        id: 'c_p_update',
                        name: 'persona_update',
                        arguments: JSON.stringify({
                            name: '林深',
                            title: '雾港法医顾问',
                            description: '擅长痕迹分析与化学鉴定的冷静顾问。',
                        }),
                    },
                ],
            },
            {
                content: '已更新当前玩家人设。',
            },
            {
                content: '完全体工具清单已核验。',
            },
        ]);

        const originalPersona = structuredClone(wave0State.activePersona);

        // Author mode with stAdminEnabled === false
        const session = await runner.createSession({ title: '写卡修改玩家人设', mode: 'author' });
        await runner.sendPrompt(session.id, '读取并更新我的玩家人设为林深');

        // persona_read executed immediately, persona_update paused for approval
        const pending = getPendingApprovals(runner, session.id);
        expect(pending).toHaveLength(1);
        expect(pending[0].toolName).toBe('persona_update');
        expect(pending[0].mandatoryConfirm).toBe(false);
        expect(wave0State.activePersona.name).toBe(originalPersona.name);

        await runner.decideApproval(pending[0].id, 'approve');
        expect(wave0State.activePersona.name).toBe('林深');
        expect(wave0State.activePersona.title).toBe('雾港法医顾问');
        expect(wave0State.activePersona.description).toBe('擅长痕迹分析与化学鉴定的冷静顾问。');

        // Undo restores original persona fields
        const undoRec = runner
            .listUndoRecords(session.id)
            .find((r) => r.snapshot.action === 'persona_patch');
        expect(undoRec).toBeDefined();
        expect(undoRec!.kind).toBe('character');
        expect((await runner.undo(undoRec!.id)).ok).toBe(true);
        expect(wave0State.activePersona).toEqual(originalPersona);

        // Switch to full + stAdminEnabled and verify no duplicate tool names between tools-author and tools-admin
        await runner.updateSessionConfig(session.id, { mode: 'full', stAdminEnabled: true });
        await runner.sendPrompt(session.id, '检查工具列表');
        const fullReq = transport.requests[transport.requests.length - 1];
        const fullNames = fullReq.tools.map((t) => t.name);
        expect(new Set(fullNames).size).toBe(fullNames.length);
        expect(fullNames).toContain('persona_read');
        expect(fullNames).toContain('persona_update');
        expect(fullNames).toContain('persona_admin_list');
        expect(fullNames).toContain('persona_admin_upsert');
    });
});

// ============================================================================
// 3. Assistant Media Propagation (Streaming + Non-Streaming + thoughtSignature)
// ============================================================================

describe('Assistant Media Propagation & Multi-Turn thoughtSignature Preservation', () => {
    it('captures streamed media_part chunks on AssistantMessage.media and preserves thoughtSignature across follow-up turns', async () => {
        const bridge = createOffMainlineTestBridge();
        const trajectoryStore = new TrajectoryStore();
        const capturedRequests: LLMRequest[] = [];
        let callIndex = 0;

        const mediaPart1: CanonicalContentPart = {
            type: 'image',
            mimeType: 'image/png',
            data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
            thoughtSignature: 'sig_gemini_img_turn_1',
        };

        const transport: LLMTransport = {
            async complete(req: LLMRequest): Promise<LLMResponse> {
                capturedRequests.push(structuredClone(req));
                return {
                    content: 'non-stream fallback',
                    toolCalls: [],
                    usage: { inputTokens: 100, cachedTokens: 0, outputTokens: 10 },
                    finishReason: 'stop',
                };
            },
            async *stream(req: LLMRequest): AsyncIterable<LLMStreamChunk> {
                capturedRequests.push(structuredClone(req));
                callIndex += 1;
                if (callIndex === 1) {
                    yield { type: 'text_delta', textDelta: '这是为你生成的雾港插图：' };
                    yield { type: 'media_part', mediaPart: structuredClone(mediaPart1) };
                    yield {
                        type: 'usage',
                        usage: { inputTokens: 200, cachedTokens: 0, outputTokens: 40 },
                    };
                    yield { type: 'done', finishReason: 'stop' };
                    return;
                }
                yield { type: 'text_delta', textDelta: '已按雨夜风格重绘。' };
                yield {
                    type: 'usage',
                    usage: { inputTokens: 320, cachedTokens: 200, outputTokens: 20 },
                };
                yield { type: 'done', finishReason: 'stop' };
            },
        };

        const runner = new AssistantRunner({
            bridge,
            transport,
            trajectoryStore,
            settings: createDefaultSettings(),
            stream: true,
        });

        const session = await runner.createSession({ title: '多模态生图会话', mode: 'chat' });
        const observedStreamedMedia: MediaAttachment[][] = [];

        const turn1Reply = await runner.sendPrompt(session.id, '画一张雾港灯塔概念图', {
            onUpdate: (snap) => {
                const last = snap.messages[snap.messages.length - 1];
                if (last?.media && last.media.length > 0) {
                    observedStreamedMedia.push(structuredClone(last.media));
                }
            },
        });

        expect(turn1Reply.content).toBe('这是为你生成的雾港插图：');
        expect(observedStreamedMedia.length).toBeGreaterThanOrEqual(1);
        expect(turn1Reply.media).toHaveLength(1);
        expect(turn1Reply.media![0].type).toBe('image');
        expect(turn1Reply.media![0].mimeType).toBe('image/png');
        expect(turn1Reply.media![0].thoughtSignature).toBe('sig_gemini_img_turn_1');
        expect(turn1Reply.media![0].url).toBe(
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
        );

        // TrajectoryStore Layer 1 preserves structured CanonicalContentPart with thoughtSignature
        const threadMsgs = trajectoryStore.getMessages(toAssistantThreadId(session.id));
        const assistantTrajectoryMsg = threadMsgs.find((m) => m.role === 'assistant');
        expect(Array.isArray(assistantTrajectoryMsg?.content)).toBe(true);
        const parts = assistantTrajectoryMsg!.content as CanonicalContentPart[];
        const imgPart = parts.find((p) => p.type === 'image');
        expect(imgPart).toBeDefined();
        expect(imgPart?.thoughtSignature).toBe('sig_gemini_img_turn_1');

        // Follow-up Turn 2 sends Turn 1's image part + thoughtSignature back to the LLM
        await runner.sendPrompt(session.id, '把天空改成暴雨闪电');
        expect(capturedRequests).toHaveLength(2);
        const turn2PriorAssistant = capturedRequests[1].messages.find((m) => m.role === 'assistant');
        expect(Array.isArray(turn2PriorAssistant?.content)).toBe(true);
        const turn2ImgPart = (turn2PriorAssistant!.content as CanonicalContentPart[]).find(
            (p) => p.type === 'image',
        );
        expect(turn2ImgPart?.thoughtSignature).toBe('sig_gemini_img_turn_1');
        if (turn2ImgPart?.type === 'image') {
            expect(turn2ImgPart.data).toBe('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB');
        }
    });

    it('handles non-streaming media-only response without EMPTY_RESPONSE error and persists media on AssistantMessage', async () => {
        const bridge = createOffMainlineTestBridge();
        const trajectoryStore = new TrajectoryStore();
        const settings = createDefaultSettings();
        settings.connections.default.stream = false;

        const transport: LLMTransport = {
            async complete(): Promise<LLMResponse> {
                return {
                    content: '',
                    toolCalls: [],
                    mediaParts: [
                        {
                            type: 'image',
                            mimeType: 'image/webp',
                            data: 'UklGRh4AAABXRUJQVlA4',
                            thoughtSignature: 'sig_media_only',
                        },
                    ],
                    usage: { inputTokens: 150, cachedTokens: 0, outputTokens: 30 },
                    finishReason: 'stop',
                };
            },
            async *stream(): AsyncIterable<LLMStreamChunk> {
                yield { type: 'done', finishReason: 'stop' };
            },
        };

        const runner = new AssistantRunner({
            bridge,
            transport,
            trajectoryStore,
            settings,
            stream: false,
            autoRetry: false,
        });

        const session = await runner.createSession({ title: '纯图响应', mode: 'chat' });
        const reply = await runner.sendPrompt(session.id, '只输出一张氛围图', { stream: false });

        expect(reply.errorCode).toBeUndefined();
        expect(reply.errorMessage).toBeUndefined();
        expect(reply.media).toHaveLength(1);
        expect(reply.media![0].type).toBe('image');
        expect(reply.media![0].mimeType).toBe('image/webp');
        expect(reply.media![0].thoughtSignature).toBe('sig_media_only');

        const savedSession = runner.getSession(session.id)!;
        expect(savedSession.messages.find((m) => m.role === 'assistant')?.media).toHaveLength(1);
    });
});

// ============================================================================
// 4. Assistant Compaction — Clean Chat Messages Only + 'compact' Regex Rules
// ============================================================================

describe('Assistant Compaction — Clean Chat Messages Only & compact Stage Regex', () => {
    const asScopedRule = (rule: RegexRule & { scope?: string }): RegexRule => rule as RegexRule;

    const compactRegexRules: RegexRule[] = [
        asScopedRule({
            id: 'r_compact_ooc',
            name: '清理归档 OOC 注释',
            enabled: true,
            scope: 'workbench',
            stage: 'compact',
            pattern: '/<ooc>[\\s\\S]*?<\\/ooc>/g',
            replace: '',
            applyToUser: false,
            applyToAssistant: true,
        }),
        asScopedRule({
            id: 'r_multi_stage_noise',
            name: '多阶段噪声清理',
            enabled: true,
            scope: 'workbench',
            stage: 'ingest',
            stages: ['ingest', 'compact'],
            pattern: '/\\[TEMP_DEBUG\\]/g',
            replace: '',
            applyToUser: true,
            applyToAssistant: true,
        }),
        asScopedRule({
            id: 'r_display_only',
            name: '仅展示阶段规则',
            enabled: true,
            scope: 'workbench',
            stage: 'display',
            pattern: '保留剧情核心',
            replace: '错误替换不应出现在归档',
            applyToUser: true,
            applyToAssistant: true,
        }),
        asScopedRule({
            id: 'r_main_scope_ignored',
            name: '主线作用域规则不应影响工作台',
            enabled: true,
            scope: 'main',
            stage: 'compact',
            pattern: '保留剧情核心',
            replace: '错误主线替换',
            applyToUser: true,
            applyToAssistant: true,
        }),
        {
            id: 'r_default_scope_ignored',
            name: '未标作用域默认主线规则不应影响工作台',
            enabled: true,
            stage: 'compact',
            pattern: '保留剧情核心',
            replace: '错误默认作用域替换',
            applyToUser: true,
            applyToAssistant: true,
        },
    ];

    it('excludes tool calls & tool results from archive chunks, LLM summarizer transcript, and deterministic summary while applying compact-stage regex', async () => {
        const bridge = createOffMainlineTestBridge();
        const trajectoryStore = new TrajectoryStore();
        const store = new AssistantSessionStore({
            bridge,
            trajectoryStore,
            persistenceMode: 'memory',
            watermark: { high: 500, low: 200 },
        });

        const session = store.createSession({ title: '干净归档测试', mode: 'chat' });
        store.ensureFrozenPrefix(session.id, 'SYSTEM_PROMPT', []);

        // Seed 3 turns: Turn 0 & Turn 1 have heavy tool calls/results + OOC/noise markers; Turn 2 is recent
        store.appendTrajectoryTurn(session.id, [
            { role: 'user', content: '[TEMP_DEBUG] 帮我分析<ooc>用户侧不应被仅assistant规则删掉</ooc>雾港案件' },
            {
                role: 'assistant',
                content: '先调用工具排查一下。',
                toolCalls: [
                    {
                        id: 'tc_noise_1',
                        name: 'read_file',
                        arguments: JSON.stringify({ path: '/state/variables.json' }),
                    },
                ],
            },
            {
                role: 'tool',
                toolCallId: 'tc_noise_1',
                toolName: 'read_file',
                content: '1| TOOL_RAW_SECRET_PAYLOAD_DO_NOT_ARCHIVE\n2| {"heat": 8}',
            },
            {
                role: 'assistant',
                content: '保留剧情核心：码头巡逻换防时间已锁定。<ooc>内部思考杂讯必须清理</ooc>[TEMP_DEBUG]',
            },
        ]);

        store.appendTrajectoryTurn(session.id, [
            { role: 'user', content: '再看看世界书里关于灯塔的条目' },
            {
                role: 'assistant',
                content: '',
                toolCalls: [
                    {
                        id: 'tc_noise_2',
                        name: 'wi_read_enabled',
                        arguments: JSON.stringify({ bookName: '雾港侦探录' }),
                    },
                ],
            },
            {
                role: 'tool',
                toolCallId: 'tc_noise_2',
                toolName: 'wi_read_enabled',
                content: 'RAW_WI_TOOL_OUTPUT_MUST_BE_EXCLUDED',
            },
            {
                role: 'assistant',
                content: '灯塔在午夜熄灯三分钟。<ooc>另一段需要剔除的调试标记</ooc>',
            },
        ]);

        store.appendTrajectoryTurn(session.id, [
            { role: 'user', content: '最近一轮问题' },
            { role: 'assistant', content: '最近一轮回复' },
        ]);

        const archivedContents: string[] = [];
        const summarizerTranscripts: string[] = [];

        const report = await store.compactSession(session.id, {
            mode: 'full',
            keepRecentTurns: 1,
            useLLMSummary: true,
            regexRules: compactRegexRules,
            archiveWriter: async (_path, content) => {
                archivedContents.push(content);
            },
            summarizeWithLLM: async ({ transcript }) => {
                summarizerTranscripts.push(transcript);
                return '## 压缩摘要\n- 码头巡逻换防时间已锁定\n- 灯塔午夜熄灯三分钟';
            },
        });

        expect(report.compacted).toBe(true);
        expect(report.archivedTurns).toBe(2);
        expect(archivedContents).toHaveLength(1);
        expect(summarizerTranscripts).toHaveLength(1);

        const archiveDoc = archivedContents[0];
        const llmTranscript = summarizerTranscripts[0];

        for (const text of [archiveDoc, llmTranscript]) {
            // Tool calls & tool results are completely excluded
            expect(text).not.toContain('read_file');
            expect(text).not.toContain('wi_read_enabled');
            expect(text).not.toContain('TOOL_RAW_SECRET_PAYLOAD_DO_NOT_ARCHIVE');
            expect(text).not.toContain('RAW_WI_TOOL_OUTPUT_MUST_BE_EXCLUDED');
            expect(text).not.toContain('先调用工具排查一下');

            // Compact-stage regex rules applied properly
            expect(text).not.toContain('内部思考杂讯必须清理');
            expect(text).not.toContain('另一段需要剔除的调试标记');
            expect(text).not.toContain('[TEMP_DEBUG]');
            // applyToUser: false preserved the user-side <ooc> tag
            expect(text).toContain('<ooc>用户侧不应被仅assistant规则删掉</ooc>');
            // display-only rule did NOT run
            expect(text).toContain('保留剧情核心');
            expect(text).not.toContain('错误替换不应出现在归档');
        }

        // Deterministic summary helper also excludes tool noise and applies compact regex
        const deterministic = buildDeterministicSummary(
            [
                {
                    index: 0,
                    messages: [
                        { role: 'user', content: '[TEMP_DEBUG] 检查线索' },
                        {
                            role: 'assistant',
                            content: '调用中',
                            toolCalls: [{ id: 't1', name: 'read_file', arguments: '{}' }],
                        },
                        {
                            role: 'tool',
                            toolCallId: 't1',
                            toolName: 'read_file',
                            content: 'SECRET_TOOL_RESULT',
                        },
                        { role: 'assistant', content: '保留剧情核心<ooc>删掉这段</ooc>' },
                    ],
                },
            ],
            {
                archivedChunkPath: '/history/assistant/chunk-001.md',
                regexRules: compactRegexRules,
            },
        );
        expect(deterministic).not.toContain('SECRET_TOOL_RESULT');
        expect(deterministic).not.toContain('read_file');
        expect(deterministic).not.toContain('删掉这段');
        expect(deterministic).not.toContain('[TEMP_DEBUG]');
        expect(deterministic).toContain('保留剧情核心');
    });

    it('wires active preset compact-stage regex rules automatically in AssistantRunner.compactSession', async () => {
        const { runner, transport } = createHarness(
            [
                { content: '保留剧情核心：线索一已整理。<ooc>运行时OOC应被压缩过滤</ooc>' },
                { content: '保留剧情核心：线索二已整理。' },
                { content: '保留剧情核心：线索三已整理。' },
                { content: '保留剧情核心：最近一轮回复。' },
                // LLM summarizer turn triggered by compactSession
                { content: '摘要：已整理前两轮线索。' },
            ],
            { regexRules: compactRegexRules },
        );

        const session = await runner.createSession({ title: 'Runner压缩正则测试', mode: 'chat' });
        await runner.sendPrompt(session.id, '[TEMP_DEBUG] 第一轮提问');
        await runner.sendPrompt(session.id, '第二轮提问');
        await runner.sendPrompt(session.id, '第三轮提问');
        await runner.sendPrompt(session.id, '第四轮提问');

        const report = await runner.compactSession(session.id, {
            mode: 'full',
            useLLMSummary: true,
        });
        expect(report.compacted).toBe(true);
        expect(report.archivedTurns).toBe(3);

        // Inspect the summarizer LLM request sent by AssistantRunner
        const summarizerReq = transport.requests[transport.requests.length - 1];
        const summarizerUserMsg = String(
            summarizerReq.messages.find((m) => m.role === 'user')?.content ?? '',
        );
        expect(summarizerUserMsg).not.toContain('运行时OOC应被压缩过滤');
        expect(summarizerUserMsg).not.toContain('[TEMP_DEBUG]');
        expect(summarizerUserMsg).toContain('保留剧情核心');
    });
});

// ============================================================================
// 5. Assistant VFS `editable` Alignment Across All 5 Read Tools
// ============================================================================

describe('Assistant VFS Tools — Consistent `editable` Visibility & 1:1 Line Alignment', () => {
    it('propagates editable = (mode !== chat) across list_dir, glob_files, grep_search, search_files, and read_file', async () => {
        const bridge = createOffMainlineTestBridge();
        attachWave0BridgeCapabilities(bridge, {
            authorsNote: {
                prompt: '作者注释第一行\nUNIQUE_NOTE_MARKER',
                interval: 1,
                depth: 4,
                position: 1,
                role: 0,
            },
        });
        bridge.lorebooks.set('align-book', [
            {
                world: 'align-book',
                uid: 10,
                comment: '普通世界书设定',
                content: '普通第一行\nQUARTZ_BEACON_99\n第三行',
                keys: ['设定'],
                keysecondary: [],
                constant: false,
                selective: false,
                disable: false,
                position: 0,
                depth: 4,
                order: 100,
                role: 0,
            },
            {
                world: 'align-book',
                uid: 11,
                comment: '内部触发器脚本',
                content: '@@trigger_before\nZEPPELIN_SYNTH_44',
                keys: ['触发器'],
                keysecondary: [],
                constant: true,
                selective: false,
                disable: false,
                position: 0,
                depth: 0,
                order: 1,
                role: 0,
            },
        ]);

        const store = new ChatDataStore(bridge);
        const vfs = new VirtualFileSystem({ bridge, store });
        const tools = new Map(createChatReadOnlyTools().map((t) => [t.name, t]));
        const makeCtx = (mode: 'chat' | 'author') => ({
            sessionId: `ast_vfs_${mode}`,
            toolCallId: `tc_${mode}`,
            mode,
            stAdminEnabled: false,
            bridge,
            store,
            vfs,
            undoStore: new UndoStore(),
            trajectoryStore: new TrajectoryStore(),
            traceLogger: new TraceLogger(),
            settings: createDefaultSettings(),
            target: { messageId: 1, swipeId: 0 },
            signal: new AbortController().signal,
        });

        const extractLineNumber = (formattedReadOutput: string, marker: string): number => {
            const match = formattedReadOutput
                .split('\n')
                .find((line) => line.includes(marker));
            expect(match, `expected read_file output to contain ${marker}`).toBeDefined();
            const numMatch = /^(\d+)\|\s/.exec(match!);
            expect(numMatch).not.toBeNull();
            return Number(numMatch![1]);
        };

        // --- chat mode (editable = false): hides Category 4 trigger & omits YAML frontmatter ---
        const chatCtx = makeCtx('chat');
        const chatList = JSON.parse(
            (await executeAssistantTool(tools.get('list_dir')!, { path: '/lorebooks/align-book' }, chatCtx)).output,
        ) as { entries: Array<{ path: string }> };
        expect(chatList.entries).toHaveLength(1);
        expect(chatList.entries[0].path).toContain('-10.md');

        const chatGlob = JSON.parse(
            (await executeAssistantTool(tools.get('glob_files')!, { pattern: '/lorebooks/align-book/**' }, chatCtx)).output,
        ) as { results: string[] };
        expect(chatGlob.results).toHaveLength(1);
        expect(chatGlob.results[0]).toContain('-10.md');

        const normalLorePath = chatList.entries[0].path;
        const chatRead = (
            await executeAssistantTool(tools.get('read_file')!, { path: normalLorePath }, chatCtx)
        ).output;
        expect(chatRead).not.toContain('1| ---');
        const chatLoreReadLine = extractLineNumber(chatRead, 'QUARTZ_BEACON_99');
        expect(chatLoreReadLine).toBe(2);

        const chatGrep = JSON.parse(
            (
                await executeAssistantTool(
                    tools.get('grep_search')!,
                    { query: 'QUARTZ_BEACON_99', path_prefix: '/lorebooks/align-book' },
                    chatCtx,
                )
            ).output,
        ) as { results: Array<{ path: string; line: number }> };
        expect(chatGrep.results).toHaveLength(1);
        expect(chatGrep.results[0].line).toBe(chatLoreReadLine);

        const chatSearch = JSON.parse(
            (
                await executeAssistantTool(
                    tools.get('search_files')!,
                    { query: 'QUARTZ_BEACON_99', path_prefix: '/lorebooks/align-book' },
                    chatCtx,
                )
            ).output,
        ) as { results: Array<{ path: string; line?: number }> };
        expect(chatSearch.results).toHaveLength(1);
        expect(chatSearch.results[0].line).toBe(chatLoreReadLine);

        // Trigger entry is also excluded from grep_search & search_files in chat mode
        const chatGrepTrigger = JSON.parse(
            (
                await executeAssistantTool(
                    tools.get('grep_search')!,
                    { query: 'ZEPPELIN_SYNTH_44', path_prefix: '/lorebooks/align-book' },
                    chatCtx,
                )
            ).output,
        ) as { results: Array<{ path: string }> };
        expect(chatGrepTrigger.results).toHaveLength(0);

        const chatSearchTrigger = JSON.parse(
            (
                await executeAssistantTool(
                    tools.get('search_files')!,
                    { query: 'ZEPPELIN_SYNTH_44', path_prefix: '/lorebooks/align-book' },
                    chatCtx,
                )
            ).output,
        ) as { results: Array<{ path: string }> };
        expect(chatSearchTrigger.results).toHaveLength(0);

        // /chat/authors_note.md line numbers align 1:1 in chat mode (no frontmatter)
        const chatNoteRead = (
            await executeAssistantTool(tools.get('read_file')!, { path: '/chat/authors_note.md' }, chatCtx)
        ).output;
        const chatNoteLine = extractLineNumber(chatNoteRead, 'UNIQUE_NOTE_MARKER');
        expect(chatNoteLine).toBe(2);
        const chatNoteGrep = JSON.parse(
            (
                await executeAssistantTool(
                    tools.get('grep_search')!,
                    { query: 'UNIQUE_NOTE_MARKER', path_prefix: '/chat' },
                    chatCtx,
                )
            ).output,
        ) as { results: Array<{ path: string; line: number }> };
        expect(chatNoteGrep.results).toHaveLength(1);
        expect(chatNoteGrep.results[0].line).toBe(chatNoteLine);

        // --- author mode (editable = true): exposes Category 4 trigger & includes YAML frontmatter 1:1 ---
        const authorCtx = makeCtx('author');
        const authorList = JSON.parse(
            (await executeAssistantTool(tools.get('list_dir')!, { path: '/lorebooks/align-book' }, authorCtx)).output,
        ) as { entries: Array<{ path: string }> };
        expect(authorList.entries).toHaveLength(2);
        expect(authorList.entries.some((e) => e.path.includes('-11.md'))).toBe(true);

        const authorGlob = JSON.parse(
            (await executeAssistantTool(tools.get('glob_files')!, { pattern: '/lorebooks/align-book/**' }, authorCtx)).output,
        ) as { results: string[] };
        expect(authorGlob.results).toHaveLength(2);
        expect(authorGlob.results.some((p) => p.includes('-11.md'))).toBe(true);

        const authorRead = (
            await executeAssistantTool(tools.get('read_file')!, { path: normalLorePath }, authorCtx)
        ).output;
        expect(authorRead).toContain('1| ---');
        const authorLoreReadLine = extractLineNumber(authorRead, 'QUARTZ_BEACON_99');
        expect(authorLoreReadLine).toBeGreaterThan(chatLoreReadLine);

        const authorGrep = JSON.parse(
            (
                await executeAssistantTool(
                    tools.get('grep_search')!,
                    { query: 'QUARTZ_BEACON_99', path_prefix: '/lorebooks/align-book' },
                    authorCtx,
                )
            ).output,
        ) as { results: Array<{ path: string; line: number }> };
        expect(authorGrep.results).toHaveLength(1);
        expect(authorGrep.results[0].line).toBe(authorLoreReadLine);

        const authorSearch = JSON.parse(
            (
                await executeAssistantTool(
                    tools.get('search_files')!,
                    { query: 'QUARTZ_BEACON_99', path_prefix: '/lorebooks/align-book' },
                    authorCtx,
                )
            ).output,
        ) as { results: Array<{ path: string; line?: number }> };
        expect(authorSearch.results).toHaveLength(1);
        expect(authorSearch.results[0].path).toBe(normalLorePath);
        expect(authorSearch.results[0].line).toBe(authorLoreReadLine);

        // Trigger entry is searchable in author mode
        const authorGrepTrigger = JSON.parse(
            (
                await executeAssistantTool(
                    tools.get('grep_search')!,
                    { query: 'ZEPPELIN_SYNTH_44', path_prefix: '/lorebooks/align-book' },
                    authorCtx,
                )
            ).output,
        ) as { results: Array<{ path: string; line: number }> };
        expect(authorGrepTrigger.results).toHaveLength(1);
        expect(authorGrepTrigger.results[0].path).toContain('-11.md');

        const authorSearchTrigger = JSON.parse(
            (
                await executeAssistantTool(
                    tools.get('search_files')!,
                    { query: 'ZEPPELIN_SYNTH_44', path_prefix: '/lorebooks/align-book' },
                    authorCtx,
                )
            ).output,
        ) as { results: Array<{ path: string; line?: number }> };
        expect(authorSearchTrigger.results).toHaveLength(1);
        expect(authorSearchTrigger.results[0].path).toContain('-11.md');
        expect(authorSearchTrigger.results[0].line).toBe(authorGrepTrigger.results[0].line);

        // /chat/authors_note.md line numbers align 1:1 in author mode (with frontmatter)
        const authorNoteRead = (
            await executeAssistantTool(tools.get('read_file')!, { path: '/chat/authors_note.md' }, authorCtx)
        ).output;
        expect(authorNoteRead).toContain('1| ---');
        const authorNoteLine = extractLineNumber(authorNoteRead, 'UNIQUE_NOTE_MARKER');
        expect(authorNoteLine).toBeGreaterThan(chatNoteLine);
        const authorNoteGrep = JSON.parse(
            (
                await executeAssistantTool(
                    tools.get('grep_search')!,
                    { query: 'UNIQUE_NOTE_MARKER', path_prefix: '/chat' },
                    authorCtx,
                )
            ).output,
        ) as { results: Array<{ path: string; line: number }> };
        expect(authorNoteGrep.results).toHaveLength(1);
        expect(authorNoteGrep.results[0].line).toBe(authorNoteLine);
    });
});
