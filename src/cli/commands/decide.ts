// `subq-toolkit decide "<state>"` (SPEC §9): one Snap question (yes/no, choice or score),
// optional images, prints the answer with its probabilities.
import { readFile } from "node:fs/promises";
import { DEFAULT_SNAP_MODEL, isShutdownModel, modelInfo, MODELS } from "../../models";
import {
  buildClient,
  commaList,
  EXIT,
  fmtCost,
  fmtInt,
  printJson,
  readAll,
  requireKey,
  runCommand,
  SHARED_HELP,
  str,
  strList,
  usageError,
  usageTokens,
  type CliIO,
  type Ctx,
} from "../util";

export const DECIDE_HELP = `Usage: subq-toolkit decide "<state>" (or - to read stdin) <one question> [flags]

Ask SubQ Snap one typed question about some text (and up to 16 images).

One of:
  --yes-no "<question>"                      Yes or no, with the probability of yes
  --choice "<question>" --options a,b,c      Pick one option (2 or more)
  --score  "<question>" --levels low,mid,high  Score on ordered levels (2 to 10)

Flags:
  --image <path or https URL>   Attach an image; repeat up to 16 times

${SHARED_HELP}

Examples:
  npx subq-toolkit decide "Win a free iPhone now!!!" --yes-no "Is this spam?"
  cat ticket.txt | npx subq-toolkit decide - --choice "Which team?" --options billing,tech,sales
  npx subq-toolkit decide "The server is down for everyone" --score "How urgent?" --levels low,medium,high`;

const OPTIONS = {
  "yes-no": { type: "string" },
  choice: { type: "string" },
  options: { type: "string" },
  score: { type: "string" },
  levels: { type: "string" },
  image: { type: "string", multiple: true },
} as const;

const MAX_IMAGES = 16;
const QUESTION_NAME = "answer";

/** Paths are read from disk; https URLs and data URIs go as strings (the CLI fetches remote images). */
async function loadImages(specs: string[]): Promise<Array<Uint8Array | string>> {
  if (specs.length > MAX_IMAGES) throw usageError(`At most ${MAX_IMAGES} images (got ${specs.length}).`);
  const out: Array<Uint8Array | string> = [];
  for (const spec of specs) {
    if (/^(https?:|data:)/i.test(spec)) {
      out.push(spec);
      continue;
    }
    try {
      out.push(new Uint8Array(await readFile(spec)));
    } catch (e) {
      throw usageError(`Can't read image ${spec}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
  }
  return out;
}

type Kind = "yes-no" | "choice" | "score";

export async function decideCommand(argv: string[], io: CliIO): Promise<number> {
  return runCommand(argv, io, OPTIONS, DECIDE_HELP, async (p, ctx) => {
    const v = p.values;
    const [stateArg, ...extra] = p.positionals;
    if (stateArg === undefined) throw usageError('decide needs the text to judge, e.g.  subq-toolkit decide "..." --yes-no "Is this spam?"  (use - for stdin)');
    if (extra.length) throw usageError(`Unexpected arguments: ${extra.join(" ")}. Quote the state text.`);

    // Exactly one question kind.
    const kinds = (["yes-no", "choice", "score"] as const).filter((k) => typeof v[k] === "string");
    if (kinds.length !== 1) throw usageError("Pass exactly one of --yes-no, --choice or --score.");
    const kind: Kind = kinds[0]!;
    const question = str(v[kind])!.trim();
    if (!question) throw usageError(`--${kind} needs a question.`);

    const options = commaList(str(v.options));
    const levels = commaList(str(v.levels));
    if (kind === "choice" && options.length < 2) throw usageError("--choice needs --options with at least 2 comma-separated options, e.g. --options billing,tech");
    if (kind === "score" && (levels.length < 2 || levels.length > 10)) throw usageError("--score needs --levels with 2 to 10 comma-separated levels, e.g. --levels low,medium,high");
    if (kind !== "choice" && v.options !== undefined) throw usageError("--options only goes with --choice.");
    if (kind !== "score" && v.levels !== undefined) throw usageError("--levels only goes with --score.");
    if (kind === "choice" && new Set(options).size !== options.length) throw usageError("--options has duplicates.");

    const model = ctx.flags.model ?? DEFAULT_SNAP_MODEL;
    if (isShutdownModel(model)) throw usageError(`${model} was shut down on ${MODELS[model]?.retiredOn}.`, `Use ${DEFAULT_SNAP_MODEL}.`);
    if (modelInfo(model).kind !== "snap") throw usageError(`${model} is a Savant model; decide needs a Snap model.`, `Use ${DEFAULT_SNAP_MODEL}, or \`subq-toolkit ask\` for Savant.`);
    if (MODELS[model]?.status === "retired") ctx.warn(`${model} is retired and routed to ${MODELS[model]?.replacement}.`);

    const key = requireKey(ctx);
    const state = stateArg === "-" ? (await readAll(io.stdin)).trim() : stateArg;
    if (!state) throw usageError("The state text is empty.");
    const images = await loadImages(strList(v.image));

    // Build the question with the library's typed builders.
    const { q } = await import("../../decisions");
    const builder =
      kind === "yes-no"
        ? q.yesNo(question)
        : kind === "choice"
          ? q.choice(question, Object.fromEntries(options.map((o) => [o, null])))
          : q.score(question, levels);

    const client = await buildClient(ctx, key, { snapModel: model });
    const res = await client.decide(
      { state, questions: { [QUESTION_NAME]: builder }, ...(images.length ? { images } : {}) },
      io.signal ? { signal: io.signal } : undefined,
    );
    const answers = (res.answers ?? {}) as Record<string, Record<string, unknown>>;
    const answer = answers[QUESTION_NAME] ?? {};

    if (ctx.flags.json) {
      printJson(ctx, { model, kind, question, answer, usage: res.usage ?? null, cost: res.cost ?? null, requestId: res.requestId ?? null });
      return EXIT.OK;
    }
    printAnswer(ctx, kind, answer, levels);
    const tokens = usageTokens(res.usage);
    ctx.info(
      ctx.c.dim(
        `cost: ${fmtCost(res.cost as never)}` +
          (tokens ? ` · ${fmtInt(tokens.input)} input tokens` : "") +
          (typeof res.requestId === "string" ? ` · request id ${res.requestId}` : ""),
      ),
    );
    return EXIT.OK;
  });
}

const pct = (p: unknown) => (typeof p === "number" ? `${(p * 100).toFixed(1)}%` : "?");

/** Print probabilities, highest first. Score levels come back keyed by index; `labels` names them. */
function printProbabilities(ctx: Ctx, probs: unknown, labels: string[] = []): void {
  if (!probs || typeof probs !== "object") return;
  const name = (k: string) => (/^\d+$/.test(k) && labels[Number(k)] !== undefined ? `${k} ${labels[Number(k)]}` : k);
  const entries = (Array.isArray(probs) ? probs.map((p, i) => [String(i), p] as const) : Object.entries(probs as Record<string, unknown>)).map(
    ([k, p]) => [name(k), p] as const,
  );
  const sorted = [...entries].sort((a, b) => Number(b[1]) - Number(a[1]));
  const width = Math.max(...sorted.map(([k]) => k.length));
  for (const [k, p] of sorted) ctx.out(`  ${k.padEnd(width)}  ${pct(p)}\n`);
}

function printAnswer(ctx: Ctx, kind: Kind, a: Record<string, unknown>, levels: string[]): void {
  const { c } = ctx;
  if (kind === "yes-no") {
    const p = typeof a.noul === "number" ? a.noul : Number(a.p);
    ctx.out(`${c.bold(p >= 0.5 ? "yes" : "no")}  ${c.dim(`(p(yes) = ${Number.isFinite(p) ? p.toFixed(3) : "?"})`)}\n`);
    return;
  }
  if (kind === "choice") {
    ctx.out(`${c.bold(String(a.choice))}  ${c.dim(`(confidence ${pct(a.confidence)})`)}\n`);
    printProbabilities(ctx, a.probabilities);
    return;
  }
  const score = typeof a.score === "number" ? a.score.toFixed(2) : String(a.score);
  ctx.out(`${c.bold(score)}${a.label !== undefined ? ` → ${c.bold(String(a.label))}` : ""}  ${c.dim(`(confidence ${pct(a.confidence)})`)}\n`);
  printProbabilities(ctx, a.probabilities, levels);
}
