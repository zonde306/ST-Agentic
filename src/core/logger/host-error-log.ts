import type { MessageTarget } from '@/core/types';
import { canonicalClone } from '@/core/utils';

export interface HostErrorRecord {
    id: string;
    timestamp: number;
    chatId?: string;
    source: string;
    phase?: string;
    where?: string;
    mode?: string;
    message: string;
    name: string;
    stack?: string;
    target?: MessageTarget;
    meta?: Record<string, unknown>;
}

export interface HostErrorInput {
    source: string;
    message: string;
    name?: string;
    stack?: string;
    timestamp?: number;
    chatId?: string;
    phase?: string;
    where?: string;
    mode?: string;
    target?: MessageTarget;
    meta?: Record<string, unknown>;
}

export interface HostErrorQuery {
    chatId?: string;
    source?: string;
    limit?: number;
}

export interface DescribedHostError {
    name: string;
    message: string;
    stack?: string;
}

export const DEFAULT_MAX_HOST_ERRORS = 50;
export const DEFAULT_HOST_ERROR_LIMIT = 20;

function cloneRecord(record: HostErrorRecord): HostErrorRecord {
    return canonicalClone(record);
}

/** Normalize an arbitrary thrown value into fields safe for diagnostics. */
export function describeHostError(error: unknown): DescribedHostError {
    if (error instanceof Error) {
        return {
            name: error.name || 'Error',
            message: error.message || error.name || 'Unknown error',
            ...(typeof error.stack === 'string' ? { stack: error.stack } : {}),
        };
    }
    if (error && typeof error === 'object') {
        const record = error as { name?: unknown; message?: unknown; stack?: unknown };
        const message = typeof record.message === 'string'
            ? record.message
            : String(error);
        return {
            name: typeof record.name === 'string' && record.name ? record.name : 'Error',
            message,
            ...(typeof record.stack === 'string' ? { stack: record.stack } : {}),
        };
    }
    return {
        name: 'Error',
        message: String(error),
    };
}

/**
 * Bounded in-memory log of non-fatal host/extension errors (such as ST-Prompt-Template
 * failures) that are otherwise swallowed by SillyTavern's event emitter. Chat-scoped
 * queries keep workbench reads from mixing errors across chats.
 */
export class HostErrorLog {
    private readonly maxEntries: number;
    private entries: HostErrorRecord[] = [];
    private sequence = 0;

    constructor(options: { maxEntries?: number } = {}) {
        const rawMax = options.maxEntries ?? DEFAULT_MAX_HOST_ERRORS;
        this.maxEntries = Number.isFinite(rawMax) && rawMax >= 1
            ? Math.floor(rawMax)
            : DEFAULT_MAX_HOST_ERRORS;
    }

    get size(): number {
        return this.entries.length;
    }

    record(input: HostErrorInput): HostErrorRecord {
        this.sequence += 1;
        const entry: HostErrorRecord = {
            id: `hosterr_${this.sequence}`,
            timestamp: input.timestamp ?? Date.now(),
            ...(input.chatId ? { chatId: input.chatId } : {}),
            source: input.source,
            ...(input.phase ? { phase: input.phase } : {}),
            ...(input.where ? { where: input.where } : {}),
            ...(input.mode ? { mode: input.mode } : {}),
            message: input.message,
            name: input.name || 'Error',
            ...(input.stack ? { stack: input.stack } : {}),
            ...(input.target ? { target: canonicalClone(input.target) } : {}),
            ...(input.meta && Object.keys(input.meta).length > 0
                ? { meta: canonicalClone(input.meta) }
                : {}),
        };
        this.entries.push(entry);
        while (this.entries.length > this.maxEntries) {
            this.entries.shift();
        }
        return cloneRecord(entry);
    }

    /** Return matching errors newest-first. */
    list(query: HostErrorQuery = {}): HostErrorRecord[] {
        let matches = this.entries.filter((entry) => {
            if (query.chatId && entry.chatId !== query.chatId) {
                return false;
            }
            if (query.source && entry.source !== query.source) {
                return false;
            }
            return true;
        });
        const rawLimit = query.limit;
        const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
            ? Math.floor(rawLimit)
            : DEFAULT_HOST_ERROR_LIMIT;
        matches = matches.slice(-limit).reverse();
        return matches.map(cloneRecord);
    }

    clear(): void {
        this.entries = [];
    }
}
