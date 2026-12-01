import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hostMocks = vi.hoisted(() => {
    const state = {
        extension_settings: {} as Record<string, unknown>,
        chat_metadata: {} as Record<string, unknown>,
        chat: [] as Array<Record<string, unknown>>,
        characters: [] as Array<Record<string, unknown>>,
        this_chid: 0 as number | undefined,
        name1: 'User',
        name2: 'Assistant',
        user_avatar: 'user.png',
        selected_group: null as string | null,
        isChatSaving: false,
        saveSettingsExport: undefined as (() => Promise<void> | void) | undefined,
    };

    const fns = {
        saveSettings: vi.fn(async () => undefined),
        saveSettingsDebounced: vi.fn(),
        saveChatDebounced: vi.fn(),
        saveChatConditional: vi.fn(async () => undefined),
        saveMetadataDebounced: vi.fn(),
        substituteParams: vi.fn((text: string) => text),
        getCurrentChatId: vi.fn(() => 'chat-1'),
        getCharaFilename: vi.fn(() => 'assistant'),
        getCharacterCardFields: vi.fn(() => ({})),
    };

    const eventSource = {
        on: vi.fn(),
        removeListener: vi.fn(),
        emit: vi.fn(async () => undefined),
    };

    return { state, fns, eventSource };
});

vi.mock('@st/script.js', () => ({
    get characters() {
        return hostMocks.state.characters;
    },
    get chat() {
        return hostMocks.state.chat;
    },
    get chat_metadata() {
        return hostMocks.state.chat_metadata;
    },
    get this_chid() {
        return hostMocks.state.this_chid;
    },
    get name1() {
        return hostMocks.state.name1;
    },
    get name2() {
        return hostMocks.state.name2;
    },
    get isChatSaving() {
        return hostMocks.state.isChatSaving;
    },
    get saveSettings() {
        return hostMocks.state.saveSettingsExport;
    },
    saveSettingsDebounced: hostMocks.fns.saveSettingsDebounced,
    saveChatDebounced: hostMocks.fns.saveChatDebounced,
    saveChatConditional: hostMocks.fns.saveChatConditional,
    substituteParams: hostMocks.fns.substituteParams,
    getCurrentChatId: hostMocks.fns.getCurrentChatId,
    getCharacterCardFields: hostMocks.fns.getCharacterCardFields,
    addCopyToCodeBlocks: vi.fn(),
    addOneMessage: vi.fn(),
    appendMediaToMessage: vi.fn(),
    deleteMessage: vi.fn(),
    messageFormatting: vi.fn((t: string) => t),
    refreshSwipeButtons: vi.fn(),
    syncMesToSwipe: vi.fn(),
    updateMessageBlock: vi.fn(),
    updateViewMessageIds: vi.fn(),
    getRequestHeaders: vi.fn(() => ({})),
    getCharacters: vi.fn(async () => undefined),
    selectCharacterById: vi.fn(async () => undefined),
    deleteCharacter: vi.fn(async () => undefined),
    saveCharacterDebounced: vi.fn(),
    setExtensionPrompt: vi.fn(),
}));

vi.mock('@st/scripts/constants.js', () => ({
    MEDIA_SOURCE: { GENERATED: 'generated' },
    MEDIA_TYPE: { IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio' },
}));

vi.mock('@st/scripts/events.js', () => ({
    eventSource: hostMocks.eventSource,
    event_types: {
        MESSAGE_UPDATED: 'message_updated',
        MESSAGE_SENT: 'message_sent',
        MESSAGE_RECEIVED: 'message_received',
        MESSAGE_DELETED: 'message_deleted',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        USER_MESSAGE_RENDERED: 'user_message_rendered',
    },
}));

vi.mock('@st/scripts/extensions.js', () => ({
    get extension_settings() {
        return hostMocks.state.extension_settings;
    },
    saveMetadataDebounced: hostMocks.fns.saveMetadataDebounced,
}));

vi.mock('@st/scripts/group-chats.js', () => ({
    get selected_group() {
        return hostMocks.state.selected_group;
    },
}));

vi.mock('@st/scripts/personas.js', () => ({
    get user_avatar() {
        return hostMocks.state.user_avatar;
    },
    setUserAvatar: vi.fn(),
    setPersonaDescription: vi.fn(),
}));

vi.mock('@st/scripts/power-user.js', () => ({
    power_user: {},
}));

vi.mock('@st/scripts/reasoning.js', () => ({
    updateReasoningUI: vi.fn(),
}));

vi.mock('@st/scripts/utils.js', () => ({
    getCharaFilename: hostMocks.fns.getCharaFilename,
}));

vi.mock('@st/scripts/util/AccountStorage.js', () => ({
    accountStorage: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
    },
}));

vi.mock('@st/scripts/world-info.js', () => ({
    METADATA_KEY: 'world_info',
    world_names: [],
    selected_world_info: [],
    world_info: {},
    loadWorldInfo: vi.fn(async () => null),
    saveWorldInfo: vi.fn(async () => undefined),
    createNewWorldInfo: vi.fn(async () => true),
    createWorldInfoEntry: vi.fn(),
    deleteWorldInfoEntry: vi.fn(async () => false),
    reloadEditor: vi.fn(),
    updateWorldInfoList: vi.fn(async () => undefined),
    onWorldInfoChange: vi.fn(),
    setWorldInfoButtonClass: vi.fn(),
    getWorldInfoSettings: vi.fn(() => ({})),
}));

vi.mock('@st/scripts/preset-manager.js', () => ({
    getPresetManager: vi.fn(() => null),
}));

vi.mock('@st/scripts/extensions/regex/engine.js', () => ({
    SCRIPT_TYPES: { GLOBAL: 0, SCOPED: 1, PRESET: 2 },
    getScriptsByType: vi.fn(() => []),
    saveScriptsByType: vi.fn(async () => undefined),
}));

vi.mock('@st/scripts/slash-commands.js', () => ({
    executeSlashCommands: vi.fn(async () => ({ pipe: '' })),
    executeSlashCommandsWithOptions: vi.fn(async () => ({ pipe: '' })),
}));

vi.mock('@st/scripts/slash-commands/SlashCommandAbortController.js', () => ({
    SlashCommandAbortController: class {
        abort = vi.fn();
    },
}));

import { AssistantSessionStore } from '@/core/assistant';
import { TrajectoryStore } from '@/core/context';
import { STHostBridge } from '@/host/st-bridge';

describe('STHostBridge extension_settings flush & pending-save tracking', () => {
    const globalHolder = globalThis as {
        SillyTavern?: { getContext?: () => { saveSettings?: () => Promise<void> | void } };
    };
    let originalSillyTavern: typeof globalHolder.SillyTavern;

    beforeEach(() => {
        originalSillyTavern = globalHolder.SillyTavern;
        delete globalHolder.SillyTavern;
        hostMocks.state.extension_settings = {};
        hostMocks.state.chat_metadata = {};
        hostMocks.state.saveSettingsExport = hostMocks.fns.saveSettings;
        vi.clearAllMocks();
        hostMocks.fns.saveSettings.mockImplementation(async () => undefined);
    });

    afterEach(() => {
        if (originalSillyTavern === undefined) {
            delete globalHolder.SillyTavern;
        } else {
            globalHolder.SillyTavern = originalSillyTavern;
        }
    });

    it('tracks hasPendingExtensionSave() on saveExtensionData / writeGlobalVariables, invokes immediate saveSettings, and coalesces concurrent flushes', async () => {
        const bridge = new STHostBridge();
        expect(bridge.hasPendingExtensionSave()).toBe(false);

        // saveExtensionData marks dirty & calls saveSettingsDebounced
        await bridge.saveExtensionData('agentic_assistant_sessions', [{ id: 's1' }]);
        expect(bridge.hasPendingExtensionSave()).toBe(true);
        expect(hostMocks.fns.saveSettingsDebounced).toHaveBeenCalledTimes(1);

        let releaseFirstSave!: () => void;
        let saveCount = 0;
        hostMocks.fns.saveSettings.mockImplementation(async () => {
            saveCount += 1;
            if (saveCount === 1) {
                await new Promise<void>((resolve) => {
                    releaseFirstSave = resolve;
                });
            }
        });

        const flush1 = bridge.flushExtensionData();
        await Promise.resolve();
        // Still pending while first immediate saveSettings() request is in-flight
        expect(bridge.hasPendingExtensionSave()).toBe(true);
        expect(saveCount).toBe(1);

        // Overlapping flushes while first save is active coalesce into a single follow-up call
        const flush2 = bridge.flushExtensionData();
        const flush3 = bridge.flushExtensionData();

        releaseFirstSave();
        await Promise.all([flush1, flush2, flush3]);
        expect(saveCount).toBe(2);
        expect(bridge.hasPendingExtensionSave()).toBe(false);

        // writeGlobalVariables also marks extensionSaveDirty
        bridge.writeGlobalVariables({ flag: 'yes' });
        expect(bridge.hasPendingExtensionSave()).toBe(true);
        await bridge.flushExtensionData();
        expect(saveCount).toBe(3);
        expect(bridge.hasPendingExtensionSave()).toBe(false);
    });

    it('falls back to SillyTavern.getContext().saveSettings and then saveSettingsDebounced when script export is unavailable', async () => {
        hostMocks.state.saveSettingsExport = undefined;
        const ctxSaveSettings = vi.fn(async () => undefined);
        globalHolder.SillyTavern = {
            getContext: () => ({ saveSettings: ctxSaveSettings }),
        };

        const bridge = new STHostBridge();
        await bridge.saveExtensionData('k1', 'v1');
        expect(bridge.hasPendingExtensionSave()).toBe(true);

        await bridge.flushExtensionData();
        expect(ctxSaveSettings).toHaveBeenCalledTimes(1);
        expect(bridge.hasPendingExtensionSave()).toBe(false);

        // When neither module export nor context saveSettings exists, fall back to saveSettingsDebounced
        delete globalHolder.SillyTavern;
        hostMocks.fns.saveSettingsDebounced.mockClear();
        await bridge.saveExtensionData('k2', 'v2');
        expect(bridge.hasPendingExtensionSave()).toBe(true);

        await bridge.flushExtensionData();
        expect(hostMocks.fns.saveSettingsDebounced).toHaveBeenCalledTimes(2);
        expect(bridge.hasPendingExtensionSave()).toBe(false);
    });

    it('integrates AssistantSessionStore.flush() with STHostBridge.flushExtensionData() to persist immediately and clear pending flag', async () => {
        const bridge = new STHostBridge();
        const store = new AssistantSessionStore({
            bridge,
            trajectoryStore: new TrajectoryStore(),
            persistenceMode: 'extension_data',
        });

        const session = store.createSession({ title: 'STHostBridge 落盘联动', mode: 'chat' });
        store.appendMessage(session.id, {
            id: 'u1',
            role: 'user',
            content: '测试',
            timestamp: 100,
        });
        store.appendMessage(session.id, {
            id: 'a1',
            role: 'assistant',
            content: '完整最终回复',
            timestamp: 101,
        });

        await store.flush();
        expect(hostMocks.fns.saveSettings).toHaveBeenCalledTimes(1);
        expect(bridge.hasPendingExtensionSave()).toBe(false);

        const reloaded = await bridge.loadExtensionData<Array<{ id: string; messages: Array<{ content: string }> }>>(
            'agentic_assistant_sessions',
            [],
        );
        expect(reloaded[0]?.messages[1]?.content).toBe('完整最终回复');
    });
});
