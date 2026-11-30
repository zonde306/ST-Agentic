import { applyRegexRules, type RegexExecutionOptions } from '@/core/regex';
import type { CanonicalContentPart, RegexRule, RegexStage } from '@/core/types';

export const WORKBENCH_REGEX_SCOPE = 'workbench' as const;

type ScopedRegexRule = RegexRule & { scope?: string };
type ScopedRegexExecutionOptions = RegexExecutionOptions & { scope?: string };

/**
 * Filter preset regex rules to those explicitly scoped to the Workbench (`scope === 'workbench'`).
 * Safe both before and after `RegexRule.scope` lands on the shared settings contract.
 */
export function filterWorkbenchRegexRules(rules?: readonly RegexRule[]): RegexRule[] {
    if (!rules || rules.length === 0) {
        return [];
    }
    return rules.filter((rule) => (rule as ScopedRegexRule).scope === WORKBENCH_REGEX_SCOPE);
}

/**
 * Apply `scope === 'workbench'` regex rules for `(stage, sender)` sequentially without mutating
 * caller inputs. Passes `scope: 'workbench'` in execution options for seamless post-merge alignment.
 */
export function applyWorkbenchRegex(
    text: string,
    rules: readonly RegexRule[] | undefined,
    stage: RegexStage,
    sender: 'user' | 'assistant',
): string {
    if (!text || !rules || rules.length === 0) {
        return text;
    }
    const workbenchRules = filterWorkbenchRegexRules(rules);
    if (workbenchRules.length === 0) {
        return text;
    }
    const options: ScopedRegexExecutionOptions = {
        stage,
        sender,
        scope: WORKBENCH_REGEX_SCOPE,
    };
    return applyRegexRules(text, workbenchRules, options);
}

/**
 * Apply `scope === 'workbench'` regex rules to canonical string or multimodal `CanonicalContentPart[]`
 * content (transforming only `type === 'text'` parts while preserving media/file parts verbatim).
 */
export function applyWorkbenchRegexToCanonicalContent(
    content: string | CanonicalContentPart[],
    rules: readonly RegexRule[] | undefined,
    stage: RegexStage,
    sender: 'user' | 'assistant',
): string | CanonicalContentPart[] {
    const workbenchRules = filterWorkbenchRegexRules(rules);
    if (workbenchRules.length === 0) {
        return content;
    }
    if (typeof content === 'string') {
        return applyWorkbenchRegex(content, workbenchRules, stage, sender);
    }
    return content.map((part) => {
        if (part.type !== 'text') {
            return part;
        }
        return {
            ...part,
            text: applyWorkbenchRegex(part.text, workbenchRules, stage, sender),
        };
    });
}
