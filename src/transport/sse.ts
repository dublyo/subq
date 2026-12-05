// SSE completion and idle checks (SPEC §6.3).
// MUST NOT import "openai". No node:* imports.
//
// The wrapper passes every byte through unchanged (the openai SDK parses the
// stream itself) while parsing a copy to learn whether the stream really
// finished:
// - Chat Completions must end with `data: [DONE]`;
// - Responses must end with the `response.completed` event; `response.failed`
//   and `response.incomplete` become a SubqStreamIncompleteError;
// - a body silent for longer than `idleTimeoutMs` is cancelled (keepalive
//   comments count as traffic and reset the timer).

import { SubqStreamIncompleteError } from "../errors";
import { abortReason, isAbortLike } from "./retry";

/** One parsed server-sent event. `event` defaults to "message". */
export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

/**
 * Incremental SSE parser. Feed it decoded text in any chunking; it handles
 * lines split across chunks and `\n`, `\r\n` or `\r` line endings, ignores
 * comment lines (`: keepalive`), and joins multi-line `data:` fields.
 */
export class SseParser {
  private buffer = "";
  private eventName = "";
  private dataLines: string[] = [];
  private lastId: string | undefined;
  private hasData = false;
  /** A trailing "\r" might be the first half of "\r\n" in the next chunk. */
  private pendingCR = false;

  /** Feed a chunk of text; returns the events completed by it. */
  feed(text: string): SseEvent[] {
    const out: SseEvent[] = [];
    let chunk = text;
    if (this.pendingCR) {
      this.pendingCR = false;
      if (chunk.startsWith("\n")) chunk = chunk.slice(1);
    }
    this.buffer += chunk;
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (ch !== "\n" && ch !== "\r") continue;
      const line = this.buffer.slice(start, i);
      if (ch === "\r") {
        if (i + 1 < this.buffer.length) {
          if (this.buffer[i + 1] === "\n") i++;
        } else {
          this.pendingCR = true;
        }
      }
      start = i + 1;
      this.line(line, out);
    }
    this.buffer = this.buffer.slice(start);
    return out;
  }

  /** End of input: treat a trailing partial line as complete and flush a pending event. */
  end(): SseEvent[] {
    const out: SseEvent[] = [];
    if (this.buffer) {
      this.line(this.buffer, out);
      this.buffer = "";
    }
    this.dispatch(out);
    return out;
  }

  private line(line: string, out: SseEvent[]): void {
    if (line === "") {
      this.dispatch(out);
      return;
    }
    if (line.startsWith(":")) return; // comment / keepalive
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "event":
        this.eventName = value;
        break;
      case "data":
        this.dataLines.push(value);
        this.hasData = true;
        break;
      case "id":
        if (!value.includes("\0")) this.lastId = value;
        break;
      default:
        break; // "retry" and unknown fields are ignored
    }
  }

  private dispatch(out: SseEvent[]): void {
    if (this.hasData || this.eventName) {
      const ev: SseEvent = { event: this.eventName || "message", data: this.dataLines.join("\n") };
      if (this.lastId !== undefined) ev.id = this.lastId;
      out.push(ev);
    }
    this.eventName = "";
    this.dataLines = [];
    this.hasData = false;
  }
}

export interface WrapSseOptions {
  kind: "chat" | "responses";
  /** Cancel the body after this long without any bytes (keepalives count). */
  idleTimeoutMs: number;
  /** Called exactly once when the stream ends, errors, is cancelled or aborted. */
  onDone: () => void;
  signal?: AbortSignal;
  requestId?: string;
}

type Terminal = { kind: "complete" } | { kind: "failed"; error: SubqStreamIncompleteError };

/** Look at one event and decide whether it ends the stream. */
function classify(ev: SseEvent, kind: "chat" | "responses", requestId: string | undefined): Terminal | undefined {
  if (kind === "chat") {
    return ev.data.trim() === "[DONE]" ? { kind: "complete" } : undefined;
  }
  let type = ev.event !== "message" ? ev.event : "";
  let payload: Record<string, unknown> | undefined;
  if (ev.data && ev.data.trim() !== "[DONE]") {
    try {
      const parsed: unknown = JSON.parse(ev.data);
      if (parsed && typeof parsed === "object") payload = parsed as Record<string, unknown>;
    } catch {
      // not JSON: only the event name counts
    }
  }
  if (!type && typeof payload?.type === "string") type = payload.type;
  if (type === "response.completed") return { kind: "complete" };
  if (type === "response.failed" || type === "response.incomplete" || type === "error") {
    return { kind: "failed", error: failedError(type, payload, requestId) };
  }
  return undefined;
}

/** Build the typed error for `response.failed` / `response.incomplete` / `error` events. */
function failedError(type: string, payload: Record<string, unknown> | undefined, requestId: string | undefined): SubqStreamIncompleteError {
  const response = (payload?.response && typeof payload.response === "object" ? payload.response : undefined) as Record<string, unknown> | undefined;
  const errObj = (response?.error ?? payload?.error ?? (type === "error" ? payload : undefined)) as Record<string, unknown> | undefined;
  const details = response?.incomplete_details as Record<string, unknown> | undefined;
  const code =
    (typeof errObj?.code === "string" ? errObj.code : undefined) ??
    (typeof details?.reason === "string" ? details.reason : undefined) ??
    (type === "response.incomplete" ? "response_incomplete" : "response_failed");
  const detail = typeof errObj?.message === "string" ? errObj.message : typeof details?.reason === "string" ? `reason: ${details.reason}` : "";
  const message = `Responses stream ended with ${type} (${code})${detail ? `: ${detail}` : ""}`;
  return new SubqStreamIncompleteError(message, { code, endpoint: "responses", requestId, raw: payload });
}

/**
 * Wrap an SSE response so it errors with SubqStreamIncompleteError when it
 * ends without its terminal event, sends a failure event, or goes silent.
 * Bytes pass through unchanged. `onDone` (the slot release) runs once, at the
 * terminal event, the end, an error, a consumer cancel or an abort.
 */
export function wrapSseResponse(res: Response, o: WrapSseOptions): Response {
  const source = res.body;
  let doneCalled = false;
  const done = () => {
    if (doneCalled) return;
    doneCalled = true;
    try {
      o.onDone();
    } catch {
      // a release callback must never break the stream
    }
  };
  if (!source) {
    done();
    const err = new SubqStreamIncompleteError("Stream response had no body", { code: "stream_incomplete", endpoint: o.kind, requestId: o.requestId });
    return new Response(
      new ReadableStream({
        start(c) {
          c.error(err);
        },
      }),
      { status: res.status, statusText: res.statusText, headers: res.headers },
    );
  }

  const reader = source.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  const signal = o.signal;
  let terminal: Terminal | undefined;
  const currentTerminal = (): Terminal | undefined => terminal;
  let finished = false; // stream closed, errored or cancelled
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;

  const clearIdle = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = undefined;
  };
  const idleOn = o.idleTimeoutMs > 0 && Number.isFinite(o.idleTimeoutMs);
  // A stream nobody ever reads would hold its concurrency slot forever: if the first read
  // doesn't come within idleTimeoutMs, cancel the body and free the slot.
  let unreadTimer: ReturnType<typeof setTimeout> | undefined;
  const clearUnread = () => {
    if (unreadTimer !== undefined) clearTimeout(unreadTimer);
    unreadTimer = undefined;
  };

  const fail = (reason: unknown) => {
    if (finished) return;
    finished = true;
    clearIdle();
    clearUnread();
    signal?.removeEventListener("abort", onAbort);
    controllerRef?.error(reason);
    reader.cancel(reason).catch(() => {});
    done();
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    clearIdle();
    clearUnread();
    signal?.removeEventListener("abort", onAbort);
    controllerRef?.close();
    done();
  };

  function onAbort() {
    fail(abortReason(signal as AbortSignal));
  }

  const scan = (events: SseEvent[]) => {
    for (const ev of events) {
      if (terminal) break;
      const t = classify(ev, o.kind, o.requestId);
      if (t) {
        terminal = t;
        // The request is over as far as SubQ is concerned: free the slot now,
        // even if the consumer never reads the rest of the body.
        done();
      }
    }
  };

  const incomplete = (why: string, code: string, cause?: unknown) =>
    new SubqStreamIncompleteError(
      o.kind === "chat" ? `Chat stream ${why} before data: [DONE]` : `Responses stream ${why} before response.completed`,
      { code, endpoint: o.kind, requestId: o.requestId, ...(cause !== undefined ? { cause } : {}) },
    );

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controllerRef = controller;
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        if (idleOn) {
          unreadTimer = setTimeout(() => {
            unreadTimer = undefined;
            fail(incomplete(`was never read within ${o.idleTimeoutMs} ms and was cancelled`, "stream_not_read"));
          }, o.idleTimeoutMs);
        }
      },
      async pull(controller) {
        clearUnread();
        if (finished) return;
        // A failure event was already passed through: error on the next read.
        if (terminal?.kind === "failed") {
          fail(terminal.error);
          return;
        }
        // Time only the wait for the server, not the consumer's own pace.
        if (idleOn) {
          idleTimer = setTimeout(() => {
            // Responses streams are read on after response.completed: silence then is not an error.
            if (terminal?.kind === "complete") {
              reader.cancel().catch(() => {});
              finish();
            } else {
              fail(incomplete(`was silent for ${o.idleTimeoutMs} ms and was cancelled`, "stream_idle_timeout"));
            }
          }, o.idleTimeoutMs);
        }
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await reader.read();
        } catch (err) {
          if (finished) return;
          if (signal?.aborted) fail(abortReason(signal));
          else if (isAbortLike(err)) fail(err);
          else if (terminal?.kind === "complete") finish();
          else fail(incomplete("broke off", "stream_incomplete", err));
          return;
        } finally {
          clearIdle();
        }
        if (finished) return;
        if (result.done) {
          const tail = decoder.decode();
          scan([...(tail ? parser.feed(tail) : []), ...parser.end()]);
          // Read through a function: TypeScript can't see that scan() changed it.
          const end = currentTerminal();
          if (end?.kind === "complete") finish();
          else if (end?.kind === "failed") fail(end.error);
          else fail(incomplete("closed", "stream_incomplete"));
          return;
        }
        const chunk = result.value;
        if (!terminal) scan(parser.feed(decoder.decode(chunk, { stream: true })));
        controller.enqueue(chunk);
      },
      cancel(reason) {
        // The consumer stopped reading. Not an error, whether or not the
        // terminal event arrived (openai cancels after `break`).
        if (finished) return;
        finished = true;
        clearIdle();
        clearUnread();
        signal?.removeEventListener("abort", onAbort);
        done();
        return reader.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );

  return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
}
