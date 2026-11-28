import { describe, expect, it } from 'vitest';
import type { ToolFsApi } from '@/core/bridge';
import { createBuiltinToolRegistry, createToolExecutionContext } from '@/core/tools';
import {
    VirtualFileSystem,
    formatFileReadResult,
    stripFormattedReadLineNumbers,
} from '@/core/vfs';
import { MemoryHostBridge } from '../../mocks';

describe('history-tools & line-number normalization', () => {
    it('strips single and double formatFileReadResult envelopes and sequential numbered blocks without altering normal markdown', () => {
        const cleanMarkdown = [
            '# Archived History Chunk 001',
            '',
            '## Turn 1',
            '### User',
            '1. 第一点说明',
            '| 列A | 列B |',
            '| --- | --- |',
            '| 1 | 2 |',
            '1| 单行管道文本不应误删',
            '',
        ].join('\n');

        // Normal markdown is returned verbatim
        expect(stripFormattedReadLineNumbers(cleanMarkdown)).toBe(cleanMarkdown);

        // Single formatFileReadResult envelope is unwrapped cleanly (lossless round-trip)
        const formattedOnce = formatFileReadResult({
            path: '/history/chunk-001.md',
            rawContent: cleanMarkdown,
        }).text;
        expect(stripFormattedReadLineNumbers(formattedOnce)).toBe(cleanMarkdown);

        // Double formatFileReadResult envelope is unwrapped back to raw text
        const formattedTwice = formatFileReadResult({
            path: '/history/chunk-001.md',
            rawContent: formattedOnce,
        }).text;
        expect(stripFormattedReadLineNumbers(formattedTwice)).toBe(cleanMarkdown);

        // Raw double-numbered sequential text without [File: ...] header is unwrapped cleanly
        const doubleNumbered = '1| 1| 第一行\n2| 2| 第二行\n3| 3|   带缩进\n';
        expect(stripFormattedReadLineNumbers(doubleNumbered)).toBe('第一行\n第二行\n  带缩进\n');

        // Single standalone numbered line without [File: ...] header is preserved safely
        expect(stripFormattedReadLineNumbers('1| 仅有一行')).toBe('1| 仅有一行');
    });

    it('never emits double line numbers in read_history or search_history even on legacy pre-numbered chunks', async () => {
        const bridge = new MemoryHostBridge();
        const vfs = new VirtualFileSystem({ bridge });
        const registry = createBuiltinToolRegistry();

        const preNumberedChunk = [
            '1| # Archived History Chunk 001',
            '2| ',
            '3| ## Turn 1',
            '4| ### User',
            '5| 在灰港码头发现银莲花徽章。',
            '6| ### Assistant',
            '7| 徽章背面刻着旧灯塔编号。',
        ].join('\n');
        await vfs.writeHistoryInternal('/history/chunk-001.md', preNumberedChunk);

        const ctx = createToolExecutionContext({
            bridge,
            vfs,
            target: { messageId: 0, swipeId: 0 },
            permissions: { read: ['/**'], write: [] },
        });

        const readRes = await registry.executeToolCall('read_history', { chunk: 'chunk-001.md' }, ctx);
        expect(readRes.ok).toBe(true);
        const bodyLines = readRes.output.split('\n').slice(1);
        expect(bodyLines[0]).toBe('1| # Archived History Chunk 001');
        expect(bodyLines[4]).toBe('5| 在灰港码头发现银莲花徽章。');
        for (const line of bodyLines) {
            expect(line).toMatch(/^\d+\| /);
            expect(line).not.toMatch(/^\d+\|[ \t]+\d+\|/);
        }

        // line_numbers: false emits zero prefixes
        const rawReadRes = await registry.executeToolCall(
            'read_history',
            { chunk: 'chunk-001.md', line_numbers: false },
            ctx,
        );
        expect(rawReadRes.ok).toBe(true);
        const rawBodyLines = rawReadRes.output.split('\n').slice(1);
        expect(rawBodyLines[0]).toBe('# Archived History Chunk 001');
        expect(rawBodyLines.some((l) => /^\d+\|/.test(l))).toBe(false);

        // Even if a custom ToolFsApi returns already-formatted [File: ...] + N| text, read_history & grep fallback normalize it!
        const wrappedFs: ToolFsApi = {
            async read(path) {
                const raw = await vfs.readFile(path);
                return formatFileReadResult({ path, rawContent: raw }).text;
            },
            async write() {
                throw new Error('readonly');
            },
            async edit() {
                return { ok: false, path: '/history/chunk-001.md', message: 'readonly' };
            },
            async list() {
                return [];
            },
            async search(q, opts) {
                return await vfs.searchFiles(q, opts);
            },
            async glob(pattern) {
                return await vfs.globFiles(pattern);
            },
        };
        const wrappedCtx = { ...ctx, fs: wrappedFs };

        const wrappedRead = await registry.executeToolCall('read_history', { chunk: 'chunk-001.md' }, wrappedCtx);
        expect(wrappedRead.ok).toBe(true);
        expect(wrappedRead.output).not.toContain('1| [File:');
        expect(wrappedRead.output).not.toMatch(/^\d+\|[ \t]+\d+\|/m);
        expect(wrappedRead.output).toContain('5| 在灰港码头发现银莲花徽章。');

        // Fallback grep (wrappedFs omits .grep) also produces single line numbers in context
        const fallbackGrep = JSON.parse(
            (
                await registry.executeToolCall(
                    'search_history',
                    { query: '银莲花徽章', mode: 'grep', context_lines: 1 },
                    wrappedCtx,
                )
            ).output,
        );
        expect(fallbackGrep.ok).toBe(true);
        expect(fallbackGrep.results).toHaveLength(1);
        expect(fallbackGrep.results[0].line).toBe(5);
        expect(fallbackGrep.results[0].context).toEqual([
            ' 4| ### User',
            '>5| 在灰港码头发现银莲花徽章。',
            ' 6| ### Assistant',
        ]);
    });
});
