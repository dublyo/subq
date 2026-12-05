// Retry policy for the SubQ transport (SPEC §7.3).
// MUST NOT import "openai". No node:* imports.

import { SubqConnectionError, isSubqError, redactKeys, type SubqEndpoint } from "../errors";

/** Longest single backoff before jitter (SPEC §7.3: "capped at 20 s"). */
export const MAX_BACKOFF_MS = 20_000;
/** First backoff; doubles every attempt: 1 s, 2 s, 4 s, 8 s, 16 s, 20 s … */
export const BASE_BACKOFF_MS = 1_000;
/** Jitter added on top of the backoff, as a fraction of it (0–25%). */
export const MAX_JITTER = 0.25;

/**
 * Should a response with this status be retried?
 *
 * - 429 (both codes; SubQ doesn't charge for it), 502, 503 and 529: yes.
 * - 504: only on GET/HEAD/DELETE. A 504 on any POST is never retried: the earlier attempt
 *   may still be running and billed (chat, responses, the Snap input on /systemone), or
 *   may already have stored a copy (/files, /conversations).
 * - Everything else (400, 401, 402, 403, 404, 409, 413, 422, other 5xx): no.
 */
export function isRetryableStatus(status: number, method: string, _endpoint?: SubqEndpoint): boolean {
  if (status === 429 || status === 502 || status === 503 || status === 529) return true;
  if (status === 504) return method.toUpperCase() !== "POST";
  return false;
}

/** Backoff before retry number `attempt` (0-based): 1 s, 2 s, 4 s … capped at 20 s, plus 0–25% jitter. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempt), MAX_BACKOFF_MS);
  const r = Math.min(Math.max(random(), 0), 1);
  return Math.round(base * (1 + r * MAX_JITTER));
}

/** The reason an aborted signal carries, or a standard AbortError. */
export function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  return makeAbortError();
}

export function makeAbortError(message = "This operation was aborted"): Error {
  if (typeof DOMException !== "undefined") return new DOMException(message, "AbortError");
  const e = new Error(message);
  e.name = "AbortError";
  return e;
}

/** setTimeout-based sleep that rejects with the signal's reason when aborted. */
export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Only bodies we can send again unchanged are retried (SPEC §7.3): none, string,
 * ArrayBuffer (and typed-array views of one), Blob, FormData and URLSearchParams.
 * A ReadableStream or async iterable is consumed by the first attempt.
 */
export function canResendBody(body: unknown): boolean {
  if (body === undefined || body === null) return true;
  if (typeof body === "string") return true;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true;
  if (typeof Blob !== "undefined" && body instanceof Blob) return true;
  if (typeof FormData !== "undefined" && body instanceof FormData) return true;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return true;
  return false;
}

/** True for AbortError / TimeoutError style errors (from a signal or fetch). */
export function isAbortLike(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError" || name === "APIUserAbortError";
}

// System error codes that mean the request never reached the server, so
// sending it again cannot double-bill (DNS, refused connection, TLS setup).
const PRE_SEND_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_FAIL",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "EPROTO",
]);

// Codes that mean the request may already have been sent: never retried.
const POST_SEND_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT"]);

// Message patterns for runtimes that don't expose codes (Deno, Bun, edge).
const PRE_SEND_PATTERNS = [
  /dns error/i,
  /failed to lookup address/i,
  /getaddrinfo/i,
  /connection refused/i,
  /tcp connect error/i,
  /unable to connect/i,
  /certificate/i,
  /tls handshake/i,
];

/** Walk an error, its `cause` chain and AggregateError members, collecting objects. */
function errorChain(err: unknown, depth = 0, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (!err || typeof err !== "object" || depth > 5) return out;
  const e = err as Record<string, unknown>;
  out.push(e);
  if (Array.isArray(e.errors)) for (const sub of e.errors) errorChain(sub, depth + 1, out);
  if (e.cause !== undefined && e.cause !== err) errorChain(e.cause, depth + 1, out);
  return out;
}

/** The first system error code found anywhere in the error chain. */
export function connectionErrorCode(err: unknown): string | undefined {
  for (const e of errorChain(err)) {
    if (typeof e.code === "string" && e.code) return e.code;
  }
  return undefined;
}

/**
 * Was this fetch failure a connection error that happened before the request
 * was sent (DNS, ECONNREFUSED, TLS)? Only those are retried (SPEC §7.3).
 * Aborts, timeouts and resets after sending are not.
 */
export function isPreSendConnectionError(err: unknown): boolean {
  if (isSubqError(err) || isAbortLike(err)) return false;
  const chain = errorChain(err);
  let preSend = false;
  for (const e of chain) {
    const code = typeof e.code === "string" ? e.code : undefined;
    if (code && POST_SEND_CODES.has(code)) return false;
    if (code && (PRE_SEND_CODES.has(code) || code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_"))) preSend = true;
  }
  if (preSend) return true;
  const text = chain.map((e) => (typeof e.message === "string" ? e.message : "")).join(" | ");
  if (/reset|broken pipe|socket hang up|timed? ?out/i.test(text)) return false;
  return PRE_SEND_PATTERNS.some((re) => re.test(text));
}

/**
 * Turn a fetch failure into a SubqConnectionError whose message and cause no
 * longer contain the API key (SPEC §7.1 step 6). Abort errors and SubqErrors
 * pass through unchanged, so callers (and the openai SDK) still recognise them.
 */
export function sanitizeFetchError(err: unknown, apiKey: string, endpoint: SubqEndpoint): unknown {
  if (isSubqError(err) || isAbortLike(err)) return err;
  const message = redactKeys(err instanceof Error ? err.message : String(err), apiKey);
  const cause = sanitizeCause(err, apiKey, 0);
  const code = connectionErrorCode(err);
  return new SubqConnectionError(`Connection to SubQ failed: ${message}`, { endpoint, cause, ...(code ? { code } : {}) });
}

/** A copy of an error chain with every message redacted; keeps name and code. */
function sanitizeCause(err: unknown, apiKey: string, depth: number): unknown {
  if (!err || typeof err !== "object") return typeof err === "string" ? redactKeys(err, apiKey) : err;
  const e = err as Record<string, unknown>;
  const msg = typeof e.message === "string" ? e.message : String(err);
  const nested = depth < 4 && e.cause !== undefined && e.cause !== err ? sanitizeCause(e.cause, apiKey, depth + 1) : undefined;
  const copy = new Error(redactKeys(msg, apiKey), nested !== undefined ? { cause: nested } : undefined);
  if (typeof e.name === "string") copy.name = e.name;
  if (typeof e.code === "string") (copy as Error & { code?: string }).code = e.code;
  return copy;
}
