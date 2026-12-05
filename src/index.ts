// Main entry: `subq-toolkit` (SPEC §3, §5).
// Unofficial; not affiliated with Subquadratic.

// Client
export { createSubq, DEFAULT_TIMEOUT_MS, DEFAULT_STREAM_IDLE_TIMEOUT_MS, DEFAULT_MAX_RETRIES } from "./client";
export type { CreateSubqOptions, SubqClient, SubqClientConfig } from "./client";
export type { SubqChat, SubqChatCompletions } from "./resources/chat";
export type { SubqResponses } from "./resources/responses";
export type { SubqFiles, FileUploadInput, FileUploadOptions, FileListParams, WaitUntilProcessedOptions, DeleteAllOptions, DeleteAllResult } from "./resources/files";
export type {
  SubqConversations,
  SubqConversationItems,
  ConversationCreateParams,
  ConversationItemListParams,
  SubqUserTextItem,
} from "./resources/conversations";
export type { SubqModels } from "./resources/models";

// Errors
export {
  SubqError,
  isSubqError,
  SubqAuthError,
  SubqInsufficientCreditsError,
  SubqPermissionError,
  SubqNotFoundError,
  SubqFileNotReadyError,
  SubqPayloadTooLargeError,
  SubqValidationError,
  SubqUnsupportedError,
  SubqContextLengthError,
  SubqModelRejectedError,
  SubqRateLimitError,
  SubqOverloadedError,
  SubqServerError,
  SubqTimeoutError,
  SubqConnectionError,
  SubqGuardError,
  SubqTruncatedError,
  SubqStreamIncompleteError,
  SubqFileError,
  SubqToolLoopError,
} from "./errors";
export type { SubqEndpoint, SubqErrorInit } from "./errors";

// Models, prices, cost
export {
  MODELS,
  MODELS_AS_OF,
  modelInfo,
  compareModels,
  isSnapModel,
  isShutdownModel,
  DEFAULT_SAVANT_MODEL,
  DEFAULT_SNAP_MODEL,
  SAVANT_CONTEXT,
  SNAP_CONTEXT,
  SAVANT_EFFORTS,
  SNAP_LIMITS_1_3,
  SNAP_LIMITS_1_2,
  SNAP_LIMITS_OLD,
} from "./models";
export type { ModelInfo, ModelKind, ModelStatus, LimitPool, SnapLimits, RateLimits, ModelCheck } from "./models";
export { PRICES, mergePrices } from "./prices";
export type { PriceTable, ModelPrice } from "./prices";
export { estimateCost, estimateTokens, estimateRequestCost, fitsContext } from "./cost";
export type { CostEstimate, CostBreakdown, EstimateCostOptions } from "./cost";

// Guards
export { toStrictSchema } from "./guards";
export type { SubqWarning, WarnFn, ConcurrencyOptions, TransportOptions, UploadRequest } from "./types";
export type { SubqFetch } from "./transport/fetch";
export type { Limiter, PoolStats, ReleaseFn } from "./transport/limiter";

// Helpers
export { finalText, reasoningText, webSearchQueries } from "./helpers/output";
export { ask, WEB_SEARCH_INSTRUCTION } from "./helpers/ask";
export type { AskOptions, AskResult, AskFile, AskDelta } from "./helpers/ask";
export { runTools } from "./helpers/tools";
export type { RunToolsOptions, RunToolsResult, ToolDefinition, ToolContext, ToolCallRecord } from "./helpers/tools";
export {
  isReasoningTrace,
  stripReasoningTrace,
  extractReasoningTraces,
  ReasoningTraceFilter,
  REASONING_TRACE_RE,
} from "./helpers/reasoning";

// Snap decisions (also available from `subq-toolkit/decisions`)
export { createDecisions, q, choiceCriteria } from "./decisions";
export type * from "./decisions/types";

// SubQ types layered on openai's
export type * from "./subq-types";
