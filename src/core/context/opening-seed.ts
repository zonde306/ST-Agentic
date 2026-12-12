import type { HostBridge } from '@/core/bridge';
import {
    type CanonicalMessage,
    type ChatMessageSnapshot,
    type MessageTarget,
} from '@/core/types';
import type { TrajectoryMessageTransformState } from './trajectory-store';

/** Narrow a Layer 1 input union member down to a host chat snapshot. */
function isChatMessageSnapshot(
    msg: CanonicalMessage | ChatMessageSnapshot,
): msg is ChatMessageSnapshot {
    return 'mes' in msg && 'isUser' in msg;
}

/**
 * Layer 1 pre-seed for `persistent` agents.
 *
 * A persistent agent builds Layer 1 exclusively from `TrajectoryStore`, which only ever receives
 * messages produced by Agentic turns. Everything the host chat already contained *before* the
 * first Agentic turn — the character card's `first_mes`, or a user-authored opening floor — was
 * therefore invisible to the model: the trajectory "began" at turn 1 with no prior context.
 *
 * These helpers convert those pre-existing host floors into ordinary canonical Layer 1 messages so
 * they become the first `Layer1TurnGroup`, and are consequently archivable/foldable exactly like any
 * other turn.
 */

/** Host chat floors above this count are never considered "opening" context. */
const MAX_OPENING_SCAN = 8;

export interface SeedOpeningMessagesInput {
    bridge: HostBridge;
    target: MessageTarget;
    /** Fallback display name for non-user floors when the host snapshot has no `name`. */
    charName?: string;
}

export interface SeedOpeningMessagesResult {
    messages: CanonicalMessage[];
    transformStates: Array<TrajectoryMessageTransformState | undefined>;
}

/**
 * Collect the host chat floors that precede `target.messageId` and represent pre-existing context.
 *
 * Only floors at the very start of the chat are considered: leading system messages are skipped
 * (they are SillyTavern bookkeeping, not conversation), and the scan stops at the first user
 * message — that floor is the actual first player input and is already carried into Layer 1 as
 * turn 1's user message by the normal turn pipeline. The remaining non-empty floors (normally the
 * character greeting) become the seeded opening.
 */
export function collectOpeningChatMessages(
    chat: readonly ChatMessageSnapshot[],
    target: MessageTarget,
): ChatMessageSnapshot[] {
    if (!Array.isArray(chat) || chat.length === 0) {
        return [];
    }
    const limit = Math.min(chat.length, Math.max(0, target.messageId), MAX_OPENING_SCAN);
    const opening: ChatMessageSnapshot[] = [];
    for (let i = 0; i < limit; i += 1) {
        const msg = chat[i];
        if (!isChatMessageSnapshot(msg) || msg.isSystem) {
            continue;
        }
        if (msg.isUser) {
            break;
        }
        const text = typeof msg.mes === 'string' ? msg.mes.trim() : '';
        if (!text) {
            continue;
        }
        opening.push(msg);
    }
    return opening;
}

/**
 * Build canonical Layer 1 messages for the host chat's pre-existing opening floors.
 *
 * Returns `null` when there is nothing to seed. The `#0` floor is surfaced to the model as a user
 * message (it is the narrative premise the first assistant reply answers), while any later opening
 * floor keeps its original role so the archive stays readable.
 */
export function buildSeedOpeningMessages(
    input: SeedOpeningMessagesInput,
): SeedOpeningMessagesResult | null {
    let chat: readonly ChatMessageSnapshot[];
    try {
        chat = input.bridge.getChat();
    } catch {
        return null;
    }

    const opening = collectOpeningChatMessages(chat, input.target);
    if (opening.length === 0) {
        return null;
    }

    const messages: CanonicalMessage[] = [];
    const transformStates: Array<TrajectoryMessageTransformState | undefined> = [];

    for (let i = 0; i < opening.length; i += 1) {
        const floor = opening[i];
        const swipeId = Number.isInteger(floor.swipeId) ? Math.max(0, floor.swipeId) : 0;
        let text: string | null = null;
        try {
            text = input.bridge.readChatMessage({ messageId: floor.id, swipeId });
        } catch {
            text = null;
        }
        const content = (text ?? floor.mes ?? '').trim();
        if (!content) {
            continue;
        }

        const role: CanonicalMessage['role'] = i === 0 || floor.isUser ? 'user' : 'assistant';
        const name = role === 'user'
            ? input.bridge.getActiveIdentity().userName
            : (typeof floor.name === 'string' && floor.name.trim()
                ? floor.name
                : (input.charName ?? floor.name));
        const isUser = role === 'user';

        messages.push({
            role,
            content,
            ...(name ? { name } : {}),
        });
        transformStates.push({
            cached: false,
            rawContent: content,
            meta: {
                source: 'chat_message',
                isChatMessage: true,
                messageId: floor.id,
                swipeId,
                ...(name ? { name } : {}),
                isUser,
            },
        });
    }

    if (messages.length === 0) {
        return null;
    }
    return { messages, transformStates };
}
