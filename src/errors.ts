// Error classes and the parser for both SubQ error shapes.
// MUST NOT import "openai" (see SPEC §3 build rules).

const BRAND = Symbol.for("subq-toolkit.error");

export type SubqEndpoint =
  | "chat"
  | "responses"
  | "conversations"
  | "files"
  | "models"
  | "decisions"
  | "local"
  | "unknown";

export interface SubqErrorInit {
  status?: number;
  code?: string;
  type?: string;
  param?: string;
  requestId?: string;
  endpoint?: SubqEndpoint;
  raw?: unknown;
  cause?: unknown;
}

export class SubqError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly type?: string;
  readonly param?: string;
  readonly requestId?: string;
  readonly endpoint: SubqEndpoint;
  readonly raw?: unknown;

  constructor(message: string, init: SubqErrorInit = {}) {
    const withId = init.requestId && !message.includes(init.requestId) ? `${message} (request id: ${init.requestId})` : message;
    super(withId, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = new.target.name;
    this.status = init.status;
    this.code = init.code;
    this.type = init.type;
    this.param = init.param;
    this.requestId = init.requestId;
    this.endpoint = init.endpoint ?? "unknown";
    this.raw = init.raw;
    Object.defineProperty(this, BRAND, { value: true, enumerable: false });
  }
}

/** True for any error created by subq-toolkit, across ESM/CJS copies. */
export function isSubqError(e: unknown): e is SubqError {
  return typeof e === "object" && e !== null && (e as Record<symbol, unknown>)[BRAND] === true;
}

export class SubqAuthError extends SubqError {}
export class SubqInsufficientCreditsError extends SubqError {}
export class SubqPermissionError extends SubqError {}
export class SubqNotFoundError extends SubqError {}
export class SubqFileNotReadyError extends SubqError {}
export class SubqPayloadTooLargeError extends SubqError {}
export class SubqValidationError extends SubqError {}
export class SubqUnsupportedError extends SubqError {}
export class SubqContextLengthError extends SubqError {}
export class SubqModelRejectedError extends SubqError {}
export class SubqRateLimitError extends SubqError {}
export class SubqOverloadedError extends SubqError {}
export class SubqServerError extends SubqError {}
export class SubqTimeoutError extends SubqError {}
export class SubqConnectionError extends SubqError {}
export class SubqGuardError extends SubqError {}
export class SubqFileError extends SubqError {}
export class SubqToolLoopError extends SubqError {}

export class SubqTruncatedError extends SubqError {
  readonly partial: string;
  readonly usage?: unknown;
  readonly hint: string;
  constructor(message: string, init: SubqErrorInit & { partial?: string; usage?: unknown; hint?: string } = {}) {
    super(message, init);
    this.partial = init.partial ?? "";
    this.usage = init.usage;
    this.hint = init.hint ?? "Raise max_tokens / max_output_tokens above 16,000, or lower the reasoning effort.";
  }
}

export class SubqStreamIncompleteError extends SubqError {
  readonly partial?: string;
  constructor(message: string, init: SubqErrorInit & { partial?: string } = {}) {
    super(message, init);
    this.partial = init.partial;
  }
}

/** Remove anything that looks like an API key from a string. */
export function redactKeys(text: string, apiKey?: string): string {
  let out = text;
  if (apiKey && apiKey.length >= 8) out = out.split(apiKey).join("[redacted]");
  return out.replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{8,}/g, "$1…[redacted]").replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]");
}

interface ParsedBody {
  message?: string;
  code?: string;
  type?: string;
  param?: string;
}

/** Parse either `{error:{...}}` (OpenAI-style) or `{detail:{...}}` (Decisions) bodies, plus odd variants. */
export function parseErrorBody(body: unknown): ParsedBody {
  if (body === null || body === undefined) return {};
  if (typeof body === "string") {
    const trimmed = body.trim();
    if (!trimmed) return {};
    try {
      return parseErrorBody(JSON.parse(trimmed));
    } catch {
      return { message: trimmed.slice(0, 500) };
    }
  }
  if (typeof body !== "object") return { message: String(body) };
  const b = body as Record<string, unknown>;
  if (b.error && typeof b.error === "object") {
    const e = b.error as Record<string, unknown>;
    return {
      message: typeof e.message === "string" ? e.message : undefined,
      code: typeof e.code === "string" ? e.code : undefined,
      type: typeof e.type === "string" ? e.type : undefined,
      param: typeof e.param === "string" ? e.param : undefined,
    };
  }
  if (typeof b.error === "string") return { message: b.error };
  if ("detail" in b) {
    const d = b.detail;
    if (typeof d === "string") return { message: d };
    if (Array.isArray(d)) {
      const msgs = d
        .map((x) => {
          if (x && typeof x === "object") {
            const o = x as Record<string, unknown>;
            const loc = Array.isArray(o.loc) ? o.loc.join("/") : "";
            return `${loc ? loc + ": " : ""}${String(o.msg ?? "")}`;
          }
          return String(x);
        })
        .filter(Boolean);
      return { message: msgs.join("; "), type: "validation_error", code: "validation_error" };
    }
    if (d && typeof d === "object") {
      const o = d as Record<string, unknown>;
      const et = typeof o.error_type === "string" ? o.error_type : undefined;
      return { message: typeof o.message === "string" ? o.message : undefined, type: et, code: et };
    }
  }
  if (typeof b.message === "string") return { message: b.message };
  return {};
}

/** Build the right SubqError subclass from an HTTP status and response body. */
export function errorFromResponse(
  status: number,
  body: unknown,
  opts: { requestId?: string; endpoint?: SubqEndpoint; apiKey?: string; cause?: unknown } = {},
): SubqError {
  const p = parseErrorBody(body);
  const code = p.code;
  const baseMsg = p.message ? redactKeys(p.message, opts.apiKey) : `SubQ API error ${status}`;
  const message = code && !baseMsg.includes(code) ? `${status} ${code}: ${baseMsg}` : `${status}: ${baseMsg}`;
  const init: SubqErrorInit = {
    status,
    code,
    type: p.type,
    param: p.param,
    requestId: opts.requestId,
    endpoint: opts.endpoint,
    raw: body,
    cause: opts.cause,
  };
  if (code === "model_rejected_request") return new SubqModelRejectedError(message, init);
  if (code === "context_length_exceeded") return new SubqContextLengthError(message, init);
  if (status === 400 && (code === "unsupported_value" || code === "unsupported_parameter")) return new SubqUnsupportedError(message, init);
  switch (status) {
    case 401:
      return new SubqAuthError(message, init);
    case 402:
      return new SubqInsufficientCreditsError(message, init);
    case 403:
      return new SubqPermissionError(message, init);
    case 404:
      return new SubqNotFoundError(message, init);
    case 409:
      return new SubqFileNotReadyError(message, init);
    case 413:
      return new SubqPayloadTooLargeError(message, init);
    case 429:
      return new SubqRateLimitError(message, init);
    case 529:
      return new SubqOverloadedError(message, init);
  }
  if (status === 400 || status === 422) return new SubqValidationError(message, init);
  if (status >= 500) return new SubqServerError(message, init);
  return new SubqError(message, init);
}

/** Map a path like "/v1/chat/completions" to an endpoint label. */
export function endpointFromPath(path: string): SubqEndpoint {
  if (path.includes("/chat/completions")) return "chat";
  if (path.includes("/responses")) return "responses";
  if (path.includes("/conversations")) return "conversations";
  if (path.includes("/files")) return "files";
  if (path.includes("/models")) return "models";
  if (path.includes("/systemone")) return "decisions";
  return "unknown";
}

/** The class name of an object (openai's error classes don't set `name`). */
function className(e: Record<string, unknown>): string {
  const ctor = (e as { constructor?: { name?: unknown } }).constructor;
  return ctor && typeof ctor.name === "string" ? ctor.name : "";
}

/**
 * openai builds a status error's message as `${status} ${text}`; for a body that isn't JSON
 * that text is the raw body. Recover it so the message isn't just "SubQ API error N".
 */
function rawBodyFromMessage(message: unknown, status: number): string | undefined {
  if (typeof message !== "string") return undefined;
  const prefix = `${status} `;
  if (!message.startsWith(prefix)) return undefined;
  const rest = message.slice(prefix.length).trim();
  if (!rest || rest === "status code (no body)") return undefined;
  return rest;
}

/**
 * Convert anything thrown by the openai SDK (or our own transport) into a SubqError.
 * Unwraps `cause` first: openai wraps errors thrown from fetch in APIConnectionError.
 * Uses duck typing (property shapes and class names), never `instanceof` on openai classes.
 */
export function toSubqError(err: unknown, opts: { endpoint?: SubqEndpoint; apiKey?: string } = {}): SubqError {
  if (isSubqError(err)) return err;
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    if (isSubqError(e.cause)) return e.cause;
    const name = typeof e.name === "string" ? e.name : "";
    const cls = className(e);
    const status = typeof e.status === "number" ? e.status : undefined;
    const headers = e.headers as { get?: (k: string) => string | null } | undefined;
    const requestId =
      (typeof e.requestID === "string" ? e.requestID : undefined) ??
      (headers && typeof headers.get === "function" ? (headers.get("x-request-id") ?? undefined) : undefined);
    if (status !== undefined) {
      const body = e.error !== undefined && e.error !== null ? { error: e.error } : (e.body ?? rawBodyFromMessage(e.message, status));
      return errorFromResponse(status, body, { requestId, endpoint: opts.endpoint, apiKey: opts.apiKey, cause: err });
    }
    const msg = redactKeys(typeof e.message === "string" ? e.message : String(err), opts.apiKey);
    if (name === "AbortError" || name === "APIUserAbortError" || cls === "APIUserAbortError" || (cls.startsWith("API") && msg === "Request was aborted.")) {
      return new SubqError(`Request aborted: ${msg}`, { endpoint: opts.endpoint, cause: err, code: "aborted" });
    }
    if (name.includes("Timeout") || cls.includes("Timeout") || /timed? ?out/i.test(msg)) return new SubqTimeoutError(msg, { endpoint: opts.endpoint, cause: err });
    if (name.includes("Connection") || cls.includes("Connection") || name === "TypeError") {
      return new SubqConnectionError(msg, { endpoint: opts.endpoint, cause: err });
    }
    // An error sent inside a stream: openai throws `APIError(undefined, data.error)` for an
    // `event: error` frame or a chunk carrying `error`, with no status. Keep SubQ's code.
    if (e.error !== undefined && e.error !== null) {
      const p = parseErrorBody(typeof e.error === "object" ? { error: e.error } : { error: String(e.error) });
      const detail = p.message ? redactKeys(p.message, opts.apiKey) : msg;
      const message = `The stream sent an error${p.code ? ` (${p.code})` : ""}: ${detail}`;
      const init: SubqErrorInit = { code: p.code, type: p.type, param: p.param, requestId, endpoint: opts.endpoint, raw: e.error, cause: err };
      if (p.code === "model_rejected_request") return new SubqModelRejectedError(message, init);
      if (p.code === "context_length_exceeded") return new SubqContextLengthError(message, init);
      return new SubqStreamIncompleteError(message, init);
    }
    return new SubqError(msg, { endpoint: opts.endpoint, cause: err, ...(requestId ? { requestId } : {}) });
  }
  return new SubqError(String(err), { endpoint: opts.endpoint });
}
