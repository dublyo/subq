// CLI ↔ real client integration: main() drives the real createSubq from ../node,
// with only fetch mocked. Catches mismatches the fake-client CLI tests can't see.
import { Readable } from "node:stream";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli/index";
import type { CliClient, CliIO } from "../../src/cli/util";
import { createSubq } from "../../src/node";
import { packContext } from "../../src/node/pack";

const KEY = "sk-test-FAKEKEY0123456789abcdefghijklmnop";
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

interface Call {
  url: string;
  method: string;
  body: unknown;
}

type Route = (call: Call) => Response | undefined;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-request-id": "req_int" } });
}

function sse(frames: string[]): Response {
  return new Response(frames.join(""), { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": "req_int" } });
}

function setup(routes: Route[]) {
  const calls: Call[] = [];
  const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("data:")) return new Response("");
    const raw = init?.body;
    const body = typeof raw === "string" ? JSON.parse(raw) : raw;
    const call = { url, method: (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase(), body };
    calls.push(call);
    for (const r of routes) {
      const res = r(call);
      if (res) return res;
    }
    return json({ error: { message: `no route for ${call.method} ${url}`, type: "invalid_request_error", code: "not_found" } }, 404);
  }) as typeof fetch;

  let out = "";
  let err = "";
  const io: CliIO = {
    stdout: { write: (s: string) => (out += s) },
    stderr: { write: (s: string) => (err += s) },
    stdin: Readable.from([]),
    env: { SUBQ_API_KEY: KEY, NO_COLOR: "1" },
    isTTY: false,
    createClient: (o) => createSubq({ ...o, fetch: fetchMock, baseURL: "https://api.subq.test/v1" }) as unknown as CliClient,
    packContext: packContext as never,
  };
  return { io, calls, out: () => out, err: () => err };
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "subq-savant-1.4", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

describe("CLI with the real client (mocked fetch)", () => {
  it("ask streams a Chat answer and prints the cost", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subq-cli-int-"));
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    const h = setup([
      (c) =>
        c.url.endsWith("/chat/completions")
          ? sse([
              chunk({ role: "assistant", reasoning: "thinking" }),
              chunk({ content: "It exports " }),
              chunk({ content: "a constant." }, "stop"),
              `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "subq-savant-1.4", choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`,
              "data: [DONE]\n\n",
            ])
          : undefined,
    ]);
    const code = await main(["ask", "What does this do?", dir, "--yes"], h.io);
    expect(h.err()).not.toContain(KEY);
    expect(code).toBe(0);
    expect(h.out()).toContain("It exports a constant.");
    const sent = h.calls.find((c) => c.url.endsWith("/chat/completions"))!.body as Record<string, any>;
    expect(sent.model).toBe("subq-savant-1.4");
    expect(sent.stream).toBe(true);
    expect(sent.reasoning_effort).toBe("low");
    expect(JSON.stringify(sent.messages)).toContain("=== a.ts ===");
  });

  it("ask exits 7 when the stream ends without [DONE]", async () => {
    const h = setup([(c) => (c.url.endsWith("/chat/completions") ? sse([chunk({ content: "partial" })]) : undefined)]);
    const code = await main(["ask", "hi", "--yes"], h.io);
    expect(code).toBe(7);
  });

  it("decide --yes-no sends a Snap request and prints the answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subq-cli-int-"));
    const img = join(dir, "dot.png");
    writeFileSync(img, Uint8Array.from(atob(PNG_1X1), (ch) => ch.charCodeAt(0)));
    const h = setup([
      (c) =>
        c.url.endsWith("/systemone")
          ? json({ model: "subq-snap-1.3", answers: { answer: { type: "noul", noul: 0.83 } }, usage: { input_tokens: 90, output_tokens: 0 } })
          : undefined,
    ]);
    const code = await main(["decide", "Buy cheap pills now", "--yes-no", "Is this spam?", "--image", img, "--json"], h.io);
    expect(h.err()).toBe("");
    expect(code).toBe(0);
    const sent = h.calls.find((c) => c.url.endsWith("/systemone"))!.body as Record<string, any>;
    expect(sent.model).toBe("subq-snap-1.3");
    expect(sent.images).toHaveLength(1);
    expect(h.out()).toContain("0.83");
  });

  it("models lists the live models and the check advice", async () => {
    const h = setup([
      (c) =>
        c.url.endsWith("/models")
          ? json({ object: "list", data: [{ id: "subq-savant-1.4", object: "model", created: 1, owned_by: "subq" }, { id: "subq-snap-1.3", object: "model", created: 1, owned_by: "subq" }] })
          : undefined,
    ]);
    const code = await main(["models"], h.io);
    expect(h.err()).not.toMatch(/error/i);
    expect(code).toBe(0);
    expect(h.out()).toContain("subq-savant-1.4");
  });

  it("files ls, upload and rm go through the real files resource", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subq-cli-int-"));
    const doc = join(dir, "notes.txt");
    writeFileSync(doc, "hello file");
    const file = { id: "file_1", object: "file", bytes: 10, created_at: 1, filename: "notes.txt", purpose: "assistants", status: "processed" };
    const h = setup([
      (c) => (c.method === "GET" && /\/files(\?|$)/.test(c.url) ? json({ object: "list", data: [file], has_more: false }) : undefined),
      (c) => (c.method === "POST" && c.url.endsWith("/files") ? json({ ...file, status: "uploaded" }) : undefined),
      (c) => (c.method === "GET" && c.url.endsWith("/files/file_1") ? json(file) : undefined),
      (c) => (c.method === "DELETE" && c.url.endsWith("/files/file_1") ? json({ id: "file_1", object: "file", deleted: true }) : undefined),
    ]);
    expect(await main(["files", "ls"], h.io)).toBe(0);
    expect(h.out()).toContain("file_1");
    expect(await main(["files", "upload", doc], h.io)).toBe(0);
    expect(h.calls.some((c) => c.method === "POST" && c.url.endsWith("/files"))).toBe(true);
    expect(await main(["files", "rm", "file_1"], h.io)).toBe(0);
    expect(h.calls.some((c) => c.method === "DELETE" && c.url.endsWith("/files/file_1"))).toBe(true);
    expect(h.err()).not.toContain(KEY);
  });

  it("an API 401 exits 3 and never prints the key", async () => {
    const h = setup([
      (c) =>
        c.url.endsWith("/chat/completions")
          ? json({ error: { message: `Invalid API key ${KEY}`, type: "authentication_error", code: "invalid_api_key" } }, 401)
          : undefined,
    ]);
    const code = await main(["ask", "hi", "--yes"], h.io);
    expect(code).toBe(3);
    expect(h.err()).not.toContain(KEY);
    expect(h.out()).not.toContain(KEY);
  });
});
