import { describe, expect, it } from 'vitest';

import { TraceLogger } from '@/core/logger';
import { BarrierCoordinator } from '@/core/triggers';
import type { AgentRunTrace, GenerationEventPayload } from '@/core/types';

function makeTrace(overrides: Partial<AgentRunTrace> = {}): AgentRunTrace {
    return {
        runId: `run_${Math.random().toString(36).slice(2, 8)}`,
        target: { messageId: 1, swipeId: 0 },
        phase: 'main_turn',
        agentProfileId: 'main',
        agentName: 'Main',
        connectionId: 'conn_1',
        model: 'gpt-test',
        status: 'completed',
        startedAt: Date.now(),
        durationMs: 100,
        usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, totalTokens: 15 },
        toolSteps: [],
        ...overrides,
    };
}

describe('TraceLogger chat-scoped ephemeral storage and memory pruning', () => {
    it('isolates traces per active chat and filters late events from inactive chats', () => {
        const logger = new TraceLogger({ maxTraces: 50, maxChats: 10, maxTotalTraces: 100 });
        const events: GenerationEventPayload[] = [];
        const unsub = logger.subscribe((ev) => events.push(ev));

        logger.setActiveChat('chat-A');
        logger.recordTrace(makeTrace({ runId: 'run-A1' }));
        expect(logger.size).toBe(1);
        expect(logger.listTraces().map((t) => t.runId)).toEqual(['run-A1']);

        // Switching to chat-B gives a clean log view immediately
        logger.setActiveChat('chat-B');
        expect(logger.size).toBe(0);
        expect(logger.listTraces()).toEqual([]);
        logger.recordTrace(makeTrace({ runId: 'run-B1' }));
        expect(logger.listTraces().map((t) => t.runId)).toEqual(['run-B1']);

        // Late trace or streaming event originating from chat-A updates chat-A's bucket silently without leaking into chat-B
        const countBefore = events.length;
        logger.recordTrace(makeTrace({ runId: 'run-A2', chatId: 'chat-A', status: 'aborted' }));
        logger.emit({
            kind: 'text_delta',
            chatId: 'chat-A',
            target: { messageId: 1, swipeId: 0 },
            timestamp: Date.now(),
            textDelta: 'stale delta',
        });
        expect(events).toHaveLength(countBefore);
        expect(logger.listTraces().map((t) => t.runId)).toEqual(['run-B1']);

        // Switching back to chat-A restores its ephemeral logs (including late run-A2)
        logger.setActiveChat('chat-A');
        expect(logger.listTraces().map((t) => t.runId)).toEqual(['run-A2', 'run-A1']);

        // Clearing chat-A leaves chat-B intact
        logger.clear();
        expect(logger.listTraces()).toEqual([]);
        logger.setActiveChat('chat-B');
        expect(logger.listTraces().map((t) => t.runId)).toEqual(['run-B1']);

        unsub();
    });

    it('evicts oldest inactive chat buckets and traces when maxChats or maxTotalTraces is exceeded', () => {
        const logger = new TraceLogger({ maxTraces: 5, maxChats: 3, maxTotalTraces: 6 });

        logger.setActiveChat('c1');
        logger.recordTrace(makeTrace({ runId: 'c1-1' }));
        logger.recordTrace(makeTrace({ runId: 'c1-2' }));

        logger.setActiveChat('c2');
        logger.recordTrace(makeTrace({ runId: 'c2-1' }));
        logger.recordTrace(makeTrace({ runId: 'c2-2' }));

        logger.setActiveChat('c3');
        logger.recordTrace(makeTrace({ runId: 'c3-1' }));
        logger.recordTrace(makeTrace({ runId: 'c3-2' }));
        expect(logger.chatCount).toBe(3);
        expect(logger.totalSize).toBe(6);

        // Touch c1 so c2 becomes oldest LRU, then open c4 -> c2 must be evicted
        logger.setActiveChat('c1');
        logger.setActiveChat('c4');
        logger.recordTrace(makeTrace({ runId: 'c4-1' }));
        expect(logger.chatCount).toBeLessThanOrEqual(3);
        expect(logger.totalSize).toBeLessThanOrEqual(6);
        expect(logger.listTraces({ chatId: 'c2' })).toEqual([]);
        expect(logger.listTraces({ chatId: 'c4' }).map((t) => t.runId)).toEqual(['c4-1']);
    });

    it('keeps in-flight running traces when clearing logs', () => {
        const logger = new TraceLogger({ maxTraces: 50 });
        logger.setActiveChat('chat-A');
        logger.recordTrace(makeTrace({ runId: 'done-1', status: 'completed' }));
        logger.recordTrace(makeTrace({ runId: 'live-1', status: 'running' }));
        logger.recordTrace(makeTrace({ runId: 'done-2', status: 'error' }));

        const removed = logger.clear();
        expect(removed).toBe(2);
        expect(logger.listTraces().map((t) => t.runId)).toEqual(['live-1']);

        // A still-running run can keep updating its slot after the clear.
        logger.recordTrace(makeTrace({ runId: 'live-1', status: 'running', durationMs: 500 }));
        logger.recordTrace(makeTrace({ runId: 'live-1', status: 'completed', durationMs: 900 }));
        expect(logger.listTraces().map((t) => t.runId)).toEqual(['live-1']);
        expect(logger.listTraces()[0].status).toBe('completed');

        // Once nothing is running, a clear fully empties the bucket.
        expect(logger.clear()).toBe(1);
        expect(logger.listTraces()).toEqual([]);
        expect(logger.chatCount).toBe(0);
    });

    it('keeps running traces when clearing a specific target or all chats', () => {
        const logger = new TraceLogger({ maxTraces: 50 });
        logger.setActiveChat('chat-A');
        logger.recordTrace(makeTrace({ runId: 'a-live', status: 'running', target: { messageId: 3, swipeId: 0 } }));
        logger.recordTrace(makeTrace({ runId: 'a-done', status: 'completed', target: { messageId: 3, swipeId: 0 } }));
        logger.setActiveChat('chat-B');
        logger.recordTrace(makeTrace({ runId: 'b-live', status: 'running' }));
        logger.recordTrace(makeTrace({ runId: 'b-done', status: 'completed' }));

        logger.clear({ chatId: 'chat-A', target: { messageId: 3 } });
        expect(logger.listTraces({ chatId: 'chat-A' }).map((t) => t.runId)).toEqual(['a-live']);

        const removed = logger.clear({ allChats: true });
        expect(removed).toBe(1);
        expect(logger.listTraces({ chatId: 'chat-A' }).map((t) => t.runId)).toEqual(['a-live']);
        expect(logger.listTraces({ chatId: 'chat-B' }).map((t) => t.runId)).toEqual(['b-live']);
    });

    it('resets active and retained BarrierCoordinator tasks on chat change without leaking old tasks', async () => {
        const logger = new TraceLogger();
        const coordinator = new BarrierCoordinator({ traceLogger: logger });

        logger.setActiveChat('chat-1');
        const h1 = coordinator.dispatch(
            {
                target: { messageId: 1, swipeId: 0 },
                phase: 'after_turn',
                barrier: 'none',
                agentProfileId: 'ag_1',
                label: 'Old Chat Task',
            },
            async (ctx) =>
                await new Promise((resolve) => {
                    ctx.signal.addEventListener('abort', () => resolve('aborted'), { once: true });
                }),
        );
        expect(coordinator.listTasks()).toHaveLength(1);

        logger.setActiveChat('chat-2');
        const abortedCount = coordinator.resetForChatChange('chat_changed');
        expect(abortedCount).toBe(1);
        expect(h1.controller.signal.aborted).toBe(true);
        expect(coordinator.listTasks()).toEqual([]);
        await h1.promise.catch(() => {});
    });
});
