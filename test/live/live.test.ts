// Live suite (SPEC §10.2). Runs ONLY with `SUBQ_LIVE=1 npm run test:live` on the
// owner's Mac, with SUBQ_API_KEY from the environment. Never in CI.
// Spend is capped at $1.00: every test reserves its worst-case estimate first and
// is skipped when the reservation would cross the cap; real costs are added after.
// Results go to research/live-results-<date>.md (private, git-ignored), without the key.
import { mkdirSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createSubq,
  createDecisions,
  estimateCost,
  estimateRequestCost,
  q,
  SubqConnectionError,
  SubqTimeoutError,
  type CostEstimate,
  type SubqClient,
} from "../../src/index";
import { HDR_MAX_RETRIES, HDR_POOL, HDR_SKIP_GUARDS } from "../../src/types";

const LIVE = process.env.SUBQ_LIVE === "1";
const KEY = process.env.SUBQ_API_KEY ?? "";
const CAP_USD = 1.0;
const SAVANT = "subq-savant-1.4";
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// ---------------------------------------------------------------------------
// Spend tracker

class SpendTracker {
  spent = 0;
  private reserved = 0;
  constructor(readonly cap: number) {}
  /** Reserve a worst-case estimate; returns false (skip) when it would cross the cap. */
  reserve(usd: number): boolean {
    if (this.spent + this.reserved + usd > this.cap) return false;
    this.reserved += usd;
    return true;
  }
  /** Settle a reservation with the real cost (or the reservation itself if unknown). */
  settle(reservedUsd: number, cost: CostEstimate | null | undefined) {
    this.reserved = Math.max(0, this.reserved - reservedUsd);
    this.spent += cost ? (cost.range?.max ?? cost.usd) : reservedUsd;
  }
}

const tracker = new SpendTracker(CAP_USD);
const results: Array<{ q: string; outcome: string; costUsd: number }> = [];
/** Set when the first call can't reach SubQ at all (sandbox, DNS, offline): every test stops. */
let aborted: string | undefined;

/** A failure to reach the API at all, not an API answer. */
function isConnectionFailure(err: unknown): boolean {
  if (err instanceof SubqConnectionError || err instanceof SubqTimeoutError) return true;
  const e = err as { name?: string; message?: string; cause?: { code?: string } };
  return e?.name === "TypeError" && /fetch failed/i.test(e.message ?? "");
}

function abortMessage(err: unknown): string {
  const msg = redact((err as Error)?.message ?? String(err));
  return (
    `Live suite aborted: the first call could not reach ${process.env.SUBQ_BASE_URL ?? "https://api.subq.ai/v1"} (${msg}). ` +
    "This is a network problem (a sandbox, DNS or no connection), not a SubQ answer. Nothing was spent and no results file was written. " +
    "Run it from a normal terminal with network access."
  );
}

function redact(s: string): string {
  return KEY ? s.split(KEY).join("[key]") : s;
}

function record(question: string, outcome: unknown, costUsd = 0) {
  const text = typeof outcome === "string" ? outcome : JSON.stringify(outcome, null, 2);
  results.push({ q: question, outcome: redact(text), costUsd });
}

/**
 * Run one live check under the cap. `estUsd` is the worst case (input + full max tokens).
 * `fn` returns what to record and the real cost, if known.
 */
async function spend(question: string, estUsd: number, fn: () => Promise<{ outcome: unknown; cost?: CostEstimate | null }>) {
  if (aborted) throw new Error(aborted);
  if (!tracker.reserve(estUsd)) {
    record(question, `SKIPPED: would pass the $${CAP_USD.toFixed(2)} cap (spent ${tracker.spent.toFixed(4)}, needs up to ${estUsd.toFixed(4)})`);
    return;
  }
  try {
    const { outcome, cost } = await fn();
    tracker.settle(estUsd, cost);
    record(question, outcome, cost ? (cost.range?.max ?? cost.usd) : estUsd);
  } catch (err) {
    tracker.settle(estUsd, null);
    const e = err as { name?: string; status?: number; code?: string; message?: string };
    record(question, { threw: e.name, status: e.status, code: e.code, message: e.message }, estUsd);
  }
}

const savantEst = (inputTokens: number, maxOut: number) => estimateRequestCost(inputTokens, maxOut, { model: SAVANT });

let subq: SubqClient;

/**
 * A raw call that bypasses the guards, to see what SubQ itself does. The content-type header
 * is sent only with a body (SubQ refuses an empty JSON body on DELETE).
 */
async function raw(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const res = await subq.transport(`${subq.config.baseURL}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${KEY}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      [HDR_SKIP_GUARDS]: "1",
      [HDR_POOL]: "savant",
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* SSE or plain text */
  }
  return { status: res.status, headers: Object.fromEntries(res.headers), text, json: json as Record<string, any> | null };
}

const usageCost = (json: Record<string, any> | null, imagesSent = false) =>
  json?.usage ? estimateCost(json.usage, { model: SAVANT, imagesSent }) : null;

const tinyChat = (extra: Record<string, unknown> = {}) => ({
  model: SAVANT,
  reasoning_effort: "low",
  max_tokens: 2_000,
  messages: [{ role: "user", content: "Reply with the single word: ok" }],
  ...extra,
});

// ---------------------------------------------------------------------------

describe.skipIf(!LIVE)("SubQ live suite (SUBQ_LIVE=1, capped at $1.00)", () => {
  beforeAll(async () => {
    if (!KEY) throw new Error("SUBQ_LIVE=1 but SUBQ_API_KEY is not set.");
    subq = createSubq({ apiKey: KEY, onWarning: () => {} });
    // The first call is a free GET /models, without retries. If it can't reach SubQ at all,
    // stop the whole suite with one clear message instead of recording a failure per test.
    try {
      await raw("GET", "/models", undefined, { [HDR_POOL]: "none", [HDR_MAX_RETRIES]: "0" });
    } catch (err) {
      if (!isConnectionFailure(err)) throw err;
      aborted = abortMessage(err);
      throw new Error(aborted);
    }
  });

  afterAll(() => {
    if (aborted) return; // keep any earlier results file; nothing ran
    const date = new Date().toISOString().slice(0, 10);
    const lines = [
      `# subq-toolkit live results, ${date}`,
      "",
      `Total estimated spend: $${tracker.spent.toFixed(4)} (cap $${CAP_USD.toFixed(2)}). No key or personal data recorded.`,
      "",
      ...results.flatMap((r) => [`## ${r.q}`, "", `Cost: ~$${r.costUsd.toFixed(4)}`, "", "```json", r.outcome, "```", ""]),
    ];
    mkdirSync("research", { recursive: true });
    writeFileSync(`research/live-results-${date}.md`, lines.join("\n"));
  });

  it("Q1 Chat and max_completion_tokens", async () => {
    await spend("Q1: does Chat accept, ignore or reject max_completion_tokens?", savantEst(50, 2_000), async () => {
      const { max_tokens: _drop, ...body } = tinyChat();
      const r = await raw("POST", "/chat/completions", { ...body, max_completion_tokens: 2_000 });
      return { outcome: { status: r.status, error: r.json?.error, finish: r.json?.choices?.[0]?.finish_reason, usage: r.json?.usage }, cost: usageCost(r.json) };
    });
  });

  it("Q2 tool_choice: required", async () => {
    await spend("Q2: what does tool_choice 'required' return?", savantEst(150, 2_000), async () => {
      const r = await raw(
        "POST",
        "/chat/completions",
        tinyChat({
          tools: [{ type: "function", function: { name: "noop", parameters: { type: "object", properties: {}, additionalProperties: false } } }],
          tool_choice: "required",
        }),
      );
      return { outcome: { status: r.status, error: r.json?.error, finish: r.json?.choices?.[0]?.finish_reason }, cost: usageCost(r.json) };
    });
  });

  it("Q3 response_format json_object on Chat", async () => {
    await spend("Q3: does response_format json_object work on Chat?", savantEst(60, 2_000), async () => {
      const r = await raw("POST", "/chat/completions", tinyChat({ response_format: { type: "json_object" }, messages: [{ role: "user", content: 'Return {"ok":true} as JSON.' }] }));
      return { outcome: { status: r.status, error: r.json?.error, content: r.json?.choices?.[0]?.message?.content }, cost: usageCost(r.json) };
    });
  });

  it("Q4 stream_options.include_usage on Chat streams", async () => {
    await spend("Q4: do Chat streams include usage with stream_options.include_usage?", savantEst(50, 2_000), async () => {
      const r = await raw("POST", "/chat/completions", tinyChat({ stream: true, stream_options: { include_usage: true } }));
      const usageLine = r.text.split("\n").find((l) => l.startsWith("data: {") && l.includes('"usage"') && !l.includes('"usage":null'));
      const usage = usageLine ? JSON.parse(usageLine.slice(6)).usage : null;
      return { outcome: { status: r.status, endsWithDone: r.text.includes("data: [DONE]"), usage }, cost: usage ? estimateCost(usage, { model: SAVANT }) : null };
    });
  });

  it("Q5 flat Chat file part with file_id (text document and image)", async () => {
    await spend("Q5: does a Chat file part with file_id work for non-PDF documents and images?", savantEst(3_000, 4_000), async () => {
      const txt = await subq.files.upload(new TextEncoder().encode("The secret word is heliotrope."), { filename: "note.txt" });
      const png = await subq.files.upload(Uint8Array.from(atob(PNG_1X1), (c) => c.charCodeAt(0)), { filename: "dot.png" });
      try {
        const nested = await raw("POST", "/chat/completions", tinyChat({ messages: [{ role: "user", content: [{ type: "file", file: { file_id: txt.id } }, { type: "text", text: "What is the secret word?" }] }] }));
        const flat = await raw("POST", "/chat/completions", tinyChat({ messages: [{ role: "user", content: [{ type: "file", file_id: txt.id }, { type: "text", text: "What is the secret word?" }] }] }));
        const image = await raw("POST", "/chat/completions", tinyChat({ messages: [{ role: "user", content: [{ type: "file", file: { file_id: png.id } }, { type: "text", text: "Describe the image in 3 words." }] }] }));
        const pick = (r: Awaited<ReturnType<typeof raw>>) => ({ status: r.status, error: r.json?.error, content: r.json?.choices?.[0]?.message?.content });
        return { outcome: { nested: pick(nested), flat: pick(flat), image: pick(image) }, cost: null };
      } finally {
        await subq.files.delete(txt.id).catch(() => {});
        await subq.files.delete(png.id).catch(() => {});
      }
    });
  });

  it("Q6 replaying the rt1. reasoning trace as reasoning_content", async () => {
    await spend("Q6: does replaying the encrypted trace work, and does it help?", savantEst(400, 6_000), async () => {
      const first = await raw("POST", "/chat/completions", tinyChat({ messages: [{ role: "user", content: "Pick a random fruit and remember it. Reply only: done" }] }));
      const msg = first.json?.choices?.[0]?.message ?? {};
      const trace = typeof msg.reasoning === "string" && /^rt\d+\.\d+\./.test(msg.reasoning) ? msg.reasoning : null;
      const second = await raw(
        "POST",
        "/chat/completions",
        tinyChat({
          messages: [
            { role: "user", content: "Pick a random fruit and remember it. Reply only: done" },
            { role: "assistant", content: msg.content ?? "done", ...(trace ? { reasoning_content: trace } : {}) },
            { role: "user", content: "Which fruit did you pick?" },
          ],
        }),
      );
      return { outcome: { traceReturned: Boolean(trace), secondStatus: second.status, secondError: second.json?.error, answer: second.json?.choices?.[0]?.message?.content }, cost: null };
    });
  });

  it("Q7 undocumented Responses parameters", async () => {
    const params: Record<string, unknown> = {
      store: false,
      include: ["reasoning.encrypted_content"],
      parallel_tool_calls: false,
      top_p: 0.9,
      truncation: "auto",
      user: "live-suite",
      background: false,
      service_tier: "auto",
      prompt_cache_key: "live-suite",
      reasoning: { effort: "low", summary: "auto" },
      text: { verbosity: "low" },
    };
    for (const [name, value] of Object.entries(params)) {
      await spend(`Q7: Responses parameter ${name}`, savantEst(50, 2_000), async () => {
        const r = await raw("POST", "/responses", { model: SAVANT, input: "Reply: ok", max_output_tokens: 2_000, reasoning: { effort: "low" }, [name]: value });
        return { outcome: { status: r.status, error: r.json?.error }, cost: usageCost(r.json) };
      });
    }
  });

  it("Q8 GET and DELETE /responses/{id}", async () => {
    await spend("Q8: do GET and DELETE /responses/{id} exist?", savantEst(50, 2_000), async () => {
      const created = await raw("POST", "/responses", { model: SAVANT, input: "Reply: ok", max_output_tokens: 2_000, reasoning: { effort: "low" } });
      const id = created.json?.id as string | undefined;
      if (!id) return { outcome: { createStatus: created.status, error: created.json?.error }, cost: usageCost(created.json) };
      const get = await raw("GET", `/responses/${id}`);
      const del = await raw("DELETE", `/responses/${id}`);
      return { outcome: { get: { status: get.status, error: get.json?.error }, del: { status: del.status, body: del.json } }, cost: usageCost(created.json) };
    });
  });

  it("Q9 image token cost on Savant", async () => {
    await spend("Q9: how many tokens does an image cost on Savant?", savantEst(2_000, 2_000) * 2, async () => {
      const r = await raw("POST", "/chat/completions", tinyChat({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_1X1}` } }, { type: "text", text: "Reply: ok" }] }] }));
      return { outcome: { status: r.status, usage: r.json?.usage }, cost: usageCost(r.json, true) };
    });
  });

  it("Q10 subq-snap-latest echo", async () => {
    await spend("Q10: does a subq-snap-latest reply echo the alias or subq-snap-1.3?", 0.001, async () => {
      // A raw call, so the reply's own `model` field is recorded as SubQ sent it.
      const r = await raw(
        "POST",
        "/systemone",
        { model: "subq-snap-latest", state: "hello", questions: { greeting: q.yesNo("Is this a greeting?") } },
        { [HDR_POOL]: "shared" },
      );
      const usage = r.json?.usage;
      return {
        outcome: { status: r.status, model: r.json?.model ?? null, error: r.json?.error ?? r.json?.detail, answers: r.json?.answers, usage },
        cost: usage ? estimateCost(usage, { model: "subq-snap-latest" }) : null,
      };
    });
  });

  it("Q11 subq-snap-1.2 limits (5 images, 129 questions, 255 vs 256 options)", async () => {
    const png = { base64: PNG_1X1, mediaType: "image/png" as const };
    const snap = createDecisions({ apiKey: KEY, model: "subq-snap-1.2", validate: false, onWarning: () => {} });
    await spend("Q11a: subq-snap-1.2 with 5 images", 0.002, async () => {
      const res = await snap.decide({ state: "x", questions: { a: q.yesNo("Any image?") }, images: [png, png, png, png, png] });
      return { outcome: { ok: true, usage: res.usage }, cost: res.cost };
    });
    await spend("Q11b: subq-snap-1.2 with 129 questions", 0.005, async () => {
      const questions = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`q${i}`, q.yesNo(`Is ${i} even?`)]));
      const res = await snap.decide({ state: "numbers", questions });
      return { outcome: { ok: true, answered: Object.keys(res.answers).length }, cost: res.cost };
    });
    // 255 vs 256 options, on 1.2 and on 1.3, with a state that names one option.
    const optionsTest = async (label: string, model: string, count: number) =>
      spend(label, 0.005, async () => {
        const client = createDecisions({ apiKey: KEY, model, validate: false, onWarning: () => {} });
        const options = Array.from({ length: count }, (_, i) => `opt_${i}`);
        const res = await client.decide({ state: "The user selected opt_7.", questions: { pick: q.choice("Which option did the user select?", options) } });
        return { outcome: { ok: true, choice: res.answers.pick.choice }, cost: res.cost };
      });
    await optionsTest("Q11c: subq-snap-1.2 with 255 options", "subq-snap-1.2", 255);
    await optionsTest("Q11d: subq-snap-1.2 with 256 options", "subq-snap-1.2", 256);
    await optionsTest("Q11e: subq-snap-1.3 with 256 options", "subq-snap-1.3", 256);
  });

  it("Q12 header time on a long non-streaming reasoning call (opt-in: SUBQ_LIVE_SLOW=1)", async () => {
    if (process.env.SUBQ_LIVE_SLOW !== "1") {
      record("Q12: response-header time on a long non-streaming call", "SKIPPED: set SUBQ_LIVE_SLOW=1 to run (slow, up to ~$0.05)");
      return;
    }
    await spend("Q12: response-header time on a long non-streaming call", savantEst(200, 80_000), async () => {
      const started = Date.now();
      const r = await raw(
        "POST",
        "/chat/completions",
        tinyChat({ reasoning_effort: "max", max_tokens: 80_000, messages: [{ role: "user", content: "Prove there are infinitely many primes, then list the first 200 primes." }] }),
      );
      return { outcome: { status: r.status, seconds: (Date.now() - started) / 1000, error: r.json?.error }, cost: usageCost(r.json) };
    });
  }, 900_000);

  it("Q13 is a 504 billed", () => {
    record("Q13: is a 504 model_backend_timeout billed?", "MANUAL: can't be triggered on purpose. Compare console usage after any 504 seen in Q12 or real use.");
  });

  it("Q14 CORS headers", async () => {
    const res = await fetch(`${subq.config.baseURL}/models`, {
      method: "OPTIONS",
      headers: { origin: "https://example.com", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
    });
    record("Q14: does api.subq.ai send CORS headers?", {
      status: res.status,
      allowOrigin: res.headers.get("access-control-allow-origin"),
      allowHeaders: res.headers.get("access-control-allow-headers"),
    });
  });

  it("Q15 Snap 1.3 smoke: noul, choice and score with one image", async () => {
    await spend("Q15: Snap 1.3 smoke (noul + choice + score + 1 image)", 0.002, async () => {
      const snap = createDecisions({ apiKey: KEY, onWarning: () => {} });
      const res = await snap.decide({
        state: "Our checkout page is down and customers can't pay.",
        questions: {
          outage: q.yesNo("Is this an outage?"),
          team: q.choice("Which team?", ["billing", "infra", "design"]),
          urgency: q.score("How urgent?", ["low", "medium", "high"]),
        },
        images: [{ base64: PNG_1X1, mediaType: "image/png" }],
      });
      expect(typeof res.answers.outage.noul).toBe("number");
      expect(["billing", "infra", "design"]).toContain(res.answers.team.choice);
      expect(typeof res.answers.urgency.score).toBe("number");
      return { outcome: res.answers, cost: res.cost };
    });
  });

  it("stays under the cap", () => {
    expect(tracker.spent).toBeLessThanOrEqual(CAP_USD);
  });
});

describe.skipIf(LIVE)("SubQ live suite", () => {
  it.skip("is skipped: run with SUBQ_LIVE=1 npm run test:live (owner's Mac only)", () => {});
});
