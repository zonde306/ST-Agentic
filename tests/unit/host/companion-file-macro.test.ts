import { beforeEach, describe, expect, it, vi } from 'vitest';

const stMocks = vi.hoisted(() => {
    const eventListeners = new Map<string, Set<(...args: unknown[]) => unknown>>();
    const registeredMacros = new Map<string, (ctx: { unnamedArgs?: string[] }) => string>();
    const state = {
        chat: [] as Array<Record<string, unknown>>,
        chat_metadata: {} as Record<string, unknown>,
        extension_settings: {} as Record<string, unknown>,
        selected_group: null as string | null,
        is_send_press: false,
    };

    const eventSource = {
        on: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
            let set = eventListeners.get(event);
            if (!set) {
                set = new Set();
                eventListeners.set(event, set);
            }
            set.add(listener);
        }),
        makeFirst: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
            let set = eventListeners.get(event);
            if (!set) {
                set = new Set();
                eventListeners.set(event, set);
            }
            set.add(listener);
        }),
        removeListener: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
            eventListeners.get(event)?.delete(listener);
        }),
    };

    const event_types = {
        GENERATION_STARTED: 'generation_started',
        GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
        WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
        MESSAGE_RECEIVED: 'message_received',
        IMPERSONATE_READY: 'impersonate_ready',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        GENERATION_STOPPED: 'generation_stopped',
        GENERATION_ENDED: 'generation_ended',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_DELETED: 'message_deleted',
        MESSAGE_SWIPE_DELETED: 'message_swipe_deleted',
        CHAT_CHANGED: 'chat_id_changed',
    };

    return { eventListeners, registeredMacros, state, eventSource, event_types };
});

vi.mock('@st/script.js', () => ({
    chat: stMocks.state.chat,
    chat_metadata: stMocks.state.chat_metadata,
    extension_prompt_roles: { SYSTEM: 0 },
    extension_prompt_types: { IN_CHAT: 1 },
    get is_send_press() {
        return stMocks.state.is_send_press;
    },
    setExtensionPrompt: vi.fn(),
    addCopyToCodeBlocks: vi.fn(),
    addOneMessage: vi.fn(),
    appendMediaToMessage: vi.fn(),
    characters: [],
    deleteMessage: vi.fn(),
    getCharacterCardFields: vi.fn(() => ({})),
    getCurrentChatId: vi.fn(() => 'chat-1'),
    isChatSaving: false,
    messageFormatting: vi.fn((t: string) => t),
    name1: 'User',
    name2: 'Alice',
    refreshSwipeButtons: vi.fn(),
    saveChatConditional: vi.fn(async () => undefined),
    saveChatDebounced: vi.fn(),
    saveSettingsDebounced: vi.fn(),
    substituteParams: vi.fn((t: string) => t),
    syncMesToSwipe: vi.fn(),
    this_chid: 0,
    updateMessageBlock: vi.fn(),
    updateViewMessageIds: vi.fn(),
}));

vi.mock('@st/scripts/events.js', () => ({
    eventSource: stMocks.eventSource,
    event_types: stMocks.event_types,
}));

vi.mock('@st/scripts/extensions.js', () => ({
    extension_settings: stMocks.state.extension_settings,
    saveMetadataDebounced: vi.fn(),
}));

vi.mock('@st/scripts/group-chats.js', () => ({
    get selected_group() {
        return stMocks.state.selected_group;
    },
}));

vi.mock('@st/scripts/macros/macro-system.js', () => ({
    MacroCategory: { UTILITY: 'utility' },
    MacroValueType: { STRING: 'string' },
    macros: {
        register: vi.fn(
            (name: string, def: { handler?: (ctx: { unnamedArgs?: string[] }) => string }) => {
                if (typeof def?.handler === 'function') {
                    stMocks.registeredMacros.set(name, def.handler);
                }
            },
        ),
        registry: {
            unregister: vi.fn((name: string) => {
                stMocks.registeredMacros.delete(name);
            }),
        },
    },
}));

vi.mock('@st/scripts/world-info.js', () => ({
    METADATA_KEY: 'world_info',
    loadWorldInfo: vi.fn(async () => null),
    selected_world_info: [],
    world_info: { globalSelect: [], charLore: [] },
    worldInfoCache: new Map(),
}));

vi.mock('@st/scripts/constants.js', () => ({
    MEDIA_SOURCE: { GENERATED: 'generated' },
    MEDIA_TYPE: { IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio' },
}));

vi.mock('@st/scripts/personas.js', () => ({
    user_avatar: 'user.png',
}));

vi.mock('@st/scripts/power-user.js', () => ({
    power_user: {},
}));

vi.mock('@st/scripts/reasoning.js', () => ({
    updateReasoningUI: vi.fn(),
}));

vi.mock('@st/scripts/utils.js', () => ({
    getCharaFilename: vi.fn(() => 'alice'),
}));

vi.mock('@/host/st-admin-bridge', () => ({
    STAdminBridge: class {},
}));

vi.mock('@/host/st-author-bridge', () => ({
    STAuthorBridge: class {},
}));

import { createDefaultSettings } from '@/core/config';
import { ChatDataStore, DATA_NAMESPACES, worldInfoKey } from '@/core/store';
import type { PipelineOrchestrator } from '@/core/triggers';
import type { RawLoreEntry, Settings } from '@/core/types';
import { setupCompanionHooks } from '@/host/companion-hooks';
import type { STHostBridge } from '@/host/st-bridge';
import { MemoryHostBridge } from '../../mocks/memory-host-bridge';

describe('companion-hooks buildSyncVfsReader @@file mount resolution (#16)', () => {
    beforeEach(() => {
        stMocks.eventListeners.clear();
        stMocks.registeredMacros.clear();
        stMocks.state.chat.length = 0;
        stMocks.state.chat.push(
            { name: 'User', is_user: true, mes: 'hello', swipe_id: 0 },
            { name: 'Alice', is_user: false, mes: 'reply', swipe_id: 0 },
        );
        vi.clearAllMocks();
    });

    it('resolves @@file entries synchronously with causal overlay precedence, write-only hiding, and workspace fallback', async () => {
        const memBridge = new MemoryHostBridge({
            chat: [
                { id: 0, name: 'User', isUser: true, mes: 'hello', swipeId: 0 },
                { id: 1, name: 'Alice', isUser: false, mes: 'reply', swipeId: 0 },
            ],
        });
        const store = new ChatDataStore(memBridge);

        const lorebooks = new Map<string, RawLoreEntry[]>([
            [
                'WorldA',
                [
                    {
                        uid: 101,
                        world: 'WorldA',
                        comment: 'Alchemy Notes',
                        keys: ['alchemy'],
                        keysecondary: [],
                        content: '@@file /custom/alchemy.md perm=rw write=overlay\nBase alchemy formula',
                        constant: false,
                        selective: false,
                        disable: false,
                        position: 0,
                        depth: 4,
                        order: 100,
                        role: 0,
                    },
                    {
                        uid: 102,
                        world: 'WorldA',
                        comment: 'Write-only Drop',
                        keys: [],
                        keysecondary: [],
                        content: '@@file /custom/secret-drop.md perm=w\nHidden write-only secret',
                        constant: false,
                        selective: false,
                        disable: false,
                        position: 0,
                        depth: 4,
                        order: 100,
                        role: 0,
                    },
                ],
            ],
        ]);

        // Seed a workspace file at a non-@@file path AND a shadowed file at the write-only @@file path
        store.set(DATA_NAMESPACES.FILES, 'notes/journal.md', 'test', 'Workspace journal body', {
            target: { messageId: 1, swipeId: 0 },
        });
        store.set(
            DATA_NAMESPACES.FILES,
            'custom/secret-drop.md',
            'test',
            'Should never leak through perm=w @@file mount',
            { target: { messageId: 1, swipeId: 0 } },
        );

        let capturedResolver: ((path: string) => string) | undefined;
        const bridge = {
            setFileMacroResolver: vi.fn((fn: (path: string) => string) => {
                capturedResolver = fn;
            }),
            readChatMessage: vi.fn(() => 'reply'),
            writeChatMessage: vi.fn(async () => undefined),
            refreshMessageView: vi.fn(async () => undefined),
            getCachedLorebooks: vi.fn(() => lorebooks),
            getChat: vi.fn(() => []),
            readChatVariables: vi.fn(() => ({})),
            readGlobalVariables: vi.fn(() => ({})),
            readAuthorsNote: vi.fn(() => ({ prompt: '' })),
            readChatCharacterOverrides: vi.fn(() => ({})),
            getCharacterFields: vi.fn(() => ({})),
            getPersonaDescription: vi.fn(() => ''),
            listEnabledLorebooks: vi.fn(async () => lorebooks),
            substituteMacros: vi.fn((t: string) => t),
        } as unknown as STHostBridge;

        const orchestrator = {
            store,
            vfs: {
                peekPreCreateBuffer: vi.fn(() => undefined),
                flushPreCreateBuffer: vi.fn(() => undefined),
                markSideCluesConsumed: vi.fn(async () => undefined),
                clearPreCreateBuffersFrom: vi.fn(),
                listSideClues: vi.fn(async () => []),
            },
            barrierCoordinator: {
                awaitTurnBarriers: vi.fn(async () => undefined),
                abortFromMessage: vi.fn(),
                abortTarget: vi.fn(),
            },
            trajectoryStore: {
                listInterruptedCheckpoints: vi.fn(() => new Map()),
                pruneFromMessage: vi.fn(() => 0),
                pruneSwipe: vi.fn(() => 0),
                saveToHost: vi.fn(),
            },
            rerunAfterTurn: vi.fn(async () => []),
        } as unknown as PipelineOrchestrator;

        const settings: Settings = { ...createDefaultSettings(), runMode: 'companion' };
        const handle = setupCompanionHooks({
            bridge,
            orchestrator,
            getSettings: () => settings,
        });

        try {
            // 1. Reads base @@file body (leading @@file header stripped) via direct call, bridge resolver, and ST macro
            expect(handle.resolveVfsFileSync('/custom/alchemy.md', { messageId: 1, swipeId: 0 })).toBe(
                'Base alchemy formula',
            );
            expect(capturedResolver?.('/custom/alchemy.md')).toBe('Base alchemy formula');
            expect(
                stMocks.registeredMacros.get('file')?.({ unnamedArgs: ['/custom/alchemy.md'] }),
            ).toBe('Base alchemy formula');

            // 2. Causal branch overlay in WORLDINFO namespace takes precedence over base body
            const wiKey = worldInfoKey('WorldA', 101);
            store.set(DATA_NAMESPACES.WORLDINFO, wiKey, 'test', 'Committed overlay v1', {
                target: { messageId: 1, swipeId: 0 },
            });
            expect(handle.resolveVfsFileSync('/custom/alchemy.md', { messageId: 1, swipeId: 0 })).toBe(
                'Committed overlay v1',
            );
            // Alternate swipe branch still sees base body (causal branch isolation)
            expect(handle.resolveVfsFileSync('/custom/alchemy.md', { messageId: 1, swipeId: 1 })).toBe(
                'Base alchemy formula',
            );

            // Staged pending write takes precedence over committed overlay on the same target
            store.set(DATA_NAMESPACES.WORLDINFO, wiKey, 'test', 'Pending overlay v2', {
                target: { messageId: 1, swipeId: 0 },
                staged: true,
            });
            expect(handle.resolveVfsFileSync('/custom/alchemy.md', { messageId: 1, swipeId: 0 })).toBe(
                'Pending overlay v2',
            );

            // 3. Write-only (perm=w) @@file mount resolves to '' and does NOT fall through to workspace fallback
            expect(
                handle.resolveVfsFileSync('/custom/secret-drop.md', { messageId: 1, swipeId: 0 }),
            ).toBe('');

            // 4. Non-@@file path falls through cleanly to workspace /chat/ fallback
            expect(handle.resolveVfsFileSync('/notes/journal.md', { messageId: 1, swipeId: 0 })).toBe(
                'Workspace journal body',
            );
        } finally {
            handle.dispose();
        }
    });
});
