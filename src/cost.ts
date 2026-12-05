// Cost and size helpers (SPEC §5.5). MUST NOT import "openai".
import { modelInfo, SAVANT_CONTEXT, SNAP_CONTEXT } from "./models";
import { PRICES, type PriceTable, type ModelPrice } from "./prices";

export interface CostBreakdown {
  textInputTokens: number;
  imageInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface CostEstimate {
  /** Exact cost, or the low end when approximate. USD. */
  usd: number;
  /** Present when approximate: the range from all-text to all-image pricing. */
  range?: { min: number; max: number };
  approximate: boolean;
  breakdown: CostBreakdown;
  pricesAsOf: string;
}

export interface EstimateCostOptions {
  model?: string;
  /** Set when images were sent but usage does not split image tokens. */
  imagesSent?: boolean;
  prices?: PriceTable;
}

type AnyUsage = Record<string, unknown> | null | undefined;

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function pick(price: ModelPrice, b: CostBreakdown): number {
  return (
    (b.textInputTokens * price.input +
      b.imageInputTokens * price.imageInput +
      b.cachedInputTokens * (price.cachedInput ?? price.input) +
      b.outputTokens * price.output) /
    1_000_000
  );
}

const round = (n: number) => Math.round(n * 1e8) / 1e8;

/**
 * Estimate cost from any SubQ usage object:
 * Chat (`prompt_tokens`...), Responses (`input_tokens`/`output_tokens`), Decisions (`input_tokens`, output 0).
 */
export function estimateCost(usage: AnyUsage, opts: EstimateCostOptions = {}): CostEstimate {
  const prices = opts.prices ?? (PRICES as PriceTable);
  const kind = opts.model ? modelInfo(opts.model).kind : "savant";
  const price = kind === "snap" ? prices.snap : prices.savant;
  const u = (usage ?? {}) as Record<string, unknown>;

  let input = 0;
  let cached = 0;
  let image = 0;
  let output = 0;
  let imageKnown = false;

  if ("prompt_tokens" in u || "completion_tokens" in u) {
    input = num(u.prompt_tokens);
    output = num(u.completion_tokens);
    const ptd = (u.prompt_tokens_details ?? {}) as Record<string, unknown>;
    cached = num(ptd.cached_tokens);
    const mm = ptd.multimodal_tokens as Record<string, unknown> | undefined;
    if (mm && typeof mm === "object") {
      image = num(mm.image);
      imageKnown = true;
    }
  } else {
    input = num(u.input_tokens);
    output = num(u.output_tokens);
    const itd = (u.input_tokens_details ?? {}) as Record<string, unknown>;
    cached = num(itd.cached_tokens);
  }
  if (kind === "snap") {
    output = 0;
    cached = 0;
  }

  const text = Math.max(0, input - cached - image);
  const breakdown: CostBreakdown = { textInputTokens: text, imageInputTokens: image, cachedInputTokens: cached, outputTokens: output };
  const exact = pick(price, breakdown);

  if (opts.imagesSent && !imageKnown) {
    const uncached = Math.max(0, input - cached);
    const allText = pick(price, { ...breakdown, textInputTokens: uncached, imageInputTokens: 0 });
    const allImage = pick(price, { ...breakdown, textInputTokens: 0, imageInputTokens: uncached });
    return {
      usd: round(allText),
      range: { min: round(allText), max: round(allImage) },
      approximate: true,
      breakdown,
      pricesAsOf: prices.asOf,
    };
  }
  return { usd: round(exact), approximate: false, breakdown, pricesAsOf: prices.asOf };
}

/** Heuristic token estimate (characters / 4). Always an estimate: SubQ publishes no tokenizer. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Estimate cost before sending (input tokens + expected output). */
export function estimateRequestCost(
  inputTokens: number,
  expectedOutputTokens: number,
  opts: { model?: string; prices?: PriceTable } = {},
): number {
  const prices = opts.prices ?? (PRICES as PriceTable);
  const kind = opts.model ? modelInfo(opts.model).kind : "savant";
  const price = kind === "snap" ? prices.snap : prices.savant;
  return round((inputTokens * price.input + expectedOutputTokens * price.output) / 1_000_000);
}

/** Does input + max output fit the model's context, with a 2% safety margin? */
export function fitsContext(args: { inputTokens: number; maxTokens?: number; model?: string }): {
  fits: boolean;
  limit: number;
  usable: number;
  needed: number;
} {
  const info = modelInfo(args.model ?? "subq-savant-1.4");
  const limit = info.kind === "snap" ? SNAP_CONTEXT : SAVANT_CONTEXT;
  const usable = Math.floor(limit * 0.98);
  const needed = args.inputTokens + (args.maxTokens ?? 0);
  return { fits: needed <= usable, limit, usable, needed };
}
