/**
 * `{{agentic*}}` macros for proactive compression (`docs/AGENTIC_SESSION_MODE_PLAN.md` §12.4).
 *
 * PURE MODULE — no VFS, no host bridge, no DOM.
 *
 * Why macros at all: the Meowssiah-class presets reorganize Layer 1 through `custom` JSON blocks
 * (fabricated tool chains, injected assistant prefill). Renumbered messages therefore do not line up
 * with what the model sees. Macros let the *preset author* decide where folded blocks appear, instead
 * of hard-coding a `<context-block>` header at the head of Layer 1.
 *
 * Default (no block references any macro): `commitPending` keeps putting headers first — old presets
 * behave exactly as before. Once a block references `{{agenticBlocks}}` / `{{agenticBlocksTail}}`,
 * the assembler stops detaching headers and leaves them in the history for `macroOverrides` to
 * substitute — see `resolveAgenticBlockPlacement()`.
 */

import type { CanonicalMessage } from '@/core/types';
import { formatPlanTokens } from './compression-plan';
import {
    formatRef,
    getActiveBlocks,
    type CompressionBlock,
    type CompressionLedger,
} from './compression-ledger';
import { renderContextBlockMessage } from './block-format';

/** Every macro this module can supply. Anything else must be left to the host. */
export const AGENTIC_MACRO_NAMES = [
    'agenticBlocks',
    'agenticBlocksTail',
    'agenticBlockCount',
    'agenticTokensSaved',
    'agenticLastBlock',
    'agenticPlan',
] as const;

export type AgenticMacroName = (typeof AGENTIC_MACRO_NAMES)[number];

const MACRO_PATTERN = /\{\{\s*(agenticBlocks|agenticBlocksTail|agenticBlockCount|agenticTokensSaved|agenticLastBlock|agenticPlan)\s*\}\}/;

/** Whether a prompt block's raw content references any `{{agentic*}}` macro. */
export function referencesAgenticMacros(content: string): boolean {
    return MACRO_PATTERN.test(content);
}

/**
 * Whether any *active* Layer 0 prefix block places folded blocks via macro.
 *
 * This is the fingerprint bit from §12.4: moving the macro into/out of a prefix block changes
 * where blocks render, so the compiled static prefix must be invalidated.
 */
export function usesAgenticMacroPlacement(
    promptBlocks: ReadonlyArray<{ placement?: string; content?: string }> | undefined,
): boolean {
    if (!promptBlocks || promptBlocks.length === 0) {
        return false;
    }
    return promptBlocks.some(
        (block) => (block.placement === undefined || block.placement === 'prefix')
            && typeof block.content === 'string'
            && referencesAgenticMacros(block.content),
    );
}

export interface AgenticBlockPlacementInput {
    promptBlocks: ReadonlyArray<{ placement?: string; content?: string }> | undefined;
}

/**
 * Where folded blocks live in the assembled context.
 *
 * - `'header'` — default: `<context-block>` messages sit at the head of Layer 1 (pre-W2 behaviour).
 * - `'macro'`  — a prefix block references `{{agenticBlocks}}`: headers stay in the history in place,
 *   and `buildAgenticMacroOverrides()` supplies the block text for that macro.
 */
export function resolveAgenticBlockPlacement(
    input: AgenticBlockPlacementInput,
): 'header' | 'macro' {
    return usesAgenticMacroPlacement(input.promptBlocks) ? 'macro' : 'header';
}

function renderBlocksMarkdown(blocks: readonly CompressionBlock[]): string {
    if (blocks.length === 0) {
        return '';
    }
    return blocks
        .map((block) => {
            const header = renderContextBlockMessage(block).content as string;
            return header;
        })
        .join('\n\n');
}

function renderBlocksCompact(blocks: readonly CompressionBlock[]): string {
    // Tail variant: same summaries without the per-block recall footer, so a preset can inject the
    // folded state near the end of the context cheaply (and without duplicating instructions).
    return blocks
        .map((block) => {
            const range = `${block.refs.start}–${block.refs.end}`;
            return `<context-block id="${block.blockId}" refs="${range}" msgs="${block.messageCount}">\n`
                + `${block.summary.trim()}\n</context-block>`;
        })
        .join('\n');
}

/** Estimate the tokens a folded block list replaces (tokensBefore − tokensAfter, floored at 0). */
export function estimateBlocksSavedTokens(blocks: readonly CompressionBlock[]): number {
    return blocks.reduce(
        (acc, block) => acc + Math.max(0, block.tokensBefore - block.tokensAfter),
        0,
    );
}

export interface AgenticMacroOverrideInput {
    ledger: CompressionLedger;
    /** Include `agenticPlan` (a full plan render). Off by default: it is large and usually unused. */
    includePlan?: boolean;
    /** Rendered plan text supplied by the caller (only used when `includePlan` is true). */
    planText?: string;
}

/**
 * Build the `{{agentic*}}` overrides for a prompt-block render.
 *
 * Every name is ALWAYS present (empty string when there is nothing), so a macro never leaks its
 * literal `{{...}}` spelling into the prompt — a real failure mode when the host substitute is
 * missing a key.
 */
export function buildAgenticMacroOverrides(
    input: AgenticMacroOverrideInput,
): Record<AgenticMacroName, string> {
    const blocks = getActiveBlocks(input.ledger);
    const last = blocks.length > 0 ? blocks[blocks.length - 1] : undefined;
    const saved = estimateBlocksSavedTokens(blocks);
    return {
        agenticBlocks: renderBlocksMarkdown(blocks),
        agenticBlocksTail: renderBlocksCompact(blocks),
        agenticBlockCount: String(blocks.length),
        agenticTokensSaved: formatPlanTokens(saved),
        agenticLastBlock: last
            ? `${last.blockId} (${last.refs.start}–${last.refs.end}, ${last.messageCount} msgs)`
            : '',
        agenticPlan: input.includePlan ? (input.planText ?? '') : '',
    };
}

/**
 * Parse a `{{agenticBlocks}}` render back into header-like messages.
 *
 * Used when `placement === 'macro'`: the prompt block that holds the macro renders to a single string,
 * and the assembler wants per-block messages (so `isAnyCompactionHeader` keeps classifying them, and
 * the watermark compactor keeps treating them as headers).
 */
export function splitRenderedBlocks(text: string): string[] {
    if (!text.trim()) {
        return [];
    }
    const chunks: string[] = [];
    const pattern = /<context-block\b[^>]*>[\s\S]*?<\/context-block>/g;
    let match = pattern.exec(text);
    while (match !== null) {
        chunks.push(match[0]);
        match = pattern.exec(text);
    }
    return chunks;
}

/**
 * Turn the folded blocks of a ledger into the Layer 1 header messages for `placement: 'macro'`,
 * i.e. the messages that a `{{agenticBlocks}}` block would have produced.
 */
export function buildAgenticHeaderMessages(ledger: CompressionLedger): CanonicalMessage[] {
    return getActiveBlocks(ledger).map((block) => renderContextBlockMessage(block));
}

/** `mNNNNN` for a 1-based thread index (kept here so tools/tests share one formatter). */
export function refForIndex(index: number): string {
    return formatRef(index);
}
