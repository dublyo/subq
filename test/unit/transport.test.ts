import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GuardContext, GuardResult, TransportOptions } from "../../src/types";

// The guards are their own module with their own tests; here they are a
// controllable stub so the transport can be tested on its own.
const guards = vi.hoisted(() => ({ applyGuards: vi.fn() }));
vi.mock("../../src/guards", () => guards);

import { createSubqFetch, resolvePath } from "../../src/transport/fetch";
import { backoffMs, isPreSendConnectionError, isRetryableStatus } from "../../src/transport/retry";
import { uploadFileRaw, waitUntilProcessedRaw } from "../../src/transport/upload";
import {
  SubqConnectionError,
  SubqFileError,
  SubqGuardError,
  SubqNotFoundError,
  SubqPayloadTooLargeError,
  SubqStreamIncompleteError,
  SubqValidationError,
} from "../../src/errors";

const KEY = "sk-test-0123456789abcdefghijklmnop"; // fake, never a real key
const BASE = "https://api.subq.ai/v1";
const CHAT = `${BASE}/chat/completions`;
const RESPONSES = `${BASE}/responses`;
const enc = new TextEncoder();

type FetchMock = ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;

function makeOpts(baseFetch: FetchMock, over: Partial<TransportOptions> = {}): TransportOptions & { sleeps: number[] } {
  const sleeps: number[] = [];
  return {
    apiKey: KEY,
    baseURL: BASE,
    baseFetch: baseFetch as unknown as typeof fetch,
    strict: false,
    warn: vi.fn(),
    maxRetries: 4,
    concurrency: {},
    streamIdleTimeoutMs: 1000,
    fetchRemoteImages: false,
    autoUploadFiles: true,
    uploadInlineDocuments: false,
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      if (signal?.aborted) throw signal.reason;
    },
    random: () => 0,
    sleeps,
    ...over,
  };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const chatBody = (extra: Record<string, unknown> = {}) => JSON.stringify({ model: "subq-savant-1.4", messages: [{ role: "user", content: "hi" }], ...extra });

const post = (body: string, headers: Record<string, string> = {}, signal?: AbortSignal): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, ...headers },
  body,
  ...(signal ? { signal } : {}),
});

function sentInit(f: FetchMock, call = 0): RequestInit {
  return (f.mock.calls[call]?.[1] ?? {}) as RequestInit;
}

/** A controllable SSE body. */
function sseSource() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const cancelled = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
    cancel: cancelled,
  });
  return {
    stream,
    cancelled,
    push: (s: string) => ctrl.enqueue(enc.encode(s)),
    close: () => ctrl.close(),
    error: (e: unknown) => ctrl.error(e),
    response: () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  guards.applyGuards.mockReset();
  guards.applyGuards.mockImplementation(async (_path: string, body: Record<string, unknown>): Promise<GuardResult> => ({
    body,
    meta: {
      model: body.model as string | undefined,
      pool: typeof body.model === "string" ? "savant" : null,
      estimatedInputTokens: 10,
      stream: body.stream === true,
      imagesSent: false,
      uploadedFileIds: [],
    },
  }));
});

describe("resolvePath", () => {
  it("returns the path relative to the base URL, without the query", () => {
    expect(resolvePath(`${BASE}/chat/completions`, BASE)).toBe("/chat/completions");
    expect(resolvePath(`${BASE}/files/file_1?x=1`, BASE)).toBe("/files/file_1");
    expect(resolvePath("https://proxy.example/other/responses", BASE)).toBe("/other/responses");
  });
});

describe("headers", () => {
  it("removes x-subq-* and openai-organization/project headers, keeps the rest", async () => {
    const f: FetchMock = vi.fn(async () => json(200, { ok: true }));
    const subqFetch = createSubqFetch(makeOpts(f));
    await subqFetch(
      CHAT,
      post(chatBody(), {
        "x-subq-max-retries": "0",
        "x-subq-strict": "1",
        "x-subq-anything": "x",
        "OpenAI-Organization": "org_123",
        "OpenAI-Project": "proj_123",
        "x-stainless-lang": "js",
      }),
    );
    const h = new Headers(sentInit(f).headers);
    expect(h.get("openai-organization")).toBeNull();
    expect(h.get("openai-project")).toBeNull();
    expect([...h.keys()].filter((k) => k.startsWith("x-subq-"))).toEqual([]);
    expect(h.get("x-stainless-lang")).toBe("js");
    expect(h.get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("passes the per-call strict flag to the guards", async () => {
    const f: FetchMock = vi.fn(async () => json(200, {}));
    const subqFetch = createSubqFetch(makeOpts(f, { strict: false }));
    await subqFetch(CHAT, post(chatBody(), { "x-subq-strict": "true" }));
    expect((guards.applyGuards.mock.calls[0]?.[2] as GuardContext).strict).toBe(true);
    await subqFetch(CHAT, post(chatBody()));
    expect((guards.applyGuards.mock.calls[1]?.[2] as GuardContext).strict).toBe(false);
  });

  it("honours x-subq-max-retries per call", async () => {
    const f: FetchMock = vi.fn(async () => json(503, { error: { code: "authorization_failed" } }));
    const subqFetch = createSubqFetch(makeOpts(f, { maxRetries: 4 }));
    const res = await subqFetch(CHAT, post(chatBody(), { "x-subq-max-retries": "1" }));
    expect(res.status).toBe(503);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("accepts a Request object as input", async () => {
    const f: FetchMock = vi.fn(async () => json(200, { data: [] }));
    const subqFetch = createSubqFetch(makeOpts(f));
    const res = await subqFetch(new Request(`${BASE}/models`, { headers: { "x-subq-pool": "none", "openai-project": "p" } }));
    expect(res.status).toBe(200);
    const h = new Headers(sentInit(f).headers);
    expect(h.get("openai-project")).toBeNull();
    expect(h.get("x-subq-pool")).toBeNull();
  });
});

describe("guards", () => {
  it("runs the guards on JSON bodies and sends the rewritten body", async () => {
    guards.applyGuards.mockImplementation(async (_p: string, body: Record<string, unknown>) => {
      const { temperature: _t, ...rest } = body;
      return { body: rest, meta: { pool: "savant", estimatedInputTokens: 5, stream: false, imagesSent: false, uploadedFileIds: [] } };
    });
    const f: FetchMock = vi.fn(async () => json(200, {}));
    const subqFetch = createSubqFetch(makeOpts(f));
    await subqFetch(CHAT, post(chatBody({ temperature: 0.2 }), { "content-length": "999" }));
    expect(guards.applyGuards).toHaveBeenCalledWith("/chat/completions", expect.objectContaining({ temperature: 0.2 }), expect.anything());
    const sent = sentInit(f);
    expect(JSON.parse(sent.body as string)).not.toHaveProperty("temperature");
    expect(new Headers(sent.headers).get("content-length")).toBeNull();
  });

  it("skips the guards with x-subq-skip-guards", async () => {
    const f: FetchMock = vi.fn(async () => json(200, {}));
    const subqFetch = createSubqFetch(makeOpts(f));
    const body = JSON.stringify({ model: "subq-snap-1.3", state: "x", questions: [] });
    await subqFetch(`${BASE}/systemone`, post(body, { "x-subq-skip-guards": "1" }));
    expect(guards.applyGuards).not.toHaveBeenCalled();
    expect(sentInit(f).body).toBe(body);
  });

  it("leaves non-JSON bodies (FormData) alone", async () => {
    const f: FetchMock = vi.fn(async () => json(200, { id: "file_1" }));
    const subqFetch = createSubqFetch(makeOpts(f));
    const form = new FormData();
    form.append("purpose", "assistants");
    await subqFetch(`${BASE}/files`, { method: "POST", body: form });
    expect(guards.applyGuards).not.toHaveBeenCalled();
    expect(sentInit(f).body).toBe(form);
  });

  it("a guard error is thrown before anything is sent", async () => {
    guards.applyGuards.mockRejectedValue(new SubqGuardError("temperature must be 1", { code: "temperature_not_1" }));
    const f: FetchMock = vi.fn(async () => json(200, {}));
    const subqFetch = createSubqFetch(makeOpts(f));
    await expect(subqFetch(CHAT, post(chatBody()))).rejects.toBeInstanceOf(SubqGuardError);
    expect(f).not.toHaveBeenCalled();
    expect(subqFetch.limiter.stats("savant").active).toBe(0);
  });

  it("gives the guards an upload function that does a raw multipart upload", async () => {
    let ctx: GuardContext | undefined;
    guards.applyGuards.mockImplementation(async (_p: string, body: Record<string, unknown>, c: GuardContext) => {
      ctx = c;
      return { body, meta: { pool: null, estimatedInputTokens: 0, stream: false, imagesSent: false, uploadedFileIds: [] } };
    });
    const f: FetchMock = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith("/files")) return json(200, { id: "file_up", status: "processed" });
      return json(200, {});
    });
    const subqFetch = createSubqFetch(makeOpts(f));
    await subqFetch(RESPONSES, post(JSON.stringify({ model: "subq-savant-1.4", input: "x" })));
    const id = await ctx!.upload({ bytes: enc.encode("hello"), filename: "a.txt" });
    expect(id).toBe("file_up");
  });
});

describe("key redaction", () => {
  it("strips the API key from connection error messages and causes", async () => {
    const f: FetchMock = vi.fn(async () => {
      throw new TypeError(`fetch failed for Bearer ${KEY}`, { cause: new Error(`inner ${KEY}`) });
    });
    const subqFetch = createSubqFetch(makeOpts(f));
    const err = await subqFetch(CHAT, post(chatBody())).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubqConnectionError);
    const all = JSON.stringify({ m: (err as Error).message, c: String((err as Error).cause), cc: String(((err as Error).cause as Error).cause) });
    expect(all).not.toContain(KEY);
    expect(all).toContain("[redacted]");
  });
});

describe("limiter integration", () => {
  it("releases the slot for a JSON body the caller never reads", async () => {
    const f: FetchMock = vi.fn(async () => json(200, { choices: [] }));
    const subqFetch = createSubqFetch(makeOpts(f, { concurrency: { savant: 1 } }));
    await subqFetch(CHAT, post(chatBody()));
    expect(subqFetch.limiter.stats("savant").active).toBe(0);
    // A second call does not wait on the first one's unread body.
    const res = await subqFetch(CHAT, post(chatBody()));
    expect(await res.json()).toEqual({ choices: [] });
  });

  it("returns a full copy of a non-SSE body with status and headers", async () => {
    const f: FetchMock = vi.fn(async () => json(404, { error: { code: "file_not_found" } }, { "x-request-id": "req_x" }));
    const subqFetch = createSubqFetch(makeOpts(f));
    const res = await subqFetch(`${BASE}/files/f`, { method: "GET" });
    expect(res.status).toBe(404);
    expect(res.headers.get("x-request-id")).toBe("req_x");
    expect(await res.json()).toEqual({ error: { code: "file_not_found" } });
  });

  it("handles 204 responses without a body", async () => {
    const f: FetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    const subqFetch = createSubqFetch(makeOpts(f));
    const res = await subqFetch(`${BASE}/files/f`, { method: "DELETE" });
    expect(res.status).toBe(204);
  });

  it("uses the pool from the guards; files and GET calls take no slot", async () => {
    let seen = -1;
    const subqFetchRef: { current?: ReturnType<typeof createSubqFetch> } = {};
    const f: FetchMock = vi.fn(async () => {
      seen = subqFetchRef.current!.limiter.stats("savant").active;
      return json(200, {});
    });
    subqFetchRef.current = createSubqFetch(makeOpts(f));
    await subqFetchRef.current(CHAT, post(chatBody()));
    expect(seen).toBe(1);
    await subqFetchRef.current(`${BASE}/models`, { method: "GET" });
    expect(seen).toBe(0);
  });

  it("x-subq-pool overrides the pool; without guards the pool comes from the model", async () => {
    const seen: number[] = [];
    const ref: { current?: ReturnType<typeof createSubqFetch> } = {};
    const f: FetchMock = vi.fn(async () => {
      seen.push(ref.current!.limiter.stats("snap").active, ref.current!.limiter.stats("shared").active);
      return json(200, {});
    });
    ref.current = createSubqFetch(makeOpts(f));
    const snapBody = JSON.stringify({ model: "subq-snap-1.3", state: "s", questions: [] });
    await ref.current(`${BASE}/systemone`, post(snapBody, { "x-subq-skip-guards": "1" }));
    expect(seen).toEqual([1, 0]);
    seen.length = 0;
    await ref.current(`${BASE}/systemone`, post(snapBody, { "x-subq-skip-guards": "1", "x-subq-pool": "shared" }));
    expect(seen).toEqual([0, 1]);
  });

  it("releases the slot when an SSE stream ends", async () => {
    const src = sseSource();
    const f: FetchMock = vi.fn(async () => src.response());
    const subqFetch = createSubqFetch(makeOpts(f));
    const res = await subqFetch(CHAT, post(chatBody({ stream: true })));
    expect(subqFetch.limiter.stats("savant").active).toBe(1);
    const text = res.text();
    src.push("data: {}\n\ndata: [DONE]\n\n");
    src.close();
    await text;
    expect(subqFetch.limiter.stats("savant").active).toBe(0);
  });

  it("releases the slot when an SSE stream is cancelled", async () => {
    const src = sseSource();
    const f: FetchMock = vi.fn(async () => src.response());
    const subqFetch = createSubqFetch(makeOpts(f));
    const res = await subqFetch(CHAT, post(chatBody({ stream: true })));
    await res.body!.cancel();
    expect(subqFetch.limiter.stats("savant").active).toBe(0);
    expect(src.cancelled).toHaveBeenCalled();
  });

  it("releases the slot when the request signal aborts mid-stream", async () => {
    const src = sseSource();
    const ac = new AbortController();
    const f: FetchMock = vi.fn(async () => src.response());
    const subqFetch = createSubqFetch(makeOpts(f));
    const res = await subqFetch(CHAT, post(chatBody({ stream: true }), {}, ac.signal));
    const reading = res.text().catch((e: unknown) => e);
    await tick();
    ac.abort();
    expect(((await reading) as Error).name).toBe("AbortError");
    expect(subqFetch.limiter.stats("savant").active).toBe(0);
  });

  it("an abort while waiting for a slot rejects and sends nothing", async () => {
    const f: FetchMock = vi.fn(async () => json(200, {}));
    const subqFetch = createSubqFetch(makeOpts(f, { concurrency: { savant: 1 } }));
    const hold = await subqFetch.limiter.acquire("savant", 0);
    const ac = new AbortController();
    const p = subqFetch(CHAT, post(chatBody(), {}, ac.signal));
    await tick();
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(f).not.toHaveBeenCalled();
    hold();
    expect(subqFetch.limiter.stats("savant").active).toBe(0);
  });

  it("an SSE stream that closes early errors with SubqStreamIncompleteError", async () => {
    const src = sseSource();
    const f: FetchMock = vi.fn(async () => src.response());
    const subqFetch = createSubqFetch(makeOpts(f));
    const res = await subqFetch(RESPONSES, post(JSON.stringify({ model: "subq-savant-1.4", input: "x", stream: true })));
    src.push('event: response.created\ndata: {"type":"response.created"}\n\n');
    src.close();
    await expect(res.text()).rejects.toBeInstanceOf(SubqStreamIncompleteError);
    expect(subqFetch.limiter.stats("savant").active).toBe(0);
  });
});

describe("retries", () => {
  it.each([429, 502, 503, 529])("retries %i with 1 s, 2 s, 4 s backoff and then succeeds", async (status) => {
    let n = 0;
    const f: FetchMock = vi.fn(async () => (++n <= 3 ? json(status, { error: { code: "x" } }) : json(200, { ok: true })));
    const opts = makeOpts(f);
    const subqFetch = createSubqFetch(opts);
    const res = await subqFetch(CHAT, post(chatBody()));
    expect(res.status).toBe(200);
    expect(f).toHaveBeenCalledTimes(4);
    expect(opts.sleeps).toEqual([1000, 2000, 4000]);
  });

  it("returns the last error response when retries run out", async () => {
    const f: FetchMock = vi.fn(async () => json(429, { error: { code: "rate_limit_exceeded" } }));
    const opts = makeOpts(f, { maxRetries: 2 });
    const res = await createSubqFetch(opts)(CHAT, post(chatBody()));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: { code: "rate_limit_exceeded" } });
    expect(f).toHaveBeenCalledTimes(3);
  });

  it("releases the slot during backoff and takes it again before the next attempt", async () => {
    const activeDuringSleep: number[] = [];
    let n = 0;
    const f: FetchMock = vi.fn(async () => (++n === 1 ? json(503, {}) : json(200, {})));
    const ref: { current?: ReturnType<typeof createSubqFetch> } = {};
    const opts = makeOpts(f, {
      sleep: async () => {
        activeDuringSleep.push(ref.current!.limiter.stats("savant").active);
      },
    });
    ref.current = createSubqFetch(opts);
    await ref.current(CHAT, post(chatBody()));
    expect(activeDuringSleep).toEqual([0]);
    expect(ref.current.limiter.stats("savant").active).toBe(0);
  });

  it.each([400, 401, 402, 403, 404, 409, 413, 422, 500])("does not retry %i", async (status) => {
    const f: FetchMock = vi.fn(async () => json(status, { error: { code: "x" } }));
    const res = await createSubqFetch(makeOpts(f))(CHAT, post(chatBody()));
    expect(res.status).toBe(status);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it.each([CHAT, RESPONSES])("does not retry a 504 on POST %s", async (url) => {
    const f: FetchMock = vi.fn(async () => json(504, { error: { code: "model_backend_timeout" } }));
    const res = await createSubqFetch(makeOpts(f))(url, post(chatBody()));
    expect(res.status).toBe(504);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("does not retry a 504 on POST /systemone (Snap input is billed)", async () => {
    const f: FetchMock = vi.fn(async () => json(504, { detail: { error_type: "model_backend_timeout" } }));
    const res = await createSubqFetch(makeOpts(f))(`${BASE}/systemone`, post(JSON.stringify({ model: "subq-snap-1.3", state: "x", questions: {} })));
    expect(res.status).toBe(504);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("retries a 504 on a GET elsewhere", async () => {
    let n = 0;
    const f: FetchMock = vi.fn(async () => (++n === 1 ? json(504, {}) : json(200, { data: [] })));
    const res = await createSubqFetch(makeOpts(f))(`${BASE}/models`, { method: "GET" });
    expect(res.status).toBe(200);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("retries connection errors from before the request was sent", async () => {
    let n = 0;
    const f: FetchMock = vi.fn(async () => {
      if (++n === 1) throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
      return json(200, {});
    });
    const res = await createSubqFetch(makeOpts(f))(CHAT, post(chatBody()));
    expect(res.status).toBe(200);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("does not retry a reset after the request was sent", async () => {
    const f: FetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    });
    await expect(createSubqFetch(makeOpts(f))(CHAT, post(chatBody()))).rejects.toBeInstanceOf(SubqConnectionError);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("does not retry a ReadableStream body", async () => {
    const f: FetchMock = vi.fn(async () => json(503, {}));
    const body = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode("x"));
        c.close();
      },
    });
    const res = await createSubqFetch(makeOpts(f))(`${BASE}/files`, { method: "POST", body, duplex: "half" } as RequestInit);
    expect(res.status).toBe(503);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("never retries after a stream's first byte", async () => {
    const src = sseSource();
    const f: FetchMock = vi.fn(async () => src.response());
    const subqFetch = createSubqFetch(makeOpts(f));
    const res = await subqFetch(CHAT, post(chatBody({ stream: true })));
    const reading = res.text().catch((e: unknown) => e);
    src.push('data: {"choices":[]}\n\n');
    await tick();
    src.error(new TypeError("terminated"));
    expect(await reading).toBeInstanceOf(SubqStreamIncompleteError);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("never retries when a non-SSE body breaks while being read", async () => {
    const f: FetchMock = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('{"partial":'));
          c.error(new TypeError("terminated"));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    });
    const subqFetch = createSubqFetch(makeOpts(f));
    await expect(subqFetch(CHAT, post(chatBody()))).rejects.toBeInstanceOf(SubqConnectionError);
    expect(f).toHaveBeenCalledTimes(1);
    expect(subqFetch.limiter.stats("savant").active).toBe(0);
  });

  it("an abort during backoff rejects and leaves no slot taken", async () => {
    const ac = new AbortController();
    const f: FetchMock = vi.fn(async () => json(503, {}));
    const opts = makeOpts(f, {
      sleep: async (_ms, signal) => {
        ac.abort();
        if (signal?.aborted) throw signal.reason;
      },
    });
    const subqFetch = createSubqFetch(opts);
    await expect(subqFetch(CHAT, post(chatBody(), {}, ac.signal))).rejects.toMatchObject({ name: "AbortError" });
    expect(f).toHaveBeenCalledTimes(1);
    expect(subqFetch.limiter.stats("savant").active).toBe(0);
  });
});

describe("retry policy helpers", () => {
  it("backoff doubles from 1 s, caps at 20 s, and adds 0–25% jitter", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((a) => backoffMs(a, () => 0))).toEqual([1000, 2000, 4000, 8000, 16000, 20000, 20000]);
    expect(backoffMs(0, () => 0.999999)).toBe(1250);
    expect(backoffMs(8, () => 1)).toBe(25000);
  });

  it("classifies statuses", () => {
    expect(isRetryableStatus(504, "POST", "chat")).toBe(false);
    expect(isRetryableStatus(504, "POST", "responses")).toBe(false);
    expect(isRetryableStatus(504, "GET", "responses")).toBe(true);
    expect(isRetryableStatus(504, "POST", "decisions")).toBe(false);
    expect(isRetryableStatus(504, "POST", "files")).toBe(false);
    expect(isRetryableStatus(504, "POST", "conversations")).toBe(false);
    expect(isRetryableStatus(503, "POST", "decisions")).toBe(true);
    expect(isRetryableStatus(529, "POST", "decisions")).toBe(true);
    expect(isRetryableStatus(409, "GET", "files")).toBe(false);
  });

  it("classifies connection errors", () => {
    const withCode = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
    expect(isPreSendConnectionError(withCode("ENOTFOUND"))).toBe(true);
    expect(isPreSendConnectionError(withCode("UND_ERR_CONNECT_TIMEOUT"))).toBe(true);
    expect(isPreSendConnectionError(withCode("ERR_TLS_CERT_ALTNAME_INVALID"))).toBe(true);
    expect(isPreSendConnectionError(withCode("ECONNRESET"))).toBe(false);
    expect(isPreSendConnectionError(withCode("UND_ERR_HEADERS_TIMEOUT"))).toBe(false);
    expect(isPreSendConnectionError(new TypeError("error sending request: tcp connect error: Connection refused"))).toBe(true);
    expect(isPreSendConnectionError(new DOMException("aborted", "AbortError"))).toBe(false);
    expect(isPreSendConnectionError(new TypeError("fetch failed"))).toBe(false);
  });
});

describe("raw uploads", () => {
  it("uploads multipart with purpose=assistants and polls until processed", async () => {
    const statuses = ["uploaded", "uploaded", "processed"];
    const f: FetchMock = vi.fn(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST") return json(200, { id: "file_1", status: "uploaded" });
      expect(url).toBe(`${BASE}/files/file_1`);
      return json(200, { id: "file_1", status: statuses.shift() });
    });
    const opts = makeOpts(f);
    const id = await uploadFileRaw(opts, { bytes: enc.encode("%PDF-1.7"), filename: "doc.pdf", mimeType: "application/pdf" });
    expect(id).toBe("file_1");
    const postInit = sentInit(f, 0);
    expect(String(f.mock.calls[0]?.[0])).toBe(`${BASE}/files`);
    expect(new Headers(postInit.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    const form = postInit.body as FormData;
    expect(form.get("purpose")).toBe("assistants");
    const file = form.get("file") as File;
    expect(file.name).toBe("doc.pdf");
    expect(file.type).toBe("application/pdf");
    expect(await file.text()).toBe("%PDF-1.7");
    expect(f).toHaveBeenCalledTimes(4);
    expect(opts.sleeps.length).toBe(2);
  });

  it("returns at once when the upload is already processed", async () => {
    const f: FetchMock = vi.fn(async () => json(200, { id: "file_2", status: "processed" }));
    await expect(uploadFileRaw(makeOpts(f), { bytes: enc.encode("x"), filename: "a.txt" })).resolves.toBe("file_2");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("refuses files over 50 MiB and images over 10 MiB locally", async () => {
    const f: FetchMock = vi.fn(async () => json(200, { id: "file_ok", status: "processed" }));
    // An image (sniffed from its PNG magic bytes) just over 10 MiB is refused …
    const bigImage = new Uint8Array(10 * 1024 * 1024 + 1);
    bigImage.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await expect(uploadFileRaw(makeOpts(f), { bytes: bigImage, filename: "a.png" })).rejects.toBeInstanceOf(SubqPayloadTooLargeError);
    // … while a non-image of the same size is fine (limit 50 MiB) …
    await expect(uploadFileRaw(makeOpts(f), { bytes: new Uint8Array(10 * 1024 * 1024 + 1), filename: "a.txt" })).resolves.toBe("file_ok");
    // … and a non-image over 50 MiB is refused.
    const err = await uploadFileRaw(makeOpts(f), { bytes: new Uint8Array(50 * 1024 * 1024 + 1), filename: "b.txt" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubqPayloadTooLargeError);
    expect((err as SubqPayloadTooLargeError).code).toBe("file_too_large");
    expect(f).toHaveBeenCalledTimes(1); // only the allowed upload was sent
  });

  it("throws the mapped error on a failed upload", async () => {
    const f: FetchMock = vi.fn(async () => json(400, { error: { code: "invalid_file_content", message: "bad bytes" } }));
    await expect(uploadFileRaw(makeOpts(f), { bytes: enc.encode("x"), filename: "a.txt" })).rejects.toBeInstanceOf(SubqValidationError);
  });

  it("keeps polling on status error until the timeout, then throws SubqFileError", async () => {
    const f: FetchMock = vi.fn(async () => json(200, { id: "file_3", status: "error" }));
    const opts = makeOpts(f);
    const err = await waitUntilProcessedRaw(opts, "file_3", { timeoutMs: 5000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubqFileError);
    expect((err as SubqFileError).code).toBe("file_processing_error");
    expect((err as SubqFileError).raw).toMatchObject({ status: "error" });
    expect(f.mock.calls.length).toBeGreaterThan(2);
    expect(opts.sleeps.reduce((a, b) => a + b, 0)).toBe(5000);
  });

  it("an error status that flips back to processed succeeds", async () => {
    const statuses = ["error", "error", "processed"];
    const f: FetchMock = vi.fn(async () => json(200, { id: "file_4", status: statuses.shift() }));
    await expect(waitUntilProcessedRaw(makeOpts(f), "file_4", { timeoutMs: 60_000 })).resolves.toMatchObject({ status: "processed" });
  });

  it("polling keeps going through 429/503 but throws on 404", async () => {
    const replies = [json(429, {}), json(503, {}), json(200, { id: "f", status: "processed" })];
    const f: FetchMock = vi.fn(async () => replies.shift()!);
    await expect(waitUntilProcessedRaw(makeOpts(f), "f")).resolves.toMatchObject({ status: "processed" });

    const g: FetchMock = vi.fn(async () => json(404, { error: { code: "not_found", message: "no such file" } }));
    await expect(waitUntilProcessedRaw(makeOpts(g), "missing")).rejects.toBeInstanceOf(SubqNotFoundError);
  });

  it("honours an abort signal while polling", async () => {
    const ac = new AbortController();
    const f: FetchMock = vi.fn(async () => {
      ac.abort();
      return json(200, { id: "f", status: "uploaded" });
    });
    await expect(waitUntilProcessedRaw(makeOpts(f), "f", { signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
  });
});
