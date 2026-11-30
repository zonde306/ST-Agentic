import { ChatDataStore, DATA_NAMESPACES, worldInfoKey } from '@/core/store';
import type { MessageTarget, RawLoreEntry } from '@/core/types';
import { normalizeVfsPath } from '@/core/utils';
import {
    extractLoreFileMounts,
    getWorldInfoBaseBody,
    unescapeAt,
    type LoreBookEntriesInput,
} from './fs-worldinfo';

const FILE_MACRO_PATTERN = /\{\{file::([^}]+)\}\}/gi;

export interface SyncLoreFileReadOptions {
    /** Snapshot of enabled World Info books or entries (e.g. from `bridge.getCachedLorebooks()`). */
    lorebooks?: LoreBookEntriesInput;
    /** Optional `ChatDataStore` used to resolve `(messageId, swipeId)` overlays in `worldinfo` namespace. */
    store?: ChatDataStore;
    /** Causal message target for branch-safe overlay reads. */
    target?: MessageTarget;
    /** Include staged pending writes when reading from `store` (default `true`). */
    staged?: boolean;
}

export interface CreateSyncLoreFileResolverOptions
    extends Omit<SyncLoreFileReadOptions, 'lorebooks' | 'target'> {
    /** Live provider returning the cached lorebook snapshot map/entries. */
    getLorebooks: () => LoreBookEntriesInput | undefined;
    /** Optional default causal message target when caller omits `target`. */
    defaultTarget?: MessageTarget;
}

/**
 * Synchronously resolve a custom `@@file` VFS mount path for `{{file::/custom/path}}` macros.
 *
 * Returns:
 * - `undefined` when `rawPath` is invalid or does NOT correspond to an active `@@file` mount
 *   (allowing callers such as host `buildSyncVfsReader` to fall through to normal mounts).
 * - `''` when the matching `@@file` mount is write-only (`perm=w`).
 * - The clean body text (leading `@@...` stripped, active branch overlay applied) for `r`/`rw` mounts.
 */
export function resolveLoreFileMountSync(
    rawPath: string,
    options: SyncLoreFileReadOptions,
): string | undefined {
    if (!options.lorebooks) {
        return undefined;
    }

    let normalizedPath: string;
    try {
        normalizedPath = normalizeVfsPath(rawPath.trim());
    } catch {
        return undefined;
    }

    const mounts = extractLoreFileMounts(options.lorebooks);
    const mount = mounts.get(normalizedPath);
    if (!mount) {
        return undefined;
    }

    if (mount.perm === 'w') {
        return '';
    }

    if (options.store) {
        const key = worldInfoKey(mount.entry.world, mount.entry.uid);
        const override = options.staged === false
            ? options.store.get(DATA_NAMESPACES.WORLDINFO, key, { target: options.target })
            : options.store.getPending(DATA_NAMESPACES.WORLDINFO, key, { target: options.target });
        if (override && typeof override.content === 'string') {
            return unescapeAt(override.content);
        }
    }

    return getWorldInfoBaseBody(mount.entry);
}

/**
 * Create a reusable synchronous `@@file` reader function suitable for wiring into
 * `HostBridge` / companion `{{file::/path}}` macro resolution without importing host modules.
 */
export function createSyncLoreFileResolver(
    options: CreateSyncLoreFileResolverOptions,
): (rawPath: string, target?: MessageTarget) => string | undefined {
    return (rawPath: string, targetOverride?: MessageTarget): string | undefined => {
        const lorebooks = options.getLorebooks();
        if (!lorebooks) {
            return undefined;
        }
        return resolveLoreFileMountSync(rawPath, {
            lorebooks,
            store: options.store,
            target: targetOverride ?? options.defaultTarget,
            staged: options.staged,
        });
    };
}

/**
 * Synchronously expand `{{file::/path}}` macros in `text`, consulting `resolveLoreFile`
 * first and optionally falling back to `fallbackResolver` for non-`@@file` paths.
 */
export function expandFileMacrosSync(
    text: string,
    resolveLoreFile: (rawPath: string) => string | undefined,
    fallbackResolver?: (rawPath: string) => string,
): string {
    if (!text || !text.includes('{{')) {
        return text;
    }
    FILE_MACRO_PATTERN.lastIndex = 0;
    return text.replace(FILE_MACRO_PATTERN, (_full, rawPath: string) => {
        const trimmed = String(rawPath ?? '').trim();
        if (!trimmed) {
            return '';
        }
        const hit = resolveLoreFile(trimmed);
        if (hit !== undefined) {
            return hit;
        }
        return fallbackResolver ? fallbackResolver(trimmed) : '';
    });
}

/** Extract a synchronous lorebook snapshot from a `HostBridge` if it exposes cached or in-memory books. */
export function readBridgeLorebooksSync(
    bridge: unknown,
    fallbackCache?: Map<string, RawLoreEntry[]> | null,
): Map<string, RawLoreEntry[]> | null {
    const candidate = bridge as {
        getCachedLorebooks?: () => Map<string, RawLoreEntry[]>;
        lorebooks?: unknown;
    } | null | undefined;

    if (typeof candidate?.getCachedLorebooks === 'function') {
        const cached = candidate.getCachedLorebooks();
        if (cached instanceof Map && cached.size > 0) {
            return cached;
        }
    }

    if (candidate?.lorebooks instanceof Map) {
        return candidate.lorebooks as Map<string, RawLoreEntry[]>;
    }

    return fallbackCache ?? null;
}
