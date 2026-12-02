import type { ToolEditOperation, ToolEditRange, ToolEditResult } from '@/core/bridge';
import type { VfsSearchHit } from '@/core/types';
import { VfsError, utf8ByteLength } from './fs-base';

export const DEFAULT_READ_SOFT_MAX_LINES = 200;
export const DEFAULT_READ_SOFT_MAX_BYTES = 24 * 1024;
export const DEFAULT_MAX_CHARS_PER_LINE = 4000;

const MIN_CHAR_LIMIT = 200;
const MAX_CHAR_LIMIT = 20_000;
const MAX_CONTEXT_LINES = 10;
const SNIPPET_MAX_CHARS = 200;
const CONTEXT_LINE_MAX_CHARS = 240;
const HEADER_FOOTER_RESERVE_BYTES = 360;

export interface GrepLinesParams {
    path: string;
    title?: string;
    content: string;
    query: string;
    caseSensitive: boolean;
    regex: boolean;
    lineOffset?: number;
    totalLines?: number;
    contextLines?: number;
    maxMatches?: number;
    matchedTerms?: string[];
}

export interface FormatReadOptions {
    path: string;
    rawContent: string;
    startLine?: number;
    endLine?: number;
    lineNumbers?: boolean;
    charOffset?: number;
    charLimit?: number;
    softMaxLines?: number;
    softMaxBytes?: number;
}

export interface FormattedReadResult {
    text: string;
    totalLines: number;
    totalBytes: number;
    shownStartLine: number;
    shownEndLine: number;
    hasMore: boolean;
    truncated: boolean;
    coveredFullFile: boolean;
}

export interface ApplyTextEditsParams {
    path: string;
    content: string;
    edits: readonly ToolEditOperation[];
    lineOffset?: number;
    readonlyHeaderLabel?: string;
}

export interface ApplyTextEditsResult extends ToolEditResult {
    updatedContent?: string;
}

/** Normalize single or batch edit arguments into `ToolEditOperation[]`. */
export function resolveEditOperations(
    oldText: string,
    newText: string,
    opts?: {
        startLine?: number;
        endLine?: number;
        replaceAll?: boolean;
        edits?: readonly ToolEditOperation[];
    },
): readonly ToolEditOperation[] {
    if (opts?.edits && opts.edits.length > 0) {
        return opts.edits;
    }
    return [
        {
            search: oldText,
            replace: newText,
            ...(opts?.startLine !== undefined ? { startLine: opts.startLine } : {}),
            ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
            ...(opts?.replaceAll !== undefined ? { replaceAll: opts.replaceAll } : {}),
        },
    ];
}

/** Count 1-based lines in `text` (empty string has 0 lines). */
export function countLines(text: string): number {
    if (!text) {
        return 0;
    }
    let count = 1;
    for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10) {
            count += 1;
        }
    }
    return count;
}

/** Return 1-based line number for a 0-based character offset in `text`. */
export function lineNumberAtOffset(text: string, charOffset: number): number {
    const limit = Math.max(0, Math.min(charOffset, text.length));
    let line = 1;
    for (let i = 0; i < limit; i += 1) {
        if (text.charCodeAt(i) === 10) {
            line += 1;
        }
    }
    return line;
}

/** Format byte size compactly for read_file headers. */
export function formatByteSize(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function stripTrailingCr(line: string): string {
    return line.endsWith('\r') ? line.slice(0, -1) : line;
}

const FORMATTED_FILE_HEADER_RE = /^\[File:\s+[^\]]+\]$/;
const FORMATTED_FILE_FOOTER_RE = /^\[\.\.\.\s+\d+\s+more line\(s\) omitted\.[^\]]*\]$/;
const SEQUENTIAL_LINE_PREFIX_RE = /^(\d+)\|(?: (.*)|$)$/;

function unwrapSingleFormattedLineLayer(text: string): { text: string; changed: boolean } {
    if (!text) {
        return { text, changed: false };
    }

    const hasTrailingNewline = text.endsWith('\n');
    const rawLines = text.split('\n');
    const lines = hasTrailingNewline ? rawLines.slice(0, -1) : rawLines;
    if (lines.length === 0) {
        return { text, changed: false };
    }

    const firstClean = stripTrailingCr(lines[0]);
    const hasFileHeader = FORMATTED_FILE_HEADER_RE.test(firstClean);

    const bodyStart = hasFileHeader ? 1 : 0;
    let bodyEnd = lines.length;
    if (hasFileHeader && bodyEnd > bodyStart) {
        const lastClean = stripTrailingCr(lines[bodyEnd - 1]);
        if (FORMATTED_FILE_FOOTER_RE.test(lastClean)) {
            bodyEnd -= 1;
        }
    }

    const bodyLines = lines.slice(bodyStart, bodyEnd);
    if (bodyLines.length === 0) {
        return { text, changed: false };
    }

    // Without a [File: ...] envelope header, require at least 2 sequential numbered lines
    // so legitimate single-line prose or markdown content is never modified.
    if (!hasFileHeader && bodyLines.length < 2) {
        return { text, changed: false };
    }

    const strippedBody: string[] = [];
    let expectedLineNum: number | null = null;
    for (const rawLine of bodyLines) {
        const clean = stripTrailingCr(rawLine);
        const match = SEQUENTIAL_LINE_PREFIX_RE.exec(clean);
        if (!match) {
            return { text, changed: false };
        }
        const num = Number.parseInt(match[1], 10);
        if (!Number.isFinite(num) || num < 1) {
            return { text, changed: false };
        }
        if (expectedLineNum === null) {
            expectedLineNum = num;
        } else if (num !== expectedLineNum) {
            return { text, changed: false };
        }
        expectedLineNum += 1;
        strippedBody.push(match[2] ?? '');
    }

    const joined = strippedBody.join('\n');
    return {
        text: hasTrailingNewline ? `${joined}\n` : joined,
        changed: true,
    };
}

/**
 * Strip accidental `formatFileReadResult` envelopes (`[File: ...]` + sequential `N| `
 * prefixes) or full-document sequential `1| `, `2| `, ... line-number prefixes so
 * formatting/reading archived chunks never produces double line numbers (`1| 1| ...`).
 */
export function stripFormattedReadLineNumbers(text: string): string {
    if (!text) {
        return text;
    }
    let current = text;
    for (let pass = 0; pass < 5; pass += 1) {
        const next = unwrapSingleFormattedLineLayer(current);
        if (!next.changed) {
            break;
        }
        current = next.text;
    }
    return current;
}

function clampSurrogateStart(text: string, index: number): number {
    if (index <= 0 || index >= text.length) {
        return Math.max(0, Math.min(index, text.length));
    }
    const code = text.charCodeAt(index);
    if (code >= 0xdc00 && code <= 0xdfff) {
        return index + 1;
    }
    return index;
}

function clampSurrogateEnd(text: string, index: number): number {
    if (index <= 0 || index >= text.length) {
        return Math.max(0, Math.min(index, text.length));
    }
    const code = text.charCodeAt(index - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
        return index - 1;
    }
    return index;
}

function sliceSafe(text: string, rawStart: number, rawEnd: number): string {
    const start = clampSurrogateStart(text, Math.max(0, rawStart));
    const end = clampSurrogateEnd(text, Math.min(text.length, rawEnd));
    if (end <= start) {
        return '';
    }
    return text.slice(start, end);
}

function truncateToUtf8BytesSafe(text: string, maxBytes: number): string {
    if (maxBytes <= 0 || !text) {
        return '';
    }
    if (utf8ByteLength(text) <= maxBytes) {
        return text;
    }
    let low = 0;
    let high = text.length;
    while (low < high) {
        const mid = (low + high + 1) >> 1;
        const end = clampSurrogateEnd(text, mid);
        if (utf8ByteLength(text.slice(0, end)) <= maxBytes) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    return text.slice(0, clampSurrogateEnd(text, low));
}

function truncateContextLine(rawLine: string, maxChars: number = CONTEXT_LINE_MAX_CHARS): string {
    const line = stripTrailingCr(rawLine);
    if (line.length <= maxChars) {
        return line;
    }
    const sliced = sliceSafe(line, 0, Math.max(1, maxChars - 3)).trimEnd();
    return `${sliced}...`;
}

/**
 * Extract a snippet from `line` centered around `[matchStart, matchStart + matchLen]`,
 * ensuring the matched region remains visible even on multi-thousand-character lines.
 */
export function extractCenteredSnippet(
    rawLine: string,
    matchStart: number,
    matchLen: number,
    maxChars: number = SNIPPET_MAX_CHARS,
): string {
    const line = stripTrailingCr(rawLine);
    const trimmed = line.trim();
    if (trimmed.length <= maxChars) {
        return trimmed;
    }

    const safeStart = Math.max(0, Math.min(matchStart, line.length));
    const safeLen = Math.max(0, Math.min(matchLen, line.length - safeStart));
    const matchEnd = safeStart + safeLen;

    let windowStart = 0;
    let windowEnd = Math.min(line.length, maxChars);

    if (safeLen >= maxChars) {
        windowStart = safeStart;
        windowEnd = Math.min(line.length, safeStart + maxChars);
    } else {
        const matchCenter = safeStart + Math.floor(safeLen / 2);
        windowStart = Math.max(0, matchCenter - Math.floor(maxChars / 2));
        windowEnd = windowStart + maxChars;
        if (windowEnd > line.length) {
            windowEnd = line.length;
            windowStart = Math.max(0, windowEnd - maxChars);
        }
        // Guarantee the match start is inside the window.
        if (safeStart < windowStart) {
            windowStart = safeStart;
            windowEnd = Math.min(line.length, windowStart + maxChars);
        } else if (matchEnd > windowEnd && safeLen < maxChars) {
            windowEnd = Math.min(line.length, matchEnd + 16);
            windowStart = Math.max(0, windowEnd - maxChars);
        }
    }

    const body = sliceSafe(line, windowStart, windowEnd);
    const leftTrimmed = windowStart === 0 ? body.trimStart() : body;
    const finalBody = windowEnd === line.length ? leftTrimmed.trimEnd() : leftTrimmed;
    return `${windowStart > 0 ? '...' : ''}${finalBody}${windowEnd < line.length ? '...' : ''}`;
}

/**
 * Search `params.content` line-by-line, returning 1-based line numbers, centered
 * snippets, total line count, and optional formatted surrounding context lines.
 */
export function grepLinesInText(params: GrepLinesParams): VfsSearchHit[] {
    if (!params.query) {
        return [];
    }

    const lineOffset = Math.max(0, Math.floor(params.lineOffset ?? 0));
    const ctxCount = Math.max(0, Math.min(MAX_CONTEXT_LINES, Math.floor(params.contextLines ?? 0)));
    const maxMatches = Math.max(1, Math.floor(params.maxMatches ?? 100));

    let findMatch: (line: string) => { index: number; length: number } | null;
    if (params.regex) {
        let re: RegExp;
        try {
            re = new RegExp(params.query, params.caseSensitive ? '' : 'i');
        } catch (error) {
            throw new VfsError(
                `Invalid grep regex: ${(error as Error).message}`,
                'EINVAL',
                params.path,
            );
        }
        findMatch = (line) => {
            const match = re.exec(line);
            if (!match) {
                return null;
            }
            return { index: match.index, length: match[0].length };
        };
    } else {
        const needle = params.caseSensitive ? params.query : params.query.toLowerCase();
        findMatch = (line) => {
            const haystack = params.caseSensitive ? line : line.toLowerCase();
            const idx = haystack.indexOf(needle);
            return idx >= 0 ? { index: idx, length: needle.length } : null;
        };
    }

    if (!params.content) {
        return [];
    }

    const lines = params.content.split('\n');
    const totalLines = params.totalLines ?? (lines.length + lineOffset);
    const hits: VfsSearchHit[] = [];

    for (let idx = 0; idx < lines.length; idx += 1) {
        const cleanLine = stripTrailingCr(lines[idx]);
        const match = findMatch(cleanLine);
        if (!match) {
            continue;
        }

        const lineNum = idx + 1 + lineOffset;
        const snippet = extractCenteredSnippet(cleanLine, match.index, match.length, SNIPPET_MAX_CHARS);

        let context: string[] | undefined;
        if (ctxCount > 0) {
            context = [];
            const startIdx = Math.max(0, idx - ctxCount);
            const endIdx = Math.min(lines.length - 1, idx + ctxCount);
            for (let j = startIdx; j <= endIdx; j += 1) {
                const ctxLineNum = j + 1 + lineOffset;
                if (j === idx) {
                    const centered = extractCenteredSnippet(
                        cleanLine,
                        match.index,
                        match.length,
                        CONTEXT_LINE_MAX_CHARS,
                    );
                    context.push(`>${ctxLineNum}| ${centered}`);
                } else {
                    context.push(` ${ctxLineNum}| ${truncateContextLine(lines[j], CONTEXT_LINE_MAX_CHARS)}`);
                }
            }
        }

        hits.push({
            path: params.path,
            score: 1,
            ...(params.title !== undefined ? { title: params.title } : {}),
            line: lineNum,
            totalLines,
            snippet,
            ...(context ? { context } : {}),
            ...(params.matchedTerms ? { matchedTerms: [...params.matchedTerms] } : {}),
        });

        if (hits.length >= maxMatches) {
            return hits;
        }
    }

    return hits;
}

/**
 * Format a file (or line slice) for LLM consumption with metadata header,
 * optional `N| ` line prefixes, soft line/byte pagination, and long-line slicing.
 */
export function formatFileReadResult(options: FormatReadOptions): FormattedReadResult {
    const rawContent = options.rawContent ?? '';
    const totalBytes = utf8ByteLength(rawContent);
    const totalLines = countLines(rawContent);
    const showLineNumbers = options.lineNumbers !== false;
    const softMaxLines = Math.max(1, Math.floor(options.softMaxLines ?? DEFAULT_READ_SOFT_MAX_LINES));
    const softMaxBytes = Math.max(1024, Math.floor(options.softMaxBytes ?? DEFAULT_READ_SOFT_MAX_BYTES));
    const charOffset = Math.max(0, Math.floor(options.charOffset ?? 0));
    const charLimit = Math.max(
        MIN_CHAR_LIMIT,
        Math.min(MAX_CHAR_LIMIT, Math.floor(options.charLimit ?? DEFAULT_MAX_CHARS_PER_LINE)),
    );

    if (totalLines === 0) {
        return {
            text: `[File: ${options.path} | 0 lines | 0 B | empty]`,
            totalLines: 0,
            totalBytes: 0,
            shownStartLine: 0,
            shownEndLine: 0,
            hasMore: false,
            truncated: false,
            coveredFullFile: true,
        };
    }

    const lines = rawContent.split('\n');
    const hasExplicitRange = options.startLine !== undefined || options.endLine !== undefined;
    const effectiveStart = options.startLine !== undefined
        ? Math.max(1, Math.floor(options.startLine))
        : 1;

    if (effectiveStart > totalLines) {
        return {
            text: `[File: ${options.path} | total ${totalLines} lines | ${formatByteSize(totalBytes)} | start_line=${effectiveStart} is past end of file]`,
            totalLines,
            totalBytes,
            shownStartLine: totalLines,
            shownEndLine: totalLines,
            hasMore: false,
            truncated: false,
            coveredFullFile: false,
        };
    }

    let requestedEnd: number;
    let hitSoftLineCap = false;
    if (!hasExplicitRange) {
        requestedEnd = Math.min(totalLines, effectiveStart + softMaxLines - 1);
        hitSoftLineCap = totalLines > requestedEnd;
    } else {
        requestedEnd = options.endLine !== undefined
            ? Math.min(totalLines, Math.floor(options.endLine))
            : totalLines;
    }

    const contentByteBudget = Math.max(512, softMaxBytes - HEADER_FOOTER_RESERVE_BYTES);
    const formattedLines: string[] = [];
    let accumulatedBytes = 0;
    let shownEndLine = effectiveStart - 1;
    let byteTruncated = false;
    let lineCharTruncated = false;

    for (let lineNum = effectiveStart; lineNum <= requestedEnd; lineNum += 1) {
        const cleanLine = stripTrailingCr(lines[lineNum - 1] ?? '');
        const prefix = showLineNumbers ? `${lineNum}| ` : '';

        let bodySlice = '';
        let suffix = '';
        const clampedOffset = Math.min(charOffset, cleanLine.length);

        if (cleanLine.length > 0 && clampedOffset < cleanLine.length) {
            const rawSlice = sliceSafe(cleanLine, clampedOffset, clampedOffset + charLimit);
            let actualEnd = clampedOffset + rawSlice.length;
            bodySlice = rawSlice;

            const remainingBudget = contentByteBudget - accumulatedBytes - utf8ByteLength(prefix);
            if (formattedLines.length === 0 && remainingBudget > 128 && utf8ByteLength(bodySlice) > remainingBudget - 96) {
                bodySlice = truncateToUtf8BytesSafe(bodySlice, Math.max(64, remainingBudget - 96));
                actualEnd = clampedOffset + bodySlice.length;
            }

            if (clampedOffset > 0 || actualEnd < cleanLine.length) {
                lineCharTruncated = true;
                suffix = actualEnd < cleanLine.length
                    ? ` ... [line ${lineNum} chars ${clampedOffset + 1}-${actualEnd} of ${cleanLine.length}; pass start_line=${lineNum}, end_line=${lineNum}, char_offset=${actualEnd} to continue]`
                    : ` ... [line ${lineNum} chars ${clampedOffset + 1}-${actualEnd} of ${cleanLine.length}]`;
            }
        } else if (charOffset > 0 && cleanLine.length > 0) {
            lineCharTruncated = true;
            suffix = `[line ${lineNum} has ${cleanLine.length} chars; char_offset=${charOffset} is at end of line]`;
        }

        const renderedLine = `${prefix}${bodySlice}${suffix}`;
        const lineBytes = utf8ByteLength(renderedLine) + (formattedLines.length > 0 ? 1 : 0);

        if (formattedLines.length > 0 && accumulatedBytes + lineBytes > contentByteBudget) {
            byteTruncated = true;
            break;
        }

        formattedLines.push(renderedLine);
        accumulatedBytes += lineBytes;
        shownEndLine = lineNum;
    }

    const hasMore = shownEndLine < totalLines;
    const truncated = (hasMore && (hitSoftLineCap || byteTruncated)) || lineCharTruncated || byteTruncated;
    const coveredFullFile =
        effectiveStart === 1
        && shownEndLine === totalLines
        && !lineCharTruncated
        && !byteTruncated
        && charOffset === 0;

    const nextStart = shownEndLine + 1;
    const nextEnd = Math.min(totalLines, shownEndLine + softMaxLines);
    const headerParts = [
        `File: ${options.path}`,
        `lines ${effectiveStart}-${shownEndLine} of ${totalLines}`,
        formatByteSize(totalBytes),
    ];
    if (truncated) {
        headerParts.push('truncated');
    }
    if (hasMore) {
        headerParts.push(`next: start_line=${nextStart}, end_line=${nextEnd}`);
    }

    const outputParts = [`[${headerParts.join(' | ')}]`, ...formattedLines];
    if (hasMore && (hitSoftLineCap || byteTruncated)) {
        outputParts.push(
            `[... ${totalLines - shownEndLine} more line(s) omitted. Use read_file(path="${options.path}", start_line=${nextStart}, end_line=${nextEnd}) or grep_search(query=..., path_prefix="${options.path}") to jump directly.]`,
        );
    }

    return {
        text: outputParts.join('\n'),
        totalLines,
        totalBytes,
        shownStartLine: effectiveStart,
        shownEndLine,
        hasMore,
        truncated,
        coveredFullFile,
    };
}

function buildLineStarts(content: string): number[] {
    if (!content) {
        return [];
    }
    const starts: number[] = [0];
    for (let i = 0; i < content.length; i += 1) {
        if (content.charCodeAt(i) === 10) {
            starts.push(i + 1);
        }
    }
    return starts;
}

function lineAtOffsetFromStarts(lineStarts: readonly number[], charOffset: number): number {
    if (lineStarts.length === 0) {
        return 1;
    }
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        if (lineStarts[mid] <= charOffset) {
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }
    return Math.max(1, high + 1);
}

function countNewlines(text: string): number {
    let count = 0;
    for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10) {
            count += 1;
        }
    }
    return count;
}

function findAllOccurrences(haystack: string, needle: string, baseOffset: number): number[] {
    const indices: number[] = [];
    if (!needle) {
        return indices;
    }
    let cursor = 0;
    while (cursor <= haystack.length - needle.length) {
        const idx = haystack.indexOf(needle, cursor);
        if (idx < 0) {
            break;
        }
        indices.push(baseOffset + idx);
        cursor = idx + needle.length;
    }
    return indices;
}

function stripReadLineNumberPrefixes(snippet: string): string {
    return snippet
        .split('\n')
        .map((line) => line.replace(/^\s*>?\d+\|\s?/, ''))
        .join('\n');
}

const MAX_REPORTED_BATCH_ISSUES = 10;
const MAX_REPORTED_OVERLAPS = 5;
const MIN_NEAR_MATCH_SCORE = 0.55;
const MAX_FUZZY_SCAN_BYTES = 512 * 1024;
const MAX_MULTILINE_SCAN_LINES = 5000;
const MAX_DIFF_SLICE_CHARS = 40;
const MAX_ACTUAL_CONTEXT_CHARS = 120;

function formatInlinePreview(text: string, maxChars: number = 60): string {
    if (text.length <= maxChars) {
        return JSON.stringify(text);
    }
    return `${JSON.stringify(sliceSafe(text, 0, Math.max(1, maxChars)))}...`;
}

function normalizeEol(text: string): string {
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function normalizeWs(text: string): string {
    return text.trim().replace(/\s+/g, ' ');
}

const PUNCTUATION_NORMALIZE_MAP: Record<string, string> = {
    '\u201c': '"',
    '\u201d': '"',
    '\u2018': "'",
    '\u2019': "'",
    '\uff0c': ',',
    '\u3002': '.',
    '\uff1a': ':',
    '\uff1b': ';',
    '\uff01': '!',
    '\uff1f': '?',
    '\uff08': '(',
    '\uff09': ')',
    '\u3010': '[',
    '\u3011': ']',
    '\u2026': '...',
    '\u2014': '--',
    '\u3000': ' ',
};

function normalizePunctuation(text: string): string {
    let out = '';
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        out += PUNCTUATION_NORMALIZE_MAP[ch] ?? ch;
    }
    return out;
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function bigramDice(a: string, b: string): number {
    const sa = sliceSafe(a, 0, 400);
    const sb = sliceSafe(b, 0, 400);
    if (sa === sb) {
        return 1;
    }
    if (!sa || !sb) {
        return 0;
    }
    if (sa.length < 2 || sb.length < 2) {
        return sa.includes(sb) || sb.includes(sa) ? 0.6 : 0;
    }
    const counts = new Map<string, number>();
    for (let i = 0; i < sa.length - 1; i += 1) {
        const bg = sa.slice(i, i + 2);
        counts.set(bg, (counts.get(bg) ?? 0) + 1);
    }
    let shared = 0;
    for (let i = 0; i < sb.length - 1; i += 1) {
        const bg = sb.slice(i, i + 2);
        const cur = counts.get(bg) ?? 0;
        if (cur > 0) {
            shared += 1;
            counts.set(bg, cur - 1);
        }
    }
    return (2 * shared) / (sa.length - 1 + (sb.length - 1));
}

function describeStringDiff(expected: string, actual: string): string {
    const minLen = Math.min(expected.length, actual.length);
    let prefixLen = 0;
    while (prefixLen < minLen && expected.charCodeAt(prefixLen) === actual.charCodeAt(prefixLen)) {
        prefixLen += 1;
    }
    if (prefixLen > 0) {
        const prevCode = expected.charCodeAt(prefixLen - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
            prefixLen -= 1;
        }
    }

    let suffixLen = 0;
    const maxSuffix = minLen - prefixLen;
    while (
        suffixLen < maxSuffix &&
        expected.charCodeAt(expected.length - 1 - suffixLen) ===
            actual.charCodeAt(actual.length - 1 - suffixLen)
    ) {
        suffixLen += 1;
    }
    if (suffixLen > 0) {
        const firstSuffixCode = expected.charCodeAt(expected.length - suffixLen);
        if (firstSuffixCode >= 0xdc00 && firstSuffixCode <= 0xdfff) {
            suffixLen -= 1;
        }
    }

    const expDiff = expected.slice(prefixLen, expected.length - suffixLen);
    const actDiff = actual.slice(prefixLen, actual.length - suffixLen);
    const diffCol = prefixLen + 1;

    let label = 'diff';
    if (normalizeWs(expected) === normalizeWs(actual)) {
        label = 'whitespace differs';
    } else if (expected.toLowerCase() === actual.toLowerCase()) {
        label = 'case differs';
    } else if (normalizePunctuation(expected) === normalizePunctuation(actual)) {
        label = 'punctuation differs';
    }

    let diffPair: string;
    if (expDiff === '') {
        diffPair = `missing ${formatInlinePreview(actDiff, MAX_DIFF_SLICE_CHARS)}`;
    } else if (actDiff === '') {
        diffPair = `extra ${formatInlinePreview(expDiff, MAX_DIFF_SLICE_CHARS)}`;
    } else {
        diffPair = `search ${formatInlinePreview(expDiff, MAX_DIFF_SLICE_CHARS)} vs file ${formatInlinePreview(actDiff, MAX_DIFF_SLICE_CHARS)}`;
    }

    let actualWindow: string;
    if (actual.length <= MAX_ACTUAL_CONTEXT_CHARS) {
        actualWindow = JSON.stringify(actual);
    } else {
        const actDiffEnd = actual.length - suffixLen;
        let winStart = Math.max(0, prefixLen - 20);
        let winEnd = Math.min(actual.length, Math.max(actDiffEnd + 20, winStart + MAX_ACTUAL_CONTEXT_CHARS));
        if (winEnd - winStart > MAX_ACTUAL_CONTEXT_CHARS) {
            winEnd = winStart + MAX_ACTUAL_CONTEXT_CHARS;
        }
        if (winEnd === actual.length && winEnd - winStart < MAX_ACTUAL_CONTEXT_CHARS) {
            winStart = Math.max(0, winEnd - MAX_ACTUAL_CONTEXT_CHARS);
        }
        const sliced = sliceSafe(actual, winStart, winEnd);
        const lead = winStart > 0 ? '...' : '';
        const trail = winEnd < actual.length ? '...' : '';
        actualWindow = `${lead}${JSON.stringify(sliced)}${trail}`;
    }

    return `${label} at char ${diffCol} (${diffPair}); actual: ${actualWindow}`;
}

function commonPrefixLen(a: string, aStart: number, b: string): number {
    const limit = Math.min(a.length - aStart, b.length);
    let i = 0;
    while (i < limit && a.charCodeAt(aStart + i) === b.charCodeAt(i)) {
        i += 1;
    }
    return i;
}

function commonSuffixLen(a: string, aStart: number, aEnd: number, b: string): number {
    const limit = Math.min(aEnd - aStart, b.length);
    let i = 0;
    while (i < limit && a.charCodeAt(aEnd - 1 - i) === b.charCodeAt(b.length - 1 - i)) {
        i += 1;
    }
    return i;
}

function scoreSingleLineCandidate(search: string, actualSub: string): number {
    if (!actualSub) {
        return 0;
    }
    if (
        normalizeWs(search) === normalizeWs(actualSub) ||
        normalizePunctuation(search) === normalizePunctuation(actualSub)
    ) {
        return 0.99;
    }
    return bigramDice(search, actualSub);
}

function extractAlignedSubstring(rawLine: string, search: string, relStart: number): string {
    if (rawLine.length <= search.length + 12 && relStart <= 6) {
        return rawLine;
    }

    const clampedStart = Math.max(0, Math.min(rawLine.length, relStart));
    const minLeft = Math.max(0, clampedStart - 16);
    const maxLeft = Math.min(rawLine.length, clampedStart + 16);
    let bestA = clampedStart;
    let bestPrefix = 1;
    for (let a = minLeft; a <= maxLeft; a += 1) {
        const pref = commonPrefixLen(rawLine, a, search);
        if (pref >= 2 && pref > bestPrefix) {
            bestPrefix = pref;
            bestA = a;
        }
    }

    const expectedEnd = bestA + search.length;
    const minRight = Math.max(bestA, expectedEnd - 16);
    const maxRight = Math.min(rawLine.length, expectedEnd + 16);
    let bestB = Math.min(rawLine.length, expectedEnd);
    let bestSuffix = 1;
    for (let b = minRight; b <= maxRight; b += 1) {
        const suff = commonSuffixLen(rawLine, bestA, b, search);
        if (suff >= 2 && suff > bestSuffix) {
            bestSuffix = suff;
            bestB = b;
        }
    }

    return sliceSafe(rawLine, bestA, bestB);
}

function findPunctuationNormalizedSubstring(rawLine: string, search: string): string | null {
    const normSearch = normalizePunctuation(search);
    if (!normSearch) {
        return null;
    }
    const normPieces: string[] = [];
    const origStarts: number[] = [];
    let normFull = '';
    for (let i = 0; i < rawLine.length; i += 1) {
        const piece = PUNCTUATION_NORMALIZE_MAP[rawLine[i]] ?? rawLine[i];
        for (let k = 0; k < piece.length; k += 1) {
            normPieces.push(piece[k]);
            origStarts.push(i);
        }
        normFull += piece;
    }
    const idx = normFull.indexOf(normSearch);
    if (idx < 0) {
        return null;
    }
    const startOrig = origStarts[idx] ?? 0;
    const endNormIdx = idx + normSearch.length - 1;
    const endOrig = (origStarts[endNormIdx] ?? rawLine.length - 1) + 1;
    return sliceSafe(rawLine, startOrig, endOrig);
}

interface SingleLineMatchCandidate {
    lineNum: number;
    actual: string;
    score: number;
}

function findClosestSingleLineMatch(
    search: string,
    regionSlice: string,
    regionStartOffset: number,
    lines: readonly string[],
    lineStarts: readonly number[],
    lineOffset: number,
    bodyStart: number,
    bodyEnd: number | undefined,
): SingleLineMatchCandidate | null {
    if (!search || !regionSlice || regionSlice.length > MAX_FUZZY_SCAN_BYTES) {
        return null;
    }

    // Fast path 1: case-insensitive exact match
    if (search.toLowerCase() !== search.toUpperCase()) {
        const lowerRegion = regionSlice.toLowerCase();
        if (lowerRegion.length === regionSlice.length) {
            const lowerIdx = lowerRegion.indexOf(search.toLowerCase());
            if (lowerIdx >= 0) {
                return {
                    lineNum: lineAtOffsetFromStarts(lineStarts, regionStartOffset + lowerIdx) + lineOffset,
                    actual: regionSlice.slice(lowerIdx, lowerIdx + search.length),
                    score: 0.99,
                };
            }
        }
    }

    let best: SingleLineMatchCandidate | null = null;

    // Fast path 2: seed-and-extend for search.length >= 4
    if (search.length >= 4) {
        const seedLen = Math.max(2, Math.min(10, Math.floor(search.length / 4)));
        const maxSeedOffset = search.length - seedLen;
        const seedCount = Math.min(8, maxSeedOffset + 1);
        const seenSeeds = new Set<string>();
        const seenCandidates = new Set<string>();
        let candidateCount = 0;

        for (let sIdx = 0; sIdx < seedCount && candidateCount < 80; sIdx += 1) {
            const rawSeedStart =
                seedCount === 1
                    ? 0
                    : Math.floor((sIdx * maxSeedOffset) / (seedCount - 1));
            const seedStart = clampSurrogateStart(search, rawSeedStart);
            const seedEnd = clampSurrogateEnd(search, Math.min(search.length, seedStart + seedLen));
            const seed = search.slice(seedStart, seedEnd);
            if (!seed || seed.trim().length === 0) {
                continue;
            }
            const seedKey = `${seedStart}:${seed}`;
            if (seenSeeds.has(seedKey)) {
                continue;
            }
            seenSeeds.add(seedKey);

            let cursor = 0;
            let hitsForSeed = 0;
            while (cursor <= regionSlice.length - seed.length && hitsForSeed < 40 && candidateCount < 80) {
                const hitPos = regionSlice.indexOf(seed, cursor);
                if (hitPos < 0) {
                    break;
                }
                hitsForSeed += 1;
                cursor = hitPos + seed.length;

                const absHit = regionStartOffset + hitPos;
                const lineIdx = lineAtOffsetFromStarts(lineStarts, absHit) - 1;
                const lineStartOff = lineStarts[lineIdx] ?? 0;
                const relStart = absHit - seedStart - lineStartOff;
                const dedupKey = `${lineIdx}:${Math.floor(Math.max(0, relStart) / 4)}`;
                if (seenCandidates.has(dedupKey)) {
                    continue;
                }
                seenCandidates.add(dedupKey);
                candidateCount += 1;

                const rawLine = stripTrailingCr(lines[lineIdx] ?? '');
                const actualSub = extractAlignedSubstring(rawLine, search, relStart);
                const score = scoreSingleLineCandidate(search, actualSub);
                if (!best || score > best.score) {
                    best = {
                        lineNum: lineIdx + 1 + lineOffset,
                        actual: actualSub,
                        score,
                    };
                }
            }
        }
    }

    if (best && best.score >= MIN_NEAR_MATCH_SCORE) {
        return best;
    }

    // Fallback: line scan for normalized whitespace or punctuation match (<= 2000 lines)
    const rStart = bodyStart - 1;
    const rEnd = bodyEnd !== undefined ? Math.min(lines.length, bodyEnd) : lines.length;
    if (rEnd - rStart <= 2000) {
        const normWsSearch = normalizeWs(search);
        const normPunctSearch = normalizePunctuation(search);
        let wsRegex: RegExp | null = null;
        if (normWsSearch) {
            const parts = normWsSearch.split(' ').map(escapeRegExp);
            wsRegex = new RegExp(parts.join('\\s+'));
        }

        for (let lineIdx = rStart; lineIdx < rEnd; lineIdx += 1) {
            const rawLine = stripTrailingCr(lines[lineIdx] ?? '');
            let matchedSub: string | null = null;

            if (normWsSearch && normalizeWs(rawLine).includes(normWsSearch)) {
                if (rawLine.trim().length <= search.length + 40) {
                    matchedSub = rawLine.trim();
                } else if (wsRegex) {
                    const m = wsRegex.exec(rawLine);
                    if (m) {
                        matchedSub = m[0];
                    }
                }
            }
            if (!matchedSub && normPunctSearch && normalizePunctuation(rawLine).includes(normPunctSearch)) {
                if (rawLine.trim().length <= search.length + 40) {
                    matchedSub = rawLine.trim();
                } else {
                    matchedSub = findPunctuationNormalizedSubstring(rawLine, search);
                }
            }

            if (matchedSub) {
                const score = scoreSingleLineCandidate(search, matchedSub);
                if (!best || score > best.score) {
                    best = {
                        lineNum: lineIdx + 1 + lineOffset,
                        actual: matchedSub,
                        score: Math.max(score, 0.9),
                    };
                }
            }
        }
    }

    return best && best.score >= MIN_NEAR_MATCH_SCORE ? best : null;
}

interface MultiLineMatchCandidate {
    startLineNum: number;
    endLineNum: number;
    detail: string;
    score: number;
}

function lineMatchesAnchor(rawLine: string, anchor: string): boolean {
    const aTrim = anchor.trim();
    const lTrim = rawLine.trim();
    if (!aTrim) {
        return lTrim.length === 0;
    }
    if (rawLine.includes(anchor) || lTrim === aTrim || normalizeWs(rawLine).includes(normalizeWs(anchor))) {
        return true;
    }
    return bigramDice(aTrim, lTrim) >= 0.55;
}

function scoreMultiLinePair(
    searchLineIdx: number,
    totalSearchLines: number,
    sLine: string,
    rawActual: string,
): number {
    const actual = stripTrailingCr(rawActual);
    const expected = stripTrailingCr(sLine);
    if (searchLineIdx === 0 && actual.endsWith(expected)) {
        return 1;
    }
    if (searchLineIdx === totalSearchLines - 1 && actual.startsWith(expected)) {
        return 1;
    }
    if (searchLineIdx > 0 && searchLineIdx < totalSearchLines - 1 && actual === expected) {
        return 1;
    }
    if (expected === '' && actual === '') {
        return 1;
    }
    if (expected.trim() === '' || actual.trim() === '') {
        return 0;
    }
    if (
        normalizeWs(expected) === normalizeWs(actual) ||
        normalizePunctuation(expected) === normalizePunctuation(actual)
    ) {
        return 0.99;
    }
    if (searchLineIdx === 0 && actual.length > expected.length) {
        const tail = actual.slice(Math.max(0, actual.length - expected.length));
        return Math.max(bigramDice(expected, tail), bigramDice(expected, actual.trim()));
    }
    if (searchLineIdx === totalSearchLines - 1 && actual.length > expected.length) {
        const head = sliceSafe(actual, 0, expected.length);
        return Math.max(bigramDice(expected, head), bigramDice(expected, actual.trim()));
    }
    return bigramDice(expected, actual);
}

function alignEdgeLineForDiff(
    searchLineIdx: number,
    totalSearchLines: number,
    expected: string,
    rawActual: string,
): string {
    const actual = stripTrailingCr(rawActual);
    if (searchLineIdx === 0 && actual.length > expected.length) {
        const tail = actual.slice(Math.max(0, actual.length - expected.length));
        if (bigramDice(expected, tail) > bigramDice(expected, actual)) {
            return tail;
        }
    }
    if (searchLineIdx === totalSearchLines - 1 && actual.length > expected.length) {
        const head = sliceSafe(actual, 0, expected.length);
        if (bigramDice(expected, head) > bigramDice(expected, actual)) {
            return head;
        }
    }
    return actual;
}

function findClosestMultiLineMatch(
    search: string,
    lines: readonly string[],
    lineOffset: number,
    bodyStart: number,
    bodyEnd: number | undefined,
): MultiLineMatchCandidate | null {
    const searchLines = search.split('\n');
    const totalK = searchLines.length;
    if (totalK < 2) {
        return null;
    }

    const rStart = bodyStart - 1;
    const rEnd = bodyEnd !== undefined ? Math.min(lines.length, bodyEnd) : lines.length;
    if (rEnd - rStart <= 0 || rEnd - rStart > MAX_MULTILINE_SCAN_LINES) {
        return null;
    }

    let firstNonEmptyIdx = 0;
    while (firstNonEmptyIdx < totalK && searchLines[firstNonEmptyIdx].trim().length === 0) {
        firstNonEmptyIdx += 1;
    }
    if (firstNonEmptyIdx >= totalK) {
        firstNonEmptyIdx = 0;
    }

    let lastNonEmptyIdx = totalK - 1;
    while (lastNonEmptyIdx >= 0 && searchLines[lastNonEmptyIdx].trim().length === 0) {
        lastNonEmptyIdx -= 1;
    }
    if (lastNonEmptyIdx < 0) {
        lastNonEmptyIdx = totalK - 1;
    }

    let longestIdx = firstNonEmptyIdx;
    for (let i = 0; i < totalK; i += 1) {
        if (searchLines[i].trim().length > searchLines[longestIdx].trim().length) {
            longestIdx = i;
        }
    }

    const anchorIndices = Array.from(new Set([firstNonEmptyIdx, longestIdx, lastNonEmptyIdx]));
    const candidateStarts = new Set<number>();
    const firstHits: number[] = [];
    const lastHits: number[] = [];

    for (let lineIdx = rStart; lineIdx < rEnd && candidateStarts.size < 60; lineIdx += 1) {
        const rawLine = stripTrailingCr(lines[lineIdx] ?? '');
        for (const aIdx of anchorIndices) {
            if (lineMatchesAnchor(rawLine, searchLines[aIdx])) {
                const cand = Math.max(rStart, Math.min(rEnd - 1, lineIdx - aIdx));
                candidateStarts.add(cand);
                if (aIdx === firstNonEmptyIdx && firstHits.length < 30) {
                    firstHits.push(lineIdx);
                }
                if (aIdx === lastNonEmptyIdx && lastHits.length < 30) {
                    lastHits.push(lineIdx);
                }
            }
        }
    }

    if (firstNonEmptyIdx !== lastNonEmptyIdx && candidateStarts.size < 60) {
        const expectedSpan = lastNonEmptyIdx - firstNonEmptyIdx;
        for (const fFirst of firstHits) {
            for (const fLast of lastHits) {
                if (fLast >= fFirst && Math.abs(fLast - fFirst - expectedSpan) <= 4) {
                    candidateStarts.add(Math.max(rStart, Math.min(rEnd - 1, fFirst - firstNonEmptyIdx)));
                }
            }
        }
    }

    if (candidateStarts.size === 0) {
        return null;
    }

    let bestStart = -1;
    let bestScore = -1;

    for (const candStart of candidateStarts) {
        let totalScore = 0;
        let fileCursor = candStart;
        for (let j = 0; j < totalK; j += 1) {
            if (fileCursor >= rEnd) {
                break;
            }
            const curScore = scoreMultiLinePair(j, totalK, searchLines[j], lines[fileCursor] ?? '');
            if (curScore < 0.7 && fileCursor + 1 < rEnd) {
                const skipFileScore = scoreMultiLinePair(
                    j,
                    totalK,
                    searchLines[j],
                    lines[fileCursor + 1] ?? '',
                );
                if (skipFileScore >= 0.85) {
                    totalScore += skipFileScore;
                    fileCursor += 2;
                    continue;
                }
            }
            if (curScore < 0.7 && j + 1 < totalK) {
                const skipSearchScore = scoreMultiLinePair(
                    j + 1,
                    totalK,
                    searchLines[j + 1],
                    lines[fileCursor] ?? '',
                );
                if (skipSearchScore >= 0.85) {
                    // Missing line in file: do not advance fileCursor so next search line aligns here
                    continue;
                }
            }
            totalScore += curScore;
            fileCursor += 1;
        }
        const avgScore = totalScore / totalK;
        if (avgScore > bestScore) {
            bestScore = avgScore;
            bestStart = candStart;
        }
    }

    if (bestStart < 0 || bestScore < MIN_NEAR_MATCH_SCORE) {
        return null;
    }

    const startLineNum = bestStart + 1 + lineOffset;
    const endLineNum = Math.min(rEnd, bestStart + totalK) + lineOffset;

    for (let j = 0; j < totalK; j += 1) {
        const fileLineIdx = bestStart + j;
        if (fileLineIdx >= rEnd) {
            return {
                startLineNum,
                endLineNum,
                detail: `file ended at line ${rEnd + lineOffset} before search line ${j + 1}/${totalK} (${formatInlinePreview(searchLines[j], 60)})`,
                score: bestScore,
            };
        }

        const rawActual = lines[fileLineIdx] ?? '';
        const fileLineNum = fileLineIdx + 1 + lineOffset;

        if (
            j === 0 &&
            searchLines[0] === '' &&
            bestStart === rStart &&
            searchLines[1] !== undefined &&
            stripTrailingCr(rawActual) === stripTrailingCr(searchLines[1])
        ) {
            return {
                startLineNum,
                endLineNum,
                detail: `search line 1 ("") is not present at file line ${fileLineNum}; file line ${fileLineNum} already matches search line 2 (${formatInlinePreview(stripTrailingCr(rawActual), 60)})`,
                score: bestScore,
            };
        }

        const expectedRaw = searchLines[j];
        const isExactLineMatch =
            j === 0
                ? rawActual.endsWith(expectedRaw)
                : j < totalK - 1
                    ? rawActual === expectedRaw
                    : rawActual.startsWith(expectedRaw);

        if (isExactLineMatch) {
            continue;
        }

        const cleanActual = stripTrailingCr(rawActual);
        const cleanExpected = stripTrailingCr(expectedRaw);
        if (cleanActual === cleanExpected && rawActual !== cleanActual) {
            return {
                startLineNum,
                endLineNum,
                detail: `search line ${j + 1}/${totalK} vs file line ${fileLineNum}: line-ending mismatch (\\r\\n vs \\n)`,
                score: bestScore,
            };
        }

        // Check if search line j is missing in file (file line already matches search line j + 1)
        if (
            j + 1 < totalK &&
            (cleanActual === stripTrailingCr(searchLines[j + 1]) ||
                (searchLines[j + 1].trim() !== '' && cleanActual.trim() === searchLines[j + 1].trim()))
        ) {
            return {
                startLineNum,
                endLineNum,
                detail: `search line ${j + 1} (${formatInlinePreview(cleanExpected, 60)}) is not present at file line ${fileLineNum} (file line ${fileLineNum} already matches search line ${j + 2}: ${formatInlinePreview(cleanActual, 60)})`,
                score: bestScore,
            };
        }

        // Check if file has an extra line before matching search line j
        if (fileLineIdx + 1 < rEnd) {
            const nextCleanActual = stripTrailingCr(lines[fileLineIdx + 1] ?? '');
            if (
                nextCleanActual === cleanExpected ||
                (cleanExpected.trim() !== '' && nextCleanActual.trim() === cleanExpected.trim())
            ) {
                const shown = cleanActual.length === 0 ? 'empty line ""' : formatInlinePreview(cleanActual, 60);
                return {
                    startLineNum,
                    endLineNum,
                    detail: `file has an extra line at line ${fileLineNum} (${shown}) before matching search line ${j + 1} at file line ${fileLineNum + 1}`,
                    score: bestScore,
                };
            }
        }

        const alignedActual = alignEdgeLineForDiff(j, totalK, cleanExpected, rawActual);
        return {
            startLineNum,
            endLineNum,
            detail: `search line ${j + 1}/${totalK} vs file line ${fileLineNum}: ${describeStringDiff(cleanExpected, alignedActual)}`,
            score: bestScore,
        };
    }

    return null;
}

interface DiagnoseNotFoundParams {
    path: string;
    content: string;
    regionSlice: string;
    regionStart: number;
    lineStarts: readonly number[];
    bodyLineCount: number;
    lineOffset: number;
    bodyStart: number;
    bodyEnd: number | undefined;
    startLine: number | undefined;
    endLine: number | undefined;
    op: ToolEditOperation;
    opIdx: number;
    edits: readonly ToolEditOperation[];
    getLines: () => readonly string[];
}

function diagnoseNotFound(params: DiagnoseNotFoundParams): string {
    const {
        path,
        content,
        regionSlice,
        regionStart,
        lineStarts,
        bodyLineCount,
        lineOffset,
        bodyStart,
        bodyEnd,
        startLine,
        endLine,
        op,
        opIdx,
        edits,
        getLines,
    } = params;

    if (content.length === 0) {
        return 'File is currently empty (0 lines).';
    }

    const hasLinePrefix = op.search.split('\n').some((l: string) => /^\s*>?\d+\|\s?/.test(l));
    if (hasLinePrefix) {
        const stripped = stripReadLineNumberPrefixes(op.search);
        if (stripped && stripped !== op.search && (regionSlice.includes(stripped) || content.includes(stripped))) {
            return 'Hint: Remove "N| " line-number prefixes copied from read_file output and pass only verbatim file text.';
        }
    }

    if (startLine !== undefined || endLine !== undefined) {
        const globalOffsets = findAllOccurrences(content, op.search, 0);
        if (globalOffsets.length > 0) {
            const globalLines = globalOffsets.map((off) => lineAtOffsetFromStarts(lineStarts, off) + lineOffset);
            const preview = globalLines.slice(0, 10).join(', ');
            const suffix = globalLines.length > 10 ? ', ...' : '';
            return `Found outside requested range [${startLine ?? 1}..${endLine ?? bodyLineCount + lineOffset}] at line(s) [${preview}${suffix}].`;
        }
    }

    if (edits.length > 1) {
        for (let j = 0; j < edits.length; j += 1) {
            if (j === opIdx) {
                continue;
            }
            const other = edits[j];
            if (other && typeof other.replace === 'string' && other.replace.length > 0 && other.replace.includes(op.search)) {
                return `Batch edits[] match the original file simultaneously (not sequentially), but this search text appears in Edit #${j + 1}'s replace text; combine them into one edit.`;
            }
        }
    }

    if (op.search.includes('\r') || regionSlice.includes('\r')) {
        const normSearch = normalizeEol(op.search);
        const normRegion = normalizeEol(regionSlice);
        const normIdx = normRegion.indexOf(normSearch);
        if (normIdx >= 0) {
            const approxLine = bodyStart + countNewlines(normRegion.slice(0, normIdx)) + lineOffset;
            const searchStyle = op.search.includes('\r\n') ? 'CRLF (\\r\\n)' : 'LF (\\n)';
            const fileStyle = regionSlice.includes('\r\n') ? 'CRLF (\\r\\n)' : 'LF (\\n)';
            return `Line-ending mismatch near line ${approxLine}: search uses ${searchStyle} while file uses ${fileStyle}.`;
        }
    }

    const lines = getLines();
    const isMultiLine = op.search.includes('\n');
    if (isMultiLine) {
        const multiMatch = findClosestMultiLineMatch(op.search, lines, lineOffset, bodyStart, bodyEnd);
        if (multiMatch) {
            return `Closest match at lines ${multiMatch.startLineNum}-${multiMatch.endLineNum} (${multiMatch.detail}).`;
        }
    } else {
        const singleMatch = findClosestSingleLineMatch(
            op.search,
            regionSlice,
            regionStart,
            lines,
            lineStarts,
            lineOffset,
            bodyStart,
            bodyEnd,
        );
        if (singleMatch) {
            return `Closest match at line ${singleMatch.lineNum}: ${describeStringDiff(op.search, singleMatch.actual)}.`;
        }
    }

    if (startLine !== undefined || endLine !== undefined) {
        const rangeText = `${startLine ?? 1}-${endLine ?? bodyLineCount + lineOffset}`;
        if (isMultiLine) {
            const outMulti = findClosestMultiLineMatch(op.search, lines, lineOffset, 1, undefined);
            if (outMulti) {
                return `No close match inside lines ${rangeText}; closest match in file is outside range at lines ${outMulti.startLineNum}-${outMulti.endLineNum} (${outMulti.detail}).`;
            }
        } else {
            const outSingle = findClosestSingleLineMatch(
                op.search,
                content,
                0,
                lines,
                lineStarts,
                lineOffset,
                1,
                undefined,
            );
            if (outSingle) {
                return `No close match inside lines ${rangeText}; closest match in file is outside range at line ${outSingle.lineNum}: ${describeStringDiff(op.search, outSingle.actual)}.`;
            }
        }
    }

    const rangeOrFileDesc =
        startLine !== undefined || endLine !== undefined
            ? `lines ${startLine ?? 1}-${endLine ?? bodyLineCount + lineOffset}`
            : path;
    return `No close match found in ${rangeOrFileDesc} (${bodyLineCount + lineOffset} lines total).`;
}

function formatEditScopeTag(op: ToolEditOperation | undefined): string {
    if (!op || typeof op.search !== 'string' || op.search.length === 0) {
        return '';
    }
    const firstLine = op.search.split('\n')[0] ?? op.search;
    const preview = formatInlinePreview(firstLine, 36);
    const hasRange = op.startLine !== undefined || op.endLine !== undefined;
    if (!hasRange) {
        return ` (search=${preview})`;
    }
    return ` (search=${preview}, lines ${op.startLine ?? 1}-${op.endLine ?? 'EOF'})`;
}

function formatMatchedEditSummary(matchedEditNumbers: readonly number[]): string {
    if (matchedEditNumbers.length === 0) {
        return '0 edits matched';
    }
    const preview = matchedEditNumbers.slice(0, 20).join(', ');
    const suffix = matchedEditNumbers.length > 20 ? ', ...' : '';
    return `edits [${preview}${suffix}] matched OK`;
}

/**
 * Validate and atomically apply one or more text edit operations against `content`,
 * enforcing unambiguous matching, line-range bounds, overlap detection, and verbatim
 * `$`-safe replacement.
 */
export function applyTextEdits(params: ApplyTextEditsParams): ApplyTextEditsResult {
    const lineOffset = Math.max(0, Math.floor(params.lineOffset ?? 0));
    const edits = params.edits;
    if (!Array.isArray(edits) || edits.length === 0) {
        return {
            ok: false,
            code: 'INVALID_EDITS',
            path: params.path,
            message: `edit_file requires at least one edit operation for ${params.path}.`,
        };
    }

    const content = params.content;
    const lineStarts = buildLineStarts(content);
    const bodyLineCount = lineStarts.length;

    let cachedLines: string[] | null = null;
    const getLines = (): readonly string[] => {
        if (cachedLines === null) {
            cachedLines = content ? content.split('\n') : [];
        }
        return cachedLines;
    };

    interface PlannedSpan {
        opIndex: number;
        start: number;
        end: number;
        replace: string;
    }

    interface EditIssue {
        opIdx: number;
        code: string;
        detail: string;
        singleMessage: string;
        matchLines?: number[];
    }

    const spans: PlannedSpan[] = [];
    const allMatchLines: number[] = [];
    const issues: EditIssue[] = [];
    const matchedEditNumbers: number[] = [];

    for (let opIdx = 0; opIdx < edits.length; opIdx += 1) {
        const op = edits[opIdx];
        if (!op || typeof op.search !== 'string' || op.search.length === 0 || typeof op.replace !== 'string') {
            const detail = 'must provide non-empty "search" and string "replace".';
            issues.push({
                opIdx,
                code: 'INVALID_EDITS',
                detail,
                singleMessage: `Edit #${opIdx + 1} for ${params.path} ${detail}`,
            });
            continue;
        }

        const startLine = op.startLine !== undefined ? Math.floor(op.startLine) : undefined;
        const endLine = op.endLine !== undefined ? Math.floor(op.endLine) : undefined;

        if (startLine !== undefined && startLine < 1) {
            issues.push({
                opIdx,
                code: 'INVALID_RANGE',
                detail: `invalid start_line (${startLine}): must be >= 1.`,
                singleMessage: `Invalid start_line (${startLine}) for ${params.path}: must be >= 1.`,
            });
            continue;
        }
        if (endLine !== undefined && endLine < 1) {
            issues.push({
                opIdx,
                code: 'INVALID_RANGE',
                detail: `invalid end_line (${endLine}): must be >= 1.`,
                singleMessage: `Invalid end_line (${endLine}) for ${params.path}: must be >= 1.`,
            });
            continue;
        }
        if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
            issues.push({
                opIdx,
                code: 'INVALID_RANGE',
                detail: `start_line (${startLine}) must be <= end_line (${endLine}).`,
                singleMessage: `Invalid line range for ${params.path}: start_line (${startLine}) must be <= end_line (${endLine}).`,
            });
            continue;
        }

        if (lineOffset > 0 && endLine !== undefined && endLine <= lineOffset) {
            const label = params.readonlyHeaderLabel ?? 'header';
            const msg = `Lines 1-${lineOffset} of ${params.path} are read-only ${label}. Editable content starts at line ${lineOffset + 1}.`;
            issues.push({
                opIdx,
                code: 'READONLY_REGION',
                detail: `Lines 1-${lineOffset} are read-only ${label} (editable starts at line ${lineOffset + 1}).`,
                singleMessage: msg,
            });
            continue;
        }

        const bodyStart = startLine !== undefined ? Math.max(1, startLine - lineOffset) : 1;
        const bodyEnd = endLine !== undefined ? endLine - lineOffset : undefined;

        if (bodyStart > Math.max(1, bodyLineCount)) {
            const msg = `start_line (${startLine}) exceeds total lines (${bodyLineCount + lineOffset}) of ${params.path}.`;
            issues.push({
                opIdx,
                code: 'INVALID_RANGE',
                detail: `start_line (${startLine}) exceeds total lines (${bodyLineCount + lineOffset}).`,
                singleMessage: msg,
            });
            continue;
        }

        const regionStart = bodyLineCount === 0 ? 0 : lineStarts[bodyStart - 1];
        const regionEnd =
            bodyEnd !== undefined && bodyEnd < bodyLineCount
                ? lineStarts[bodyEnd]
                : content.length;

        const regionSlice = content.slice(regionStart, regionEnd);
        const offsets = findAllOccurrences(regionSlice, op.search, regionStart);

        if (offsets.length === 0) {
            const diag = diagnoseNotFound({
                path: params.path,
                content,
                regionSlice,
                regionStart,
                lineStarts,
                bodyLineCount,
                lineOffset,
                bodyStart,
                bodyEnd,
                startLine,
                endLine,
                op,
                opIdx,
                edits,
                getLines,
            });
            const rangeDesc =
                startLine !== undefined || endLine !== undefined
                    ? ` within lines ${startLine ?? 1}-${endLine ?? bodyLineCount + lineOffset}`
                    : '';
            issues.push({
                opIdx,
                code: 'NOT_FOUND',
                detail: diag,
                singleMessage: `Target text not found in ${params.path}${rangeDesc}. ${diag}`,
            });
            continue;
        }

        const matchLines = offsets.map((off) => lineAtOffsetFromStarts(lineStarts, off) + lineOffset);

        if (offsets.length > 1 && !op.replaceAll) {
            const preview = matchLines.slice(0, 20).join(', ');
            const suffix = matchLines.length > 20 ? ', ...' : '';
            issues.push({
                opIdx,
                code: 'AMBIGUOUS_MATCH',
                detail: `matched ${offsets.length} times at line(s) [${preview}${suffix}]. Provide start_line/end_line, more context, or replace_all: true.`,
                singleMessage: `Ambiguous edit in ${params.path}: search text matched ${offsets.length} times at line(s) [${preview}${suffix}]. Provide start_line/end_line, include more surrounding context in search, or set replace_all: true.`,
                matchLines,
            });
            continue;
        }

        matchedEditNumbers.push(opIdx + 1);
        for (let i = 0; i < offsets.length; i += 1) {
            spans.push({
                opIndex: opIdx,
                start: offsets[i],
                end: offsets[i] + op.search.length,
                replace: op.replace,
            });
            allMatchLines.push(matchLines[i]);
        }
    }

    if (issues.length > 0) {
        if (edits.length === 1) {
            const firstIssue = issues[0];
            return {
                ok: false,
                code: firstIssue.code,
                path: params.path,
                ...(firstIssue.matchLines ? { matchLines: firstIssue.matchLines } : {}),
                message: firstIssue.singleMessage,
            };
        }

        const primaryCode = issues[0].code;
        const matchedSummary = formatMatchedEditSummary(matchedEditNumbers);
        const header =
            primaryCode === 'NOT_FOUND'
                ? `Target text not found in ${params.path}: ${issues.length} of ${edits.length} batch edits failed (no changes were applied; ${matchedSummary}). Fix only the failing edit(s) and retry the batch:`
                : `Batch edit failed in ${params.path}: ${issues.length} of ${edits.length} edits failed (no changes were applied; ${matchedSummary}). Fix only the failing edit(s) and retry the batch:`;

        const linesOut = [header];
        const reportedCount = Math.min(issues.length, MAX_REPORTED_BATCH_ISSUES);
        for (let i = 0; i < reportedCount; i += 1) {
            const issue = issues[i];
            const tag = formatEditScopeTag(edits[issue.opIdx]);
            linesOut.push(
                `- Edit #${issue.opIdx + 1}/${edits.length} [${issue.code}]${tag}: ${issue.detail}`,
            );
        }
        if (issues.length > MAX_REPORTED_BATCH_ISSUES) {
            linesOut.push(`- ... and ${issues.length - MAX_REPORTED_BATCH_ISSUES} more failing edit(s).`);
        }

        return {
            ok: false,
            code: primaryCode,
            path: params.path,
            ...(issues.length === 1 && issues[0].matchLines ? { matchLines: issues[0].matchLines } : {}),
            message: linesOut.join('\n'),
        };
    }

    spans.sort((a, b) => a.start - b.start || a.end - b.end);
    const overlapDescriptions: string[] = [];
    for (let i = 1; i < spans.length; i += 1) {
        const prev = spans[i - 1];
        const curr = spans[i];
        if (prev.end > curr.start) {
            if (overlapDescriptions.length < MAX_REPORTED_OVERLAPS) {
                const prevStart = lineAtOffsetFromStarts(lineStarts, prev.start) + lineOffset;
                const prevEnd =
                    lineAtOffsetFromStarts(lineStarts, Math.max(prev.start, prev.end - 1)) + lineOffset;
                const currStart = lineAtOffsetFromStarts(lineStarts, curr.start) + lineOffset;
                const currEnd =
                    lineAtOffsetFromStarts(lineStarts, Math.max(curr.start, curr.end - 1)) + lineOffset;
                overlapDescriptions.push(
                    `Edit #${prev.opIndex + 1} (lines ${prevStart}-${prevEnd}) overlaps with Edit #${curr.opIndex + 1} (lines ${currStart}-${currEnd})`,
                );
            }
        }
    }
    if (overlapDescriptions.length > 0) {
        return {
            ok: false,
            code: 'OVERLAPPING_EDITS',
            path: params.path,
            message: `Overlapping edits in ${params.path}: ${overlapDescriptions.join('; ')}. Adjust target ranges or combine them into one edit.`,
        };
    }

    // Reconstruct via slice concatenation so JS `$&` / `$$` / `$'` sequences stay verbatim.
    const parts: string[] = [];
    const changedRanges: ToolEditRange[] = [];
    let cursor = 0;
    let cumulativeLineDelta = 0;

    for (const span of spans) {
        parts.push(content.slice(cursor, span.start));
        parts.push(span.replace);
        cursor = span.end;

        const origStartLine = lineAtOffsetFromStarts(lineStarts, span.start) + lineOffset;
        const removedNewlines = countNewlines(content.slice(span.start, span.end));
        const addedNewlines = countNewlines(span.replace);
        const newStartLine = origStartLine + cumulativeLineDelta;
        const newEndLine = newStartLine + addedNewlines;
        changedRanges.push({ startLine: newStartLine, endLine: newEndLine });
        cumulativeLineDelta += addedNewlines - removedNewlines;
    }
    parts.push(content.slice(cursor));

    const updatedContent = parts.join('');
    const totalLines = countLines(updatedContent) + lineOffset;
    const bytes = utf8ByteLength(updatedContent);

    return {
        ok: true,
        path: params.path,
        message: `Edited ${params.path} (${spans.length} replacement${spans.length === 1 ? '' : 's'})`,
        updatedContent,
        matchLines: allMatchLines,
        changedRanges,
        replacements: spans.length,
        totalLines,
        bytes,
    };
}
