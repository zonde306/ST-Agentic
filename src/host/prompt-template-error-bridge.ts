export const PROMPT_TEMPLATE_ERROR_EVENT = 'st_prompt_template_error';

export interface PromptTemplateErrorDetail {
    source?: unknown;
    timestamp?: unknown;
    phase?: unknown;
    where?: unknown;
    message?: unknown;
    name?: unknown;
    stack?: unknown;
    meta?: unknown;
    error?: unknown;
}

export interface PromptTemplateErrorBridgeOptions {
    eventTarget?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
    onError: (detail: PromptTemplateErrorDetail) => void;
}

function extractDetail(event: Event): PromptTemplateErrorDetail | null {
    const detail = (event as CustomEvent<unknown>).detail;
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
        return null;
    }
    return detail as PromptTemplateErrorDetail;
}

/**
 * Listen for errors that ST-Prompt-Template reports through its window-level
 * `st_prompt_template_error` CustomEvent. Window dispatch keeps capture independent
 * of which extension initializes first.
 */
export function bindPromptTemplateErrorEvents(
    options: PromptTemplateErrorBridgeOptions,
): () => void {
    const eventTarget = options.eventTarget
        ?? (typeof window !== 'undefined' ? window : undefined);
    if (!eventTarget) {
        return () => {};
    }

    const listener = (event: Event): void => {
        const detail = extractDetail(event);
        if (!detail) {
            return;
        }
        try {
            options.onError(detail);
        } catch (error) {
            console.warn('[ST-Agentic] prompt template error handler failed:', error);
        }
    };

    eventTarget.addEventListener(PROMPT_TEMPLATE_ERROR_EVENT, listener);
    return () => {
        eventTarget.removeEventListener(PROMPT_TEMPLATE_ERROR_EVENT, listener);
    };
}
