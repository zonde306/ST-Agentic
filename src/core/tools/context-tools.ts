import { z } from 'zod';
import type { ToolExecutionContext } from '@/core/bridge';
import { DEFAULT_AGENTIC_KEEP_RECENT_TURNS } from '@/core/context';
import type { ToolDefinition } from './registry';

/**
 * The four proactive-compression tools (`docs/AGENTIC_SESSION_MODE_PLAN.md` §4.1).
 *
 * They are registered ALWAYS but only become visible to the model when
 * `ToolExecutionContext.compression` is injected — i.e. for `sessionMode: 'agentic'`. Every execute
 * path therefore starts by asserting the port exists, which also keeps the tools safe if a persistent
 * run somehow calls them by name.
 */

const COMPRESS_CONTEXT_SCHEMA = z.object({
    content: z
        .string()
        .describe(
            'One or more ranges, each starting with a header line "<startRef>–<endRef> <topic>" '
            + 'followed by that range\'s summary. Example:\n'
            + 'm00150–m00220 Auth refactor\n'
            + 'Moved token refresh into middleware; ...',
        )
        .optional(),
    units: z
        .string()
        .describe(
            'Alternative to `content`: comma-separated unit ids from `context_plan` '
            + '(e.g. "u02,u03") plus an optional "#topic" suffix per unit.',
        )
        .optional(),
    planGeneration: z
        .number()
        .int()
        .optional()
        .describe('`generation` field from the last `context_plan` call. Stale values are rejected.'),
});

const DECOMPRESS_CONTEXT_SCHEMA = z.object({
    blockId: z.string().describe('Block id from `context_plan` (`blocks[].blockId`, e.g. "b0003").'),
    mode: z
        .enum(['peek', 'tail', 'inline'])
        .default('peek')
        .describe(
            'peek = return the summary only (no context change). '
            + 'tail = append the summary to the end of the context for this turn. '
            + 'inline = drop the block header and restore the original messages (breaks cache).',
        ),
    maxChars: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Truncate the returned summary past this many characters (floored at 200).'),
});

const CONTEXT_PLAN_SCHEMA = z.object({
    verbose: z
        .boolean()
        .default(false)
        .describe('Include per-unit previews and the full refund estimate.'),
});

const SEARCH_CONTEXT_SCHEMA = z.object({
    query: z.string().describe('Text to look for across folded blocks.'),
    limit: z.number().int().min(1).max(50).default(10),
});

function noCompression(name: string): string {
    return JSON.stringify({
        ok: false,
        code: 'ECONTEXTCOMPRESSION',
        error: `${name} is only available in \`sessionMode: "agentic"\` sessions.`,
    });
}

export function createCompressionTools(): ToolDefinition[] {
    const compressContext: ToolDefinition<typeof COMPRESS_CONTEXT_SCHEMA> = {
        name: 'compress_context',
        description:
            'Fold earlier conversation ranges into compact summaries. THIS TURN IS NOT AFFECTED: the '
            + 'fold is registered immediately but applied at the start of the next generation, so the '
            + 'current prompt prefix stays byte-identical (cache-friendly). Call `context_plan` first to '
            + 'see which ranges are foldable and how much they save. Never fold `forbidden` ranges, and '
            + 'prefer merging several ranges into one call (fewer headers = less overhead).',
        parameters: COMPRESS_CONTEXT_SCHEMA,
        source: 'builtin',
        async execute(args, ctx) {
            if (!ctx.compression) {
                return noCompression('compress_context');
            }
            if (!args.content && !args.units) {
                return JSON.stringify({
                    ok: false,
                    code: 'EINVAL',
                    error: 'Provide `content` (range headers + summaries) or `units`.',
                });
            }
            const result = ctx.compression.stage({
                ...(args.content ? { content: args.content } : {}),
                ...(args.units ? { units: args.units } : {}),
                ...(args.planGeneration !== undefined ? { planGeneration: args.planGeneration } : {}),
            });
            const savedPct = result.staged.length > 0
                ? Math.round(
                    (1 - result.staged.reduce((acc, s) => acc + s.tokensAfter, 0)
                        / Math.max(1, result.staged.reduce((acc, s) => acc + s.tokensBefore, 0))) * 100,
                )
                : 0;
            return JSON.stringify({
                ok: result.kind === 'ok' && result.staged.length > 0,
                kind: result.kind,
                appliedWhen: 'next generation chain start',
                staged: result.staged,
                rejected: result.rejected,
                notes: result.notes,
                savingsPercent: savedPct,
                hint: result.staged.length > 0
                    ? 'Registered. Its effect is visible from the NEXT turn; this turn\'s prefix is unchanged.'
                    : 'Nothing was folded.',
            });
        },
    };

    const decompressContext: ToolDefinition<typeof DECOMPRESS_CONTEXT_SCHEMA> = {
        name: 'decompress_context',
        description:
            'Retrieve the content behind a folded block. `peek` costs nothing and changes no context — '
            + 'use it first. `tail` appends the summary to the end of the context (cache-friendly, '
            + 'reversible next turn). `inline` restores the original messages and removes the block '
            + 'header — expensive, only for exact wording that the summary lost.',
        parameters: DECOMPRESS_CONTEXT_SCHEMA,
        source: 'builtin',
        async execute(args, ctx) {
            if (!ctx.compression) {
                return noCompression('decompress_context');
            }
            try {
                const result = ctx.compression.recall({
                    blockId: args.blockId,
                    mode: args.mode,
                    ...(args.maxChars !== undefined ? { maxChars: args.maxChars } : {}),
                });
                return JSON.stringify({ ok: true, ...result });
            } catch (error) {
                return JSON.stringify({
                    ok: false,
                    code: 'EBLOCKNOTFOUND',
                    error: error instanceof Error ? error.message : String(error),
                    known: ctx.compression.blocks().map((block) => block.blockId),
                });
            }
        },
    };

    const contextPlan: ToolDefinition<typeof CONTEXT_PLAN_SCHEMA> = {
        name: 'context_plan',
        description:
            'Show the current context layout as foldable units: which ranges are `safe`, which are '
            + '`lossy`, which are `guard`ed (soft-blocked: contains protocol keywords), and which are '
            + '`forbidden` (never fold). Also lists active blocks and the estimated savings. Call this '
            + 'before `compress_context`.',
        parameters: CONTEXT_PLAN_SCHEMA,
        source: 'builtin',
        async execute(args, ctx) {
            if (!ctx.compression) {
                return noCompression('context_plan');
            }
            const plan = ctx.compression.plan();
            const blocks = ctx.compression.blocks();
            return JSON.stringify({
                ok: true,
                plan: ctx.compression.formatPlan(plan),
                blocks,
                activeSummaryTokens: ctx.compression.totalActiveTokens(),
                keepRecentTurns: DEFAULT_AGENTIC_KEEP_RECENT_TURNS,
                verbose: args.verbose,
            });
        },
    };

    const searchContext: ToolDefinition<typeof SEARCH_CONTEXT_SCHEMA> = {
        name: 'search_context',
        description:
            'Search folded conversation blocks (summaries) for a keyword. Use it to decide WHICH block '
            + 'to `decompress_context` before paying the recall cost.',
        parameters: SEARCH_CONTEXT_SCHEMA,
        source: 'builtin',
        async execute(args, ctx) {
            if (!ctx.compression) {
                return noCompression('search_context');
            }
            const query = args.query.trim();
            if (!query) {
                return JSON.stringify({ ok: false, code: 'EINVAL', error: 'Empty query.' });
            }
            const blocks = ctx.compression.blocks();
            const needle = query.toLowerCase();
            const hits: Array<{
                blockId: string;
                refs: string;
                archivePath: string;
                matchedIn: 'summary' | 'archive' | 'ref';
                excerpt?: string;
            }> = [];
            // Archives are read at most once per block per call: folding the same block twice in one
            // chain is common, and every miss costs a full-history read on the VFS.
            const archiveCache = new Map<string, string | null>();
            for (const block of blocks) {
                if (hits.length >= args.limit) {
                    break;
                }
                const refs = `${block.refs.start}-${block.refs.end}`;
                if (block.blockId === query || refs === query) {
                    hits.push({
                        blockId: block.blockId,
                        refs,
                        archivePath: block.archivePath,
                        matchedIn: 'ref',
                    });
                    continue;
                }
                if (block.summary.toLowerCase().includes(needle)) {
                    hits.push({
                        blockId: block.blockId,
                        refs,
                        archivePath: block.archivePath,
                        matchedIn: 'summary',
                        excerpt: excerptAround(block.summary, needle),
                    });
                    continue;
                }
                let content = archiveCache.get(block.archivePath);
                if (content === undefined) {
                    try {
                        // `glob` first so a not-yet-committed block is a cheap miss, not an exception.
                        const file = await ctx.fs.glob(block.archivePath);
                        content = file.length > 0 ? await ctx.fs.read(block.archivePath) : null;
                    } catch {
                        content = null;
                    }
                    archiveCache.set(block.archivePath, content);
                }
                if (content !== null && content.toLowerCase().includes(needle)) {
                    hits.push({
                        blockId: block.blockId,
                        refs,
                        archivePath: block.archivePath,
                        matchedIn: 'archive',
                        excerpt: excerptAround(content, needle),
                    });
                }
            }
            return JSON.stringify({ ok: true, query, total: hits.length, hits });
        },
    };

    return [compressContext, decompressContext, searchContext, contextPlan];
}

const EXCERPT_RADIUS = 120;

/**
 * Small window around the first match so `search_context` is actionable on its own: the model can
 * often answer without paying a full `decompress_context`. Collapses newlines to keep output flat.
 */
function excerptAround(text: string, needle: string): string {
    const index = text.toLowerCase().indexOf(needle);
    if (index < 0) {
        return '';
    }
    const start = Math.max(0, index - EXCERPT_RADIUS);
    const end = Math.min(text.length, index + needle.length + EXCERPT_RADIUS);
    const body = text.slice(start, end).replace(/\s+/g, ' ').trim();
    return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}

export const COMPRESSION_TOOL_NAMES = [
    'compress_context',
    'decompress_context',
    'search_context',
    'context_plan',
] as const;

export type CompressionToolName = (typeof COMPRESSION_TOOL_NAMES)[number];

/** Guard for callers that want to filter a tool table by mode. */
export function isCompressionToolAvailable(ctx: Pick<ToolExecutionContext, 'compression'>): boolean {
    return ctx.compression !== undefined;
}
