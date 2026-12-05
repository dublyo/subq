import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createDecisions,
  q,
  isSubqError,
  SubqAuthError,
  SubqError,
  SubqRateLimitError,
  SubqTimeoutError,
  SubqValidationError,
  type ChoiceAnswer,
  type DecisionResult,
  type NoulAnswer,
  type ScoreAnswer,
} from "../../src/decisions";
import { createSubqFetch } from "../../src/transport";
import { makeWarner, type SubqWarning } from "../../src/types";

const KEY = "sk-test-not-a-real-key-000000";

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, any>;
}

/** A fetch mock that records calls and replies with `reply` (or a function of the parsed body). */
function mockFetch(reply: unknown | ((body: any, n: number) => Response | unknown), init: { status?: number; requestId?: string } = {}) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, req?: RequestInit) => {
    const body = typeof req?.body === "string" ? JSON.parse(req.body) : undefined;
    calls.push({ url: String(input), method: req?.method ?? "GET", headers: new Headers(req?.headers), body });
    const out = typeof reply === "function" ? (reply as (b: any, n: number) => unknown)(body, calls.length) : reply;
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), {
      status: init.status ?? 200,
      headers: { "content-type": "application/json", "x-request-id": init.requestId ?? "req_123" },
    });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const SAMPLE_ANSWERS = {
  model: "subq-snap-1.3",
  answers: {
    spam: { type: "noul", noul: 0.92 },
    topic: { type: "choice", choice: "billing", probabilities: { billing: 0.8, tech: 0.15, not_found: 0.05 }, confidence: 0.7 },
    urgency: {
      type: "score",
      score: 1.86,
      legend: { "0": "low", "1": "medium", "2": "high" },
      probabilities: { "0": 0, "1": 0.13, "2": 0.87 },
      confidence: 0.79,
    },
  },
  usage: { input_tokens: 477, output_tokens: 0 },
};

const QUESTIONS = {
  spam: q.yesNo("Is this message spam?", { true: "Unsolicited ads", false: "A real customer" }),
  topic: q.choice("Which team should handle it?", { billing: "money issues", tech: null, not_found: null }),
  urgency: q.score("How urgent is it?", ["low", "medium", "high"]),
};

beforeEach(() => {
  vi.stubEnv("SUBQ_API_KEY", "");
  vi.stubEnv("SUBQUADRATIC_API_KEY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("q builders", () => {
  it("build the exact wire shapes", () => {
    expect(q.yesNo("Spam?")).toEqual({ type: "noul", instructions: "Spam?" });
    expect(q.yesNo("Spam?", { true: "y" })).toEqual({ type: "noul", instructions: "Spam?", criteria: { true: "y" } });
    expect(q.choice("Team?", ["a", "b"])).toEqual({ type: "choice", instructions: "Team?", criteria: { a: null, b: null } });
    expect(q.choice("Team?", { a: "first", b: null })).toEqual({ type: "choice", instructions: "Team?", criteria: { a: "first", b: null } });
    expect(q.score("How?", ["lo", "hi"])).toEqual({ type: "score", instructions: "How?", criteria: ["lo", "hi"] });
  });

  it("reject duplicate option names in a list", () => {
    expect(() => q.choice("Team?", ["a", "a"])).toThrow(SubqValidationError);
  });
});

describe("decide", () => {
  it("sends one POST /systemone and returns typed answers with label, usage, cost and request id", async () => {
    const { fn, calls } = mockFetch(SAMPLE_ANSWERS, { requestId: "req_abc" });
    const snap = createDecisions({ apiKey: KEY, fetch: fn });
    const res = await snap.decide({ state: { message: "Buy cheap watches!" }, questions: QUESTIONS });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("https://api.subq.ai/v1/systemone");
    expect(call.method).toBe("POST");
    expect(call.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(call.headers.get("content-type")).toBe("application/json");
    // Private transport headers never reach the API.
    for (const [k] of call.headers) expect(k.startsWith("x-subq-")).toBe(false);
    expect(call.body).toEqual({ model: "subq-snap-1.3", state: { message: "Buy cheap watches!" }, questions: QUESTIONS });
    expect(call.body.images).toBeUndefined();

    expect(res.answers.spam.noul).toBe(0.92);
    expect(res.answers.topic.choice).toBe("billing");
    expect(res.answers.topic.confidence).toBe(0.7);
    expect(res.answers.urgency.score).toBe(1.86);
    expect(res.answers.urgency.label).toBe("high");
    expect(res.requestId).toBe("req_abc");
    expect(res.model).toBe("subq-snap-1.3");
    expect(res.usage).toEqual({ input_tokens: 477, output_tokens: 0 });
    expect(res.cost.approximate).toBe(false);
    expect(res.cost.usd).toBeCloseTo((477 * 0.04) / 1e6, 10);
  });

  it("labels a score from the request levels when the legend is missing, clamped to the range", async () => {
    const { fn } = mockFetch({ answers: { u: { type: "score", score: 2.6, probabilities: {}, confidence: 0.5 } }, usage: {} });
    const snap = createDecisions({ apiKey: KEY, fetch: fn });
    const res = await snap.decide({ state: "x", questions: { u: q.score("?", ["a", "b", "c"]) } });
    expect(res.answers.u.label).toBe("c");
    expect(res.answers.u.legend).toEqual({ "0": "a", "1": "b", "2": "c" });
    expect(res.model).toBe("subq-snap-1.3");
  });

  it("uses the per-call model and the client's base URL", async () => {
    const { fn, calls } = mockFetch(SAMPLE_ANSWERS);
    const snap = createDecisions({ apiKey: KEY, fetch: fn, baseURL: "https://proxy.example.test/v1/", model: "subq-snap-latest" });
    expect(snap.model).toBe("subq-snap-latest");
    await snap.decide({ state: "x", questions: { a: q.yesNo("?") }, model: "subq-snap-1.3" });
    expect(calls[0]!.url).toBe("https://proxy.example.test/v1/systemone");
    expect(calls[0]!.body.model).toBe("subq-snap-1.3");
  });

  it("reads the key from SUBQ_API_KEY, then SUBQUADRATIC_API_KEY", async () => {
    vi.stubEnv("SUBQUADRATIC_API_KEY", "sk-from-vercel-name-0000");
    const { fn, calls } = mockFetch(SAMPLE_ANSWERS);
    await createDecisions({ fetch: fn }).decide({ state: "x", questions: { a: q.yesNo("?") } });
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer sk-from-vercel-name-0000");
  });

  it("throws SubqAuthError locally when no key is found", () => {
    expect(() => createDecisions({ fetch: mockFetch({}).fn })).toThrow(SubqAuthError);
  });
});

describe("shortcuts", () => {
  it("yesNo returns { yes, p } with a threshold", async () => {
    const { fn, calls } = mockFetch({ answers: { answer: { type: "noul", noul: 0.4 } }, usage: { input_tokens: 10, output_tokens: 0 } });
    const snap = createDecisions({ apiKey: KEY, fetch: fn });
    const a = await snap.yesNo("hello", "Is it spam?", { true: "ads" });
    expect(a.yes).toBe(false);
    expect(a.p).toBe(0.4);
    expect(a.requestId).toBe("req_123");
    expect(calls[0]!.body.questions).toEqual({ answer: { type: "noul", instructions: "Is it spam?", criteria: { true: "ads" } } });
    const b = await snap.yesNo("hello", "Is it spam?", undefined, { threshold: 0.3 });
    expect(b.yes).toBe(true);
    await expect(snap.yesNo("hello", "?", undefined, { threshold: 2 })).rejects.toThrow(SubqValidationError);
  });

  it("choose returns the typed choice", async () => {
    const { fn, calls } = mockFetch({
      answers: { answer: { type: "choice", choice: "tech", probabilities: { billing: 0.1, tech: 0.9 }, confidence: 0.8 } },
      usage: { input_tokens: 10, output_tokens: 0 },
    });
    const snap = createDecisions({ apiKey: KEY, fetch: fn });
    const r = await snap.choose("my app crashes", "Which team?", ["billing", "tech"]);
    expect(r.choice).toBe("tech");
    expect(r.probabilities).toEqual({ billing: 0.1, tech: 0.9 });
    expect(r.confidence).toBe(0.8);
    expect(calls[0]!.body.questions.answer.criteria).toEqual({ billing: null, tech: null });
    expectTypeOf(r.choice).toEqualTypeOf<"billing" | "tech">();
  });

  it("score returns score and label", async () => {
    const { fn } = mockFetch({
      answers: { answer: { type: "score", score: 0.2, legend: { "0": "low", "1": "high" }, probabilities: { "0": 0.8, "1": 0.2 }, confidence: 0.6 } },
      usage: { input_tokens: 10, output_tokens: 0 },
    });
    const r = await createDecisions({ apiKey: KEY, fetch: fn }).score("meh", "How urgent?", ["low", "high"]);
    expect(r).toMatchObject({ score: 0.2, label: "low", confidence: 0.6 });
    expectTypeOf(r.label).toEqualTypeOf<"low" | "high">();
  });
});

describe("validation per model", () => {
  const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`q${i}`, q.yesNo("?")]));
  const options = (n: number) => Array.from({ length: n }, (_, i) => `o${i}`);

  async function rejects(model: string, req: Record<string, unknown>, validate = true) {
    const { fn, calls } = mockFetch(SAMPLE_ANSWERS);
    const snap = createDecisions({ apiKey: KEY, fetch: fn, model, validate, onWarning: () => {} });
    const err = await snap.decide({ state: "x", questions: { a: q.yesNo("?") }, ...req } as never).then(
      () => undefined,
      (e: unknown) => e,
    );
    return { err, sent: calls.length };
  }

  it("1.3 and latest: up to 256 questions, 2,500 options, 16 images", async () => {
    for (const model of ["subq-snap-1.3", "subq-snap-latest"]) {
      expect((await rejects(model, { questions: many(256) })).err).toBeUndefined();
      expect((await rejects(model, { questions: many(257) })).err).toBeInstanceOf(SubqValidationError);
      expect((await rejects(model, { questions: { c: q.choice("?", options(2500)) } })).err).toBeUndefined();
      expect((await rejects(model, { questions: { c: q.choice("?", options(2501)) } })).err).toBeInstanceOf(SubqValidationError);
      expect((await rejects(model, { images: new Array(17).fill(new Uint8Array(1)) })).err).toBeInstanceOf(SubqValidationError);
    }
  });

  it("1.2 (live-tested 2026-12-05): 1.3's limits except 255 choice options", async () => {
    const model = "subq-snap-1.2";
    expect((await rejects(model, { questions: many(256) })).err).toBeUndefined();
    expect((await rejects(model, { questions: many(257) })).err).toBeInstanceOf(SubqValidationError);
    expect((await rejects(model, { questions: { c: q.choice("?", options(255)) } })).err).toBeUndefined();
    const over = await rejects(model, { questions: { c: q.choice("?", options(256)) } });
    expect(over.err).toBeInstanceOf(SubqValidationError);
    expect(over.sent).toBe(0);
    expect((await rejects(model, { images: new Array(17).fill(new Uint8Array(1)) })).err).toBeInstanceOf(SubqValidationError);
  });

  it("1.1 and preview keep the old limits: 128 questions, 255 options, 4 images", async () => {
    for (const model of ["subq-snap-1.1", "subq-snap-preview"]) {
      expect((await rejects(model, { questions: many(128) })).err).toBeUndefined();
      const tooMany = await rejects(model, { questions: many(129) });
      expect(tooMany.err).toBeInstanceOf(SubqValidationError);
      expect(tooMany.sent).toBe(0);
      expect((await rejects(model, { questions: { c: q.choice("?", options(255)) } })).err).toBeUndefined();
      expect((await rejects(model, { questions: { c: q.choice("?", options(256)) } })).err).toBeInstanceOf(SubqValidationError);
      expect((await rejects(model, { images: new Array(5).fill(new Uint8Array(1)) })).err).toBeInstanceOf(SubqValidationError);
    }
  });

  it("checks names, types, instructions and criteria", async () => {
    const m = "subq-snap-1.3";
    const bad: Array<Record<string, unknown>> = [
      { questions: {} },
      { questions: { ["n".repeat(101)]: q.yesNo("?") } },
      { questions: { a: { type: "noul", instructions: "" } } },
      { questions: { a: { type: "noul", instructions: "?", criteria: { yes: "x" } } } },
      { questions: { a: { type: "choice", instructions: "?" } } },
      { questions: { a: q.choice("?", ["only"]) } },
      { questions: { a: q.score("?", ["one"]) } },
      { questions: { a: q.score("?", options(11)) } },
      { questions: { a: { type: "rank", instructions: "?" } } },
      { state: undefined },
      { state: 42 },
    ];
    for (const req of bad) {
      const r = await rejects(m, req);
      expect(r.err, JSON.stringify(req).slice(0, 80)).toBeInstanceOf(SubqValidationError);
      expect(r.sent).toBe(0);
    }
    expect((await rejects(m, { questions: { ["n".repeat(100)]: q.score("?", options(10)) } })).err).toBeUndefined();
  });

  it("validate: false skips the limits", async () => {
    const r = await rejects("subq-snap-1.3", { questions: many(300) }, false);
    expect(r.err).toBeUndefined();
    expect(r.sent).toBe(1);
  });

  it("rejects Savant and shut-down models locally, even with validate: false", async () => {
    for (const model of ["subq-savant-1.4", "subq-savant-latest", "subq-preview", "subq-1p2-medium"]) {
      for (const validate of [true, false]) {
        const r = await rejects(model, {}, validate);
        expect(r.err).toBeInstanceOf(SubqValidationError);
        expect((r.err as SubqError).message).toMatch(/subq-snap-1\.3/);
        expect(r.sent).toBe(0);
      }
    }
  });

  it("warns once about a retired model and still sends it", async () => {
    const warnings: SubqWarning[] = [];
    const { fn, calls } = mockFetch(SAMPLE_ANSWERS);
    const snap = createDecisions({ apiKey: KEY, fetch: fn, model: "subq-snap-1.2", onWarning: (w) => warnings.push(w) });
    await snap.decide({ state: "x", questions: { a: q.yesNo("?") } });
    await snap.decide({ state: "x", questions: { a: q.yesNo("?") } });
    expect(calls).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ code: "retired_model", to: "subq-snap-1.3" });
  });
});

describe("errors, timeouts and transport", () => {
  it("maps a Decisions detail error to a typed error with the request id", async () => {
    const { fn } = mockFetch(
      { detail: { error_type: "validation_error", message: "questions/queue: must have required property 'criteria'" } },
      { status: 422, requestId: "req_err" },
    );
    const err = await createDecisions({ apiKey: KEY, fetch: fn, maxRetries: 0 })
      .decide({ state: "x", questions: { a: q.yesNo("?") } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubqValidationError);
    expect(isSubqError(err)).toBe(true);
    const e = err as SubqError;
    expect(e.status).toBe(422);
    expect(e.code).toBe("validation_error");
    expect(e.endpoint).toBe("decisions");
    expect(e.requestId).toBe("req_err");
    expect(e.message).toContain("req_err");
  });

  it("maps 401 to SubqAuthError and never leaks the key", async () => {
    const { fn } = mockFetch({ detail: `bad key ${KEY}` }, { status: 401 });
    const err = (await createDecisions({ apiKey: KEY, fetch: fn, maxRetries: 0 })
      .decide({ state: "x", questions: { a: q.yesNo("?") } })
      .catch((e: unknown) => e)) as SubqError;
    expect(err).toBeInstanceOf(SubqAuthError);
    expect(err.message).not.toContain(KEY);
  });

  it("retries a 429 through the transport, then succeeds", async () => {
    const replies = [
      new Response(JSON.stringify({ detail: { error_type: "rate_limit_error", message: "slow down" } }), { status: 429 }),
      new Response(JSON.stringify(SAMPLE_ANSWERS), { status: 200, headers: { "x-request-id": "req_ok" } }),
    ];
    const { fn, calls } = mockFetch((_b: unknown, n: number) => replies[n - 1]);
    const transport = createSubqFetch({
      apiKey: KEY,
      baseURL: "https://api.subq.ai/v1",
      baseFetch: fn,
      strict: false,
      warn: makeWarner(() => {}),
      maxRetries: 2,
      concurrency: { snap: 80, shared: 4, savant: false },
      streamIdleTimeoutMs: 1000,
      fetchRemoteImages: false,
      autoUploadFiles: false,
      uploadInlineDocuments: false,
      sleep: async () => {},
    });
    // The key comes from the injected transport.
    const snap = createDecisions({ transport });
    expect(snap.transport).toBe(transport);
    const res = await snap.decide({ state: "x", questions: { a: q.yesNo("?") } });
    expect(calls).toHaveLength(2);
    expect(res.requestId).toBe("req_ok");
    expect(calls[1]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("does not retry with maxRetries: 0 and throws SubqRateLimitError", async () => {
    const { fn, calls } = mockFetch({ detail: { error_type: "rate_limit_error", message: "slow down" } }, { status: 429 });
    const err = await createDecisions({ apiKey: KEY, fetch: fn, maxRetries: 0 })
      .decide({ state: "x", questions: { a: q.yesNo("?") } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubqRateLimitError);
    expect(calls).toHaveLength(1);
  });

  it("times out with SubqTimeoutError", async () => {
    const hang = vi.fn(
      (_i: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal!.reason))),
    ) as unknown as typeof fetch;
    const err = await createDecisions({ apiKey: KEY, fetch: hang, timeoutMs: 20 })
      .decide({ state: "x", questions: { a: q.yesNo("?") } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubqTimeoutError);
    expect((err as SubqError).endpoint).toBe("decisions");
  });

  it("honours the caller's abort signal", async () => {
    const hang = vi.fn(
      (_i: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal!.reason))),
    ) as unknown as typeof fetch;
    const ac = new AbortController();
    const p = createDecisions({ apiKey: KEY, fetch: hang }).decide({ state: "x", questions: { a: q.yesNo("?") } }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 5);
    const err = (await p.catch((e: unknown) => e)) as SubqError;
    expect(isSubqError(err)).toBe(true);
    expect(err).not.toBeInstanceOf(SubqTimeoutError);
    expect(err.code).toBe("aborted");
  });

  it("rejects a 2xx body without answers", async () => {
    const { fn } = mockFetch({ nope: true });
    const err = (await createDecisions({ apiKey: KEY, fetch: fn })
      .decide({ state: "x", questions: { a: q.yesNo("?") } })
      .catch((e: unknown) => e)) as SubqError;
    expect(err.code).toBe("invalid_response");
  });
});

describe("browser check", () => {
  it("throws in a browser-like global without dangerouslyAllowBrowser", () => {
    const g = globalThis as Record<string, unknown>;
    const saved = { process: g.process, window: g.window, document: g.document };
    let thrown: unknown;
    let allowed: unknown;
    try {
      // Synchronous swap: nothing else runs while the globals look like a browser.
      g.process = undefined;
      g.window = {};
      g.document = {};
      try {
        createDecisions({ apiKey: KEY, fetch: mockFetch({}).fn });
      } catch (e) {
        thrown = e;
      }
      allowed = createDecisions({ apiKey: KEY, fetch: mockFetch({}).fn, dangerouslyAllowBrowser: true });
    } finally {
      g.process = saved.process;
      if (saved.window === undefined) delete g.window;
      else g.window = saved.window;
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
    }
    expect(isSubqError(thrown)).toBe(true);
    expect((thrown as SubqError).code).toBe("browser_not_allowed");
    expect(allowed).toBeDefined();
  });
});

describe("type inference", () => {
  it("types answers from the questions", async () => {
    const { fn } = mockFetch(SAMPLE_ANSWERS);
    const snap = createDecisions({ apiKey: KEY, fetch: fn });
    const res = await snap.decide({ state: "x", questions: QUESTIONS });

    expectTypeOf(res).toEqualTypeOf<DecisionResult<typeof QUESTIONS>>();
    expectTypeOf(res.answers.spam).toEqualTypeOf<NoulAnswer>();
    expectTypeOf(res.answers.spam.noul).toBeNumber();
    expectTypeOf(res.answers.topic).toEqualTypeOf<ChoiceAnswer<"billing" | "tech" | "not_found">>();
    expectTypeOf(res.answers.topic.choice).toEqualTypeOf<"billing" | "tech" | "not_found">();
    expectTypeOf(res.answers.topic.probabilities).toEqualTypeOf<Readonly<Record<"billing" | "tech" | "not_found", number>>>();
    expectTypeOf(res.answers.urgency).toEqualTypeOf<ScoreAnswer<"low" | "medium" | "high">>();
    expectTypeOf(res.answers.urgency.label).toEqualTypeOf<"low" | "medium" | "high">();
    expectTypeOf(res.answers.urgency.score).toBeNumber();
    // @ts-expect-error: no such question
    void res.answers.nope;

    // Plain object literals infer too (const type parameter).
    const res2 = await snap.decide({
      state: "x",
      questions: {
        lang: { type: "choice", instructions: "Language?", criteria: { en: null, ar: "Arabic" } },
        ok: { type: "noul", instructions: "OK?" },
      },
    });
    type A2 = (typeof res2)["answers"];
    expectTypeOf<A2["lang"]["choice"]>().toEqualTypeOf<"en" | "ar">();
    expectTypeOf<A2["ok"]>().toEqualTypeOf<NoulAnswer>();

    // Builders keep literal option names.
    expectTypeOf(q.choice("?", ["a", "b"]).criteria).toEqualTypeOf<{ readonly a: string | null; readonly b: string | null }>();
  });
});
