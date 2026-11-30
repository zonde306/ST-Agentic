import { describe, expect, it } from 'vitest';
import {
    ASSISTANT_SESSIONS_STORAGE_KEY,
    AssistantSessionStore,
    toAssistantThreadId,
} from '@/core/assistant';
import { TrajectoryStore } from '@/core/context';
import type { AssistantSession } from '@/core/types';
import { AppStore, type AssistantRuntimeBridge } from '@/ui/store/app-store';
import { createOffMainlineTestBridge } from '../../fixtures/off-mainline-fixtures';

describe('Workbench Lazy Draft & Legacy Empty Session Pruning (#9)', () => {
    it('AppStore.startAssistantNewSessionDraft keeps selectedAssistantSessionId=null across refreshAssistantState until a session is opened', async () => {
        const sessions: AssistantSession[] = [
            {
                id: 'ast_existing_1',
                title: '已有会话',
                mode: 'author',
                stAdminEnabled: false,
                autoApproveAuthor: true,
                connectionId: 'inherit',
                updatedAt: 1732300000000,
                messages: [
                    { id: 'u1', role: 'user', content: '你好', timestamp: 1732300000000 },
                ],
            },
        ];
        const runtime: AssistantRuntimeBridge = {
            listSessions: () => structuredClone(sessions),
            createSession: async () => {
                throw new Error('createSession must not be called for draft');
            },
            sendPrompt: async () => {},
            decideApproval: async () => null,
            retryApproval: async () => null,
            applyUndo: async () => null,
        };

        const store = new AppStore({
            assistantRuntime: runtime,
            initialAssistantSessions: sessions,
            initialAssistantSessionId: 'ast_existing_1',
        });

        expect(store.getSnapshot().assistantDraftActive).toBe(false);
        expect(store.getSnapshot().selectedAssistantSessionId).toBe('ast_existing_1');

        store.startAssistantNewSessionDraft();
        expect(store.getSnapshot().assistantDraftActive).toBe(true);
        expect(store.getSnapshot().selectedAssistantSessionId).toBeNull();
        expect(store.getSnapshot().mobileAssistantStack).toBe('detail');

        // Refreshing from runtime or setting sessions MUST NOT snap back to sessions[0]
        await store.refreshAssistantState();
        expect(store.getSnapshot().assistantDraftActive).toBe(true);
        expect(store.getSnapshot().selectedAssistantSessionId).toBeNull();

        store.setAssistantSessions(sessions);
        expect(store.getSnapshot().assistantDraftActive).toBe(true);
        expect(store.getSnapshot().selectedAssistantSessionId).toBeNull();

        // Opening a real session clears assistantDraftActive
        store.openAssistantSession('ast_existing_1');
        expect(store.getSnapshot().assistantDraftActive).toBe(false);
        expect(store.getSnapshot().selectedAssistantSessionId).toBe('ast_existing_1');
    });

    it('auto-prunes legacy empty sessions (messages.length === 0 && !interruptedCheckpoint) on load in both extension_data and metadata modes', async () => {
        const makeSessions = (): AssistantSession[] => [
            {
                id: 'ast_empty_legacy',
                title: '新助手会话',
                mode: 'chat',
                stAdminEnabled: false,
                autoApproveAuthor: false,
                connectionId: 'inherit',
                updatedAt: 1732300001000,
                messages: [],
            },
            {
                id: 'ast_empty_with_cp',
                title: '中断保留会话',
                mode: 'chat',
                stAdminEnabled: false,
                autoApproveAuthor: false,
                connectionId: 'inherit',
                updatedAt: 1732300002000,
                messages: [],
                interruptedCheckpoint: {
                    messageId: 'm_cp',
                    reason: 'user_stop',
                    inFlightMessages: [{ role: 'user', content: '未完成问题' }],
                    roundsCompleted: 0,
                    createdAt: 1732300002000,
                },
            },
            {
                id: 'ast_populated',
                title: '有效会话',
                mode: 'chat',
                stAdminEnabled: false,
                autoApproveAuthor: false,
                connectionId: 'inherit',
                updatedAt: 1732300003000,
                messages: [
                    { id: 'u1', role: 'user', content: '有效消息', timestamp: 1732300003000 },
                ],
            },
        ];

        // 1. extension_data mode
        const extBridge = createOffMainlineTestBridge();
        const extTraj = new TrajectoryStore();
        extTraj.ensureThread(toAssistantThreadId('ast_empty_legacy'));
        extTraj.ensureThread(toAssistantThreadId('ast_populated'));
        extBridge.extensionData.set(ASSISTANT_SESSIONS_STORAGE_KEY, makeSessions());
        extBridge.extensionData.set('agentic_assistant_trajectories', extTraj.serialize());

        const extStore = new AssistantSessionStore({
            bridge: extBridge,
            trajectoryStore: new TrajectoryStore(),
            persistenceMode: 'extension_data',
        });
        const extLoaded = await extStore.load();
        expect(extLoaded.map((s) => s.id).sort()).toEqual(['ast_empty_with_cp', 'ast_populated']);
        expect(extStore.trajectoryStore.hasThread(toAssistantThreadId('ast_empty_legacy'))).toBe(
            false,
        );
        const persistedExt = extBridge.extensionData.get(
            ASSISTANT_SESSIONS_STORAGE_KEY,
        ) as AssistantSession[];
        expect(persistedExt.map((s) => s.id).sort()).toEqual([
            'ast_empty_with_cp',
            'ast_populated',
        ]);

        // 2. metadata mode
        const metaBridge = createOffMainlineTestBridge();
        metaBridge.metadata = {
            [ASSISTANT_SESSIONS_STORAGE_KEY]: makeSessions(),
        };
        const metaStore = new AssistantSessionStore({
            bridge: metaBridge,
            trajectoryStore: new TrajectoryStore(),
            persistenceMode: 'metadata',
        });
        expect(metaStore.listSessions().map((s) => s.id).sort()).toEqual([
            'ast_empty_with_cp',
            'ast_populated',
        ]);
        const persistedMeta = metaBridge.metadata[
            ASSISTANT_SESSIONS_STORAGE_KEY
        ] as AssistantSession[];
        expect(persistedMeta.map((s) => s.id).sort()).toEqual([
            'ast_empty_with_cp',
            'ast_populated',
        ]);
    });
});
