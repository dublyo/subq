// Public types for the Snap client (SPEC §5.4). MUST NOT import "openai".
//
// The question types mirror the wire format of `POST /v1/systemone` exactly, so a
// question built with `q.*` is sent as-is. The answer types are computed from the
// questions: `res.answers.<name>` is typed by the question's `type`, and a choice
// question's option names become a string-literal union.

import type { CostEstimate } from "../cost";
import type { PriceTable } from "../prices";
import type { ConcurrencyOptions, WarnFn } from "../types";
import type { SubqFetch } from "../transport";

/** A Snap model id. Known ids autocomplete; any string is accepted. */
export type SnapModelId = "subq-snap-1.3" | "subq-snap-latest" | (string & {});

/** What the model evaluates: text, a JSON object, or a JSON array. */
export type DecisionState = string | Readonly<Record<string, unknown>> | readonly unknown[];

// ---------------------------------------------------------------------------
// Questions (wire shape)
// ---------------------------------------------------------------------------

/** Optional descriptions of the two outcomes of a yes/no question. */
export interface YesNoCriteria {
  readonly true?: string;
  readonly false?: string;
}

/** A yes/no gate. The answer is `noul`, the probability of yes. */
export interface NoulQuestion {
  readonly type: "noul";
  readonly instructions: string;
  readonly criteria?: YesNoCriteria;
}

/** A description of one choice option; `null` means "no description". */
export type ChoiceOptionDescription = string | null;

/** Pick one of the named options (2–2,500 on Snap 1.3). */
export interface ChoiceQuestion<O extends string = string> {
  readonly type: "choice";
  readonly instructions: string;
  readonly criteria: { readonly [K in O]: ChoiceOptionDescription };
}

/** Rate on 2–10 ordered levels, lowest first. */
export interface ScoreQuestion<L extends string = string> {
  readonly type: "score";
  readonly instructions: string;
  readonly criteria: readonly L[];
}

export type DecisionQuestion = NoulQuestion | ChoiceQuestion<string> | ScoreQuestion<string>;

/** Named questions; the names become the keys of `answers`. */
export type DecisionQuestions = Readonly<Record<string, DecisionQuestion>>;

/** Options accepted by `q.choice` / `snap.choose`: a list of names, or names mapped to descriptions. */
export type ChoiceOptionsInput = readonly string[] | Readonly<Record<string, ChoiceOptionDescription>>;

/** The option names of a `ChoiceOptionsInput`, as a string-literal union. */
export type OptionNames<O> = O extends readonly (infer S)[] ? Extract<S, string> : Extract<keyof O, string>;

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

export interface NoulAnswer {
  readonly type: "noul";
  /** Probability of yes, 0 to 1. */
  readonly noul: number;
}

export interface ChoiceAnswer<O extends string = string> {
  readonly type: "choice";
  readonly choice: O;
  readonly probabilities: Readonly<Record<O, number>>;
  readonly confidence: number;
}

export interface ScoreAnswer<L extends string = string> {
  readonly type: "score";
  /** Probability-weighted level index starting at 0; can fall between levels (e.g. 1.86). */
  readonly score: number;
  /** Added by the toolkit: `legend[String(Math.round(score))]`. */
  readonly label: L;
  /** Level index ("0", "1", …) → level label. */
  readonly legend: Readonly<Record<string, L>>;
  /** Level index ("0", "1", …) → probability. */
  readonly probabilities: Readonly<Record<string, number>>;
  readonly confidence: number;
}

/** The answer type for one question. */
export type AnswerFor<Q> = Q extends { readonly type: "noul" }
  ? NoulAnswer
  : Q extends { readonly type: "choice"; readonly criteria: infer C }
    ? ChoiceAnswer<Extract<keyof C, string>>
    : Q extends { readonly type: "score"; readonly criteria: readonly (infer L)[] }
      ? ScoreAnswer<Extract<L, string>>
      : never;

/** The answers object for a set of questions. */
export type DecisionAnswers<Q extends DecisionQuestions> = { -readonly [K in keyof Q]: AnswerFor<Q[K]> };

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

/**
 * One image for Snap. Accepted forms:
 * - raw bytes: `Uint8Array`, `ArrayBuffer` or `Blob` (type detected from magic bytes);
 * - `{ base64, mediaType? }` (a `data:` prefix and whitespace are stripped);
 * - a `data:image/...;base64,...` string;
 * - an `https://` URL, only when `fetchRemoteImages: true` (the API itself takes no URLs).
 */
export type SubqImageInput =
  | Uint8Array
  | ArrayBuffer
  | Blob
  | { readonly base64: string; readonly mediaType?: string }
  | string;

export type SnapImageMediaType = "image/png" | "image/jpeg" | "image/webp";

/** The image object sent on the wire. */
export interface SnapWireImage {
  mediaType: SnapImageMediaType;
  base64: string;
}

// ---------------------------------------------------------------------------
// Requests and results
// ---------------------------------------------------------------------------

export interface DecideRequest<Q extends DecisionQuestions = DecisionQuestions> {
  state: DecisionState;
  questions: Q;
  images?: readonly SubqImageInput[];
  /** Overrides the client's model for this call. */
  model?: SnapModelId;
}

export interface DecideOptions {
  signal?: AbortSignal;
  /** Overrides the client's `timeoutMs` for this call (includes waiting for a slot and fetching remote images). */
  timeoutMs?: number;
}

export interface DecisionUsage {
  input_tokens: number;
  /** Always 0 on Snap: you pay for input only. */
  output_tokens: number;
  [key: string]: unknown;
}

export interface DecisionResult<Q extends DecisionQuestions = DecisionQuestions> {
  /** The model id the API reported (falls back to the requested id). */
  model: string;
  answers: DecisionAnswers<Q>;
  usage: DecisionUsage;
  /** Input-only cost. With images it is a range (`approximate: true`), because usage doesn't split image tokens. */
  cost: CostEstimate;
  /** From the `x-request-id` response header. */
  requestId?: string;
  /** The parsed response body, untouched. */
  raw: unknown;
}

/** Options for the one-question shortcuts. */
export interface ShortcutOptions extends DecideOptions {
  images?: readonly SubqImageInput[];
  model?: SnapModelId;
}

export interface YesNoOptions extends ShortcutOptions {
  /** `yes` is `p >= threshold`. Default 0.5. */
  threshold?: number;
}

interface ShortcutMeta {
  usage: DecisionUsage;
  cost: CostEstimate;
  requestId?: string;
}

export interface YesNoResult extends ShortcutMeta {
  yes: boolean;
  /** Probability of yes. */
  p: number;
}

export interface ChooseResult<O extends string = string> extends ShortcutMeta {
  choice: O;
  probabilities: Readonly<Record<O, number>>;
  confidence: number;
}

export interface ScoreResult<L extends string = string> extends ShortcutMeta {
  score: number;
  label: L;
  probabilities: Readonly<Record<string, number>>;
  confidence: number;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface DecisionsOptions {
  /** Default: SUBQ_API_KEY, then SUBQUADRATIC_API_KEY, then the injected transport's key. */
  apiKey?: string;
  /** Default: https://api.subq.ai/v1 (or the injected transport's base URL). */
  baseURL?: string;
  /** Default "subq-snap-1.3". */
  model?: SnapModelId;
  /** Local validation against the model's limits. Default true. */
  validate?: boolean;
  /** Throw instead of fixing (e.g. a wrong image mediaType). Default false. */
  strict?: boolean;
  /** Receives each warning once per code. Default console.warn. */
  onWarning?: WarnFn;
  /** Base fetch (tests, proxies). */
  fetch?: typeof fetch;
  /** Whole-call deadline in ms, including slot wait and retries. Default 120_000. */
  timeoutMs?: number;
  /** Default 4 (SPEC §7.3). */
  maxRetries?: number;
  /** Snap pool slots (default 80), `false` for none, or full pool settings. */
  concurrency?: number | false | ConcurrencyOptions;
  /** Allow https image URLs, downloaded locally. Default false. */
  fetchRemoteImages?: boolean;
  /** Default false: throws in a browser without it. */
  dangerouslyAllowBrowser?: boolean;
  /** Override the bundled prices for cost estimates. */
  prices?: Partial<PriceTable>;
  /** Share a transport (limiter, retries) with the main client. */
  transport?: SubqFetch;
}

export interface DecisionsClient {
  /** The default model for this client. */
  readonly model: string;
  /** The transport in use (shared limiter and retries). */
  readonly transport: SubqFetch;

  /** Ask several named questions about one state in a single call. */
  decide<const Q extends DecisionQuestions>(request: DecideRequest<Q>, options?: DecideOptions): Promise<DecisionResult<Q>>;

  /** One yes/no question. Returns `{ yes, p }`. */
  yesNo(state: DecisionState, question: string, criteria?: YesNoCriteria, options?: YesNoOptions): Promise<YesNoResult>;

  /** One choice question. `choice` is typed from `options`. */
  choose<const O extends ChoiceOptionsInput>(
    state: DecisionState,
    question: string,
    options: O,
    opts?: ShortcutOptions,
  ): Promise<ChooseResult<OptionNames<O>>>;

  /** One score question over ordered levels (lowest first). */
  score<const L extends readonly string[]>(
    state: DecisionState,
    question: string,
    levels: L,
    opts?: ShortcutOptions,
  ): Promise<ScoreResult<L[number]>>;
}
