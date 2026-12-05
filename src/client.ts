// createSubq and the SubqClient (SPEC §5.1, §7.1).
//
// The client wraps one `openai` instance whose `fetch` is the toolkit's transport
// (subqFetch: guards, limiter, retries, stream checks). The SubQ-level methods
// (`subq.chat…`, `subq.responses…`, `subq.files…`, `subq.conversations…`, `subq.models…`)
// add on top of it:
//   - `maxRetries: 0` on every openai request, because the transport does the retrying;
//   - errors mapped to SubqError classes, with a local error unwrapped from openai's
//     APIConnectionError `cause` first;
//   - truncation checks, `requestId` and `cost` on results;
//   - streams rebuilt as openai `Stream`s that map errors while iterating.

import OpenAI, { type ClientOptions } from "openai";
import { Stream } from "openai/streaming";
import { createDecisions, type DecisionsClient, type DecisionsOptions } from "./decisions";
import { SubqAuthError, SubqError, toSubqError, type SubqEndpoint } from "./errors";
import { DEFAULT_SAVANT_MODEL, DEFAULT_SNAP_MODEL } from "./models";
import { mergePrices, type PriceTable } from "./prices";
import { createSubqFetch, type SubqFetch } from "./transport/fetch";
import { HDR_MAX_RETRIES, HDR_STRICT, makeWarner, type ConcurrencyOptions, type TransportOptions, type WarnFn, type SubqWarning } from "./types";
import { assertNotBrowser } from "./util/browser";
import { normalizeBaseURL, readApiKeyFromEnv, readEnv } from "./util/env";
import { ask, type AskOptions, type AskResult } from "./helpers/ask";
import { SubqChat } from "./resources/chat";
import { SubqConversations } from "./resources/conversations";
import { SubqFiles } from "./resources/files";
import { SubqModels } from "./resources/models";
import { SubqResponses } from "./resources/responses";
import type { SubqRequestOptions, SubqResultMeta, SubqStream } from "./subq-types";
import type { CostEstimate } from "./cost";

/** openai's per-request options (its `internal/*` path is not exported, so derive the type). */
export type OpenAIRequestOptions = NonNullable<Parameters<OpenAI["models"]["retrieve"]>[1]>;

/** Defaults from SPEC §5.1. */
export const DEFAULT_TIMEOUT_MS = 1_800_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RETRIES = 4;

/** openai options the toolkit owns itself, or that would conflict with SubQ's base URL and key. */
type ReservedOpenAIOptions =
  | "baseURL"
  | "apiKey"
  | "adminAPIKey"
  | "organization"
  | "project"
  | "webhookSecret"
  | "fetch"
  | "maxRetries"
  | "timeout"
  | "dangerouslyAllowBrowser"
  | "dataResidency"
  | "provider"
  | "workloadIdentity"
  | "x509Transport"
  | "credential";

export interface CreateSubqOptions {
  /** Default `SUBQ_API_KEY`, then `SUBQUADRATIC_API_KEY`. Throws SubqAuthError locally if none. */
  apiKey?: string;
  /** Default `https://api.subq.ai/v1`. */
  baseURL?: string;
  /** Default false: guards fix the request and warn once. True: every fix throws SubqGuardError. */
  strict?: boolean;
  /** Default console.warn, once per warning code per client. */
  onWarning?: (w: SubqWarning) => void;
  /** Default "subq-savant-1.4". */
  savantModel?: string;
  /** Default "subq-snap-1.3". */
  snapModel?: string;
  /** Default 1_800_000 (30 min) until response headers arrive (SPEC §7.5). */
  timeoutMs?: number;
  /** Default 120_000: an SSE body silent this long (keepalives count), or never read for this long, ends in SubqStreamIncompleteError. */
  streamIdleTimeoutMs?: number;
  /** Default 4 (SPEC §7.3). */
  maxRetries?: number;
  /** Concurrency slots per limit pool. Default 8 / 80 / 4; `false` turns a pool off (SPEC §7.4). */
  concurrency?: ConcurrencyOptions;
  /** Default false: download http(s) images and inline them (SPEC §6.1). */
  fetchRemoteImages?: boolean;
  /** Default true: inline Responses files/images go through the Files API first (SPEC §6.2). */
  autoUploadFiles?: boolean;
  /** Default false: inline PDF/Word on Chat go through the Files API instead (SPEC §6.1). */
  uploadInlineDocuments?: boolean;
  /** Default false: any Chat `finish_reason: "length"` throws SubqTruncatedError (SPEC §6.3). */
  throwOnLength?: boolean;
  /**
   * Default false: send encrypted reasoning traces back as `reasoning_content` (SPEC §5.7).
   * Live-tested 2026-12-05: SubQ accepts the replay (200) but it showed no multi-turn memory benefit.
   */
  replayReasoningTrace?: boolean;
  /** Override the bundled prices. */
  prices?: Partial<PriceTable>;
  /** Default false: throws in a browser without it. */
  dangerouslyAllowBrowser?: boolean;
  /** Base fetch (tests, proxies, an undici Agent). */
  fetch?: typeof fetch;
  /** Extra options for the underlying `openai` client (headers, logger…). */
  openaiOptions?: Omit<ClientOptions, ReservedOpenAIOptions>;
}

/** Settings the client resolved at creation, readable by helpers such as `runTools`. */
export interface SubqClientConfig {
  readonly baseURL: string;
  readonly savantModel: string;
  readonly snapModel: string;
  readonly strict: boolean;
  readonly throwOnLength: boolean;
  readonly replayReasoningTrace: boolean;
  readonly prices: PriceTable;
}

/**
 * What every resource shares. Built once per client; resources receive it in their
 * constructor and never import the client module at runtime.
 */
export interface ClientCore {
  readonly openai: OpenAI;
  readonly transport: SubqFetch;
  readonly config: SubqClientConfig;
  readonly warn: WarnFn;
  /** openai request options for a SubQ-level call: maxRetries 0, private x-subq-* headers. */
  requestOptions(opts?: SubqRequestOptions): OpenAIRequestOptions;
  /** Unwrap and map anything thrown into a SubqError (key redacted). */
  mapError(err: unknown, endpoint: SubqEndpoint): SubqError;
  /** Run an openai call and map whatever it throws. */
  call<T>(endpoint: SubqEndpoint, fn: () => Promise<T>): Promise<T>;
  /**
   * Rebuild an openai Stream so errors are mapped while iterating, `onItem` sees every
   * item, and `onEnd` runs after the terminal event (truncation checks). Both may throw.
   */
  wrapStream<T>(
    original: Stream<T>,
    endpoint: SubqEndpoint,
    requestId: string | null,
    hooks: { onItem?: (item: T) => void; onEnd?: () => void },
  ): SubqStream<T>;
  /** Attach `requestId`, `cost` and `truncated` to a result as non-enumerable fields. */
  withMeta<T extends object>(data: T, meta: { requestId: string | null; cost: CostEstimate | null; truncated: boolean }): T & SubqResultMeta;
}

export interface SubqClient {
  /** The underlying openai client. Guards, retries, limiter and stream checks still apply; errors are openai's own (SPEC §7.1). */
  readonly openai: OpenAI;
  readonly chat: SubqChat;
  readonly responses: SubqResponses;
  readonly conversations: SubqConversations;
  readonly files: SubqFiles;
  readonly models: SubqModels;
  readonly config: SubqClientConfig;
  /** The shared transport (limiter, retries). */
  readonly transport: SubqFetch;
  /** Snap decisions (SPEC §5.4), sharing this client's transport and limiter. */
  readonly decide: DecisionsClient["decide"];
  readonly yesNo: DecisionsClient["yesNo"];
  readonly choose: DecisionsClient["choose"];
  readonly score: DecisionsClient["score"];
  /** One question, one answer. Always streams internally (SPEC §5.3). */
  ask(prompt: string, opts?: AskOptions): Promise<AskResult>;
}

/** Create a SubQ client. Throws SubqAuthError when no API key is found. */
export function createSubq(options: CreateSubqOptions = {}): SubqClient {
  assertNotBrowser(options.dangerouslyAllowBrowser);

  // Never pass `undefined` to openai as the key: it would fall back to OPENAI_API_KEY and
  // send a user's OpenAI key to SubQ (SPEC §7.1).
  const apiKey = options.apiKey?.trim() || readApiKeyFromEnv();
  if (!apiKey) {
    throw new SubqAuthError(
      "No SubQ API key found. Pass apiKey to createSubq(), or set SUBQ_API_KEY (or SUBQUADRATIC_API_KEY). " +
        "On Cloudflare Workers without nodejs_compat, pass apiKey explicitly.",
      { endpoint: "local", code: "missing_api_key" },
    );
  }

  const baseURL = normalizeBaseURL(options.baseURL);
  const warn = makeWarner(options.onWarning);
  const strict = options.strict ?? false;
  const prices = mergePrices(options.prices);

  if (readEnv("OPENAI_CUSTOM_HEADERS")) {
    warn({
      code: "openai_custom_headers",
      message: "OPENAI_CUSTOM_HEADERS is set: openai adds those headers to every request, so they will be sent to SubQ too.",
    });
  }

  const baseFetch = options.fetch ?? (typeof fetch === "function" ? fetch.bind(globalThis) : undefined);
  if (!baseFetch) {
    throw new SubqError("No fetch implementation found. Pass `fetch` to createSubq().", { endpoint: "local", code: "no_fetch" });
  }

  const transportOptions: TransportOptions = {
    apiKey,
    baseURL,
    baseFetch,
    strict,
    warn,
    maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
    concurrency: options.concurrency ?? {},
    streamIdleTimeoutMs: options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    fetchRemoteImages: options.fetchRemoteImages ?? false,
    autoUploadFiles: options.autoUploadFiles ?? true,
    uploadInlineDocuments: options.uploadInlineDocuments ?? false,
  };
  const transport = createSubqFetch(transportOptions);

  const openai = new OpenAI({
    ...(options.openaiOptions ?? {}),
    baseURL,
    apiKey,
    adminAPIKey: null,
    organization: null,
    project: null,
    webhookSecret: null,
    fetch: transport,
    maxRetries: 0,
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    dangerouslyAllowBrowser: options.dangerouslyAllowBrowser ?? false,
  });

  const config: SubqClientConfig = Object.freeze({
    baseURL,
    savantModel: options.savantModel ?? DEFAULT_SAVANT_MODEL,
    snapModel: options.snapModel ?? DEFAULT_SNAP_MODEL,
    strict,
    throwOnLength: options.throwOnLength ?? false,
    replayReasoningTrace: options.replayReasoningTrace ?? false,
    prices,
  });

  const core = createCore(openai, transport, config, warn, apiKey);

  // Snap shares the transport, so both clients draw from one limiter (SPEC §7.4). The key,
  // base URL, strict mode, retries, remote-image setting and the once-per-code warner all
  // come from that transport.
  const decisionsOptions: DecisionsOptions = {
    model: config.snapModel,
    dangerouslyAllowBrowser: options.dangerouslyAllowBrowser ?? false,
    transport,
    ...(options.prices ? { prices: options.prices } : {}),
  };
  const snap = createDecisions(decisionsOptions);

  const client: SubqClient = {
    openai,
    transport,
    config,
    chat: new SubqChat(core),
    responses: new SubqResponses(core),
    conversations: new SubqConversations(core),
    files: new SubqFiles(core),
    models: new SubqModels(core),
    decide: snap.decide.bind(snap) as DecisionsClient["decide"],
    yesNo: snap.yesNo.bind(snap) as DecisionsClient["yesNo"],
    choose: snap.choose.bind(snap) as DecisionsClient["choose"],
    score: snap.score.bind(snap) as DecisionsClient["score"],
    ask: (prompt, opts) => ask(client, prompt, opts),
  };
  return client;
}

function createCore(openai: OpenAI, transport: SubqFetch, config: SubqClientConfig, warn: WarnFn, apiKey: string): ClientCore {
  const mapError = (err: unknown, endpoint: SubqEndpoint): SubqError => toSubqError(err, { endpoint, apiKey });

  return {
    openai,
    transport,
    config,
    warn,

    requestOptions(opts?: SubqRequestOptions): OpenAIRequestOptions {
      const headers: Record<string, string> = { ...(opts?.headers ?? {}) };
      if (opts?.maxRetries !== undefined) headers[HDR_MAX_RETRIES] = String(Math.max(0, Math.floor(opts.maxRetries)));
      if (opts?.strict !== undefined) headers[HDR_STRICT] = opts.strict ? "1" : "0";
      const ro: OpenAIRequestOptions = { maxRetries: 0, headers };
      if (opts?.signal) ro.signal = opts.signal;
      if (opts?.timeout !== undefined) ro.timeout = opts.timeout;
      return ro;
    },

    mapError,

    async call<T>(endpoint: SubqEndpoint, fn: () => Promise<T>): Promise<T> {
      try {
        return await fn();
      } catch (err) {
        throw mapError(err, endpoint);
      }
    },

    wrapStream<T>(
      original: Stream<T>,
      endpoint: SubqEndpoint,
      requestId: string | null,
      hooks: { onItem?: (item: T) => void; onEnd?: () => void },
    ): SubqStream<T> {
      async function* iterate(): AsyncGenerator<T, void, undefined> {
        try {
          for await (const item of original) {
            hooks.onItem?.(item);
            yield item;
          }
        } catch (err) {
          throw mapError(err, endpoint);
        }
        // openai ends a stream quietly when the caller's signal aborts it mid-body; a cut-off
        // reply must not look like a finished one.
        if (original.controller.signal.aborted) {
          const reason: unknown = original.controller.signal.reason;
          throw new SubqError("Request aborted: the stream was cancelled before it finished.", {
            endpoint,
            code: "aborted",
            ...(requestId ? { requestId } : {}),
            ...(reason !== undefined ? { cause: reason } : {}),
          });
        }
        // Only reached when the stream ended normally (the transport already checked for
        // `[DONE]` / `response.completed`), so the truncation checks run on a whole reply.
        hooks.onEnd?.();
      }
      // Reuse the original controller, so breaking out of the loop still aborts the request.
      const stream = new Stream<T>(() => iterate(), original.controller, openai);
      Object.defineProperty(stream, "requestId", { value: requestId, enumerable: false });
      return stream as SubqStream<T>;
    },

    withMeta<T extends object>(data: T, meta: { requestId: string | null; cost: CostEstimate | null; truncated: boolean }) {
      Object.defineProperties(data, {
        requestId: { value: meta.requestId, enumerable: false, configurable: true },
        cost: { value: meta.cost, enumerable: false, configurable: true },
        truncated: { value: meta.truncated, enumerable: false, configurable: true },
      });
      return data as T & SubqResultMeta;
    },
  };
}
