/**
 * `<context-block>` rendering / parsing and the tolerant `compress_context` range parser.
 *
 * PURE MODULE — no VFS, no host bridge, no DOM.
 *
 * Why a system message instead of an inline `<acp>` tag (bili's approach): the ST-Agentic Layer 1
 * is an append-only, canonically-serialized message array. Rewriting `tool_calls` / `tool_result`
 * bytes in place breaks the byte-identical prefix guarantee and lets a regex/prompt-transform hook
 * see a fabricated tool result. A dedicated `system` header message keeps every untouched message
 * byte-identical and puts the summary in exactly one place that the model treats as instructions.
 */

import type { CanonicalMessage } from '@/core/types';
import {
    MAX_SUMMARY_CHARS,
    parseRef,
    type CompressionBlock,
} from './compression-ledger';

export const CONTEXT_BLOCK_OPEN = '<context-block';
export const CONTEXT_BLOCK_CLOSE = '</context-block>';
export const CONTEXT_BLOCK_RECALL_OPEN = '<context-block-recall';

/** Whether a Layer 1 message is a `<context-block>` header produced by the agentic compactor. */
export function isContextBlockMessage(message: CanonicalMessage): boolean {
    return (
        message.role === 'system'
        && typeof message.content === 'string'
        && message.content.startsWith(CONTEXT_BLOCK_OPEN)
    );
}

/** Whether a message is any compaction header (context block, archive index, or summary). */
export function isAnyCompactionHeader(message: CanonicalMessage): boolean {
    if (message.role !== 'system' || typeof message.content !== 'string') {
        return false;
    }
    const text = message.content;
    return (
        text.startsWith(CONTEXT_BLOCK_OPEN)
        || text.startsWith('<history-archive-index>')
        || text.startsWith('<history-summary')
    );
}

function xmlAttr(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function xmlUnattr(value: string): string {
    return value
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

/** Rough token cost of a block header line, kept in sync with the plan's estimate. */
export function blockHeaderCost(): number {
    return 24;
}

/**
 * Render the header message that replaces a folded range.
 *
 * Deliberately names the *tool* (`decompress_context` / `search_context`) so the model knows the
 * detail is recoverable without having to be told in the system prompt.
 */
export function renderContextBlockMessage(block: CompressionBlock): CanonicalMessage {
    const attrs = [
        `id="${xmlAttr(block.blockId)}"`,
        `refs="${xmlAttr(block.refs.start)}-${xmlAttr(block.refs.end)}"`,
        `msgs="${block.messageCount}"`,
        `tokens="${block.tokensBefore}→${block.tokensAfter}"`,
    ];
    if (block.turnCount > 0) {
        attrs.push(`turns="${block.turnCount}"`);
    }
    const summary = block.summary.trim();
    const content = [
        `${CONTEXT_BLOCK_OPEN} ${attrs.join(' ')}>`,
        summary,
        'Full original text: `decompress_context(blockId: '
        + `"${block.blockId}", mode: "tail"|"inline")` + '` · keyword lookup: `search_context`.',
        CONTEXT_BLOCK_CLOSE,
    ].join('\n');
    return { role: 'system', content };
}

export interface ParsedContextBlockHeader {
    blockId: string;
    refs: { start: string; end: string } | null;
    messageCount: number;
    tokensBefore?: number;
    tokensAfter?: number;
    turnCount?: number;
}

/** Parse the attributes of a header message. Tolerant: unknown/missing attributes are dropped. */
export function parseContextBlockMessage(message: CanonicalMessage): ParsedContextBlockHeader | null {
    if (!isContextBlockMessage(message) || typeof message.content !== 'string') {
        return null;
    }
    const openTagMatch = /^<context-block\b([^>]*)>/i.exec(message.content);
    if (!openTagMatch) {
        return null;
    }
    const attrs = openTagMatch[1];
    const readAttr = (name: string): string | undefined => {
        const match = new RegExp(`${name}="([^"]*)"`, 'i').exec(attrs);
        return match ? xmlUnattr(match[1]) : undefined;
    };
    const blockId = readAttr('id') ?? '';
    const rawRefs = readAttr('refs');
    let refs: { start: string; end: string } | null = null;
    if (rawRefs) {
        const [start, end] = rawRefs.split('-', 2);
        if (parseRef(start ?? '') !== null) {
            refs = { start: start.trim(), end: (end ?? start).trim() };
        }
    }
    const parseNumber = (raw: string | undefined): number | undefined => {
        if (!raw) {
            return undefined;
        }
        const numeric = Number(raw);
        return Number.isFinite(numeric) ? numeric : undefined;
    };
    const tokenMatch = readAttr('tokens');
    const [before, after] = tokenMatch ? tokenMatch.split('→', 2) : [];
    return {
        blockId,
        refs,
        messageCount: parseNumber(readAttr('msgs')) ?? 0,
        ...(parseNumber(before) !== undefined ? { tokensBefore: parseNumber(before) } : {}),
        ...(parseNumber(after) !== undefined ? { tokensAfter: parseNumber(after) } : {}),
        ...(parseNumber(readAttr('turns')) !== undefined
            ? { turnCount: parseNumber(readAttr('turns')) }
            : {}),
    };
}

/** Render a recall envelope for `decompress_context(mode: 'tail')`. */
export function renderRecallMessage(input: {
    blockId: string;
    body: string;
    truncated?: boolean;
}): CanonicalMessage {
    const header = `${CONTEXT_BLOCK_RECALL_OPEN} id="${xmlAttr(input.blockId)}"`
        + `${input.truncated ? ' truncated="true"' : ''}>`;
    return {
        role: 'user',
        content: [
            header,
            input.body,
            CONTEXT_BLOCK_CLOSE,
            '（以上是已折叠区间的原文回填，仅供本轮参考；如需长期保留请重新 compress_context。）',
        ].join('\n'),
    };
}

/** Markdown body of `/history/blocks/bNNNN.md` — full, clean, human-readable original text. */
export function renderBlockArchiveMarkdown(input: {
    block: Pick<CompressionBlock, 'blockId' | 'refs' | 'messageCount' | 'turnCount' | 'summary'>;
    turns: ReadonlyArray<{ messages: readonly { role: string; text: string }[] }>;
}): string {
    const lines: string[] = [
        `# Context Block ${input.block.blockId}`,
        '',
        `- Refs: ${input.block.refs.start}–${input.block.refs.end}`,
        `- Messages: ${input.block.messageCount}`,
        `- Turns: ${input.block.turnCount}`,
        '',
        '## Summary',
        input.block.summary.trim(),
        '',
        '## Original text',
        '',
    ];
    input.turns.forEach((turn, turnIndex) => {
        lines.push(`### Turn ${turnIndex + 1}`);
        for (const message of turn.messages) {
            const label = message.role === 'user'
                ? 'User'
                : message.role === 'assistant'
                    ? 'Assistant'
                    : message.role === 'tool'
                        ? 'Tool'
                        : 'System';
            lines.push(`#### ${label}`);
            lines.push(message.text);
            lines.push('');
        }
    });
    return lines.join('\n').trimEnd() + '\n';
}

/* ------------------------------------------------------------------------------------------------
 * `compress_context` input parsing
 * ---------------------------------------------------------------------------------------------- */

export interface ParsedRange {
    startRef: string;
    endRef: string;
    topic?: string;
    summary: string;
}

export type ParseDiagnosticKind =
    | 'ok'
    | 'empty-input'
    | 'missing-content'
    | 'malformed-json'
    | 'no-valid-ranges';

export interface CompressInputParseResult {
    kind: ParseDiagnosticKind;
    ranges: ParsedRange[];
    diagnostics: string[];
    /** Ranges that were syntactically valid but whose refs could not be parsed. */
    rejected: string[];
}

const RANGE_HEADER_RE = /^\s*(m\d{1,7})\s*[–—−~-]\s*(m\d{1,7})\s*[:：—–-]?\s*(.*)$/i;

function normalizeRefOrNull(raw: string): string | null {
    const numeric = parseRef(raw);
    return numeric === null ? null : formatMref(numeric);
}

function formatMref(numeric: number): string {
    return `m${String(numeric).padStart(5, '0')}`;
}

/** Clamp a summary so a single fold can never re-inflate the context window. */
export function clampSummary(text: string, maxChars = MAX_SUMMARY_CHARS): { text: string; truncated: boolean } {
    const trimmed = text.trim();
    if (trimmed.length <= maxChars) {
        return { text: trimmed, truncated: false };
    }
    return { text: `${trimmed.slice(0, maxChars)}…`, truncated: true };
}

interface RawRangeCandidate {
    startRef: string;
    endRef: string;
    topic?: string;
    body: string;
}

function candidateFromObject(value: unknown): RawRangeCandidate | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return null;
    }
    const record = value as Record<string, unknown>;
    const start = typeof record.start === 'string'
        ? record.start
        : typeof record.start_ref === 'string'
            ? record.start_ref
            : typeof record.from === 'string' ? record.from : '';
    const end = typeof record.end === 'string'
        ? record.end
        : typeof record.end_ref === 'string'
            ? record.end_ref
            : typeof record.to === 'string' ? record.to : '';
    const body = typeof record.summary === 'string'
        ? record.summary
        : typeof record.content === 'string'
            ? record.content
            : typeof record.text === 'string' ? record.text : '';
    if (!start || !end || !body) {
        return null;
    }
    return {
        startRef: start,
        endRef: end,
        ...(typeof record.topic === 'string' ? { topic: record.topic } : {}),
        body,
    };
}

/** Split a header-delimited string into raw candidates. */
function splitHeaderDelimited(content: string): RawRangeCandidate[] {
    const lines = content.split(/\r?\n/);
    const candidates: RawRangeCandidate[] = [];
    let current: { startRef: string; endRef: string; topic?: string; lines: string[] } | null = null;
    const flush = () => {
        if (!current) {
            return;
        }
        candidates.push({
            startRef: current.startRef,
            endRef: current.endRef,
            ...(current.topic ? { topic: current.topic } : {}),
            body: current.lines.join('\n'),
        });
        current = null;
    };
    for (const line of lines) {
        const match = RANGE_HEADER_RE.exec(line);
        if (match) {
            flush();
            const rest = match[3].trim();
            current = {
                startRef: match[1],
                endRef: match[2],
                // `m00001–m00002 some summary` on one line is the most natural way to write a single
                // fold, so the rest of the header line IS the body — not a discarded topic.
                lines: rest ? [rest] : [],
            };
            continue;
        }
        if (current) {
            current.lines.push(line);
        }
    }
    flush();
    return candidates;
}

/**
 * Parse a `compress_context` payload.
 *
 * Accepts, in order: a JSON array of objects, a JSON object with `ranges`, a JSON object describing
 * ONE range, or plain header-delimited text. Malformed JSON is reported (not thrown) so the model
 * can retry with a corrected payload instead of guessing at a stack trace.
 */
export function parseCompressInput(content: string): CompressInputParseResult {
    const diagnostics: string[] = [];
    const rejected: string[] = [];
    const trimmed = content.trim();
    if (!trimmed) {
        return { kind: 'empty-input', ranges: [], diagnostics: ['content is empty'], rejected };
    }

    const candidates: RawRangeCandidate[] = [];
    const looksJson = trimmed.startsWith('[') || trimmed.startsWith('{');
    if (looksJson) {
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                for (const item of parsed) {
                    const candidate = candidateFromObject(item);
                    if (candidate) {
                        candidates.push(candidate);
                    } else {
                        rejected.push(JSON.stringify(item).slice(0, 120));
                    }
                }
            } else if (parsed && typeof parsed === 'object') {
                const record = parsed as Record<string, unknown>;
                if (Array.isArray(record.ranges)) {
                    for (const item of record.ranges) {
                        const candidate = candidateFromObject(item);
                        if (candidate) {
                            candidates.push(candidate);
                        } else {
                            rejected.push(JSON.stringify(item).slice(0, 120));
                        }
                    }
                } else {
                    const single = candidateFromObject(parsed);
                    if (single) {
                        candidates.push(single);
                    }
                }
            }
        } catch (error) {
            diagnostics.push(`malformed JSON (${(error as Error).message}); falling back to header parsing`);
        }
    }

    if (candidates.length === 0) {
        candidates.push(...splitHeaderDelimited(trimmed));
    }

    if (candidates.length === 0) {
        return {
            kind: diagnostics.length > 0 ? 'malformed-json' : 'no-valid-ranges',
            ranges: [],
            diagnostics: diagnostics.length > 0
                ? diagnostics
                : ['没有识别到任何 `m00150–m00220 topic` 形式的区间头'],
            rejected,
        };
    }

    const ranges: ParsedRange[] = [];
    for (const candidate of candidates) {
        const start = normalizeRefOrNull(candidate.startRef);
        const end = normalizeRefOrNull(candidate.endRef);
        if (start === null || end === null) {
            rejected.push(`${candidate.startRef}–${candidate.endRef}`);
            diagnostics.push(`区间 ${candidate.startRef}–${candidate.endRef} 引用格式非法，已跳过`);
            continue;
        }
        const { text, truncated } = clampSummary(candidate.body);
        if (!text) {
            diagnostics.push(`区间 ${start}–${end} 缺少 summary，已跳过`);
            rejected.push(`${start}–${end}`);
            continue;
        }
        if (truncated) {
            diagnostics.push(`区间 ${start}–${end} 摘要超过 ${MAX_SUMMARY_CHARS} 字符，已截断`);
        }
        const startNum = parseRef(start) ?? 0;
        const endNum = parseRef(end) ?? 0;
        const swapped = startNum > endNum;
        if (swapped) {
            diagnostics.push(`区间 ${start}–${end} 方向反转，已自动归一化`);
        }
        ranges.push({
            startRef: swapped ? end : start,
            endRef: swapped ? start : end,
            ...(candidate.topic ? { topic: candidate.topic } : {}),
            summary: text,
        });
    }

    if (ranges.length === 0) {
        return {
            kind: 'no-valid-ranges',
            ranges,
            diagnostics: [...diagnostics, '所有区间都未通过校验'],
            rejected,
        };
    }

    return {
        kind: 'ok',
        ranges: sortRanges(ranges),
        diagnostics,
        rejected,
    };
}

/** Sort by start ref and drop exact duplicates (same range + same summary). */
export function sortRanges(ranges: readonly ParsedRange[]): ParsedRange[] {
    const seen = new Set<string>();
    const unique: ParsedRange[] = [];
    for (const range of ranges) {
        const key = `${range.startRef}-${range.endRef}|${range.summary}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        unique.push(range);
    }
    return unique.sort((a, b) => (parseRef(a.startRef) ?? 0) - (parseRef(b.startRef) ?? 0));
}

/** Merge ranges whose numeric interval touches or overlaps (`m00001-m00010` + `m00005-m00020`). */
export function mergeRanges(ranges: readonly ParsedRange[]): ParsedRange[] {
    const sorted = sortRanges(ranges);
    const merged: ParsedRange[] = [];
    for (const range of sorted) {
        const previous = merged[merged.length - 1];
        if (!previous) {
            merged.push({ ...range });
            continue;
        }
        const prevEnd = parseRef(previous.endRef) ?? 0;
        const start = parseRef(range.startRef) ?? 0;
        if (start <= prevEnd + 1) {
            const end = Math.max(prevEnd, parseRef(range.endRef) ?? 0);
            previous.endRef = formatMref(end);
            const mergedTopic = previous.topic ?? range.topic;
            previous.summary = `${previous.summary.trim()}\n${range.summary.trim()}`.trim();
            if (mergedTopic) {
                previous.topic = mergedTopic;
            }
        } else {
            merged.push({ ...range });
        }
    }
    return merged;
}
