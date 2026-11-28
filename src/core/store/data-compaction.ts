import type { HostBridge } from '@/core/bridge';
import { applyRegexRules, type RegexPipeline } from '@/core/regex';
import {
    type CompactionReport,
    type NamespaceDataMap,
    type RegexRule,
    type StoredDataEntry,
    parseBranchKey,
    toBranchKey,
} from '@/core/types';
import { canonicalStringify } from '@/core/utils';
import {
    type AgenticPersistedData,
    ChatDataStore,
    HOT_WINDOW,
    invalidateHeadIndex,
    isCompactableNamespace,
    readPersistedAgenticData,
} from './chat-data-store';

export interface CompactColdLayersOptions {
    /** When true, computes the full report without mutating metadata or calling save. */
    dryRun?: boolean;
    /** Number of trailing hot messages whose per-swipe layers remain untouched. */
    keepDepth?: number;
    /** Include legacy `cg_data` / `wi_overrides` / `message.variables` inside cold range (default true). */
    includeLegacy?: boolean;
    /** Prune cold `/scratch/**` temporary drafts no longer touched in the hot window (default true). */
    pruneColdScratch?: boolean;
    /** Sanitize legacy `/history/chunk-*.md` archives to remove tool payloads, transient hints & line numbers (default true). */
    sanitizeHistoryChunks?: boolean;
    /** Optional `'compact'` stage regex pipeline/rules applied when sanitizing archived history chunks. */
    regex?: RegexPipeline | readonly RegexRule[];
}

export const DEFAULT_KEEP_DEPTH = 32;

const HISTORY_METADATA_KEY = 'agentic_history';
const HISTORY_CHUNK_FILE_RE = /^chunk-\d+\.md$/i;
const CHUNK_TITLE_RE = /^#\s+Archived History Chunk\s+(\d+)\s*$/i;
const FORMATTED_HEADER_RE = /^\[File:\s+[^\]]+\]$/;
const FORMATTED_FOOTER_RE = /^\[\.\.\.\s+\d+\s+more line\(s\) omitted\.[^\]]*\]$/;
const SEQUENTIAL_NUM_PREFIX_RE = /^(\d+)\|(?: (.*)|$)$/;
const TRANSIENT_XML_TAG_RE =
    /<(lore-hint|side-hint|side-brief|turn-brief|dynamic-reminders|workspace-notice|workspace-instructions-notice|workspace-doc-updates|workspace-shared-updates)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;
const LEGACY_TOOL_CALL_LINE_RE = /^- ToolCall `[^`]+` \([^)]*\): `.*`$/;

const textEncoder = new TextEncoder();

function stripSequentialNumberedLines(text: string): string {
    if (!text) {
        return text;
    }
    let current = text;
    for (let pass = 0; pass < 5; pass += 1) {
        const hasTrailingNewline = current.endsWith('\n');
        const rawLines = current.split('\n');
        const lines = hasTrailingNewline ? rawLines.slice(0, -1) : rawLines;
        if (lines.length === 0) {
            break;
        }
        const firstLine = lines[0].replace(/\r$/, '');
        const hasHeader = FORMATTED_HEADER_RE.test(firstLine);
        const startIdx = hasHeader ? 1 : 0;
        let endIdx = lines.length;
        if (hasHeader && endIdx > startIdx && FORMATTED_FOOTER_RE.test(lines[endIdx - 1].replace(/\r$/, ''))) {
            endIdx -= 1;
        }
        const body = lines.slice(startIdx, endIdx);
        if (body.length === 0 || (!hasHeader && body.length < 2)) {
            break;
        }
        const unwrapped: string[] = [];
        let expected: number | null = null;
        let allMatched = true;
        for (const rawLine of body) {
            const match = SEQUENTIAL_NUM_PREFIX_RE.exec(rawLine.replace(/\r$/, ''));
            if (!match) {
                allMatched = false;
                break;
            }
            const num = Number.parseInt(match[1], 10);
            if (!Number.isFinite(num) || num < 1) {
                allMatched = false;
                break;
            }
            if (expected === null) {
                expected = num;
            } else if (num !== expected) {
                allMatched = false;
                break;
            }
            expected += 1;
            unwrapped.push(match[2] ?? '');
        }
        if (!allMatched) {
            break;
        }
        const joined = unwrapped.join('\n');
        current = hasTrailingNewline ? `${joined}\n` : joined;
    }
    return current;
}

function applyCompactRegex(
    text: string,
    sender: 'user' | 'assistant' | undefined,
    regex?: RegexPipeline | readonly RegexRule[],
): string {
    if (!regex || !text) {
        return text;
    }
    if (Array.isArray(regex)) {
        return regex.length > 0
            ? applyRegexRules(text, regex, { stage: 'compact', sender })
            : text;
    }
    if (typeof (regex as RegexPipeline).run === 'function') {
        return (regex as RegexPipeline).run(text, { stage: 'compact', sender });
    }
    return text;
}

function stripTransientTags(text: string): string {
    return text
        .replace(TRANSIENT_XML_TAG_RE, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Sanitize an archived `/history/chunk-NNN.md` document so it contains only clean
 * user & assistant messages with zero tool calls/results, zero transient Layer 2
 * XML hints, zero accidental line-number prefixes, and optional `'compact'` regex applied.
 */
export function sanitizeHistoryChunkMarkdown(
    markdown: string,
    options: { regex?: RegexPipeline | readonly RegexRule[] } = {},
): string {
    if (!markdown) {
        return markdown;
    }

    const unnumbered = stripSequentialNumberedLines(markdown).replace(/\r\n/g, '\n');
    const rawLines = unnumbered.split('\n');
    const firstNonEmptyIdx = rawLines.findIndex((l) => l.trim().length > 0);
    if (firstNonEmptyIdx < 0) {
        return '';
    }

    const titleMatch = CHUNK_TITLE_RE.exec(rawLines[firstNonEmptyIdx].trim());
    if (!titleMatch) {
        const cleanedPlain = applyCompactRegex(
            stripTransientTags(unnumbered),
            undefined,
            options.regex,
        );
        return stripSequentialNumberedLines(cleanedPlain).trim();
    }

    const chunkDigits = titleMatch[1];
    type SectionKind = 'user' | 'assistant' | 'tool' | 'system';
    interface ParsedSection {
        kind: SectionKind;
        heading: string;
        lines: string[];
    }
    const parsedTurns: ParsedSection[][] = [];
    let currentTurn: ParsedSection[] | null = null;
    let currentSection: ParsedSection | null = null;

    const flushSection = () => {
        if (currentSection && currentTurn) {
            currentTurn.push(currentSection);
        }
        currentSection = null;
    };
    const flushTurn = () => {
        flushSection();
        if (currentTurn) {
            parsedTurns.push(currentTurn);
        }
        currentTurn = null;
    };

    for (let i = firstNonEmptyIdx + 1; i < rawLines.length; i += 1) {
        const line = rawLines[i];
        if (/^##\s+Turn\s+\d+\s*$/i.test(line.trim())) {
            flushTurn();
            currentTurn = [];
            continue;
        }
        if (/^###\s+User(?:\s*\(.*\))?\s*$/.test(line.trim())) {
            if (!currentTurn) {
                currentTurn = [];
            }
            flushSection();
            currentSection = { kind: 'user', heading: line.trim(), lines: [] };
            continue;
        }
        if (/^###\s+Assistant(?:\s*\(.*\))?\s*$/.test(line.trim())) {
            if (!currentTurn) {
                currentTurn = [];
            }
            flushSection();
            currentSection = { kind: 'assistant', heading: line.trim(), lines: [] };
            continue;
        }
        if (/^###\s+Tool Result\b/.test(line.trim())) {
            if (!currentTurn) {
                currentTurn = [];
            }
            flushSection();
            currentSection = { kind: 'tool', heading: line.trim(), lines: [] };
            continue;
        }
        if (/^###\s+System\b/.test(line.trim())) {
            if (!currentTurn) {
                currentTurn = [];
            }
            flushSection();
            currentSection = { kind: 'system', heading: line.trim(), lines: [] };
            continue;
        }
        if (currentSection) {
            currentSection.lines.push(line);
        }
    }
    flushTurn();

    const cleanedTurns: Array<Array<{ heading: string; content: string }>> = [];
    for (const turnSections of parsedTurns) {
        const keptMessages: Array<{ heading: string; content: string }> = [];
        for (const sec of turnSections) {
            if (sec.kind === 'tool' || sec.kind === 'system') {
                continue;
            }
            const filteredLines = sec.kind === 'assistant'
                ? sec.lines.filter((l) => !LEGACY_TOOL_CALL_LINE_RE.test(l.trim()))
                : sec.lines;
            let body = stripSequentialNumberedLines(filteredLines.join('\n'));
            if (sec.kind === 'user') {
                body = stripTransientTags(body);
            }
            body = applyCompactRegex(body, sec.kind, options.regex);
            body = stripSequentialNumberedLines(body).trim();
            if (body) {
                keptMessages.push({ heading: sec.heading, content: body });
            }
        }
        if (keptMessages.length > 0) {
            cleanedTurns.push(keptMessages);
        }
    }

    const totalMessages = cleanedTurns.reduce((acc, t) => acc + t.length, 0);
    const outLines: string[] = [
        `# Archived History Chunk ${chunkDigits}`,
        '',
        `- Turns: ${cleanedTurns.length}`,
        `- Messages: ${totalMessages}`,
        '',
    ];

    cleanedTurns.forEach((msgs, idx) => {
        outLines.push(`## Turn ${idx + 1}`);
        for (const msg of msgs) {
            outLines.push(msg.heading);
            outLines.push(msg.content);
            outLines.push('');
        }
    });

    return outLines.join('\n').trimEnd() + '\n';
}

function isScratchFileKey(key: string): boolean {
    return key.replace(/^\/+/, '').toLowerCase().startsWith('scratch/');
}

function measureUtf8Bytes(value: unknown): number {
    if (value == null) {
        return 0;
    }
    return textEncoder.encode(canonicalStringify(value)).length;
}

function cloneNamespaceDataMap(source: NamespaceDataMap | undefined): NamespaceDataMap {
    const copy: NamespaceDataMap = {};
    if (!source) {
        return copy;
    }
    for (const [ns, entries] of Object.entries(source)) {
        copy[ns] = {};
        for (const [key, entry] of Object.entries(entries)) {
            copy[ns][key] = { ...entry };
        }
    }
    return copy;
}

function cloneLayersMap(
    source: Record<string, NamespaceDataMap> | undefined,
): Record<string, NamespaceDataMap> {
    const copy: Record<string, NamespaceDataMap> = {};
    if (!source) {
        return copy;
    }
    for (const [branchKey, nsMap] of Object.entries(source)) {
        copy[branchKey] = cloneNamespaceDataMap(nsMap);
    }
    return copy;
}

function collectCompactableNamespacesInLayer(
    store: ChatDataStore,
    metadata: Record<string, unknown>,
    chat: ReturnType<HostBridge['getChat']>,
    messageId: number,
    swipeId: number,
    persisted: AgenticPersistedData | null,
    includeLegacy: boolean,
): Set<string> {
    const namespaces = new Set<string>();
    const branchKey = toBranchKey({ messageId, swipeId });
    const agenticLayer = persisted?.layers[branchKey];

    if (agenticLayer) {
        for (const ns of Object.keys(agenticLayer)) {
            if (isCompactableNamespace(ns)) {
                namespaces.add(ns);
            }
        }
    }

    if (includeLegacy) {
        const msg = chat[messageId];
        const swipeInfo = msg?.swipeInfo?.[swipeId];
        if (swipeInfo) {
            for (const ns of Object.keys(swipeInfo.cg_data ?? {})) {
                if (isCompactableNamespace(ns)) {
                    namespaces.add(ns);
                }
            }
            if (swipeInfo.wi_overrides && Object.keys(swipeInfo.wi_overrides).length > 0) {
                namespaces.add('worldinfo');
            }
        }
        const legacyVars = msg?.variables?.[swipeId];
        if (
            legacyVars
            && typeof legacyVars === 'object'
            && !Array.isArray(legacyVars)
            && Object.keys(legacyVars).length > 0
        ) {
            namespaces.add('variables');
        }
    }

    // Keep reference to store used in caller; helper stays pure.
    void store;
    return namespaces;
}

/**
 * Cold-layer physical compactor for `ChatDataStore`.
 *
 * Losslessly flattens cold `[0 .. chat.length - keepDepth)` layered entries along
 * each message's active swipe chain into `metadata.agentic_data.base` (preserving
 * `deleted: true` tombstones), drops cold swipe branches for compactable namespaces,
 * and preserves the trailing `keepDepth` hot window and non-layered `message` overrides.
 */
export class DataCompactor {
    private readonly store: ChatDataStore;

    constructor(private readonly bridge: HostBridge) {
        this.store = new ChatDataStore(bridge);
    }

    /** Current compacted message watermark (`chat[0 .. watermark)` already flattened). */
    getWatermark(): number {
        const persisted = readPersistedAgenticData(this.bridge.getMetadata(), false);
        return persisted?.watermark ?? 0;
    }

    /** Estimated serialized byte size of `metadata.agentic_data`. */
    estimateBytes(): number {
        const persisted = readPersistedAgenticData(this.bridge.getMetadata(), false);
        return measureUtf8Bytes(persisted);
    }

    /** Count total stored entry keys across all active layer branches. */
    countLayers(): number {
        const persisted = readPersistedAgenticData(this.bridge.getMetadata(), false);
        if (!persisted) {
            return 0;
        }
        let count = 0;
        for (const nsMap of Object.values(persisted.layers)) {
            for (const entries of Object.values(nsMap)) {
                count += Object.keys(entries).length;
            }
        }
        return count;
    }

    /**
     * Flatten cold layers older than `keepDepth` into `metadata.agentic_data.base`.
     * Supports `dryRun` for non-mutating byte/layer estimation.
     */
    compactColdLayers(options: CompactColdLayersOptions = {}): CompactionReport {
        const dryRun = options.dryRun === true;
        const keepDepth = Math.max(0, options.keepDepth ?? DEFAULT_KEEP_DEPTH);
        const includeLegacy = options.includeLegacy !== false;
        const pruneColdScratch = options.pruneColdScratch !== false;
        const sanitizeHistoryChunks = options.sanitizeHistoryChunks !== false;

        const chat = this.bridge.getChat();
        const metadata = this.bridge.getMetadata();
        const current = readPersistedAgenticData(metadata, false);
        const previousWatermark = current?.watermark ?? 0;
        const coldEnd = Math.max(0, chat.length - keepDepth);

        const rawHistory = metadata[HISTORY_METADATA_KEY];
        const historyRecord =
            sanitizeHistoryChunks
            && rawHistory
            && typeof rawHistory === 'object'
            && !Array.isArray(rawHistory)
                ? (rawHistory as Record<string, unknown>)
                : null;
        const dirtyHistoryUpdates: Record<string, string> = {};
        if (historyRecord) {
            for (const [key, val] of Object.entries(historyRecord)) {
                if (typeof val !== 'string' || !HISTORY_CHUNK_FILE_RE.test(key)) {
                    continue;
                }
                const sanitized = sanitizeHistoryChunkMarkdown(val, { regex: options.regex });
                if (sanitized !== val) {
                    dirtyHistoryUpdates[key] = sanitized;
                }
            }
        }
        const hasDirtyHistoryChunks = Object.keys(dirtyHistoryUpdates).length > 0;
        const historyBytesBefore = hasDirtyHistoryChunks && historyRecord
            ? measureUtf8Bytes(historyRecord)
            : 0;
        const historyBytesAfter = hasDirtyHistoryChunks && historyRecord
            ? measureUtf8Bytes({ ...historyRecord, ...dirtyHistoryUpdates })
            : 0;

        const estimatedBytesBefore = measureUtf8Bytes(current) + historyBytesBefore;

        const hotScratchKeys = new Set<string>();
        if (pruneColdScratch && coldEnd > 0 && current) {
            for (const branchKey of Object.keys(current.layers)) {
                const parsed = parseBranchKey(branchKey);
                if (!parsed || parsed.messageId < coldEnd) {
                    continue;
                }
                const fileEntries = current.layers[branchKey]?.files;
                if (!fileEntries) {
                    continue;
                }
                for (const key of Object.keys(fileEntries)) {
                    if (isScratchFileKey(key)) {
                        hotScratchKeys.add(key);
                    }
                }
            }
        }

        const hasLingeringColdLayer = current
            ? Object.keys(current.layers).some((branchKey) => {
                const parsed = parseBranchKey(branchKey);
                if (!parsed || parsed.messageId >= coldEnd) {
                    return false;
                }
                return Object.keys(current.layers[branchKey]).some((ns) => isCompactableNamespace(ns));
            })
            : false;

        const hasColdScratchInBase =
            pruneColdScratch && coldEnd > 0 && current?.base?.files
                ? Object.keys(current.base.files).some(
                    (key) => isScratchFileKey(key) && !hotScratchKeys.has(key),
                )
                : false;

        const needsLayerCompaction =
            coldEnd > previousWatermark || hasLingeringColdLayer || hasColdScratchInBase;

        if (!needsLayerCompaction && !hasDirtyHistoryChunks) {
            return {
                dryRun,
                compactedMessages: 0,
                removedLayers: 0,
                flattenedEntries: 0,
                estimatedBytesBefore,
                estimatedBytesAfter: estimatedBytesBefore,
                freedBytes: 0,
                previousWatermark,
                newWatermark: previousWatermark,
                prunedScratchFiles: 0,
            };
        }

        if (!needsLayerCompaction && hasDirtyHistoryChunks && historyRecord) {
            if (!dryRun) {
                for (const [key, val] of Object.entries(dirtyHistoryUpdates)) {
                    historyRecord[key] = val;
                }
                this.bridge.saveChatDebounced();
            }
            const estimatedBytesAfter = measureUtf8Bytes(current) + historyBytesAfter;
            return {
                dryRun,
                compactedMessages: 0,
                removedLayers: 0,
                flattenedEntries: 0,
                estimatedBytesBefore,
                estimatedBytesAfter,
                freedBytes: Math.max(0, estimatedBytesBefore - estimatedBytesAfter),
                previousWatermark,
                newWatermark: previousWatermark,
                prunedScratchFiles: 0,
            };
        }

        const newWatermark = Math.max(previousWatermark, coldEnd);
        const workingBase = cloneNamespaceDataMap(current?.base);
        const workingLayers = cloneLayersMap(current?.layers);

        // 1. Collect newest visible entry per (ns, key) along the active swipe chain
        // in the newly cold range [previousWatermark .. coldEnd), plus any uncompacted
        // agentic_data layers below previousWatermark.
        const collected: Record<string, Record<string, StoredDataEntry>> = {};

        for (let i = coldEnd - 1; i >= 0; --i) {
            const msg = chat[i];
            const swipeId = msg?.swipeId ?? 0;
            const allowLegacyAtI = includeLegacy && i >= previousWatermark;
            const namespaces = collectCompactableNamespacesInLayer(
                this.store,
                metadata,
                chat,
                i,
                swipeId,
                current,
                allowLegacyAtI,
            );

            for (const ns of namespaces) {
                if (!collected[ns]) {
                    collected[ns] = {};
                }
                const entries = allowLegacyAtI
                    ? this.store.readLayerEntries(metadata, chat, i, swipeId, ns)
                    : (current?.layers[toBranchKey({ messageId: i, swipeId })]?.[ns] ?? {});

                for (const [key, entry] of Object.entries(entries)) {
                    if (!Object.hasOwn(collected[ns], key)) {
                        collected[ns][key] = entry.deleted
                            ? { source: entry.source, content: '', deleted: true }
                            : { source: entry.source, content: entry.content };
                    }
                }
            }
        }

        let flattenedEntries = 0;
        const prunedScratchKeys = new Set<string>();
        for (const [ns, entries] of Object.entries(collected)) {
            if (!workingBase[ns]) {
                workingBase[ns] = {};
            }
            for (const [key, entry] of Object.entries(entries)) {
                if (
                    pruneColdScratch
                    && coldEnd > 0
                    && ns === 'files'
                    && isScratchFileKey(key)
                    && !hotScratchKeys.has(key)
                ) {
                    prunedScratchKeys.add(key);
                    delete workingBase[ns][key];
                    continue;
                }
                workingBase[ns][key] = entry;
                flattenedEntries += 1;
            }
        }

        if (pruneColdScratch && coldEnd > 0 && workingBase.files) {
            for (const key of Object.keys(workingBase.files)) {
                if (isScratchFileKey(key) && !hotScratchKeys.has(key)) {
                    delete workingBase.files[key];
                    prunedScratchKeys.add(key);
                }
            }
        }

        // 2. Drop all compactable layers (across ALL swipe branches) below coldEnd.
        let removedLayers = 0;
        for (const branchKey of Object.keys(workingLayers)) {
            const parsed = parseBranchKey(branchKey);
            if (!parsed || parsed.messageId >= coldEnd) {
                continue;
            }
            const layer = workingLayers[branchKey];
            for (const ns of Object.keys(layer)) {
                if (!isCompactableNamespace(ns)) {
                    continue;
                }
                removedLayers += Object.keys(layer[ns]).length;
                delete layer[ns];
            }
            if (Object.keys(layer).length === 0) {
                delete workingLayers[branchKey];
            }
        }

        const nextPersisted: AgenticPersistedData = {
            version: 1,
            watermark: newWatermark,
            base: workingBase,
            layers: workingLayers,
        };

        const estimatedBytesAfter = measureUtf8Bytes(nextPersisted) + historyBytesAfter;
        const freedBytes = Math.max(0, estimatedBytesBefore - estimatedBytesAfter);
        const compactedMessages = Math.max(0, coldEnd - previousWatermark);
        const prunedScratchFiles = prunedScratchKeys.size;

        if (!dryRun) {
            const target = readPersistedAgenticData(metadata, true);
            if (!target) {
                throw new Error('HostBridge.getMetadata() did not return a writable metadata object');
            }
            target.version = 1;
            target.watermark = nextPersisted.watermark;
            target.base = nextPersisted.base;
            target.layers = nextPersisted.layers;

            if (hasDirtyHistoryChunks && historyRecord) {
                for (const [key, val] of Object.entries(dirtyHistoryUpdates)) {
                    historyRecord[key] = val;
                }
            }

            invalidateHeadIndex();
            this.bridge.saveChatDebounced();
        }

        return {
            dryRun,
            compactedMessages,
            removedLayers,
            flattenedEntries,
            estimatedBytesBefore,
            estimatedBytesAfter,
            freedBytes,
            previousWatermark,
            newWatermark,
            prunedScratchFiles,
        };
    }

    /** Convenience helper matching `HOT_WINDOW` minimum when caller wants default safe depth. */
    static get minRecommendedKeepDepth(): number {
        return HOT_WINDOW + 1;
    }
}

/** Functional wrapper around `new DataCompactor(bridge).compactColdLayers(options)`. */
export function compactColdLayers(
    bridge: HostBridge,
    options?: CompactColdLayersOptions,
): CompactionReport {
    return new DataCompactor(bridge).compactColdLayers(options);
}
