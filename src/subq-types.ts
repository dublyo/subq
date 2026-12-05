// SubQ-specific types layered on top of the `openai` types (SPEC §5.2).
// Nothing global is patched: every interface here extends or narrows an openai type.
// Type-only imports, so this file adds no runtime dependency.

import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateParamsBase,
  ChatCompletionMessage,
  ChatCompletionMessageParam,
  ChatCompletionAssistantMessageParam,
} from "openai/resources/chat/completions";
import type { CompletionUsage } from "openai/resources/completions";
import type {
  Response as OpenAIResponse,
  ResponseCreateParamsBase,
  ResponseOutputItem,
  ResponseOutputMessage,
  ResponseReasoningItem,
  ResponseStreamEvent,
  ResponseUsage,
} from "openai/resources/responses/responses";
import type { Reasoning } from "openai/resources/shared";
import type { Stream } from "openai/streaming";
import type { CostEstimate } from "./cost";

// ---------------------------------------------------------------------------
// Shared

/**
 * Reasoning efforts SubQ accepts. `low`, `high` (default) and `max` are native;
 * `minimal`, `medium` and `xhigh` are accepted and run as `low`, `high` and `max`.
 * `"none"` is rejected by SubQ (the guards rewrite it to `"low"`).
 */
export type SubqReasoningEffort = "low" | "high" | "max" | "minimal" | "medium" | "xhigh";

/** Extra fields the toolkit attaches to every non-streaming result. Non-enumerable, so JSON stays clean. */
export interface SubqResultMeta {
  /** `x-request-id` of the call, when SubQ sent one (the Files API sends none). */
  readonly requestId: string | null;
  /** Cost from SubQ's published prices, or null when the reply carried no usage. */
  readonly cost: CostEstimate | null;
  /** True when the reply stopped at the token limit but still carried text (see `throwOnLength`). */
  readonly truncated: boolean;
}

/** An openai `Stream` returned by the SubQ methods: errors are mapped to `SubqError`, truncation checked at the end. */
export type SubqStream<T> = Stream<T> & {
  /** `x-request-id` of the streaming call, when SubQ sent one. */
  readonly requestId: string | null;
};

/**
 * Per-call options for the SubQ-level methods. These are openai's request options, minus
 * the retry count (the toolkit retries in its own transport), plus two SubQ settings.
 */
export interface SubqRequestOptions {
  signal?: AbortSignal | null;
  /** Milliseconds until response headers arrive. Defaults to the client's `timeoutMs`. */
  timeout?: number;
  headers?: Record<string, string>;
  /** Toolkit retries for this call (SPEC §7.3). Defaults to the client's `maxRetries`. */
  maxRetries?: number;
  /** Override the client's `strict` setting for this call. */
  strict?: boolean;
}

// ---------------------------------------------------------------------------
// Chat Completions

/** Usage as SubQ reports it on Chat, including cache and multimodal details. */
export interface SubqCompletionUsage extends Omit<CompletionUsage, "prompt_tokens_details" | "completion_tokens_details"> {
  prompt_tokens_details?: {
    cached_tokens?: number;
    audio_tokens?: number;
    multimodal_tokens?: { image?: number; audio?: number; video?: number };
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
    accepted_prediction_tokens?: number;
    rejected_prediction_tokens?: number;
    audio_tokens?: number;
  };
}

/** An assistant message with SubQ's separate `reasoning` field. */
export interface SubqChatMessage extends ChatCompletionMessage {
  /** Readable reasoning, or an opaque `rt…` trace (SPEC §5.7). `null` when there is none. */
  reasoning?: string | null;
}

export interface SubqChatChoice extends Omit<ChatCompletion.Choice, "message"> {
  message: SubqChatMessage;
}

export interface SubqChatCompletion extends Omit<ChatCompletion, "choices" | "usage"> {
  choices: SubqChatChoice[];
  usage?: SubqCompletionUsage;
}

export interface SubqChatChunkDelta extends ChatCompletionChunk.Choice.Delta {
  /** Reasoning text, streamed before the content deltas. */
  reasoning?: string | null;
}

export interface SubqChatChunkChoice extends Omit<ChatCompletionChunk.Choice, "delta"> {
  delta: SubqChatChunkDelta;
}

export interface SubqChatCompletionChunk extends Omit<ChatCompletionChunk, "choices" | "usage"> {
  choices: SubqChatChunkChoice[];
  usage?: SubqCompletionUsage | null;
}

/** An assistant message sent back to SubQ, optionally with the reasoning (trace) it produced. */
export interface SubqAssistantMessageParam extends ChatCompletionAssistantMessageParam {
  reasoning?: string | null;
  /** The encrypted trace, sent back when `replayReasoningTrace` is on (SPEC §5.7). */
  reasoning_content?: string;
}

export type SubqChatMessageParam = ChatCompletionMessageParam | SubqAssistantMessageParam;

/** Chat params: `model` is optional (defaults to the client's `savantModel`) and efforts include SubQ's values. */
export interface SubqChatCompletionCreateParamsBase
  extends Omit<ChatCompletionCreateParamsBase, "model" | "messages" | "reasoning_effort" | "stream"> {
  model?: string;
  messages: SubqChatMessageParam[];
  reasoning_effort?: SubqReasoningEffort | "none" | null;
  stream?: boolean | null;
}

export interface SubqChatCompletionCreateParamsNonStreaming extends SubqChatCompletionCreateParamsBase {
  stream?: false | null;
}

export interface SubqChatCompletionCreateParamsStreaming extends SubqChatCompletionCreateParamsBase {
  stream: true;
}

export type SubqChatCompletionCreateParams =
  | SubqChatCompletionCreateParamsNonStreaming
  | SubqChatCompletionCreateParamsStreaming;

export type SubqChatCompletionResult = SubqChatCompletion & SubqResultMeta;

// ---------------------------------------------------------------------------
// Responses

/** Message output items gain `phase`; SubQ marks the answer with `"final_answer"`. */
export type SubqResponseOutputMessage = Omit<ResponseOutputMessage, "phase"> & {
  phase?: "final_answer" | "commentary" | (string & {}) | null;
};

/** Reasoning items carry `content[]` parts of type `reasoning_text`; `summary` is always empty on SubQ. */
export type SubqResponseReasoningItem = ResponseReasoningItem;

export type SubqResponseOutputItem =
  | SubqResponseOutputMessage
  | Exclude<ResponseOutputItem, ResponseOutputMessage>;

export interface SubqResponse extends Omit<OpenAIResponse, "output" | "usage"> {
  output: SubqResponseOutputItem[];
  usage?: ResponseUsage;
}

export type SubqResponseStreamEvent = ResponseStreamEvent;

export interface SubqResponseReasoning extends Omit<Reasoning, "effort"> {
  effort?: SubqReasoningEffort | "none" | null;
  /** Accepted by the guards (rewritten): `{ enabled: false }` turns into effort "low". */
  enabled?: boolean;
}

/** Responses params: `model` optional (defaults to `savantModel`), SubQ efforts allowed. */
export interface SubqResponseCreateParamsBase extends Omit<ResponseCreateParamsBase, "model" | "reasoning" | "stream"> {
  model?: string;
  reasoning?: SubqResponseReasoning | null;
  stream?: boolean | null;
}

export interface SubqResponseCreateParamsNonStreaming extends SubqResponseCreateParamsBase {
  stream?: false | null;
}

export interface SubqResponseCreateParamsStreaming extends SubqResponseCreateParamsBase {
  stream: true;
}

export type SubqResponseCreateParams = SubqResponseCreateParamsNonStreaming | SubqResponseCreateParamsStreaming;

export type SubqResponseResult = SubqResponse & SubqResultMeta;

// ---------------------------------------------------------------------------
// Files, Conversations, Models (SubQ's documented shapes)

export type SubqFileStatus = "uploaded" | "processed" | "error" | (string & {});

export interface SubqFile {
  id: string;
  object: "file";
  bytes: number;
  created_at: number;
  expires_at: number | null;
  filename: string;
  purpose: string;
  status: SubqFileStatus | null;
}

export interface SubqFileDeleted {
  id: string;
  object: string;
  deleted: boolean;
}

/** A cursor page as SubQ returns it: paginate with `last_id` as the next `after`. */
export interface SubqCursorPage<T> {
  object: "list";
  data: T[];
  first_id: string | null;
  last_id: string | null;
  has_more: boolean;
}

export interface SubqConversation {
  id: string;
  object: "conversation";
  created_at: number;
  metadata: Record<string, string>;
}

export interface SubqConversationDeleted {
  id: string;
  object: "conversation.deleted";
  deleted: boolean;
}

/** A conversation item (message, function call, web search…). Shapes follow Responses output items. */
export type SubqConversationItem = { id: string; type: string } & Record<string, unknown>;

export interface SubqModel {
  id: string;
  object: "model";
  created?: number;
  owned_by?: string;
}

export interface SubqModelList {
  object: "list";
  data: SubqModel[];
}
