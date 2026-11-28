import { describe, expect, it } from 'vitest';
import type {
    BindLorebookInput,
    BindLorebookResult,
    ChatAuthorsNote,
    ChatCharacterOverrides,
    HostAuthorBridge,
    HostBridge,
    HostPersonaPatch,
    HostWorldInfoSettings,
    LLMResponse,
    LLMStreamChunk,
    LorebookReferences,
} from '@/core/bridge';
import type {
    AssistantMessage,
    AssistantUndoAction,
    CanonicalContentPart,
    MediaAttachment,
    RadarCandidate,
    RawLoreEntry,
    RegexRule,
    RegexStage,
    SideSessionTranscriptEntry,
    UndoKind,
    VfsEntryStat,
    VfsListOptions,
} from '@/core/types';

describe('Wave 0 contract extensions', () => {
    it('supports compact regex stage and multi-stage rules', () => {
        const stage: RegexStage = 'compact';
        const rule: RegexRule = {
            id: 'r_compact',
            name: 'Compact cleanup',
            pattern: '/foo/g',
            replace: '',
            stage,
            stages: ['ingest', 'compact'],
            applyToUser: false,
            applyToAssistant: true,
            enabled: true,
        };
        expect(rule.stage).toBe('compact');
        expect(rule.stages).toEqual(['ingest', 'compact']);
    });

    it('supports ST native World Info fields, RadarCandidate secondaryKeys, and HostWorldInfoSettings', () => {
        const entry: RawLoreEntry = {
            world: 'TestBook',
            uid: 1,
            comment: 'Entry',
            content: 'Body',
            keys: ['a'],
            keysecondary: ['b'],
            constant: false,
            selective: true,
            disable: false,
            position: 0,
            depth: 4,
            order: 100,
            role: 0,
            scanDepth: 4,
            excludeRecursion: true,
            preventRecursion: false,
            delayUntilRecursion: 1,
            group: 'g1',
            groupOverride: false,
            groupWeight: 100,
            useGroupScoring: true,
            sticky: 2,
            cooldown: 3,
            delay: 0,
            matchPersonaDescription: true,
            matchCharacterDescription: true,
            matchCharacterPersonality: false,
            matchCharacterDepthPrompt: false,
            matchScenario: true,
            matchCreatorNotes: false,
            ignoreBudget: true,
            triggers: ['normal'],
        };

        const candidate: RadarCandidate = {
            path: '/lorebooks/TestBook/Entry-1.md',
            world: 'TestBook',
            uid: 1,
            title: 'Entry',
            status: 'unread',
            matchedKeywords: ['a'],
            secondaryKeys: ['b'],
            charCount: 4,
            contentHash: 'abc',
            order: 100,
            specificity: 1,
        };

        const wiSettings: HostWorldInfoSettings = {
            scanDepth: 2,
            recursive: true,
            maxRecursionSteps: 3,
            caseSensitive: false,
            matchWholeWords: true,
            useGroupScoring: false,
            minActivations: 0,
            minActivationsDepthMax: 0,
            budgetPercent: 25,
            budgetCap: 0,
        };

        expect(entry.ignoreBudget).toBe(true);
        expect(candidate.secondaryKeys).toEqual(['b']);
        expect(wiSettings.recursive).toBe(true);
    });

    it('supports VfsEntryStat metadata fields and VfsListOptions.editable', () => {
        const stat: VfsEntryStat = {
            path: '/lorebooks/Book/Title-1.md',
            name: 'Title-1.md',
            kind: 'file',
            size: 128,
            writable: true,
            mount: 'lorebooks',
            title: 'Title',
            keys: ['alpha'],
            keysecondary: ['beta'],
        };
        const listOpts: VfsListOptions = {
            target: { messageId: 1, swipeId: 0 },
            editable: true,
        };
        expect(stat.title).toBe('Title');
        expect(stat.keys).toEqual(['alpha']);
        expect(stat.keysecondary).toEqual(['beta']);
        expect(listOpts.editable).toBe(true);
    });

    it('supports model-emitted media parts with thoughtSignature, LLMResponse/LLMStreamChunk, and AssistantUndoAction', () => {
        const imagePart: CanonicalContentPart = {
            type: 'image',
            data: 'iVBORw0KGgo=',
            mimeType: 'image/png',
            url: 'data:image/png;base64,iVBORw0KGgo=',
            thoughtSignature: 'sig-abc-123',
        };
        const audioPart: CanonicalContentPart = {
            type: 'audio',
            data: 'SUQz',
            mimeType: 'audio/mpeg',
            thoughtSignature: 'sig-aud',
        };
        const videoPart: CanonicalContentPart = {
            type: 'video',
            data: '',
            url: 'https://example.com/clip.mp4',
            mimeType: 'video/mp4',
            thoughtSignature: 'sig-vid',
        };
        const media: MediaAttachment = {
            type: 'image',
            url: 'data:image/png;base64,iVBORw0KGgo=',
            mimeType: 'image/png',
            thoughtSignature: 'sig-abc-123',
        };

        const chunk: LLMStreamChunk = {
            type: 'media_part',
            mediaPart: imagePart,
            media,
            thoughtSignature: 'sig-abc-123',
        };
        const response: LLMResponse = {
            content: 'Generated image',
            toolCalls: [],
            mediaParts: [imagePart, audioPart, videoPart],
            media: [media],
            usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 20 },
        };

        const astMsg: AssistantMessage = {
            id: 'm1',
            role: 'assistant',
            content: 'Here is your image',
            media: [media],
            timestamp: 1,
        };
        const sideEntry: SideSessionTranscriptEntry = {
            role: 'assistant',
            content: 'Side illustration',
            media: [media],
            timestamp: 2,
        };

        const undoKind: UndoKind = 'worldinfo';
        const actions: AssistantUndoAction[] = [
            'wi_bind_chat_book',
            'wi_bind_primary_book',
            'chat_authors_note',
            'chat_char_override',
            'persona_patch',
        ];

        const note: ChatAuthorsNote = { prompt: 'Note', interval: 1, depth: 4, position: 1, role: 0 };
        const overrides: ChatCharacterOverrides = { scenario: 'Scene', system_prompt: 'Sys' };
        const bindIn: BindLorebookInput = { bookName: 'Book', createIfMissing: true };
        const bindOut: BindLorebookResult = { previousBookName: null, bookName: 'Book', created: true };
        const refs: LorebookReferences = {
            isChatBook: true,
            isPrimaryBook: false,
            isExtraCardBook: false,
            isGlobalBook: false,
        };
        const personaPatch: HostPersonaPatch = { description: 'Desc', title: 'Hero' };

        // Type-check optional bridge methods exist on HostBridge / HostAuthorBridge
        const partialBridgeCheck: Pick<
            HostBridge,
            | 'getWorldInfoSettings'
            | 'readAuthorsNote'
            | 'writeAuthorsNote'
            | 'readChatCharacterOverrides'
            | 'writeChatCharacterOverrides'
            | 'getChatWorldName'
            | 'setChatWorldName'
        > = {};
        const partialAuthorCheck: Pick<
            HostAuthorBridge,
            | 'getChatWorldName'
            | 'bindChatLorebook'
            | 'bindPrimaryLorebook'
            | 'getLorebookReferences'
            | 'getActivePersona'
            | 'updateActivePersona'
        > = {};

        expect(chunk.type).toBe('media_part');
        expect(response.mediaParts).toHaveLength(3);
        expect(astMsg.media).toHaveLength(1);
        expect(sideEntry.media).toHaveLength(1);
        expect(undoKind).toBe('worldinfo');
        expect(actions).toHaveLength(5);
        expect(note.depth).toBe(4);
        expect(overrides.scenario).toBe('Scene');
        expect(bindIn.createIfMissing).toBe(true);
        expect(bindOut.created).toBe(true);
        expect(refs.isChatBook).toBe(true);
        expect(personaPatch.title).toBe('Hero');
        expect(partialBridgeCheck).toEqual({});
        expect(partialAuthorCheck).toEqual({});
    });
});
