// createSubq, chat.completions and responses through a mocked fetch. Never touches the network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSubq,
  isSubqError,
  SubqAuthError,
  SubqConnectionError,
  SubqGuardError,
  SubqNotFoundError,
  SubqServerError,
  SubqStreamIncompleteError,
  SubqTimeoutError,
  SubqTruncatedError,
  SubqUnsupportedError,
} from "../../src/index";
import { toSubqError } from "../../src/errors";

const KEY = "sk-test-not-a-real-key-000000";
const BASE = "https://api.subq.test/v1";

// ---------------------------------------------------------------------------
// Mock fetch helpers

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

type Handler = (call: Call) => Response | Promise<Response>;

function mockFetch(handlers: Handler[] | Handler) {
  const calls: Call[] = [];
  const queue = Array.isArray(handlers) ? [...handlers] : undefined;
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // openai probes FormData support with fetch("data:,") before multipart uploads.
    if (url.startsWith("data:")) return new Response("");
    const raw = init?.body;
    const body = typeof raw === "string" ? JSON.parse(raw) : raw;
    const call: Call = { url, method: (init?.method ?? "GET").toUpperCase(), headers: new Headers(init?.headers), body };
    calls.push(call);
    const h = queue ? queue.shift() : (handlers as Handler);
    if (!h) throw new Error(`unexpected request ${call.method} ${url}`);
    return h(call);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-request-id": "req_123", ...headers },
  });
}

/** An SSE response; `frames` are written as-is, split into small chunks to exercise the parser. */
function sse(frames: string[]): Response {
  const text = frames.join("");
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < text.length; i += 7) controller.enqueue(enc.encode(text.slice(i, i + 7)));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": "req_stream" } });
}

const chatFrame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
const respFrame = (obj: { type: string } & Record<string, unknown>) => `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`;

function completion(over: { content?: string | null; finish?: string; reasoning?: string | null } = {}) {
  return {
    id: "chatcmpl_1",
    object: "chat.completion",
    created: 1,
    model: "subq-savant-1.4",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: over.content === undefined ? "Hi there" : over.content, reasoning: over.reasoning ?? "thinking" },
        finish_reason: over.finish ?? "stop",
      },
    ],
    usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 0 } },
  };
}

function response(over: Record<string, unknown> = {}) {
  return {
    id: "resp_1",
    object: "response",
    created_at: 1,
    status: "completed",
    model: "subq-savant-1.4",
    output: [
      { id: "rs_1", type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "Let me think." }] },
      { id: "msg_1", type: "message", role: "assistant", status: "completed", phase: "final_answer", content: [{ type: "output_text", text: "Answer.", annotations: [] }] },
    ],
    usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 10 } },
    error: null,
    incomplete_details: null,
    ...over,
  };
}

function client(fetchFn: typeof fetch, extra: Parameters<typeof createSubq>[0] = {}) {
  return createSubq({ apiKey: KEY, baseURL: BASE, fetch: fetchFn, onWarning: () => {}, maxRetries: 0, ...extra });
}

beforeEach(() => {
  vi.stubEnv("SUBQ_API_KEY", "");
  vi.stubEnv("SUBQUADRATIC_API_KEY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------

describe("createSubq", () => {
  it("throws SubqAuthError locally when no key is found, and never falls back to OPENAI_API_KEY", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai-should-never-be-used");
    expect(() => createSubq({ fetch: vi.fn() as unknown as typeof fetch })).toThrow(SubqAuthError);
  });

  it("reads SUBQ_API_KEY from the environment", async () => {
    vi.stubEnv("SUBQ_API_KEY", KEY);
    const { fetch, calls } = mockFetch([() => json(completion())]);
    const subq = createSubq({ baseURL: BASE, fetch, onWarning: () => {} });
    await subq.chat.completions.create({ messages: [{ role: "user", content: "hi" }] });
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("exposes config, the openai client and the decisions shortcuts", () => {
    const subq = client(mockFetch([]).fetch);
    expect(subq.config.savantModel).toBe("subq-savant-1.4");
    expect(subq.config.snapModel).toBe("subq-snap-1.3");
    expect(subq.openai.baseURL).toBe(BASE);
    expect(subq.openai.maxRetries).toBe(0);
    for (const fn of [subq.decide, subq.yesNo, subq.choose, subq.score, subq.ask]) expect(typeof fn).toBe("function");
  });

  it("runs Snap decisions through the same transport, key and base URL", async () => {
    const { fetch, calls } = mockFetch([
      () => json({ answers: { answer: { type: "noul", noul: 0.8 } }, usage: { input_tokens: 10, output_tokens: 0 } }),
    ]);
    const subq = client(fetch);
    const res = await subq.yesNo("Buy now!!!", "Is this spam?");
    expect(res.yes).toBe(true);
    expect(calls[0]!.url).toBe(`${BASE}/systemone`);
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect((calls[0]!.body as { model: string }).model).toBe("subq-snap-1.3");
  });

  it("warns once when OPENAI_CUSTOM_HEADERS is set", () => {
    vi.stubEnv("OPENAI_CUSTOM_HEADERS", "X-Leak: 1");
    const onWarning = vi.fn();
    createSubq({ apiKey: KEY, fetch: mockFetch([]).fetch, onWarning });
    expect(onWarning).toHaveBeenCalledWith(expect.objectContaining({ code: "openai_custom_headers" }));
  });
});

describe("chat.completions.create", () => {
  it("fills the default model, sends no OpenAI org/project or private headers, and attaches requestId + cost", async () => {
    vi.stubEnv("OPENAI_ORG_ID", "org-should-not-leak");
    vi.stubEnv("OPENAI_PROJECT_ID", "proj-should-not-leak");
    const { fetch, calls } = mockFetch([() => json(completion())]);
    const subq = client(fetch);
    const res = await subq.chat.completions.create({ messages: [{ role: "user", content: "hi" }] }, { maxRetries: 2, strict: false });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(`${BASE}/chat/completions`);
    expect((call.body as { model: string }).model).toBe("subq-savant-1.4");
    expect(call.headers.get("openai-organization")).toBeNull();
    expect(call.headers.get("openai-project")).toBeNull();
    call.headers.forEach((_v, k) => expect(k.startsWith("x-subq-")).toBe(false));

    expect(res.choices[0]!.message.content).toBe("Hi there");
    expect(res.choices[0]!.message.reasoning).toBe("thinking");
    expect(res.requestId).toBe("req_123");
    expect(res.truncated).toBe(false);
    expect(res.cost?.usd).toBeCloseTo((1000 * 0.1 + 200 * 0.5) / 1e6, 10);
    // Meta fields are non-enumerable, so the JSON stays SubQ's.
    expect(Object.keys(res)).not.toContain("cost");
    expect(JSON.parse(JSON.stringify(res)).requestId).toBeUndefined();
  });

  it("maps API errors to SubqError classes with code and request id, without openai retries", async () => {
    const { fetch, calls } = mockFetch([
      () => json({ error: { message: "temperature must be 1", type: "invalid_request_error", code: "unsupported_value", param: "temperature" } }, 400),
    ]);
    const subq = client(fetch);
    const err = await subq.chat.completions.create({ messages: [{ role: "user", content: "hi" }] }).catch((e) => e);
    expect(err).toBeInstanceOf(SubqUnsupportedError);
    expect(isSubqError(err)).toBe(true);
    expect(err.code).toBe("unsupported_value");
    expect(err.status).toBe(400);
    expect(err.endpoint).toBe("chat");
    expect(err.requestId).toBe("req_123");
    expect(err.message).toContain("req_123");
    expect(calls).toHaveLength(1);
  });

  it("maps 5xx to SubqServerError and never puts the key in the message", async () => {
    const { fetch } = mockFetch([() => json({ error: { message: `bad key ${KEY}`, code: "upstream_error" } }, 502)]);
    const err = await client(fetch)
      .chat.completions.create({ messages: [{ role: "user", content: "hi" }] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SubqServerError);
    expect(err.message).not.toContain(KEY);
  });

  it("unwraps a local error thrown inside fetch (strict guard) on SubQ methods, and wraps it as cause on subq.openai", async () => {
    const { fetch, calls } = mockFetch([]);
    const subq = client(fetch, { strict: true });
    const err = await subq.chat.completions.create({ messages: [{ role: "user", content: "hi" }], temperature: 0.2 }).catch((e) => e);
    expect(err).toBeInstanceOf(SubqGuardError);
    expect(err.code).toBe("temperature_not_1");

    const raw = await subq.openai.chat.completions
      .create({ model: "subq-savant-1.4", messages: [{ role: "user", content: "hi" }], temperature: 0.2 })
      .catch((e) => e);
    expect(isSubqError(raw)).toBe(false);
    expect(raw.cause).toBeInstanceOf(SubqGuardError);
    expect(calls).toHaveLength(0);
  });

  it("throws SubqTruncatedError when finish_reason is length with no content", async () => {
    const { fetch } = mockFetch([() => json(completion({ content: null, finish: "length" }))]);
    const err = await client(fetch)
      .chat.completions.create({ messages: [{ role: "user", content: "hi" }], max_tokens: 16000 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SubqTruncatedError);
    expect(err.partial).toBe("");
    expect(err.usage).toMatchObject({ completion_tokens: 200 });
    expect(err.hint).toMatch(/16,000/);
  });

  it("marks a cut-off answer truncated, or throws with throwOnLength", async () => {
    const make = () => mockFetch([() => json(completion({ content: "Half an ans", finish: "length" }))]).fetch;
    const res = await client(make()).chat.completions.create({ messages: [{ role: "user", content: "hi" }] });
    expect(res.truncated).toBe(true);

    const err = await client(make(), { throwOnLength: true })
      .chat.completions.create({ messages: [{ role: "user", content: "hi" }] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SubqTruncatedError);
    expect(err.partial).toBe("Half an ans");
  });

  it("sends encrypted traces back as reasoning_content only with replayReasoningTrace", async () => {
    const trace = "rt1.2.QUJDREVGR0hJSktMTU5PUA==";
    const messages = [
      { role: "user" as const, content: "hi" },
      { role: "assistant" as const, content: "hello", reasoning: trace },
      { role: "user" as const, content: "again" },
    ];
    const on = mockFetch([() => json(completion())]);
    await client(on.fetch, { replayReasoningTrace: true }).chat.completions.create({ messages });
    const sent = (on.calls[0]!.body as { messages: Array<Record<string, unknown>> }).messages[1]!;
    expect(sent.reasoning_content).toBe(trace);
    expect(sent.reasoning).toBeUndefined();

    const off = mockFetch([() => json(completion())]);
    await client(off.fetch).chat.completions.create({ messages });
    expect((off.calls[0]!.body as { messages: Array<Record<string, unknown>> }).messages[1]!.reasoning_content).toBeUndefined();
  });

  describe("stream: true", () => {
    const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: unknown) => ({
      id: "c1",
      object: "chat.completion.chunk",
      created: 1,
      model: "subq-savant-1.4",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    });

    it("returns an openai Stream with requestId that yields every chunk", async () => {
      const { fetch } = mockFetch([
        () =>
          sse([
            ": keepalive\n\n",
            chatFrame(chunk({ role: "assistant", reasoning: "hmm" })),
            chatFrame(chunk({ content: "Hel" })),
            chatFrame(chunk({ content: "lo" }, "stop")),
            "data: [DONE]\n\n",
          ]),
      ]);
      const stream = await client(fetch).chat.completions.create({ messages: [{ role: "user", content: "hi" }], stream: true });
      expect(stream.requestId).toBe("req_stream");
      let text = "";
      let reasoning = "";
      for await (const c of stream) {
        text += c.choices[0]?.delta.content ?? "";
        reasoning += c.choices[0]?.delta.reasoning ?? "";
      }
      expect(text).toBe("Hello");
      expect(reasoning).toBe("hmm");
    });

    it("throws SubqStreamIncompleteError when the stream closes before [DONE]", async () => {
      const { fetch } = mockFetch([() => sse([chatFrame(chunk({ content: "Hel" }))])]);
      const stream = await client(fetch).chat.completions.create({ messages: [{ role: "user", content: "hi" }], stream: true });
      const err = await (async () => {
        for await (const _ of stream) {
          // drain
        }
      })().catch((e) => e);
      expect(err).toBeInstanceOf(SubqStreamIncompleteError);
    });

    it("runs the truncation check after the terminal event", async () => {
      const { fetch } = mockFetch([
        () => sse([chatFrame(chunk({ reasoning: "long thought" })), chatFrame(chunk({}, "length")), "data: [DONE]\n\n"]),
      ]);
      const stream = await client(fetch).chat.completions.create({ messages: [{ role: "user", content: "hi" }], stream: true });
      const seen: unknown[] = [];
      const err = await (async () => {
        for await (const c of stream) seen.push(c);
      })().catch((e) => e);
      expect(seen).toHaveLength(2);
      expect(err).toBeInstanceOf(SubqTruncatedError);
    });

    it("maps an HTTP error on a streaming call", async () => {
      const { fetch } = mockFetch([() => json({ error: { message: "nope", code: "not_found" } }, 404)]);
      const err = await client(fetch)
        .chat.completions.create({ messages: [{ role: "user", content: "hi" }], stream: true })
        .catch((e) => e);
      expect(err).toBeInstanceOf(SubqNotFoundError);
    });
  });
});

describe("responses.create", () => {
  it("returns the response with requestId and cost", async () => {
    const { fetch, calls } = mockFetch([() => json(response())]);
    const res = await client(fetch).responses.create({ input: "hi" });
    expect(calls[0]!.url).toBe(`${BASE}/responses`);
    expect((calls[0]!.body as { model: string }).model).toBe("subq-savant-1.4");
    expect(res.requestId).toBe("req_123");
    expect(res.cost?.usd).toBeCloseTo((100 * 0.1 + 50 * 0.5) / 1e6, 10);
  });

  it("throws SubqTruncatedError when output_tokens reaches max_output_tokens even with status completed", async () => {
    const { fetch } = mockFetch([() => json(response({ usage: { input_tokens: 10, output_tokens: 20000, total_tokens: 20010 } }))]);
    const err = await client(fetch)
      .responses.create({ input: "hi", max_output_tokens: 20000 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SubqTruncatedError);
    expect(err.partial).toBe("Answer.");
  });

  it("compares against the raised floor of 16, not a smaller requested max_output_tokens", async () => {
    const { fetch, calls } = mockFetch([() => json(response({ usage: { input_tokens: 10, output_tokens: 12, total_tokens: 22 } }))]);
    const res = await client(fetch).responses.create({ input: "hi", max_output_tokens: 10 });
    expect((calls[0]!.body as { max_output_tokens: number }).max_output_tokens).toBe(16);
    expect(res.truncated).toBe(false);
  });

  it("still throws when output reaches the raised floor of 16", async () => {
    const { fetch } = mockFetch([() => json(response({ usage: { input_tokens: 10, output_tokens: 16, total_tokens: 26 } }))]);
    const err = await client(fetch)
      .responses.create({ input: "hi", max_output_tokens: 10 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SubqTruncatedError);
  });

  it("counts an image sent as a flat input_file as an image in the cost range", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const { fetch } = mockFetch([
      () => json({ id: "file_1", object: "file", bytes: 70, created_at: 1, filename: "x.png", purpose: "user_data", status: "processed" }),
      () => json(response()),
    ]);
    const res = await client(fetch).responses.create({ input: [{ type: "input_file", filename: "x.png", file_data: png }] as never });
    expect(res.cost?.range).toBeDefined();
  });

  it("reports the uploaded file IDs of every call, not only the first", async () => {
    const pdf = btoa("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
    const fileReply = (id: string) => () => json({ id, object: "file", bytes: 30, created_at: 1, filename: "a.pdf", purpose: "user_data", status: "processed" });
    const { fetch } = mockFetch([fileReply("file_a"), () => json(response()), fileReply("file_b"), () => json(response())]);
    const warnings: Array<{ code: string; to?: unknown }> = [];
    const c = client(fetch, { onWarning: (w) => warnings.push(w) });
    for (let i = 0; i < 2; i++) {
      await c.responses.create({ input: [{ type: "input_file", filename: "a.pdf", file_data: pdf }] as never });
    }
    expect(warnings.filter((w) => w.code === "inline_file").map((w) => w.to)).toEqual([["file_a"], ["file_b"]]);
    // Ordinary warnings are still once per code.
    expect(warnings.filter((w) => w.code === "low_max_tokens")).toHaveLength(0);
  });

  it("streams events and checks truncation after response.completed", async () => {
    const done = response({ usage: { input_tokens: 10, output_tokens: 20000, total_tokens: 20010 } });
    const { fetch } = mockFetch([
      () =>
        sse([
          respFrame({ type: "response.created", sequence_number: 0, response: { ...done, status: "in_progress", output: [] } }),
          respFrame({ type: "response.output_text.delta", sequence_number: 1, item_id: "msg_1", output_index: 1, content_index: 0, delta: "Answer." }),
          respFrame({ type: "response.completed", sequence_number: 2, response: done }),
        ]),
    ]);
    const stream = await client(fetch).responses.create({ input: "hi", stream: true, max_output_tokens: 20000 });
    const types: string[] = [];
    const err = await (async () => {
      for await (const e of stream) types.push(e.type);
    })().catch((e) => e);
    expect(types).toEqual(["response.created", "response.output_text.delta", "response.completed"]);
    expect(err).toBeInstanceOf(SubqTruncatedError);
  });

  it("turns response.failed into SubqStreamIncompleteError", async () => {
    const { fetch } = mockFetch([
      () =>
        sse([
          respFrame({ type: "response.created", sequence_number: 0, response: response({ status: "in_progress", output: [] }) }),
          respFrame({
            type: "response.failed",
            sequence_number: 1,
            response: response({ status: "failed", error: { code: "model_backend_error", message: "backend failed" } }),
          }),
        ]),
    ]);
    const stream = await client(fetch).responses.create({ input: "hi", stream: true });
    const err = await (async () => {
      for await (const _ of stream) {
        // drain
      }
    })().catch((e) => e);
    expect(err).toBeInstanceOf(SubqStreamIncompleteError);
  });
});

describe("toSubqError (openai errors keep their type and code)", () => {
  it("APIUserAbortError becomes code aborted", async () => {
    const { APIUserAbortError } = await import("openai");
    const e = toSubqError(new APIUserAbortError(), { endpoint: "chat" });
    expect(e.code).toBe("aborted");
  });

  it("APIConnectionError without a SubqError cause becomes SubqConnectionError", async () => {
    const { APIConnectionError, APIConnectionTimeoutError } = await import("openai");
    expect(toSubqError(new APIConnectionError({ message: "socket hang up" }))).toBeInstanceOf(SubqConnectionError);
    expect(toSubqError(new APIConnectionTimeoutError())).toBeInstanceOf(SubqTimeoutError);
  });

  it("an error sent inside a stream (no status) keeps SubQ's code", async () => {
    const { APIError } = await import("openai");
    const e = toSubqError(new APIError(undefined, { code: "model_overloaded", type: "server_error", message: "busy" }, undefined, undefined), { endpoint: "chat" });
    expect(e.code).toBe("model_overloaded");
    expect(e.type).toBe("server_error");
    expect(e).toBeInstanceOf(SubqStreamIncompleteError);
    expect(e.message).toContain("busy");
  });

  it("a non-JSON error body keeps its text", async () => {
    const { fetch } = mockFetch([() => new Response("upstream proxy exploded", { status: 502, headers: { "content-type": "text/plain" } })]);
    const err = await client(fetch)
      .chat.completions.create({ messages: [{ role: "user", content: "hi" }] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SubqServerError);
    expect(err.message).toContain("upstream proxy exploded");
  });

  it("a chat stream chunk carrying error surfaces the code", async () => {
    const { fetch } = mockFetch([() => sse([chatFrame({ error: { code: "model_backend_error", message: "backend failed" } }), "data: [DONE]\n\n"])]);
    const stream = await client(fetch).chat.completions.create({ messages: [{ role: "user", content: "hi" }], stream: true });
    const err = await (async () => {
      for await (const _ of stream) {
        // drain
      }
    })().catch((e) => e);
    expect(isSubqError(err)).toBe(true);
    expect(err.code).toBe("model_backend_error");
  });
});

describe("base URL must be https", () => {
  it("refuses a plain-http base URL from the option or SUBQ_BASE_URL, but allows localhost", () => {
    const f = mockFetch([]).fetch;
    expect(() => createSubq({ apiKey: KEY, baseURL: "http://api.subq.ai/v1", fetch: f })).toThrow(/https/);
    vi.stubEnv("SUBQ_BASE_URL", "http://10.0.0.5/v1");
    expect(() => createSubq({ apiKey: KEY, fetch: f })).toThrow(/SUBQ_BASE_URL must use https/);
    vi.stubEnv("SUBQ_BASE_URL", "");
    expect(() => createSubq({ apiKey: KEY, baseURL: "http://localhost:8787/v1", fetch: f })).not.toThrow();
    expect(() => createSubq({ apiKey: KEY, baseURL: "http://127.0.0.1:8787/v1", fetch: f })).not.toThrow();
    expect(createSubq({ apiKey: KEY, baseURL: "https://proxy.example.test/v1/", fetch: f }).config.baseURL).toBe("https://proxy.example.test/v1");
  });
});
