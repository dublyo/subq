// The Snap client: `POST /v1/systemone` with typed answers (SPEC §5.4).
// MUST NOT import "openai". No node:* imports, no Buffer, no unguarded `process`.
//
// Requests go through the shared transport (`createSubqFetch`) for concurrency slots and
// retries, with guards skipped (they are for Savant) and the limit pool picked from the
// model id. Errors come back as `SubqError` subclasses with the request id attached.

import { estimateCost } from "../cost";
import { SubqAuthError, SubqError, SubqTimeoutError, SubqValidationError, errorFromResponse, isSubqError, toSubqError } from "../errors";
import { DEFAULT_SNAP_MODEL, modelInfo } from "../models";
import { mergePrices } from "../prices";
import { createSubqFetch, type SubqFetch } from "../transport";
import { HDR_MAX_RETRIES, HDR_POOL, HDR_SKIP_GUARDS, makeWarner, type ConcurrencyOptions } from "../types";
import { assertNotBrowser } from "../util/browser";
import { normalizeBaseURL, readApiKeyFromEnv } from "../util/env";
import { q } from "./builders";
import { prepareImages, type PreparedImage } from "./images";
import type {
  ChoiceOptionsInput,
  ChooseResult,
  DecideOptions,
  DecideRequest,
  DecisionQuestions,
  DecisionResult,
  DecisionUsage,
  DecisionsClient,
  DecisionsOptions,
  OptionNames,
  ScoreResult,
  ShortcutOptions,
  YesNoOptions,
  YesNoResult,
} from "./types";
import {
  checkModel,
  snapLimitsFor,
  validateBodySize,
  validateImageCount,
  validateImageSizes,
  validateQuestions,
  validateState,
} from "./validate";

export const DEFAULT_DECISIONS_TIMEOUT_MS = 120_000;
const DEFAULT_SNAP_SLOTS = 80;
const DEFAULT_SHARED_SLOTS = 4;
const DEFAULT_MAX_RETRIES = 4;
/** The question name the one-question shortcuts use. */
const SHORTCUT_NAME = "answer";

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Pool settings for a Decisions-only transport: Snap slots, a small shared pool for aliases, no Savant pool. */
function concurrencyFrom(c: DecisionsOptions["concurrency"]): ConcurrencyOptions {
  if (c === false) return { savant: false, snap: false, shared: false };
  if (typeof c === "number") return { savant: false, snap: c, shared: Math.min(c, DEFAULT_SHARED_SLOTS) };
  return { savant: false, snap: DEFAULT_SNAP_SLOTS, shared: DEFAULT_SHARED_SLOTS, ...(c ?? {}) };
}

/**
 * One deadline for the whole call (image downloads, slot wait, retries, body read),
 * linked to the caller's signal. `translate` turns whatever was thrown into a SubqError.
 */
function makeDeadline(userSignal: AbortSignal | undefined, timeoutMs: number, apiKey: string) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(userSignal?.reason);
  if (userSignal?.aborted) controller.abort(userSignal.reason);
  else userSignal?.addEventListener("abort", onAbort, { once: true });

  const timer =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new SubqTimeoutError(`Decisions request timed out after ${timeoutMs} ms.`, { endpoint: "decisions", code: "timeout" }));
        }, timeoutMs)
      : undefined;

  return {
    signal: controller.signal,
    clear() {
      if (timer !== undefined) clearTimeout(timer);
      userSignal?.removeEventListener("abort", onAbort);
    },
    translate(err: unknown): SubqError {
      if (timedOut) {
        return isSubqError(err) && err instanceof SubqTimeoutError
          ? err
          : new SubqTimeoutError(`Decisions request timed out after ${timeoutMs} ms.`, { endpoint: "decisions", code: "timeout", cause: err });
      }
      if (userSignal?.aborted) {
        return isSubqError(err) && err.code === "aborted"
          ? err
          : new SubqError("Decisions request was aborted.", { endpoint: "decisions", code: "aborted", cause: userSignal.reason ?? err });
      }
      return toSubqError(err, { endpoint: "decisions", apiKey });
    },
  };
}

/** Add `label` to a score answer: `legend[String(Math.round(score))]`, falling back to the request's levels. */
function withScoreLabel(answer: Record<string, unknown>, question: unknown): Record<string, unknown> {
  let legend = isPlainObject(answer.legend) ? answer.legend : undefined;
  if (!legend && isPlainObject(question) && Array.isArray(question.criteria)) {
    legend = Object.fromEntries(question.criteria.map((level, i) => [String(i), level]));
  }
  const score = num(answer.score);
  const size = legend ? Object.keys(legend).length : 0;
  const index = size > 0 ? Math.min(Math.max(Math.round(score), 0), size - 1) : Math.round(score);
  return { ...answer, ...(legend ? { legend } : {}), label: legend?.[String(index)] };
}

function invalidResponse(message: string, init: { status: number; requestId?: string; raw: unknown }): SubqError {
  return new SubqError(`Decisions returned an unexpected response: ${message}`, {
    endpoint: "decisions",
    code: "invalid_response",
    ...init,
  });
}

/** Create a Snap client. Throws `SubqAuthError` locally if no API key is found. */
export function createDecisions(opts: DecisionsOptions = {}): DecisionsClient {
  assertNotBrowser(opts.dangerouslyAllowBrowser);

  const injected = opts.transport;
  const apiKey = opts.apiKey ?? injected?.options.apiKey ?? readApiKeyFromEnv();
  if (!apiKey) {
    throw new SubqAuthError(
      "No SubQ API key found. Pass apiKey, or set SUBQ_API_KEY (or SUBQUADRATIC_API_KEY) in the environment.",
      { endpoint: "local", code: "missing_api_key" },
    );
  }
  const baseURL = opts.baseURL !== undefined || !injected ? normalizeBaseURL(opts.baseURL) : injected.options.baseURL;
  const defaultModel = opts.model ?? DEFAULT_SNAP_MODEL;
  const validate = opts.validate ?? true;
  const strict = opts.strict ?? injected?.options.strict ?? false;
  const warn = opts.onWarning ? makeWarner(opts.onWarning) : (injected?.options.warn ?? makeWarner());
  const fetchRemoteImages = opts.fetchRemoteImages ?? injected?.options.fetchRemoteImages ?? false;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_DECISIONS_TIMEOUT_MS;
  const prices = mergePrices(opts.prices);
  // Late-bound so a fetch mocked on globalThis after creation is still used.
  const baseFetch: typeof fetch = opts.fetch ?? injected?.options.baseFetch ?? ((input, init) => globalThis.fetch(input, init));

  const transport: SubqFetch =
    injected ??
    createSubqFetch({
      apiKey,
      baseURL,
      baseFetch,
      strict,
      warn,
      maxRetries: opts.maxRetries ?? DEFAULT_MAX_RETRIES,
      concurrency: concurrencyFrom(opts.concurrency),
      streamIdleTimeoutMs: timeoutMs,
      fetchRemoteImages,
      autoUploadFiles: false,
      uploadInlineDocuments: false,
    });

  async function send(model: string, bodyText: string, imagesSent: boolean, signal: AbortSignal) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      accept: "application/json",
      [HDR_SKIP_GUARDS]: "1",
      [HDR_POOL]: modelInfo(model).pool,
    };
    if (opts.maxRetries !== undefined) headers[HDR_MAX_RETRIES] = String(opts.maxRetries);

    const res = await transport(`${baseURL}/systemone`, { method: "POST", headers, body: bodyText, signal });
    const requestId = res.headers.get("x-request-id") ?? undefined;
    const text = await res.text();
    if (!res.ok) throw errorFromResponse(res.status, text, { requestId, endpoint: "decisions", apiKey });

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw invalidResponse("the body is not JSON.", { status: res.status, requestId, raw: text.slice(0, 500) });
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.answers)) {
      throw invalidResponse("no answers object.", { status: res.status, requestId, raw: parsed });
    }
    const rawUsage = isPlainObject(parsed.usage) ? parsed.usage : {};
    const usage: DecisionUsage = { ...rawUsage, input_tokens: num(rawUsage.input_tokens), output_tokens: num(rawUsage.output_tokens) };
    const cost = estimateCost(usage, { model, imagesSent, prices });
    return { parsed, answers: parsed.answers, usage, cost, requestId, status: res.status };
  }

  async function decide<const Q extends DecisionQuestions>(request: DecideRequest<Q>, options: DecideOptions = {}): Promise<DecisionResult<Q>> {
    if (!isPlainObject(request)) throw new SubqValidationError("decide() takes { state, questions, images? }.", { endpoint: "local", code: "validation_error" });
    const model = request.model ?? defaultModel;
    checkModel(model, { validate, warn });
    const limits = snapLimitsFor(model);
    const images = request.images ?? [];
    if (validate) {
      validateState(request.state);
      validateQuestions(request.questions, limits);
      validateImageCount(images.length, limits);
    }

    const deadline = makeDeadline(options.signal, options.timeoutMs ?? timeoutMs, apiKey!);
    try {
      const prepared: PreparedImage[] = await prepareImages(images, {
        strict,
        validate,
        warn,
        fetchRemoteImages,
        baseFetch,
        maxImageBytes: limits.maxImageBytes,
        signal: deadline.signal,
      });
      if (validate) validateImageSizes(prepared, limits);

      const body: Record<string, unknown> = { model, state: request.state, questions: request.questions };
      if (prepared.length > 0) body.images = prepared.map(({ mediaType, base64 }) => ({ mediaType, base64 }));
      let bodyText: string;
      try {
        bodyText = JSON.stringify(body);
      } catch (err) {
        throw new SubqValidationError(`state: the request can't be sent as JSON (${err instanceof Error ? err.message : String(err)}).`, {
          endpoint: "local",
          code: "validation_error",
          param: "state",
          cause: err,
        });
      }
      if (validate) validateBodySize(bodyText, limits);

      const out = await send(model, bodyText, prepared.length > 0, deadline.signal);
      const answers: Record<string, unknown> = {};
      for (const [name, answer] of Object.entries(out.answers)) {
        answers[name] =
          isPlainObject(answer) && answer.type === "score"
            ? withScoreLabel(answer, (request.questions as Record<string, unknown>)[name])
            : answer;
      }
      return {
        model: typeof out.parsed.model === "string" ? out.parsed.model : model,
        answers: answers as DecisionResult<Q>["answers"],
        usage: out.usage,
        cost: out.cost,
        ...(out.requestId !== undefined ? { requestId: out.requestId } : {}),
        raw: out.parsed,
      };
    } catch (err) {
      throw deadline.translate(err);
    } finally {
      deadline.clear();
    }
  }

  /** Run one question named "answer" and return its answer plus the call metadata. */
  async function single(question: DecisionQuestions[string], state: DecideRequest["state"], o: ShortcutOptions = {}) {
    const res = await decide(
      { state, questions: { [SHORTCUT_NAME]: question }, images: o.images, model: o.model },
      { signal: o.signal, timeoutMs: o.timeoutMs },
    );
    const answer = (res.answers as Record<string, unknown>)[SHORTCUT_NAME];
    if (!isPlainObject(answer)) {
      throw invalidResponse(`no "${SHORTCUT_NAME}" in answers.`, { status: 200, requestId: res.requestId, raw: res.raw });
    }
    const meta = { usage: res.usage, cost: res.cost, ...(res.requestId !== undefined ? { requestId: res.requestId } : {}) };
    return { answer, meta };
  }

  return {
    model: defaultModel,
    transport,
    decide,

    async yesNo(state, question, criteria, options: YesNoOptions = {}): Promise<YesNoResult> {
      const threshold = options.threshold ?? 0.5;
      if (!(threshold >= 0 && threshold <= 1)) {
        throw new SubqValidationError("threshold must be a number from 0 to 1.", { endpoint: "local", code: "validation_error", param: "threshold" });
      }
      const { answer, meta } = await single(q.yesNo(question, criteria), state, options);
      const p = num(answer.noul);
      return { yes: p >= threshold, p, ...meta };
    },

    async choose<const O extends ChoiceOptionsInput>(state: DecideRequest["state"], question: string, options: O, opts?: ShortcutOptions) {
      const { answer, meta } = await single(q.choice(question, options), state, opts);
      return {
        choice: answer.choice,
        probabilities: answer.probabilities ?? {},
        confidence: num(answer.confidence),
        ...meta,
      } as ChooseResult<OptionNames<O>>;
    },

    async score<const L extends readonly string[]>(state: DecideRequest["state"], question: string, levels: L, opts?: ShortcutOptions) {
      const { answer, meta } = await single(q.score(question, levels), state, opts);
      return {
        score: num(answer.score),
        label: answer.label,
        probabilities: answer.probabilities ?? {},
        confidence: num(answer.confidence),
        ...meta,
      } as ScoreResult<L[number]>;
    },
  };
}
