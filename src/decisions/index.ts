// Entry point for `subq-toolkit/decisions`: the Snap client (SPEC §5.4).
// It never imports "openai", so it works without it and stays small.

export { createDecisions, DEFAULT_DECISIONS_TIMEOUT_MS } from "./client";
export { q, choiceCriteria } from "./builders";
export { LARGE_IMAGE_PIXELS, prepareImage, prepareImages } from "./images";
export type { PreparedImage, ImageContext } from "./images";
export { snapLimitsFor } from "./validate";
export type * from "./types";

// Errors are re-exported so `/decisions` users can catch them without the main entry.
// tsup's code splitting keeps one shared copy of errors.ts across entries.
export {
  SubqError,
  isSubqError,
  SubqAuthError,
  SubqInsufficientCreditsError,
  SubqPermissionError,
  SubqNotFoundError,
  SubqPayloadTooLargeError,
  SubqValidationError,
  SubqContextLengthError,
  SubqModelRejectedError,
  SubqRateLimitError,
  SubqOverloadedError,
  SubqServerError,
  SubqTimeoutError,
  SubqConnectionError,
  SubqGuardError,
} from "../errors";
export type { SubqWarning, WarnFn, ConcurrencyOptions, TransportOptions, UploadRequest } from "../types";
export type { SubqFetch } from "../transport/fetch";
export type { Limiter, PoolStats, ReleaseFn } from "../transport/limiter";
export type { CostEstimate } from "../cost";
export { DEFAULT_SNAP_MODEL } from "../models";
export type { SnapLimits } from "../models";
