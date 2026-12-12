import { describe, expect, it } from 'vitest';
import {
    buildSeedOpeningMessages,
    collectOpeningChatMessages,
    TrajectoryStore,
} from '@/core/context';
import { groupLayer1Turns } from '@/core/context/watermark-compactor';
import type { ChatMessageSnapshot } from '@/core/types';
import { MemoryHostBridge } from '../../mocks';

function makeBridge(chat: Array<Partial<ChatMessageSnapshot> & { mes: string; isUser: boolean }>) {
    const bridge = new MemoryHostBridge({
        identity: {
            userName: '莫布',
            charName: '小猫之神',
            characterAvatar: 'char.png',
            personaAvatar: 'user.png',
        },
    });
    for (const floor of chat) {
        bridge.pushMessage({
            name: floor.name ?? (floor.isUser ? '莫布' : '小猫之神'),
            isSystem: floor.isSystem ?? false,
            ...floor,
        });
    }
    return bridge;
}

describe('collectOpeningChatMessages', () => {
    it('collects the leading non-system character floor that precedes the first user input', () => {
        const bridge = makeBridge([
            { mes: '雷昂来到了地下酒馆，看到了莉莉希娅和赛尔菲亚在菜单上', isUser: false },
            { mes: '我走进酒吧。', isUser: true },
            { mes: '门铃响了。', isUser: false },
        ]);

        const opening = collectOpeningChatMessages(bridge.getChat(), { messageId: 2, swipeId: 0 });
        expect(opening).toHaveLength(1);
        expect(opening[0].id).toBe(0);
    });

    it('skips leading system floors and stops at the first user floor', () => {
        const bridge = makeBridge([
            { mes: 'system bookkeeping', isUser: false, isSystem: true },
            { mes: '   ', isUser: false },
            { mes: '开场白', isUser: false },
            { mes: '玩家第一句', isUser: true },
        ]);

        const opening = collectOpeningChatMessages(bridge.getChat(), { messageId: 3, swipeId: 0 });
        expect(opening.map((m) => m.id)).toEqual([2]);
    });

    it('returns nothing when the chat has no floor before the target', () => {
        const bridge = makeBridge([{ mes: '开场白', isUser: false }]);
        expect(collectOpeningChatMessages(bridge.getChat(), { messageId: 0, swipeId: 0 })).toEqual([]);
    });
});

describe('buildSeedOpeningMessages', () => {
    it('surfaces the first character floor as a canonical user message with chat transform meta', () => {
        const bridge = makeBridge([
            { mes: '雷昂来到了地下酒馆，看到了莉莉希娅和赛尔菲亚在菜单上', isUser: false },
        ]);

        const seed = buildSeedOpeningMessages({
            bridge,
            target: { messageId: 1, swipeId: 0 },
        });

        expect(seed).not.toBeNull();
        expect(seed!.messages).toHaveLength(1);
        expect(seed!.messages[0].role).toBe('user');
        expect(seed!.messages[0].content).toBe(
            '雷昂来到了地下酒馆，看到了莉莉希娅和赛尔菲亚在菜单上',
        );
        expect(seed!.messages[0].name).toBe('莫布');
        expect(seed!.transformStates[0]?.meta).toMatchObject({
            source: 'chat_message',
            isChatMessage: true,
            messageId: 0,
            swipeId: 0,
            isUser: true,
        });
    });

    it('keeps additional opening floors as assistant messages', () => {
        const bridge = makeBridge([
            { mes: '第一段开场', isUser: false },
            { mes: '第二段开场', isUser: false },
            { mes: '玩家输入', isUser: true },
        ]);

        const seed = buildSeedOpeningMessages({ bridge, target: { messageId: 3, swipeId: 0 } });
        expect(seed!.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
        expect(seed!.messages[1].name).toBe('小猫之神');
    });

    it('reads the active swipe instead of the base mes', () => {
        const bridge = makeBridge([{ mes: '开场白 A', isUser: false }]);
        bridge.chat[0].swipeId = 1;
        bridge.chat[0].swipes = ['开场白 A', '开场白 B'];

        const seed = buildSeedOpeningMessages({ bridge, target: { messageId: 1, swipeId: 0 } });
        expect(seed!.messages[0].content).toBe('开场白 B');
    });

    it('returns null when there is nothing to seed', () => {
        const bridge = makeBridge([{ mes: '玩家输入', isUser: true }]);
        expect(buildSeedOpeningMessages({ bridge, target: { messageId: 1, swipeId: 0 } })).toBeNull();
    });
});

describe('TrajectoryStore.seedOpeningMessages', () => {
    it('stores the opening as the first Layer 1 turn and checkpoints it', () => {
        const store = new TrajectoryStore();
        const target = { messageId: 1, swipeId: 0 };

        const seeded = store.seedOpeningMessages(
            [{ role: 'user', content: '雷昂来到了地下酒馆。', name: '莫布' }],
            target,
            'main',
        );

        expect(seeded).toBe(true);
        expect(store.hasSeededOpening('main')).toBe(true);
        expect(store.getMessages('main')).toHaveLength(1);
        expect(store.getTurnEndCounts('main')).toEqual([1]);
        expect(store.getCheckpoint(target, 'main')?.messageCount).toBe(1);

        // The seeded opening forms its own archivable Layer 1 turn.
        const { turns } = groupLayer1Turns(store.getMessages('main'));
        expect(turns).toHaveLength(1);
        expect(turns[0].messages[0].content).toBe('雷昂来到了地下酒馆。');
    });

    it('is idempotent once the thread has messages', () => {
        const store = new TrajectoryStore();
        store.appendTurn([{ role: 'user', content: '真实第一轮' }], 'main');

        const seeded = store.seedOpeningMessages(
            [{ role: 'user', content: '开场白' }],
            { messageId: 1, swipeId: 0 },
            'main',
        );

        expect(seeded).toBe(false);
        expect(store.getMessages('main').map((m) => m.content)).toEqual(['真实第一轮']);
    });

    it('stays seeded after a failed turn so a retry does not duplicate the opening', () => {
        const store = new TrajectoryStore();
        // A turn that aborted before finalizeTurn leaves Layer 1 empty; the seed flag must hold.
        store.seedOpeningMessages(
            [{ role: 'user', content: '开场白' }],
            { messageId: 1, swipeId: 0 },
            'main',
        );
        expect(store.hasSeededOpening('main')).toBe(true);

        const seededAgain = store.seedOpeningMessages(
            [{ role: 'user', content: '开场白' }],
            { messageId: 1, swipeId: 0 },
            'main',
        );
        expect(seededAgain).toBe(false);
        expect(store.getMessages('main')).toHaveLength(1);
    });

    it('survives a serialize/deserialize round trip', () => {
        const store = new TrajectoryStore();
        store.seedOpeningMessages(
            [{ role: 'user', content: '开场白' }],
            { messageId: 1, swipeId: 0 },
            'main',
        );

        const restored = new TrajectoryStore(JSON.parse(JSON.stringify(store.serialize())));
        expect(restored.hasSeededOpening('main')).toBe(true);
        expect(restored.getMessages('main')).toHaveLength(1);
    });

    it('lets swipe rollback return to "opening only" instead of wiping Layer 1', () => {
        const store = new TrajectoryStore();
        store.seedOpeningMessages(
            [{ role: 'user', content: '开场白' }],
            { messageId: 0, swipeId: 0 },
            'main',
        );
        store.appendTurn([{ role: 'user', content: '第一轮输入' }, { role: 'assistant', content: '第一轮回复' }], 'main');
        store.recordCheckpoint({ messageId: 1, swipeId: 0 }, 'main');

        // Swiping message #1 looks for the latest checkpoint strictly before #1 -> the seed.
        store.restoreBeforeMessage(1, 'main');

        expect(store.getMessages('main').map((m) => m.content)).toEqual(['开场白']);
    });
});
