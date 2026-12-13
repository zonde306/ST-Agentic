import type { ToolExecutionContext } from '@/core/bridge';
import { blockArchivePath, getActiveBlocks, type CompressionBlock } from '@/core/context/compression-ledger';
import type { AgenticCompactor, CompressionPlan } from '@/core/context';
import { formatPlanTokens, renderCompressionPlan } from '@/core/context';
import type { ToolCompressionApi } from '@/core/bridge/tool-context';

/**
 * `ToolCompressionApi` implementation backed by `AgenticCompactor` + `VirtualFileSystem`.
 *
 * Kept out of the agent runner so the four compression tools stay testable in isolation: the runner
 * only wires `vfs`, `store`, `compactor` and the run identity together.
 */
export interface CreateCompressionApiOptions {
    compactor: AgenticCompactor;
    /** Layer 0 / Layer 2 messages, so the plan can flag cross-boundary tool chains. */
    layer0Messages?: () => readonly unknown[];
    layer2Messages?: () => readonly unknown[];
}

/** Build the compression API handed to tools via `ToolExecutionContext.compression`. */
export function createCompressionApi(
    options: CreateCompressionApiOptions,
): ToolCompressionApi {
    const { compactor } = options;

    return {
        plan(): CompressionPlan {
            const plan = compactor.buildPlan({
                ...(options.layer0Messages ? { layer0Messages: options.layer0Messages() as never } : {}),
                ...(options.layer2Messages ? { layer2Messages: options.layer2Messages() as never } : {}),
            });
            return plan;
        },

        formatPlan(plan: CompressionPlan): string {
            return renderCompressionPlan(plan as never);
        },

        stage(input) {
            const result = compactor.stageFold(input);
            return {
                kind: result.kind,
                staged: result.staged.map((entry) => ({
                    blockId: entry.block.blockId,
                    refs: { start: entry.block.refs.start, end: entry.block.refs.end },
                    messageCount: entry.block.messageCount,
                    tokensBefore: entry.block.tokensBefore,
                    tokensAfter: entry.block.tokensAfter,
                    merged: entry.merged,
                })),
                rejected: result.rejected,
                notes: result.notes,
            };
        },

        recall(input) {
            const result = compactor.recall(input);
            return {
                blockId: result.block.blockId,
                mode: result.mode,
                messages: result.messages.length,
                truncated: result.truncated,
                note: result.note,
            };
        },

        blocks(): Array<{
            blockId: string;
            refs: { start: string; end: string };
            messageCount: number;
            tokensAfter: number;
            state: string;
            archivePath: string;
            summary: string;
        }> {
            const ledger = compactor.getLedger();
            return getActiveBlocks(ledger).map((block) => ({
                blockId: block.blockId,
                refs: { start: block.refs.start, end: block.refs.end },
                messageCount: block.messageCount,
                tokensAfter: block.tokensAfter,
                state: block.state,
                archivePath: blockArchivePath(block.blockId),
                summary: block.summary,
            }));
        },

        async commit() {
            // `AgenticCompactor.commitPending` already writes `/history/blocks/bNNNN.md` through its
            // own VFS hook, so this only reports what happened — no second write.
            const result = await compactor.commitPending();
            return {
                committed: result.committed.map((block: CompressionBlock) => ({
                    blockId: block.blockId,
                    refs: { start: block.refs.start, end: block.refs.end },
                })),
                skipped: result.skipped.map((entry) => ({ blockId: entry.blockId, reason: entry.reason })),
                applied: result.applyCompaction,
                archived: result.committed.map((block: CompressionBlock) => blockArchivePath(block.blockId)),
            };
        },

        totalActiveTokens(): number {
            return getActiveBlocks(compactor.getLedger())
                .reduce((acc, block) => acc + block.tokensAfter, 0);
        },

        formatTokens(tokens: number): string {
            return formatPlanTokens(tokens);
        },
    };
}

/** Convenience: guard used by tools to reject calls on sessions without compression. */
export function requireCompression(ctx: ToolExecutionContext): ToolCompressionApi {
    if (!ctx.compression) {
        throw new Error(
            'Proactive compression is only available in `sessionMode: "agentic"` sessions.',
        );
    }
    return ctx.compression;
}
