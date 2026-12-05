import { describe, expect, it, vi } from "vitest";
import { SseParser, wrapSseResponse } from "../../src/transport/sse";
import { SubqStreamIncompleteError, isSubqError } from "../../src/errors";

const enc = new TextEncoder();

/** A ReadableStream we push chunks into by hand. */
function controlled() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const cancelled = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
    cancel(reason) {
      cancelled(reason);
    },
  });
  return {
    stream,
    push: (s: string) => ctrl.enqueue(enc.encode(s)),
    close: () => ctrl.close(),
    error: (e: unknown) => ctrl.error(e),
    cancelled,
  };
}

/** A stream that delivers the given chunks, then closes. */
function chunks(parts: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      c.close();
    },
  });
}

function sseResponse(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": "req_1" } });
}

async function readAll(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + dec.decode();
    out += dec.decode(value, { stream: true });
  }
}

async function readError(res: Response): Promise<{ text: string; error: unknown }> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text, error: undefined };
      text += dec.decode(value, { stream: true });
    }
  } catch (error) {
    return { text, error };
  }
}

const chatChunk = (s: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: s } }] })}\n\n`;

describe("SseParser", () => {
  it("parses events split across chunks at any point", () => {
    const text = "event: a\ndata: one\n\nevent: b\ndata: two\ndata: three\n\n";
    for (let cut = 1; cut < text.length; cut++) {
      const p = new SseParser();
      const evs = [...p.feed(text.slice(0, cut)), ...p.feed(text.slice(cut)), ...p.end()];
      expect(evs).toEqual([
        { event: "a", data: "one" },
        { event: "b", data: "two\nthree" },
      ]);
    }
  });

  it("handles \\r\\n and bare \\r line endings, including a \\r\\n split across chunks", () => {
    const p = new SseParser();
    const evs = [...p.feed("data: x\r"), ...p.feed("\n\r\ndata: y\r\r"), ...p.feed("data: z\r\n\r\n")];
    expect(evs.map((e) => e.data)).toEqual(["x", "y", "z"]);
  });

  it("ignores comment lines and unknown fields; defaults event to message", () => {
    const p = new SseParser();
    const evs = p.feed(": keepalive\n\nretry: 10\nid: 7\ndata:no-space\n\n");
    expect(evs).toEqual([{ event: "message", data: "no-space", id: "7" }]);
  });

  it("flushes a trailing event without a final blank line at end()", () => {
    const p = new SseParser();
    expect(p.feed("data: [DONE]")).toEqual([]);
    expect(p.end()).toEqual([{ event: "message", data: "[DONE]" }]);
  });
});

describe("wrapSseResponse: chat", () => {
  it("passes bytes through unchanged and completes on data: [DONE]", async () => {
    const body = chatChunk("Hel") + chatChunk("lo") + "data: [DONE]\n\n";
    const onDone = vi.fn();
    const res = wrapSseResponse(sseResponse(chunks([body])), { kind: "chat", idleTimeoutMs: 1000, onDone });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await readAll(res)).toBe(body);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("detects [DONE] split across chunks with \\r\\n endings", async () => {
    const onDone = vi.fn();
    const res = wrapSseResponse(sseResponse(chunks(["data: {}\r\n\r\ndata: [DO", "NE]\r", "\n\r\n"])), { kind: "chat", idleTimeoutMs: 1000, onDone });
    await expect(readAll(res)).resolves.toContain("[DONE]");
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("errors with SubqStreamIncompleteError when the stream closes before [DONE]", async () => {
    const onDone = vi.fn();
    const res = wrapSseResponse(sseResponse(chunks([chatChunk("partial")])), { kind: "chat", idleTimeoutMs: 1000, onDone, requestId: "req_9" });
    const { text, error } = await readError(res);
    expect(text).toContain("partial");
    expect(error).toBeInstanceOf(SubqStreamIncompleteError);
    expect(isSubqError(error)).toBe(true);
    expect((error as SubqStreamIncompleteError).code).toBe("stream_incomplete");
    expect((error as SubqStreamIncompleteError).endpoint).toBe("chat");
    expect((error as SubqStreamIncompleteError).requestId).toBe("req_9");
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("turns a network error mid-stream into SubqStreamIncompleteError", async () => {
    const src = controlled();
    const onDone = vi.fn();
    const res = wrapSseResponse(sseResponse(src.stream), { kind: "chat", idleTimeoutMs: 1000, onDone });
    src.push(chatChunk("a"));
    const p = readError(res);
    await new Promise((r) => setTimeout(r, 5));
    src.error(new TypeError("terminated"));
    const { error } = await p;
    expect(error).toBeInstanceOf(SubqStreamIncompleteError);
    expect((error as Error).cause).toBeInstanceOf(TypeError);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});

describe("wrapSseResponse: responses", () => {
  const ev = (type: string, extra: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;

  it("completes on response.completed", async () => {
    const onDone = vi.fn();
    const body = ev("response.created") + ": keepalive\n\n" + ev("response.output_text.delta", { delta: "hi" }) + ev("response.completed", { response: {} });
    const res = wrapSseResponse(sseResponse(chunks([body])), { kind: "responses", idleTimeoutMs: 1000, onDone });
    expect(await readAll(res)).toBe(body);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("recognises response.completed from the data type when there is no event: line", async () => {
    const res = wrapSseResponse(sseResponse(chunks([`data: {"type":"response.completed"}\n\n`])), { kind: "responses", idleTimeoutMs: 1000, onDone: () => {} });
    await expect(readAll(res)).resolves.toContain("response.completed");
  });

  it("does not treat data: [DONE] as the end of a Responses stream", async () => {
    const res = wrapSseResponse(sseResponse(chunks([ev("response.created"), "data: [DONE]\n\n"])), { kind: "responses", idleTimeoutMs: 1000, onDone: () => {} });
    const { error } = await readError(res);
    expect(error).toBeInstanceOf(SubqStreamIncompleteError);
  });

  it("errors on response.failed with the code from response.error, after passing the event through", async () => {
    const onDone = vi.fn();
    const failed = ev("response.failed", { response: { status: "failed", error: { code: "model_backend_error", message: "backend broke" } } });
    const res = wrapSseResponse(sseResponse(chunks([ev("response.created"), failed])), { kind: "responses", idleTimeoutMs: 1000, onDone });
    const { text, error } = await readError(res);
    expect(text).toContain("response.failed");
    expect(error).toBeInstanceOf(SubqStreamIncompleteError);
    expect((error as SubqStreamIncompleteError).code).toBe("model_backend_error");
    expect((error as Error).message).toContain("backend broke");
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("errors on response.incomplete with the reason as code", async () => {
    const inc = ev("response.incomplete", { response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } });
    const res = wrapSseResponse(sseResponse(chunks([inc])), { kind: "responses", idleTimeoutMs: 1000, onDone: () => {} });
    const { error } = await readError(res);
    expect((error as SubqStreamIncompleteError).code).toBe("max_output_tokens");
  });

  it("errors when the stream closes before response.completed", async () => {
    const res = wrapSseResponse(sseResponse(chunks([ev("response.created"), ev("response.output_text.delta", { delta: "x" })])), {
      kind: "responses",
      idleTimeoutMs: 1000,
      onDone: () => {},
    });
    const { error } = await readError(res);
    expect(error).toBeInstanceOf(SubqStreamIncompleteError);
    expect((error as Error).message).toContain("response.completed");
  });
});

describe("wrapSseResponse: idle timeout, cancel and abort", () => {
  it("cancels a silent stream after idleTimeoutMs", async () => {
    const src = controlled();
    const onDone = vi.fn();
    const res = wrapSseResponse(sseResponse(src.stream), { kind: "responses", idleTimeoutMs: 40, onDone });
    src.push(": keepalive\n\n");
    const { error } = await readError(res);
    expect(error).toBeInstanceOf(SubqStreamIncompleteError);
    expect((error as SubqStreamIncompleteError).code).toBe("stream_idle_timeout");
    expect(src.cancelled).toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("a stream nobody reads is cancelled after idleTimeoutMs and frees its slot", async () => {
    const src = controlled();
    const onDone = vi.fn();
    const res = wrapSseResponse(sseResponse(src.stream), { kind: "chat", idleTimeoutMs: 30, onDone });
    src.push(chatChunk("a"));
    await new Promise((r) => setTimeout(r, 60));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(src.cancelled).toHaveBeenCalled();
    const { error } = await readError(res);
    expect((error as SubqStreamIncompleteError).code).toBe("stream_not_read");
  });

  it("silence after response.completed is not an error", async () => {
    const src = controlled();
    const onDone = vi.fn();
    const res = wrapSseResponse(sseResponse(src.stream), { kind: "responses", idleTimeoutMs: 40, onDone });
    src.push(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}\n\n`);
    // The server keeps the connection open after the terminal event.
    const { text, error } = await readError(res);
    expect(error).toBeUndefined();
    expect(text).toContain("response.completed");
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("keepalive comments reset the idle timer", async () => {
    const src = controlled();
    const onDone = vi.fn();
    const res = wrapSseResponse(sseResponse(src.stream), { kind: "chat", idleTimeoutMs: 60, onDone });
    const reading = readAll(res);
    // 6 keepalives 25 ms apart = 150 ms total, well over the 60 ms idle limit.
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 25));
      src.push(": keepalive\n\n");
    }
    src.push("data: [DONE]\n\n");
    src.close();
    await expect(reading).resolves.toContain("[DONE]");
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("a consumer cancel after the terminal event is not an error and frees the slot once", async () => {
    const src = controlled();
    const onDone = vi.fn();
    const res = wrapSseResponse(sseResponse(src.stream), { kind: "chat", idleTimeoutMs: 1000, onDone });
    const reader = res.body!.getReader();
    src.push(chatChunk("a") + "data: [DONE]\n\n");
    await reader.read();
    expect(onDone).toHaveBeenCalledTimes(1); // freed at the terminal event
    await expect(reader.cancel()).resolves.toBeUndefined();
    expect(src.cancelled).toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("a consumer cancel before the terminal event frees the slot and cancels the source", async () => {
    const src = controlled();
    const onDone = vi.fn();
    const res = wrapSseResponse(sseResponse(src.stream), { kind: "chat", idleTimeoutMs: 1000, onDone });
    const reader = res.body!.getReader();
    src.push(chatChunk("a"));
    await reader.read();
    expect(onDone).not.toHaveBeenCalled();
    await reader.cancel();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(src.cancelled).toHaveBeenCalled();
  });

  it("an aborted signal errors the stream with the abort reason and frees the slot", async () => {
    const src = controlled();
    const onDone = vi.fn();
    const ac = new AbortController();
    const res = wrapSseResponse(sseResponse(src.stream), { kind: "chat", idleTimeoutMs: 1000, onDone, signal: ac.signal });
    src.push(chatChunk("a"));
    const p = readError(res);
    await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    const { error } = await p;
    expect((error as Error).name).toBe("AbortError");
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(src.cancelled).toHaveBeenCalled();
  });

  it("a signal aborted before wrapping errors immediately", async () => {
    const ac = new AbortController();
    ac.abort();
    const onDone = vi.fn();
    const res = wrapSseResponse(sseResponse(chunks(["data: [DONE]\n\n"])), { kind: "chat", idleTimeoutMs: 1000, onDone, signal: ac.signal });
    const { error } = await readError(res);
    expect((error as Error).name).toBe("AbortError");
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
