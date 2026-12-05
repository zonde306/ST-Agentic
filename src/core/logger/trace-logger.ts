import type {
    AgentRunStatus,
    AgentRunTrace,
    GenerationEventPayload,
    MessageTarget,
    PipelinePhase,
} from '@/core/types';
import { canonicalClone } from '@/core/utils';

export const DEFAULT_MAX_TRACES = 100;
export const DEFAULT_MAX_CHATS = 12;
export const DEFAULT_MAX_TOTAL_TRACES = 200;
export const DEFAULT_CHAT_ID = '__default__';

export interface TraceLoggerOptions {
    /** Maximum number of runs retained per chat bucket (default 100). */
    maxTraces?: number;
    /** Maximum number of chat buckets retained in memory (default 12). */
    maxChats?: number;
    /** Maximum total runs retained across all chat buckets (default max(200, maxTraces)). */
    maxTotalTraces?: number;
}

export interface TraceQueryFilter {
    chatId?: string;
    allChats?: boolean;
    target?: Partial<MessageTarget>;
    messageId?: number;
    swipeId?: number;
    phase?: PipelinePhase;
    agentProfileId?: string;
    status?: AgentRunStatus;
    runId?: string;
    limit?: number;
    /** Return newest runs first (`'desc'`, default) or oldest first (`'asc'`). */
    order?: 'desc' | 'asc';
}

export type GenerationEventListener = (event: GenerationEventPayload) => void;

function cloneTrace(trace: AgentRunTrace): AgentRunTrace {
    return canonicalClone(trace);
}

function cloneEvent(event: GenerationEventPayload): GenerationEventPayload {
    return canonicalClone(event);
}

function normalizeChatId(chatId?: string | null): string | undefined {
    if (typeof chatId !== 'string') {
        return undefined;
    }
    const trimmed = chatId.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Ephemeral in-memory ring-buffer logger storing `AgentRunTrace` records
 * isolated per chat (`chatId`) with LRU eviction across chats, and providing a
 * live `GenerationEventPayload` pub-sub bus filtered to the active chat.
 */
export class TraceLogger {
    private readonly maxTraces: number;
    private readonly maxChats: number;
    private readonly maxTotalTraces: number;
    private activeChatId: string = DEFAULT_CHAT_ID;
    private readonly buckets = new Map<string, AgentRunTrace[]>();
    private readonly listeners = new Set<GenerationEventListener>();

    constructor(options: TraceLoggerOptions = {}) {
        const rawMax = options.maxTraces ?? DEFAULT_MAX_TRACES;
        this.maxTraces = Number.isFinite(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : DEFAULT_MAX_TRACES;
        const rawMaxChats = options.maxChats ?? DEFAULT_MAX_CHATS;
        this.maxChats =
            Number.isFinite(rawMaxChats) && rawMaxChats >= 1
                ? Math.floor(rawMaxChats)
                : DEFAULT_MAX_CHATS;
        const rawTotal = options.maxTotalTraces;
        this.maxTotalTraces =
            typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal >= 1
                ? Math.floor(rawTotal)
                : Math.max(DEFAULT_MAX_TOTAL_TRACES, this.maxTraces);
    }

    get capacity(): number {
        return this.maxTraces;
    }

    get size(): number {
        return this.buckets.get(this.activeChatId)?.length ?? 0;
    }

    get totalSize(): number {
        let total = 0;
        for (const bucket of this.buckets.values()) {
            total += bucket.length;
        }
        return total;
    }

    get chatCount(): number {
        return this.buckets.size;
    }

    getActiveChat(): string {
        return this.activeChatId;
    }

    setActiveChat(chatId?: string | null): string {
        this.activeChatId = normalizeChatId(chatId) ?? DEFAULT_CHAT_ID;
        const existing = this.buckets.get(this.activeChatId);
        if (existing) {
            this.buckets.delete(this.activeChatId);
            this.buckets.set(this.activeChatId, existing);
        }
        this.pruneMemory();
        return this.activeChatId;
    }

    private touchBucket(chatId: string): AgentRunTrace[] {
        const existing = this.buckets.get(chatId);
        if (existing) {
            this.buckets.delete(chatId);
            this.buckets.set(chatId, existing);
            return existing;
        }
        const created: AgentRunTrace[] = [];
        this.buckets.set(chatId, created);
        return created;
    }

    private pruneMemory(): void {
        for (const [key, bucket] of Array.from(this.buckets.entries())) {
            while (bucket.length > this.maxTraces) {
                bucket.shift();
            }
            if (bucket.length === 0 && key !== this.activeChatId) {
                this.buckets.delete(key);
            }
        }

        while (this.buckets.size > this.maxChats) {
            let evicted = false;
            for (const key of this.buckets.keys()) {
                if (key !== this.activeChatId) {
                    this.buckets.delete(key);
                    evicted = true;
                    break;
                }
            }
            if (!evicted) {
                break;
            }
        }

        let total = this.totalSize;
        while (total > this.maxTotalTraces) {
            let removed = false;
            for (const [key, bucket] of Array.from(this.buckets.entries())) {
                if (key === this.activeChatId) {
                    continue;
                }
                if (bucket.length > 0) {
                    bucket.shift();
                    total -= 1;
                    removed = true;
                }
                if (bucket.length === 0) {
                    this.buckets.delete(key);
                }
                if (removed) {
                    break;
                }
            }
            if (removed) {
                continue;
            }
            const activeBucket = this.buckets.get(this.activeChatId);
            if (!activeBucket || activeBucket.length === 0) {
                break;
            }
            activeBucket.shift();
            total -= 1;
        }
    }

    /**
     * Record or update an `AgentRunTrace` in its chat-scoped ring buffer.
     * Evicts oldest entries per chat (`maxTraces`) and oldest inactive chats across memory caps.
     */
    recordTrace(trace: AgentRunTrace, emitEvent: boolean = true): AgentRunTrace {
        const snapshot = cloneTrace(trace);
        const bucketId = normalizeChatId(snapshot.chatId) ?? this.activeChatId;
        snapshot.chatId = bucketId;

        const bucket = this.touchBucket(bucketId);
        const existingIndex = bucket.findIndex((item) => item.runId === snapshot.runId);

        if (existingIndex >= 0) {
            const previous = bucket[existingIndex];
            if (previous.status !== 'running' && snapshot.status === 'running') {
                // Move resumed run to the newest end so it stays at the top of `listTraces({ order: 'desc' })`.
                bucket.splice(existingIndex, 1);
                bucket.push(snapshot);
            } else {
                bucket[existingIndex] = snapshot;
            }
        } else {
            bucket.push(snapshot);
            while (bucket.length > this.maxTraces) {
                bucket.shift();
            }
        }

        if (bucketId !== this.activeChatId) {
            const activeBucket = this.buckets.get(this.activeChatId);
            if (activeBucket) {
                this.buckets.delete(this.activeChatId);
                this.buckets.set(this.activeChatId, activeBucket);
            }
        }
        this.pruneMemory();

        if (emitEvent && bucketId === this.activeChatId) {
            this.emit({
                kind: 'trace_recorded',
                chatId: bucketId,
                target: { ...snapshot.target },
                timestamp: snapshot.endedAt ?? snapshot.startedAt ?? Date.now(),
                phase: snapshot.phase,
                runId: snapshot.runId,
                agentProfileId: snapshot.agentProfileId,
                trace: cloneTrace(snapshot),
                ...(snapshot.error ? { error: snapshot.error } : {}),
            });
        }

        return cloneTrace(snapshot);
    }

    /** Retrieve a stored `AgentRunTrace` by `runId` within the active (or specified) chat bucket. */
    getTrace(runId: string, chatId?: string): AgentRunTrace | undefined {
        const bucketId = normalizeChatId(chatId) ?? this.activeChatId;
        const bucket = this.buckets.get(bucketId);
        if (!bucket) {
            return undefined;
        }
        const found = bucket.find((item) => item.runId === runId);
        return found ? cloneTrace(found) : undefined;
    }

    /**
     * Query traces filtered by `chatId` (defaulting to active chat), `target`, `phase`,
     * `agentProfileId`, `status`, or `runId`.
     */
    listTraces(filter: TraceQueryFilter = {}): AgentRunTrace[] {
        const targetMessageId = filter.target?.messageId ?? filter.messageId;
        const targetSwipeId = filter.target?.swipeId ?? filter.swipeId;
        const source = filter.allChats
            ? Array.from(this.buckets.values()).flat()
            : (this.buckets.get(normalizeChatId(filter.chatId) ?? this.activeChatId) ?? []);

        const matched = source.filter((item) => {
            if (targetMessageId !== undefined && item.target.messageId !== targetMessageId) {
                return false;
            }
            if (targetSwipeId !== undefined && item.target.swipeId !== targetSwipeId) {
                return false;
            }
            if (filter.phase !== undefined && item.phase !== filter.phase) {
                return false;
            }
            if (filter.agentProfileId !== undefined && item.agentProfileId !== filter.agentProfileId) {
                return false;
            }
            if (filter.status !== undefined && item.status !== filter.status) {
                return false;
            }
            if (filter.runId !== undefined && item.runId !== filter.runId) {
                return false;
            }
            return true;
        });

        const ordered = filter.order === 'asc' ? matched : [...matched].reverse();
        const sliced =
            filter.limit !== undefined && filter.limit >= 0
                ? ordered.slice(0, filter.limit)
                : ordered;

        return sliced.map(cloneTrace);
    }

    /** Publish a live `GenerationEventPayload` to subscribers if it belongs to the active chat. */
    emit(event: GenerationEventPayload): void {
        if (event.chatId !== undefined) {
            const eventChatId = normalizeChatId(event.chatId) ?? DEFAULT_CHAT_ID;
            if (eventChatId !== this.activeChatId) {
                return;
            }
        }
        if (this.listeners.size === 0) {
            return;
        }
        const payload = cloneEvent(event);
        for (const listener of Array.from(this.listeners)) {
            try {
                listener(payload);
            } catch {
                // Keep event bus resilient against subscriber exceptions.
            }
        }
    }

    /** Subscribe to live `GenerationEventPayload` notifications. */
    subscribe(listener: GenerationEventListener): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    /**
     * Clear traces in the active (or specified) chat bucket, or across all chats if `allChats` is set.
     * Traces whose status is still `running` are never removed, so a clear action cannot
     * drop an in-flight run (it keeps streaming updates into its original slot).
     * Returns the number of traces removed.
     */
    clear(filter?: {
        target?: Partial<MessageTarget>;
        messageId?: number;
        chatId?: string;
        allChats?: boolean;
    }): number {
        if (filter?.allChats) {
            let removed = 0;
            for (const [key, bucket] of Array.from(this.buckets.entries())) {
                const kept = bucket.filter((item) => item.status === 'running');
                removed += bucket.length - kept.length;
                if (kept.length === 0) {
                    this.buckets.delete(key);
                } else {
                    this.buckets.set(key, kept);
                }
            }
            return removed;
        }
        const bucketId = normalizeChatId(filter?.chatId) ?? this.activeChatId;
        const bucket = this.buckets.get(bucketId);
        if (!bucket) {
            return 0;
        }

        const before = bucket.length;
        if (filter === undefined || (filter.target === undefined && filter.messageId === undefined)) {
            const kept = bucket.filter((item) => item.status === 'running');
            if (kept.length === 0) {
                this.buckets.delete(bucketId);
            } else {
                this.buckets.set(bucketId, kept);
            }
            return before - kept.length;
        }

        const msgId = filter.target?.messageId ?? filter.messageId;
        const swipeId = filter.target?.swipeId;

        for (let i = bucket.length - 1; i >= 0; i -= 1) {
            const item = bucket[i];
            if (item.status === 'running') {
                continue;
            }
            const msgMatch = msgId === undefined || item.target.messageId === msgId;
            const swipeMatch = swipeId === undefined || item.target.swipeId === swipeId;
            if (msgMatch && swipeMatch) {
                bucket.splice(i, 1);
            }
        }
        if (bucket.length === 0) {
            this.buckets.delete(bucketId);
        }
        return before - bucket.length;
    }
}
