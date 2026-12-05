// subqFetch: the fetch every SubQ call goes through (SPEC §7.1).
// MUST NOT import "openai". No node:* imports.
//
// Per call, in order:
//   1. read and remove the private x-subq-* headers, and strip the
//      openai-organization / openai-project headers;
//   2. apply the guards to JSON bodies (SPEC §6), which may auto-upload files;
//   3. wait for a concurrency slot in the request's pool (SPEC §7.4);
//   4. send through the base fetch, retrying per SPEC §7.3 (the slot is
//      released during backoff and taken again before the next attempt);
//   5. non-SSE bodies are read in full and returned as a new Response, so the
//      slot is freed at once; SSE bodies are wrapped with the completion and
//      idle checks (SPEC §6.3) and free the slot when they end.
// Errors thrown from here never contain the API key.

import { applyGuards } from "../guards";
import { endpointFromPath, type SubqEndpoint } from "../errors";
import { estimateTokens } from "../cost";
import { modelInfo, type LimitPool } from "../models";
import { HDR_MAX_RETRIES, HDR_POOL, HDR_SKIP_GUARDS, HDR_STRICT, type GuardContext, type GuardMeta, type TransportOptions } from "../types";
import { Limiter, type ReleaseFn } from "./limiter";
import { abortReason, backoffMs, canResendBody, defaultSleep, isPreSendConnectionError, isRetryableStatus, sanitizeFetchError } from "./retry";
import { wrapSseResponse } from "./sse";
import { uploadFileRaw } from "./upload";

/** A fetch-compatible function that also exposes its limiter and options. */
export interface SubqFetch {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  limiter: Limiter;
  options: TransportOptions;
}

/** Headers that would leak OpenAI account details to SubQ (SPEC §7.1). */
const STRIPPED_HEADERS = ["openai-organization", "openai-project"];
/** Statuses whose Response must not have a body. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const POOLS: ReadonlySet<string> = new Set<LimitPool>(["savant", "snap", "shared"]);

/** Per-call settings carried in private x-subq-* headers. */
interface CallSettings {
  maxRetries: number;
  strict: boolean;
  skipGuards: boolean;
  /** undefined = derive from the guards; null = take no slot. */
  pool: LimitPool | null | undefined;
}

function parseBool(v: string | null): boolean | undefined {
  if (v === null) return undefined;
  const s = v.trim().toLowerCase();
  if (s === "1" || s === "true" || s === "yes") return true;
  if (s === "0" || s === "false" || s === "no") return false;
  return undefined;
}

/** Read the x-subq-* headers into settings, then remove every x-subq-* header. */
function takeCallSettings(headers: Headers, opts: TransportOptions): CallSettings {
  const retriesRaw = headers.get(HDR_MAX_RETRIES);
  const retries = retriesRaw === null ? NaN : Number.parseInt(retriesRaw, 10);
  const poolRaw = headers.get(HDR_POOL)?.trim().toLowerCase();
  let pool: LimitPool | null | undefined;
  if (poolRaw === "none" || poolRaw === "null" || poolRaw === "") pool = null;
  else if (poolRaw && POOLS.has(poolRaw)) pool = poolRaw as LimitPool;

  const settings: CallSettings = {
    maxRetries: Number.isFinite(retries) && retries >= 0 ? retries : opts.maxRetries,
    strict: parseBool(headers.get(HDR_STRICT)) ?? opts.strict,
    skipGuards: parseBool(headers.get(HDR_SKIP_GUARDS)) ?? false,
    pool,
  };
  const privateNames: string[] = [];
  headers.forEach((_v, k) => {
    if (k.toLowerCase().startsWith("x-subq-")) privateNames.push(k);
  });
  for (const k of privateNames) headers.delete(k);
  for (const k of STRIPPED_HEADERS) headers.delete(k);
  return settings;
}

/** The request path relative to the base URL ("/chat/completions"), without the query. */
export function resolvePath(url: string, baseURL: string): string {
  let pathname: string;
  try {
    pathname = new URL(url, baseURL.endsWith("/") ? baseURL : `${baseURL}/`).pathname;
  } catch {
    pathname = url.split("?")[0] ?? url;
  }
  let basePath = "";
  try {
    basePath = new URL(baseURL).pathname.replace(/\/+$/, "");
  } catch {
    // keep the full pathname
  }
  if (basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`))) {
    pathname = pathname.slice(basePath.length) || "/";
  }
  return pathname.startsWith("/") ? pathname : `/${pathname}`;
}

/** Endpoints whose POSTs take a concurrency slot when the guards don't say otherwise. */
function poolFromBody(method: string, endpoint: SubqEndpoint, body: unknown): LimitPool | null {
  if (method !== "POST") return null;
  if (endpoint !== "chat" && endpoint !== "responses" && endpoint !== "decisions") return null;
  const model = body && typeof body === "object" ? (body as Record<string, unknown>).model : undefined;
  if (typeof model === "string" && model) return modelInfo(model).pool;
  return endpoint === "decisions" ? "snap" : "savant";
}

function isJsonContentType(headers: Headers): boolean {
  const ct = headers.get("content-type");
  return ct !== null && /application\/([\w.+-]*\+)?json/i.test(ct);
}

function isEventStream(res: Response): boolean {
  return /text\/event-stream/i.test(res.headers.get("content-type") ?? "");
}

/** Normalise fetch's arguments: URL string, method, merged headers, body, signal. */
function normaliseRequest(input: RequestInfo | URL, init: RequestInit | undefined) {
  const isRequest = typeof Request !== "undefined" && input instanceof Request;
  const url = isRequest ? (input as Request).url : input instanceof URL ? input.href : String(input);
  const method = (init?.method ?? (isRequest ? (input as Request).method : "GET")).toUpperCase();
  const headers = new Headers(isRequest ? (input as Request).headers : undefined);
  if (init?.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v));
  const signal = init?.signal ?? (isRequest ? (input as Request).signal : undefined) ?? undefined;
  // A Request carrying its own body (and no init.body) is sent as-is, once.
  const requestWithBody = isRequest && init?.body === undefined && (input as Request).body !== null ? (input as Request) : undefined;
  return { url, method, headers, body: init?.body, signal, requestWithBody };
}

/** Create the fetch used by the SubQ client, the openai client and Decisions. */
export function createSubqFetch(opts: TransportOptions): SubqFetch {
  const limiter = new Limiter(opts.concurrency);
  const sleep = opts.sleep ?? defaultSleep;

  const subqFetch = async function subqFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const req = normaliseRequest(input, init);
    const { url, method, headers, signal } = req;
    let body: BodyInit | null | undefined = req.body;
    const settings = takeCallSettings(headers, opts);
    const path = resolvePath(url, opts.baseURL);
    const endpoint = endpointFromPath(path);

    // ---- 1. guards (JSON string bodies only; SPEC §6) -----------------------
    let meta: GuardMeta | undefined;
    let parsedBody: unknown;
    if (typeof body === "string" && isJsonContentType(headers)) {
      try {
        parsedBody = JSON.parse(body);
      } catch {
        parsedBody = undefined; // not valid JSON: send untouched
      }
      if (!settings.skipGuards && parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
        const ctx: GuardContext = {
          strict: settings.strict,
          warn: opts.warn,
          fetchRemoteImages: opts.fetchRemoteImages,
          autoUploadFiles: opts.autoUploadFiles,
          uploadInlineDocuments: opts.uploadInlineDocuments,
          upload: (file, s) => uploadFileRaw(opts, file, s ?? signal),
          baseFetch: opts.baseFetch,
          ...(signal ? { signal } : {}),
        };
        const result = await applyGuards(path, parsedBody as Record<string, unknown>, ctx);
        meta = result.meta;
        const rewritten = JSON.stringify(result.body);
        if (rewritten !== body) {
          body = rewritten;
          headers.delete("content-length"); // never set by hand (SPEC §7.1)
        }
      }
    }

    // ---- 2. which pool, and how many input tokens ---------------------------
    const pool: LimitPool | null =
      settings.pool !== undefined ? settings.pool : meta ? meta.pool : poolFromBody(method, endpoint, parsedBody);
    const estTokens = meta?.estimatedInputTokens ?? (typeof body === "string" ? estimateTokens(body) : 0);

    const canRetry = !req.requestWithBody && canResendBody(body);
    const maxRetries = canRetry ? settings.maxRetries : 0;

    const acquire = async (): Promise<ReleaseFn> => (pool ? limiter.acquire(pool, estTokens, signal) : () => {});

    const send = (): Promise<Response> => {
      if (req.requestWithBody) {
        return opts.baseFetch(new Request(req.requestWithBody, { ...init, method, headers }));
      }
      const sendInit: RequestInit = { ...init, method, headers };
      if (body !== undefined) sendInit.body = body;
      else delete sendInit.body;
      if (signal) sendInit.signal = signal;
      return opts.baseFetch(url, sendInit);
    };

    // ---- 3 + 4. slot, send, retry -------------------------------------------
    let release = await acquire();
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await send();
      } catch (err) {
        release();
        if (signal?.aborted) throw abortReason(signal);
        if (attempt < maxRetries && isPreSendConnectionError(err)) {
          await sleep(backoffMs(attempt, opts.random), signal);
          release = await acquire();
          continue;
        }
        throw sanitizeFetchError(err, opts.apiKey, endpoint);
      }

      if (attempt < maxRetries && isRetryableStatus(res.status, method, endpoint)) {
        await res.body?.cancel().catch(() => {});
        release();
        await sleep(backoffMs(attempt, opts.random), signal);
        release = await acquire();
        continue;
      }

      // ---- 5a. SSE: wrap with completion + idle checks ----------------------
      if (res.ok && res.body && isEventStream(res)) {
        const requestId = res.headers.get("x-request-id") ?? undefined;
        if (endpoint === "chat" || endpoint === "responses") {
          return wrapSseResponse(res, {
            kind: endpoint,
            idleTimeoutMs: opts.streamIdleTimeoutMs,
            onDone: release,
            ...(signal ? { signal } : {}),
            ...(requestId ? { requestId } : {}),
          });
        }
        // An SSE body from another endpoint: no completion rules to check.
        release();
        return res;
      }

      // ---- 5b. everything else: read fully, free the slot, hand back a copy -
      let bytes: ArrayBuffer;
      try {
        bytes = await res.arrayBuffer();
      } catch (err) {
        if (signal?.aborted) throw abortReason(signal);
        throw sanitizeFetchError(err, opts.apiKey, endpoint); // after the first byte: never retried
      } finally {
        release();
      }
      // The body is already decoded, so its encoding and length headers no longer apply.
      const outHeaders = new Headers(res.headers);
      outHeaders.delete("content-encoding");
      outHeaders.delete("content-length");
      return new Response(NULL_BODY_STATUSES.has(res.status) ? null : bytes, {
        status: res.status,
        statusText: res.statusText,
        headers: outHeaders,
      });
    }
  } as SubqFetch;

  subqFetch.limiter = limiter;
  subqFetch.options = opts;
  return subqFetch;
}
