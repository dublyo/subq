// `subq-toolkit ask "<question>" [paths...]` (SPEC §9):
// pack the paths, estimate tokens and cost, enforce the cost cap, stream the answer, print the real cost.
import { estimateRequestCost, estimateTokens, fitsContext } from "../../cost";
import { DEFAULT_SAVANT_MODEL, isShutdownModel, modelInfo, MODELS } from "../../models";
import {
  buildClient,
  CliExit,
  confirm,
  EXIT,
  fmtBytes,
  fmtCost,
  fmtInt,
  fmtUsd,
  intFlag,
  isInteractive,
  stripControlChars,
  numFlag,
  printJson,
  requireKey,
  runCommand,
  SHARED_HELP,
  str,
  table,
  usageError,
  usageTokens,
  type CliIO,
  type CliPackFn,
  type CliPackResult,
  type Ctx,
} from "../util";

export const ASK_HELP = `Usage: subq-toolkit ask "<question>" [paths...] [flags]

Ask SubQ Savant a question, optionally about files and folders. The paths are
packed into one prompt (.gitignore, .subqignore, secrets, binaries and lock files
are skipped), the cost is estimated first, and the answer streams to stdout.

Flags:
  --effort low|high|max      Reasoning effort (default: low)
  --max-tokens <n>           Reply budget, reasoning included (default: 32000)
  --max-usd <n>              Stop if the estimate is over this (default: 1.00)
  --yes, -y                  Go ahead even when over --max-usd
  --web                      Let the model search the web (uses the Responses API)
  --system <text>            System prompt
  --endpoint chat|responses  Which API to call (default: chat)
  --dry-run                  List packed and skipped files and the estimate; send nothing
  --show-reasoning           Also print the model's reasoning (to stderr)

${SHARED_HELP}

Examples:
  npx subq-toolkit ask "What does this project do?" .
  npx subq-toolkit ask "Where is auth handled?" src --effort high
  npx subq-toolkit ask "What changed in Node 24?" --web`;

const OPTIONS = {
  effort: { type: "string" },
  "max-tokens": { type: "string" },
  "max-usd": { type: "string" },
  yes: { type: "boolean", short: "y" },
  web: { type: "boolean" },
  system: { type: "string" },
  endpoint: { type: "string" },
  "dry-run": { type: "boolean" },
  "show-reasoning": { type: "boolean" },
} as const;

/** Above this many estimated input tokens, a second request within a minute hits the 5M input/min limit. */
export const INPUT_PER_MINUTE_WARN_TOKENS = 2_500_000;
/** packContext's own default budget (SPEC §8). */
const PACK_BUDGET = 3_800_000;

const EFFORTS = ["low", "high", "max"] as const;

async function loadPack(io: CliIO): Promise<CliPackFn> {
  if (io.packContext) return io.packContext;
  const mod = await import("../../node");
  return mod.packContext as unknown as CliPackFn;
}

/** The prompt sent to the model: the packed files first, the question last. */
export function buildPrompt(question: string, packed?: CliPackResult): string {
  if (!packed || packed.files.length === 0) return question;
  return (
    `Answer the question using the files below. Each file starts with a line "=== path ===". ` +
    `Mention file paths when you refer to them.\n\n${packed.text}\n\n---\n\nQuestion: ${question}`
  );
}

/** Split a streamed delta into answer text and reasoning, whatever shape the library sends. */
function splitDelta(d: unknown, kind?: unknown): { text?: string; reasoning?: string } {
  if (typeof d === "string") return kind === "reasoning" ? { reasoning: d } : { text: d };
  if (d && typeof d === "object") {
    const o = d as Record<string, unknown>;
    const s = (v: unknown) => (typeof v === "string" ? v : undefined);
    if (o.type === "reasoning") return { reasoning: s(o.delta) ?? s(o.text) ?? s(o.reasoning) };
    if (o.type === "text") return { text: s(o.delta) ?? s(o.text) };
    return { text: s(o.text) ?? s(o.delta), reasoning: s(o.reasoning) };
  }
  return {};
}

export async function askCommand(argv: string[], io: CliIO): Promise<number> {
  return runCommand(argv, io, OPTIONS, ASK_HELP, async (p, ctx) => {
    const v = p.values;
    const [question, ...paths] = p.positionals;
    if (!question || !question.trim()) throw usageError('ask needs a question, e.g.  subq-toolkit ask "What does this project do?" .');

    // --- flags ---------------------------------------------------------------
    const effort = str(v.effort) ?? "low";
    if (!(EFFORTS as readonly string[]).includes(effort)) throw usageError(`--effort must be low, high or max (got "${effort}")`);
    const maxTokens = intFlag("max-tokens", str(v["max-tokens"]), 32_000, { min: 16 });
    const maxUsd = numFlag("max-usd", str(v["max-usd"]), 1.0);
    const web = v.web === true;
    const endpointFlag = str(v.endpoint);
    if (endpointFlag !== undefined && endpointFlag !== "chat" && endpointFlag !== "responses") {
      throw usageError(`--endpoint must be chat or responses (got "${endpointFlag}")`);
    }
    if (web && endpointFlag === "chat") throw usageError("--web needs the Responses API; drop --endpoint chat.");
    const endpoint: "chat" | "responses" = web ? "responses" : (endpointFlag as "chat" | "responses" | undefined) ?? "chat";
    const system = str(v.system);
    const dryRun = v["dry-run"] === true;
    const showReasoning = v["show-reasoning"] === true;

    const model = ctx.flags.model ?? DEFAULT_SAVANT_MODEL;
    if (isShutdownModel(model)) throw usageError(`${model} was shut down on ${MODELS[model]?.retiredOn}.`, `Use ${DEFAULT_SAVANT_MODEL}.`);
    if (modelInfo(model).kind === "snap") throw usageError(`${model} is a Snap model; ask needs a Savant model.`, "Use `subq-toolkit decide` for Snap.");

    // Fail fast on a missing key, before packing a big folder. --dry-run sends nothing and needs no key.
    const key = dryRun ? undefined : requireKey(ctx);

    // --- pack and estimate -------------------------------------------------------
    const overhead = estimateTokens(question) + estimateTokens(system ?? "") + 200;
    let packed: CliPackResult | undefined;
    if (paths.length > 0) {
      const pack = await loadPack(io);
      const usable = fitsContext({ inputTokens: 0, model }).usable;
      const budget = Math.max(0, Math.min(PACK_BUDGET, usable - maxTokens - overhead));
      packed = await pack(paths, { maxTokens: budget });
    }
    const prompt = buildPrompt(question, packed);
    const inputTokens = estimateTokens(prompt) + estimateTokens(system ?? "");
    const worstUsd = estimateRequestCost(inputTokens, maxTokens, { model });
    const fit = fitsContext({ inputTokens, maxTokens, model });

    const estimate = { inputTokens, maxOutputTokens: maxTokens, maxUsd: worstUsd, capUsd: maxUsd, model, effort, endpoint, webSearch: web };

    if (dryRun) {
      printDryRun(ctx, packed, estimate, fit.fits);
      return EXIT.OK;
    }

    if (packed && packed.files.length === 0 && paths.length > 0) {
      ctx.warn(`No files were packed from ${paths.join(", ")}${packed.skipped.length ? ` (${packed.skipped.length} skipped; see --dry-run)` : ""}.`);
    }
    if (!fit.fits) {
      throw usageError(
        `About ${fmtInt(inputTokens)} input tokens plus --max-tokens ${fmtInt(maxTokens)} is over ${model}'s ${fmtInt(fit.limit)}-token context.`,
        "Pass fewer paths, or lower --max-tokens.",
      );
    }

    ctx.info(
      ctx.c.dim(
        `~${fmtInt(inputTokens)} input tokens${packed ? ` from ${packed.files.length} file${packed.files.length === 1 ? "" : "s"}` : ""} · ` +
          `up to ${fmtUsd(worstUsd)} if the reply uses all ${fmtInt(maxTokens)} output tokens` +
          (web ? " · web search adds input per search round, so this is a lower bound" : "") +
          ` · ${model}, effort ${effort}`,
      ),
    );
    if (inputTokens > INPUT_PER_MINUTE_WARN_TOKENS) {
      ctx.warn(
        `About ${fmtInt(inputTokens)} input tokens. SubQ's default limit is 5,000,000 input tokens per minute, ` +
          "so a second request this big within a minute will be refused (429).",
      );
    }

    // --- cost cap (SPEC §9: stop unless --yes) ---------------------------------------
    if (worstUsd > maxUsd && v.yes !== true) {
      const msg = `The estimate (up to ${fmtUsd(worstUsd)}) is over --max-usd ${fmtUsd(maxUsd)}.`;
      if (!isInteractive(io) || ctx.flags.json) {
        throw new CliExit(msg, EXIT.COST_CAP, "Re-run with --yes, raise --max-usd, pass fewer paths or lower --max-tokens.");
      }
      if (!(await confirm(ctx, `${msg} Continue?`))) throw new CliExit("Stopped: not confirmed.", EXIT.COST_CAP);
    }

    // --- send ----------------------------------------------------------------------------
    const client = await buildClient(ctx, key!, { savantModel: model });
    // Model output can carry text from packed files: never let it drive the terminal.
    const safe = io.isTTY ? stripControlChars : (s: string) => s;
    let streamedText = false;
    let endsWithNewline = true;
    let streamedReasoning = false;
    const onDelta = ctx.flags.json
      ? undefined
      : (d: unknown, kind?: unknown) => {
          const { text, reasoning } = splitDelta(d, kind);
          if (reasoning && showReasoning) {
            streamedReasoning = true;
            ctx.err(ctx.c.dim(safe(reasoning)));
          }
          if (text) {
            if (!streamedText && streamedReasoning) ctx.err("\n\n");
            streamedText = true;
            endsWithNewline = text.endsWith("\n");
            ctx.out(safe(text));
          }
        };

    const res = await client.ask(prompt, {
      ...(system ? { system } : {}),
      effort,
      maxTokens,
      endpoint,
      webSearch: web,
      ...(onDelta ? { onDelta } : {}),
      ...(io.signal ? { signal: io.signal } : {}),
    });

    if (ctx.flags.json) {
      printJson(ctx, {
        model,
        text: res.text,
        ...(showReasoning ? { reasoning: res.reasoning ?? null } : {}),
        usage: res.usage ?? null,
        cost: res.cost ?? null,
        requestId: res.requestId ?? null,
        truncated: res.truncated === true,
        estimate,
      });
    } else {
      if (!streamedText) {
        ctx.out(safe(res.text));
        endsWithNewline = res.text.endsWith("\n");
      }
      if (!endsWithNewline) ctx.out("\n");
      if (showReasoning && !streamedReasoning && res.reasoning) ctx.err(`\n${ctx.c.dim("reasoning:")}\n${ctx.c.dim(safe(res.reasoning))}\n`);
      const tokens = usageTokens(res.usage);
      ctx.info(
        ctx.c.dim(
          `cost: ${fmtCost(res.cost)}` +
            (tokens ? ` · ${fmtInt(tokens.input)} in / ${fmtInt(tokens.output)} out tokens` : "") +
            (res.requestId ? ` · request id ${res.requestId}` : ""),
        ),
      );
    }

    if (res.truncated) {
      ctx.warn(`The reply was cut off at --max-tokens ${fmtInt(maxTokens)} (reasoning counts too). Raise --max-tokens or lower --effort.`);
      return EXIT.TRUNCATED;
    }
    return EXIT.OK;
  });
}

function printDryRun(
  ctx: Ctx,
  packed: CliPackResult | undefined,
  estimate: { inputTokens: number; maxOutputTokens: number; maxUsd: number; capUsd: number; model: string; effort: string; endpoint: string; webSearch: boolean },
  fits: boolean,
): void {
  if (ctx.flags.json) {
    printJson(ctx, {
      dryRun: true,
      files: packed?.files ?? [],
      skipped: packed?.skipped ?? [],
      estimate: { ...estimate, overCap: estimate.maxUsd > estimate.capUsd, fitsContext: fits },
    });
    return;
  }
  const { c } = ctx;
  if (packed) {
    ctx.out(c.bold(`Packed ${packed.files.length} file${packed.files.length === 1 ? "" : "s"} (~${fmtInt(packed.estTokens)} tokens):`) + "\n");
    if (packed.files.length) ctx.out(table(packed.files.map((f) => ["  " + f.path, fmtBytes(f.bytes), `~${fmtInt(f.estTokens)} tokens`])));
    if (packed.skipped.length) {
      ctx.out(c.bold(`Skipped ${packed.skipped.length}:`) + "\n");
      ctx.out(table(packed.skipped.map((s) => ["  " + s.path, s.reason])));
    }
  } else {
    ctx.out("No paths given; only the question would be sent.\n");
  }
  ctx.out(
    `Estimate: ~${fmtInt(estimate.inputTokens)} input tokens · up to ${fmtUsd(estimate.maxUsd)} with ${fmtInt(estimate.maxOutputTokens)} output tokens` +
      `${estimate.webSearch ? " (web search: lower bound)" : ""} · ${estimate.model}, effort ${estimate.effort}, ${estimate.endpoint}\n`,
  );
  if (estimate.maxUsd > estimate.capUsd) ctx.out(c.yellow(`Over --max-usd ${fmtUsd(estimate.capUsd)}: a real run would stop unless you add --yes.`) + "\n");
  if (estimate.inputTokens > INPUT_PER_MINUTE_WARN_TOKENS) ctx.out(c.yellow("Over 2,500,000 input tokens: a second request this big within a minute would hit the 5M input-per-minute limit.") + "\n");
  if (!fits) ctx.out(c.yellow("Too big for the model's context: pass fewer paths or lower --max-tokens.") + "\n");
  ctx.out(c.dim("Nothing was sent (--dry-run).") + "\n");
}
