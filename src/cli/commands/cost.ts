// `subq-toolkit cost` (SPEC §9): offline cost estimate from token counts or a usage JSON file.
import { readFile } from "node:fs/promises";
import { estimateCost, type CostEstimate } from "../../cost";
import { DEFAULT_SAVANT_MODEL, modelInfo } from "../../models";
import { PRICES } from "../../prices";
import { EXIT, fmtCost, fmtInt, intFlag, printJson, runCommand, SHARED_HELP, str, usageError, type CliIO } from "../util";

export const COST_HELP = `Usage: subq-toolkit cost --input N --output N [--cached N] [--image N] [--model <id>]
       subq-toolkit cost --usage <file.json> [--model <id>]

Estimate a cost offline from SubQ's published prices (as of ${PRICES.asOf}).
No key and no network needed.

Flags:
  --input <n>          Text input tokens (not cached)
  --output <n>         Output tokens (reasoning included)
  --cached <n>         Cached input tokens (Savant Chat only)
  --image <n>          Image input tokens
  --usage <file.json>  A usage object, or a whole Chat/Responses/Decisions reply with "usage"
  --images-sent        With --usage: images were sent but usage doesn't split them (gives a range)

Counts accept 1000, 1_000, 1,000, 32k or 2m. Default model: ${DEFAULT_SAVANT_MODEL}.

${SHARED_HELP}`;

const OPTIONS = {
  input: { type: "string" },
  output: { type: "string" },
  cached: { type: "string" },
  image: { type: "string" },
  usage: { type: "string" },
  "images-sent": { type: "boolean" },
} as const;

export async function costCommand(argv: string[], io: CliIO): Promise<number> {
  return runCommand(argv, io, OPTIONS, COST_HELP, async (p, ctx) => {
    const v = p.values;
    if (p.positionals.length) throw usageError(`cost takes flags only (got ${p.positionals.join(" ")}).`);
    const model = ctx.flags.model ?? DEFAULT_SAVANT_MODEL;
    const kind = modelInfo(model).kind;
    const usagePath = str(v.usage);
    const countFlags = (["input", "output", "cached", "image"] as const).filter((k) => v[k] !== undefined);

    let usage: Record<string, unknown>;
    let imagesSent = v["images-sent"] === true;
    if (usagePath !== undefined) {
      if (countFlags.length) throw usageError("Pass --usage or token counts, not both.");
      usage = await readUsage(usagePath);
    } else {
      if (v["images-sent"] !== undefined) throw usageError("--images-sent only goes with --usage.");
      if (v.input === undefined && v.output === undefined && v.image === undefined) {
        throw usageError("cost needs --input/--output token counts, or --usage <file.json>.");
      }
      const input = intFlag("input", str(v.input), 0);
      const output = intFlag("output", str(v.output), 0);
      const cached = intFlag("cached", str(v.cached), 0);
      const image = intFlag("image", str(v.image), 0);
      if (kind === "snap" && cached) throw usageError("Snap has no cached-input price.");
      // Build a Chat-shaped usage so the image and cached splits are exact.
      usage = {
        prompt_tokens: input + cached + image,
        completion_tokens: output,
        prompt_tokens_details: { cached_tokens: cached, multimodal_tokens: { image } },
      };
      imagesSent = false;
    }

    const est: CostEstimate = estimateCost(usage, { model, imagesSent });
    if (ctx.flags.json) {
      printJson(ctx, { model, ...est });
      return EXIT.OK;
    }
    const b = est.breakdown;
    const { c } = ctx;
    ctx.out(`${c.bold(fmtCost(est))}  ${c.dim(`${model} · prices as of ${est.pricesAsOf}`)}\n`);
    const price = kind === "snap" ? PRICES.snap : PRICES.savant;
    const line = (label: string, tokens: number, perM: number | null) =>
      tokens ? ctx.out(`  ${label.padEnd(14)} ${fmtInt(tokens).padStart(12)} tokens × $${perM ?? 0}/1M\n`) : undefined;
    line("text input", b.textInputTokens, price.input);
    line("image input", b.imageInputTokens, price.imageInput);
    line("cached input", b.cachedInputTokens, price.cachedInput);
    line("output", b.outputTokens, price.output);
    if (kind === "snap") ctx.out(c.dim("  Snap output is free; only input is billed.\n"));
    if (est.approximate) ctx.out(c.dim("  Approximate: usage doesn't split text from image tokens, so this is a range from all-text to all-image pricing.\n"));
    return EXIT.OK;
  });
}

async function readUsage(path: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (e) {
    throw usageError(`Can't read ${path}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw usageError(`${path} is not valid JSON.`);
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw usageError(`${path} must hold a JSON object.`);
  const obj = json as Record<string, unknown>;
  // A whole reply: take its usage field.
  const usage = obj.usage && typeof obj.usage === "object" ? (obj.usage as Record<string, unknown>) : obj;
  const known = ["prompt_tokens", "completion_tokens", "input_tokens", "output_tokens"].some((k) => k in usage);
  if (!known) throw usageError(`${path} has no usage token counts (prompt_tokens/completion_tokens or input_tokens/output_tokens).`);
  return usage;
}
