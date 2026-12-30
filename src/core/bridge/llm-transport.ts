import type {
    ApiConnection,
    CanonicalContentPart,
    CanonicalMessage,
    CanonicalToolCall,
    CanonicalToolSchema,
    MediaAttachment,
    TokenUsage,
} from '../types';

export type LLMToolChoiceMode = 'auto' | 'required' | 'none';

export interface LLMToolChoice {
    mode: LLMToolChoiceMode;
    /**
     * Optional whitelist of tool names allowed in this round (compiler intersects with `request.tools`).
     * Never mutates top-level `request.tools`; maps only to backend decoding config.
     */
    allowedToolNames?: readonly string[];
}

export interface LLMRequest {
    connectionId: string;
    connection?: ApiConnection;
    messages: CanonicalMessage[];
    tools: CanonicalToolSchema[];
    cacheBreakpoints?: number[];
    toolChoice?: LLMToolChoice;
    stream?: boolean;
    signal?: AbortSignal;
    /**
     * Escape every non-ASCII code unit in the final serialized request body as `\uXXXX`.
     * The JSON payload stays lossless after `JSON.parse`; only the wire text is ASCII-only.
     */
    wireUnicodeEscape?: boolean;
}

export interface LLMResponse {
    content: string;
    reasoningContent?: string;
    toolCalls: CanonicalToolCall[];
    /** Model-emitted canonical media parts (preserving `thoughtSignature` for multi-turn echo-back). */
    mediaParts?: CanonicalContentPart[];
    /** Normalized model-emitted media attachments ready for display/storage. */
    media?: MediaAttachment[];
    usage: TokenUsage;
    finishReason?: string;
    /** Actual upstream model name returned by the provider (e.g. OpenRouter routed model, Anthropic snapshot, Gemini modelVersion). */
    responseModel?: string;
    /** Time to first content-bearing token/chunk in milliseconds for the final HTTP attempt (excludes retry backoff sleep). */
    ttftMs?: number;
    raw?: unknown;
}

export type LLMStreamChunkType =
    | 'text_delta'
    | 'reasoning_delta'
    | 'tool_call_delta'
    | 'media_part'
    | 'usage'
    | 'done';

export interface LLMStreamChunk {
    type: LLMStreamChunkType;
    textDelta?: string;
    reasoningDelta?: string;
    toolCallIndex?: number;
    toolCallId?: string;
    toolName?: string;
    argumentsDelta?: string;
    thoughtSignature?: string;
    /** Model-emitted canonical media part (preserving `thoughtSignature` for Gemini multi-turn editing). */
    mediaPart?: CanonicalContentPart;
    /** Normalized media attachment emitted during streaming. */
    media?: MediaAttachment;
    usage?: TokenUsage;
    finishReason?: string;
    /** Actual upstream model name reported by the provider stream (emitted when first seen and on `done`). */
    responseModel?: string;
    /** Time to first content-bearing token/chunk in milliseconds for the active HTTP attempt. */
    ttftMs?: number;
}

export interface RemoteModelInfo {
    id: string;
    displayName?: string;
    ownedBy?: string;
    contextLength?: number;
}

export interface ListModelsRequest {
    connectionId?: string;
    connection?: ApiConnection;
    signal?: AbortSignal;
}

export interface LLMTransport {
    complete(request: LLMRequest): Promise<LLMResponse>;
    stream(request: LLMRequest): AsyncIterable<LLMStreamChunk>;
    listModels?(request: ListModelsRequest): Promise<RemoteModelInfo[]>;
}
