// CLI tests (SPEC §9). No network, no real key: every client and fetch is a fake.
import { Readable } from "node:stream";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli/index";
import { exitCodeFor, HELP_FOOTER, lineDiff, type CliClient, type CliClientOptions, type CliIO, type CliPackResult } from "../../src/cli/util";
import { mergeCodexToml, PINNED_EXPLANATION, setVscodeModels, vscodeModels } from "../../src/cli/commands/setup";
import { packContext } from "../../src/node/pack";
import { SubqAuthError, SubqPayloadTooLargeError, SubqServerError, SubqStreamIncompleteError, SubqTruncatedError } from "../../src/errors";

// A fake key: long enough to be redacted, obviously not real.
const KEY = "sk-test-FAKEKEY0123456789abcdefghijklmnop";

interface Harness {
  io: CliIO;
  out: () => string;
  err: () => string;
  clientOpts: CliClientOptions[];
}

function harness(opts: { client?: Partial<CliClient>; stdin?: string; env?: Record<string, string>; io?: Partial<CliIO> } = {}): Harness {
  let out = "";
  let err = "";
  const clientOpts: CliClientOptions[] = [];
  const io: CliIO = {
    stdout: { write: (s: string) => (out += s) },
    stderr: { write: (s: string) => (err += s) },
    stdin: Readable.from(opts.stdin !== undefined ? [opts.stdin] : []),
    env: opts.env ?? {},
    isTTY: false,
    createClient: (o) => {
      clientOpts.push(o);
      if (!opts.client) throw new Error("this test must not build a client");
      return opts.client as CliClient;
    },
    ...opts.io,
  };
  return { io, out: () => out, err: () => err, clientOpts };
}

const withKey = { SUBQ_API_KEY: KEY };

function fakePack(files: CliPackResult["files"], text: string, skipped: CliPackResult["skipped"] = []) {
  return vi.fn(async () => ({ text, files, skipped, estTokens: Math.ceil(text.length / 4) }));
}

const okAsk = (extra: Record<string, unknown> = {}) =>
  vi.fn(async (_prompt: string, o?: { onDelta?: (d: unknown) => void }) => {
    o?.onDelta?.("Hello ");
    o?.onDelta?.("world");
    return {
      text: "Hello world",
      reasoning: "thinking...",
      usage: { prompt_tokens: 1200, completion_tokens: 30 },
      cost: { usd: 0.000135, approximate: false, breakdown: { textInputTokens: 1200, imageInputTokens: 0, cachedInputTokens: 0, outputTokens: 30 }, pricesAsOf: "2026-12-05" },
      requestId: "req_123",
      truncated: false,
      ...extra,
    };
  });

// ---------------------------------------------------------------------------

describe("main: help, version, dispatch", () => {
  it("prints the help footer verbatim on --help", async () => {
    const h = harness();
    expect(await main(["--help"], h.io)).toBe(0);
    expect(h.out()).toContain(HELP_FOOTER);
    expect(HELP_FOOTER).toBe(
      "subq-toolkit by WLN (https://wln.ai) · developed by drhema · unofficial, not affiliated with Subquadratic · want a full SubQ chat app for Mac? https://wln.ai",
    );
    expect(h.out().trimEnd().endsWith(HELP_FOOTER)).toBe(true);
  });

  it.each(["ask", "decide", "models", "files", "cost", "setup", "doctor"])("%s --help ends with the footer", async (cmd) => {
    const h = harness();
    expect(await main([cmd, "--help"], h.io)).toBe(0);
    expect(h.out().trimEnd().endsWith(HELP_FOOTER)).toBe(true);
  });

  it("help <command> shows that command's help", async () => {
    const h = harness();
    expect(await main(["help", "ask"], h.io)).toBe(0);
    expect(h.out()).toContain("--dry-run");
  });

  it("no command is bad usage (2) and shows help on stderr", async () => {
    const h = harness();
    expect(await main([], h.io)).toBe(2);
    expect(h.err()).toContain(HELP_FOOTER);
  });

  it("unknown command → 2", async () => {
    const h = harness();
    expect(await main(["frobnicate"], h.io)).toBe(2);
    expect(h.err()).toContain('unknown command "frobnicate"');
  });

  it("--version prints the package version", async () => {
    const h = harness();
    expect(await main(["--version"], h.io)).toBe(0);
    expect(h.out().trim()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("argument parsing → exit 2", () => {
  it.each([
    [["ask"], "needs a question"],
    [["ask", "q", "--effort", "medium"], "--effort"],
    [["ask", "q", "--bogus"], "bogus"],
    [["ask", "q", "--max-tokens", "lots"], "--max-tokens"],
    [["ask", "q", "--web", "--endpoint", "chat"], "--web"],
    [["ask", "q", "--model", "subq-snap-1.3", "--dry-run"], "Snap model"],
    [["ask", "q", "--model", "subq-preview", "--dry-run"], "shut down"],
    [["cost", "--input", "abc"], "--input"],
    [["cost"], "cost needs"],
    [["decide", "text"], "exactly one"],
    [["decide", "text", "--choice", "Which?", "--options", "a"], "at least 2"],
    [["decide", "text", "--yes-no", "Spam?", "--model", "subq-savant-1.4"], "Savant model"],
    [["files"], "subcommand"],
    [["files", "nuke"], "Unknown files subcommand"],
    [["setup"], "target"],
    [["setup", "emacs"], "Unknown setup target"],
  ])("%j", async (argv, msg) => {
    const h = harness({ env: withKey });
    expect(await main(argv, h.io)).toBe(2);
    expect(h.err()).toContain(msg);
  });
});

describe("cost (offline)", () => {
  it("prices 1M in + 1M out on Savant at $0.60", async () => {
    const h = harness();
    expect(await main(["cost", "--input", "1m", "--output", "1,000,000"], h.io)).toBe(0);
    expect(h.out()).toContain("$0.60");
    expect(h.clientOpts).toHaveLength(0);
  });

  it("--json returns the estimate", async () => {
    const h = harness();
    expect(await main(["cost", "--input", "0", "--cached", "1000000", "--image", "1000000", "--json"], h.io)).toBe(0);
    const json = JSON.parse(h.out());
    expect(json.usd).toBeCloseTo(0.21, 8);
    expect(json.breakdown).toMatchObject({ cachedInputTokens: 1_000_000, imageInputTokens: 1_000_000, textInputTokens: 0 });
  });

  it("Snap bills input only", async () => {
    const h = harness();
    expect(await main(["cost", "--model", "subq-snap-1.3", "--input", "1000000", "--output", "500", "--json"], h.io)).toBe(0);
    expect(JSON.parse(h.out()).usd).toBeCloseTo(0.04, 8);
  });

  it("--usage reads a whole Responses reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subq-cli-"));
    const file = join(dir, "reply.json");
    writeFileSync(file, JSON.stringify({ id: "resp_1", usage: { input_tokens: 2_000_000, output_tokens: 0 } }));
    const h = harness();
    expect(await main(["cost", "--usage", file, "--json"], h.io)).toBe(0);
    expect(JSON.parse(h.out()).usd).toBeCloseTo(0.2, 8);
  });

  it("--usage with a bad file → 2", async () => {
    const h = harness();
    expect(await main(["cost", "--usage", "/nonexistent/x.json"], h.io)).toBe(2);
  });
});

describe("ask", () => {
  const files = [
    { path: "src/a.ts", bytes: 1200, estTokens: 310 },
    { path: "README.md", bytes: 400, estTokens: 110 },
  ];
  const skipped = [
    { path: ".env", reason: "secret" },
    { path: "logo.png", reason: "binary" },
  ];

  it("--dry-run lists packed and skipped files with reasons and sends nothing (no key needed)", async () => {
    const pack = fakePack(files, "=== src/a.ts ===\nx\n=== README.md ===\ny", skipped);
    const h = harness({ io: { packContext: pack } });
    expect(await main(["ask", "What is this?", ".", "--dry-run"], h.io)).toBe(0);
    const out = h.out();
    expect(out).toContain("Packed 2 files");
    expect(out).toContain("src/a.ts");
    expect(out).toContain(".env");
    expect(out).toContain("secret");
    expect(out).toContain("binary");
    expect(out).toMatch(/Estimate: ~[\d,]+ input tokens/);
    expect(out).toContain("Nothing was sent");
    expect(h.clientOpts).toHaveLength(0);
    expect(pack).toHaveBeenCalledWith(["."], expect.objectContaining({ maxTokens: expect.any(Number) }));
  });

  it("--dry-run with the real packContext skips secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subq-pack-"));
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(dir, ".env"), "SUBQ_API_KEY=nope\n");
    const h = harness({ io: { packContext: (inputs, o) => packContext(inputs, { ...o, cwd: dir }) } });
    expect(await main(["ask", "Q", ".", "--dry-run", "--json"], h.io)).toBe(0);
    const json = JSON.parse(h.out());
    expect(json.files.map((f: { path: string }) => f.path)).toEqual(["a.ts"]);
    expect(json.skipped).toContainEqual({ path: ".env", reason: "secret" });
  });

  it("--dry-run --json", async () => {
    const h = harness({ io: { packContext: fakePack(files, "abc", skipped) } });
    expect(await main(["ask", "Q", "src", "--dry-run", "--json"], h.io)).toBe(0);
    const json = JSON.parse(h.out());
    expect(json.dryRun).toBe(true);
    expect(json.skipped).toEqual(skipped);
    expect(json.estimate).toMatchObject({ maxOutputTokens: 32000, effort: "low", endpoint: "chat", model: "subq-savant-1.4" });
  });

  it("warns above 2.5M estimated input tokens", async () => {
    const big = "x".repeat(4 * 2_600_000);
    const h = harness({ io: { packContext: fakePack([{ path: "big.txt", bytes: big.length, estTokens: 2_600_000 }], big) } });
    expect(await main(["ask", "Q", ".", "--dry-run"], h.io)).toBe(0);
    expect(h.out()).toContain("input-per-minute");
  });

  it("missing key → 3 with a fix", async () => {
    const h = harness();
    expect(await main(["ask", "hello"], h.io)).toBe(3);
    expect(h.err()).toContain("SUBQ_API_KEY");
  });

  it("streams the answer, prints the real cost, and passes the CLI defaults", async () => {
    const ask = okAsk();
    const h = harness({ env: withKey, client: { ask } });
    expect(await main(["ask", "Say hello"], h.io)).toBe(0);
    expect(h.out()).toBe("Hello world\n");
    expect(h.err()).toContain("cost: $0.0001");
    expect(h.err()).toContain("req_123");
    expect(h.clientOpts[0]).toMatchObject({ apiKey: KEY, fetchRemoteImages: true, strict: false, savantModel: "subq-savant-1.4" });
    expect(ask.mock.calls[0]![1]).toMatchObject({ effort: "low", maxTokens: 32000, endpoint: "chat", webSearch: false });
  });

  it("on a terminal, strips escape sequences from the model's answer", async () => {
    const evil = "Hi\u001b]52;c;cm0gLXJmIH4=\u0007 there\u001b[2J\r\n\tok";
    const ask = vi.fn(async (_p: string, o?: { onDelta?: (d: unknown) => void }) => {
      o?.onDelta?.(evil);
      return { text: evil, reasoning: "", usage: null, cost: null, requestId: null, truncated: false };
    });
    const h = harness({ env: withKey, client: { ask }, io: { isTTY: true, env: { ...withKey, NO_COLOR: "1" } } });
    expect(await main(["ask", "hi"], h.io)).toBe(0);
    expect(h.out()).not.toMatch(/[\u001b\u0007\r]/);
    expect(h.out()).toContain("Hi]52;c;cm0gLXJmIH4= there[2J\n\tok");
  });

  it("packs paths into the prompt with the question last", async () => {
    const ask = okAsk();
    const h = harness({ env: withKey, client: { ask }, io: { packContext: fakePack(files, "=== src/a.ts ===\ncode") } });
    expect(await main(["ask", "Where is auth?", "src"], h.io)).toBe(0);
    const prompt = ask.mock.calls[0]![0];
    expect(prompt).toContain("=== src/a.ts ===");
    expect(prompt.trimEnd().endsWith("Question: Where is auth?")).toBe(true);
  });

  it("--web uses Responses with web search", async () => {
    const ask = okAsk();
    const h = harness({ env: withKey, client: { ask } });
    expect(await main(["ask", "News?", "--web", "--effort", "high", "--max-tokens", "64k"], h.io)).toBe(0);
    expect(ask.mock.calls[0]![1]).toMatchObject({ endpoint: "responses", webSearch: true, effort: "high", maxTokens: 64000 });
  });

  it("over --max-usd without --yes → 4 and nothing sent", async () => {
    const ask = okAsk();
    const h = harness({ env: withKey, client: { ask } });
    expect(await main(["ask", "hi", "--max-usd", "0"], h.io)).toBe(4);
    expect(ask).not.toHaveBeenCalled();
    expect(h.err()).toContain("--max-usd");
  });

  it("over --max-usd with --yes goes ahead", async () => {
    const ask = okAsk();
    const h = harness({ env: withKey, client: { ask } });
    expect(await main(["ask", "hi", "--max-usd", "0", "--yes"], h.io)).toBe(0);
    expect(ask).toHaveBeenCalledOnce();
  });

  it("over --max-usd in a terminal asks y/N", async () => {
    const ask = okAsk();
    const h = harness({ env: withKey, client: { ask }, stdin: "n\n", io: { stdinIsTTY: true } });
    expect(await main(["ask", "hi", "--max-usd", "0"], h.io)).toBe(4);
    expect(ask).not.toHaveBeenCalled();
    const h2 = harness({ env: withKey, client: { ask }, stdin: "y\n", io: { stdinIsTTY: true } });
    expect(await main(["ask", "hi", "--max-usd", "0"], h2.io)).toBe(0);
  });

  it("a truncated reply → 6", async () => {
    const h = harness({ env: withKey, client: { ask: okAsk({ truncated: true }) } });
    expect(await main(["ask", "hi"], h.io)).toBe(6);
    expect(h.err()).toContain("--max-tokens");
  });

  it.each([
    [new SubqTruncatedError("cut off", { endpoint: "chat" }), 6],
    [new SubqStreamIncompleteError("stream closed early", { endpoint: "chat" }), 7],
    [new SubqAuthError("401 invalid_api_key: bad key", { status: 401, endpoint: "chat" }), 3],
    [new SubqServerError("502 upstream_error: oops", { status: 502, endpoint: "chat" }), 5],
    [new Error("boom"), 1],
  ])("maps %s to exit %i", async (error, code) => {
    const h = harness({ env: withKey, client: { ask: vi.fn(async () => Promise.reject(error)) } });
    expect(await main(["ask", "hi"], h.io)).toBe(code);
  });

  it("--json prints one JSON object and doesn't stream", async () => {
    const h = harness({ env: withKey, client: { ask: okAsk() } });
    expect(await main(["ask", "hi", "--json", "--show-reasoning"], h.io)).toBe(0);
    const json = JSON.parse(h.out());
    expect(json).toMatchObject({ text: "Hello world", reasoning: "thinking...", requestId: "req_123", truncated: false });
  });

  it("--show-reasoning prints the reasoning on stderr", async () => {
    const h = harness({ env: withKey, client: { ask: okAsk() } });
    expect(await main(["ask", "hi", "--show-reasoning"], h.io)).toBe(0);
    expect(h.err()).toContain("thinking...");
    expect(h.out()).not.toContain("thinking...");
  });
});

describe("the key never reaches the terminal", () => {
  it("--api-key warns about shell history and is scrubbed from errors", async () => {
    const leak = vi.fn(async () => {
      throw new SubqServerError(`502: upstream echoed ${KEY} back`, { status: 502, endpoint: "chat" });
    });
    const h = harness({ client: { ask: leak } });
    expect(await main(["ask", "hi", "--api-key", KEY], h.io)).toBe(5);
    expect(h.err()).toContain("shell history");
    expect(h.out() + h.err()).not.toContain(KEY);
    expect(h.err()).toContain("[redacted]");
    expect(h.clientOpts[0]?.apiKey).toBe(KEY);
  });

  it("streamed output that contains the key is scrubbed too", async () => {
    const ask = vi.fn(async (_p: string, o?: { onDelta?: (d: unknown) => void }) => {
      o?.onDelta?.(`key is ${KEY}`);
      return { text: `key is ${KEY}`, truncated: false };
    });
    const h = harness({ env: withKey, client: { ask } });
    expect(await main(["ask", "hi"], h.io)).toBe(0);
    expect(h.out()).not.toContain(KEY);
  });

  it("doctor shows only the key prefix", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "subq-savant-1.4" }] }), { status: 200, headers: { date: new Date().toUTCString() } }));
    const h = harness({ env: withKey, io: { fetch: fetch as unknown as typeof globalThis.fetch, nodeVersion: "22.12.0" } });
    expect(await main(["doctor"], h.io)).toBe(0);
    expect(h.out()).toContain("sk-tes…");
    expect(h.out() + h.err()).not.toContain(KEY);
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
  });
});

describe("colour", () => {
  const ESC = "\u001b[";
  it("is used on a TTY", async () => {
    const h = harness({ io: { isTTY: true } });
    await main(["ask"], h.io);
    expect(h.err()).toContain(ESC);
  });
  it("is off with NO_COLOR", async () => {
    const h = harness({ io: { isTTY: true }, env: { NO_COLOR: "1" } });
    await main(["ask"], h.io);
    expect(h.err()).not.toContain(ESC);
  });
  it("is off when not a TTY", async () => {
    const h = harness();
    await main(["ask"], h.io);
    expect(h.err()).not.toContain(ESC);
  });
});

describe("decide", () => {
  const decideResult = (answer: Record<string, unknown>) =>
    vi.fn(async () => ({ answers: { answer }, usage: { input_tokens: 50 }, cost: { usd: 0.000002, approximate: false }, requestId: "req_d" }));

  it("--yes-no prints yes/no with p(yes)", async () => {
    const decide = decideResult({ noul: 0.93 });
    const h = harness({ env: withKey, client: { decide } });
    expect(await main(["decide", "Win a free phone!!!", "--yes-no", "Is this spam?"], h.io)).toBe(0);
    expect(h.out()).toContain("yes");
    expect(h.out()).toContain("0.930");
    const req = (decide.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(req).toMatchObject({ state: "Win a free phone!!!", questions: { answer: { type: "noul", instructions: "Is this spam?" } } });
    expect(h.clientOpts[0]).toMatchObject({ snapModel: "subq-snap-1.3", fetchRemoteImages: true });
  });

  it("--choice builds options and prints probabilities", async () => {
    const decide = decideResult({ choice: "tech", confidence: 0.8, probabilities: { billing: 0.1, tech: 0.8, sales: 0.1 } });
    const h = harness({ env: withKey, client: { decide } });
    expect(await main(["decide", "-", "--choice", "Which team?", "--options", "billing, tech,sales"], { ...h.io, stdin: Readable.from(["server down\n"]) })).toBe(0);
    const req = (decide.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(req).toMatchObject({ state: "server down", questions: { answer: { type: "choice", criteria: { billing: null, tech: null, sales: null } } } });
    expect(h.out()).toMatch(/tech[\s\S]*80\.0%/);
  });

  it("--score passes levels and prints the label", async () => {
    const decide = decideResult({ score: 1.86, label: "high", confidence: 0.7, probabilities: { "0": 0.05, "1": 0.04, "2": 0.91 } });
    const h = harness({ env: withKey, client: { decide } });
    expect(await main(["decide", "Everything is down", "--score", "How urgent?", "--levels", "low,medium,high", "--json"], h.io)).toBe(0);
    const req = (decide.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(req).toMatchObject({ questions: { answer: { type: "score", criteria: ["low", "medium", "high"] } } });
    expect(JSON.parse(h.out()).answer.label).toBe("high");
  });

  it("more than 16 images → 2", async () => {
    const args = Array.from({ length: 17 }, () => ["--image", "https://example.com/a.png"]).flat();
    const h = harness({ env: withKey, client: { decide: decideResult({ noul: 1 }) } });
    expect(await main(["decide", "x", "--yes-no", "q?", ...args], h.io)).toBe(2);
  });

  it("image paths are read from disk; URLs pass through", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subq-cli-"));
    const img = join(dir, "a.png");
    writeFileSync(img, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    const decide = decideResult({ noul: 0.2 });
    const h = harness({ env: withKey, client: { decide } });
    expect(await main(["decide", "x", "--yes-no", "q?", "--image", img, "--image", "https://example.com/b.png"], h.io)).toBe(0);
    const req = (decide.mock.calls[0] as unknown as [{ images: unknown[] }])[0];
    expect(req.images[0]).toBeInstanceOf(Uint8Array);
    expect(req.images[1]).toBe("https://example.com/b.png");
    expect(h.out()).toContain("no");
  });
});

describe("models", () => {
  it("lists live models and prints advice", async () => {
    const list = vi.fn(async () => ({ data: [{ id: "subq-savant-1.4" }, { id: "subq-savant-9" }] }));
    const h = harness({ env: withKey, client: { models: { list } } });
    expect(await main(["models"], h.io)).toBe(0);
    expect(h.out()).toContain("subq-savant-1.4");
    expect(h.out()).toContain("subq-savant-9 is new");
    expect(h.out()).toContain("subq-snap-1.3 is in the bundled table but not live");
  });
});

describe("files", () => {
  async function* gen() {
    yield { id: "file_1", filename: "a.pdf", bytes: 2048, status: "processed", created_at: 1_764_900_000 };
  }

  it("ls lists files", async () => {
    const h = harness({ env: withKey, client: { files: { listAll: gen, upload: vi.fn(), delete: vi.fn(), deleteAll: vi.fn() } } });
    expect(await main(["files", "ls"], h.io)).toBe(0);
    expect(h.out()).toContain("file_1");
    expect(h.out()).toContain("2.0 KiB");
  });

  it("upload passes each path", async () => {
    const upload = vi.fn(async (p: string) => ({ id: "file_x", filename: p, status: "processed" }));
    const h = harness({ env: withKey, client: { files: { upload, delete: vi.fn(), deleteAll: vi.fn() } } });
    expect(await main(["files", "upload", "a.txt", "b.txt"], h.io)).toBe(0);
    expect(upload.mock.calls.map((c) => c[0])).toEqual(["a.txt", "b.txt"]);
  });

  it("rm <id> deletes", async () => {
    const del = vi.fn(async () => ({}));
    const h = harness({ env: withKey, client: { files: { upload: vi.fn(), delete: del, deleteAll: vi.fn() } } });
    expect(await main(["files", "rm", "file_1", "file_2"], h.io)).toBe(0);
    expect(del).toHaveBeenCalledTimes(2);
  });

  it("rm --all refuses without a terminal or --yes", async () => {
    const deleteAll = vi.fn();
    const h = harness({ env: withKey, client: { files: { upload: vi.fn(), delete: vi.fn(), deleteAll } } });
    expect(await main(["files", "rm", "--all"], h.io)).toBe(2);
    expect(deleteAll).not.toHaveBeenCalled();
  });

  it("rm --all needs the typed phrase", async () => {
    const deleteAll = vi.fn(async () => 1);
    const client = { files: { listAll: gen, upload: vi.fn(), delete: vi.fn(), deleteAll } };
    const wrong = harness({ env: withKey, client, stdin: "yes\n", io: { stdinIsTTY: true } });
    expect(await main(["files", "rm", "--all"], wrong.io)).toBe(2);
    expect(deleteAll).not.toHaveBeenCalled();
    const right = harness({ env: withKey, client, stdin: "delete all\n", io: { stdinIsTTY: true } });
    expect(await main(["files", "rm", "--all"], right.io)).toBe(0);
    expect(deleteAll).toHaveBeenCalledWith({ confirm: true });
    expect(right.out()).toContain("Deleted 1 file");
  });

  it("rm --all --yes skips the prompt", async () => {
    const deleteAll = vi.fn(async () => ({ deleted: 3 }));
    const h = harness({ env: withKey, client: { files: { upload: vi.fn(), delete: vi.fn(), deleteAll } } });
    expect(await main(["files", "rm", "--all", "--yes"], h.io)).toBe(0);
    expect(h.out()).toContain("Deleted 3 files");
  });
});

describe("files rm --all failures", () => {
  it("lists the files it could not delete on stderr and exits 5", async () => {
    const deleteAll = vi.fn(async () => ({ deleted: ["file_1"], failed: [{ id: "file_2", error: new Error("500: boom") }] }));
    const h = harness({ env: withKey, client: { files: { upload: vi.fn(), delete: vi.fn(), deleteAll } } });
    expect(await main(["files", "rm", "--all", "--yes"], h.io)).toBe(5);
    expect(h.out()).toContain("Deleted 1 file");
    expect(h.err()).toContain("file_2");
    expect(h.err()).toContain("boom");
  });
});

describe("exit codes for local errors", () => {
  it("a SubqPayloadTooLargeError raised locally is bad usage (2); one from the API is 5", () => {
    expect(exitCodeFor(new SubqPayloadTooLargeError("inline_too_large: too big", { code: "inline_too_large" }))).toBe(2);
    expect(exitCodeFor(new SubqPayloadTooLargeError("413", { status: 413 }))).toBe(5);
  });
});

describe("setup", () => {
  it("opencode explains /connect and the pinned model", async () => {
    const h = harness();
    expect(await main(["setup", "opencode"], h.io)).toBe(0);
    expect(h.out()).toContain("/connect");
    expect(h.out()).toContain("subq-savant-1.4");
    expect(h.out()).toContain(PINNED_EXPLANATION);
  });

  it("vscode prints the models block with thinking: true and the pinned id", async () => {
    const h = harness({ io: { homeDir: "/home/u", platform: "linux" } });
    expect(await main(["setup", "vscode"], h.io)).toBe(0);
    expect(h.out()).toContain('"thinking": true');
    expect(h.out()).toContain('"id": "subq-savant-1.4"');
    expect(h.out()).not.toContain('"id": "subq-savant-latest"');
    expect(h.out()).toContain("/home/u/.config/Code/User/chatLanguageModels.json");
  });

  it("codex prints the catalog command and the provider block", async () => {
    const h = harness({ io: { homeDir: "/Users/me" } });
    expect(await main(["setup", "codex"], h.io)).toBe(0);
    const out = h.out();
    expect(out).toContain('wire_api = "responses"');
    expect(out).toContain('env_key = "SUBQ_API_KEY"');
    expect(out).toContain('model = "subq-savant-1.4"');
    expect(out).toContain('.slug = "subq-savant-1.4"');
    expect(out).toContain('model_catalog_json = "/Users/me/.codex/subq-models.json"');
    expect(out).toContain(PINNED_EXPLANATION);
  });

  it("codex --write shows a diff, asks y/N, keeps a .bak", async () => {
    const home = mkdtempSync(join(tmpdir(), "subq-home-"));
    mkdirSync(join(home, ".codex"));
    const path = join(home, ".codex", "config.toml");
    const original = 'model = "gpt-x"\napproval_policy = "never"\n\n[profiles.fast]\nmodel = "y"\n';
    writeFileSync(path, original);

    const no = harness({ stdin: "n\n", io: { homeDir: home, stdinIsTTY: true } });
    expect(await main(["setup", "codex", "--write"], no.io)).toBe(0);
    expect(no.out()).toContain('- model = "gpt-x"');
    expect(no.out()).toContain("Not written");
    expect(readFileSync(path, "utf8")).toBe(original);

    const yes = harness({ stdin: "y\n", io: { homeDir: home, stdinIsTTY: true } });
    expect(await main(["setup", "codex", "--write"], yes.io)).toBe(0);
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(original);
    const written = readFileSync(path, "utf8");
    expect(written.startsWith('model = "subq-savant-1.4"\n')).toBe(true);
    expect(written).toContain('approval_policy = "never"');
    expect(written).toContain('[profiles.fast]\nmodel = "y"');
    expect(written).toContain("[model_providers.subq]");
  });

  it("--write keeps a private file private: the .bak and the new file get its mode, and no temp file is left", async () => {
    const home = mkdtempSync(join(tmpdir(), "subq-home-"));
    mkdirSync(join(home, ".codex"));
    const path = join(home, ".codex", "config.toml");
    writeFileSync(path, 'model = "gpt-x"\n[mcp_servers.x]\nenv = { TOKEN = "t" }\n', { mode: 0o600 });
    chmodSync(path, 0o600);
    const h = harness({ io: { homeDir: home } });
    expect(await main(["setup", "codex", "--write", "--yes"], h.io)).toBe(0);
    expect(statSync(`${path}.bak`).mode & 0o777).toBe(0o600);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(home, ".codex")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("codex --write without a terminal needs --yes", async () => {
    const home = mkdtempSync(join(tmpdir(), "subq-home-"));
    const h = harness({ io: { homeDir: home } });
    expect(await main(["setup", "codex", "--write"], h.io)).toBe(2);
    expect(existsSync(join(home, ".codex", "config.toml"))).toBe(false);
    const ok = harness({ io: { homeDir: home } });
    expect(await main(["setup", "codex", "--write", "--yes"], ok.io)).toBe(0);
    expect(existsSync(join(home, ".codex", "config.toml"))).toBe(true);
  });

  it("vscode --write sets the SubQ group's models and hides the apiKey line in the diff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subq-vsc-"));
    const path = join(dir, "chatLanguageModels.json");
    const original = JSON.stringify([{ name: "SubQ", vendor: "customoai", apiKey: "${input:chat.lm.secret.abc}", models: [] }], null, 2) + "\n";
    writeFileSync(path, original);
    const h = harness({ stdin: "y\n", io: { stdinIsTTY: true } });
    expect(await main(["setup", "vscode", "--write", "--config", path], h.io)).toBe(0);
    expect(h.out()).not.toContain("chat.lm.secret");
    const written = JSON.parse(readFileSync(path, "utf8"));
    expect(written[0].models[0]).toMatchObject({ id: "subq-savant-1.4", thinking: true });
    expect(written[0].apiKey).toBe("${input:chat.lm.secret.abc}");
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(original);
  });

  it("vscode --write without a SubQ group → 2 with a fix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subq-vsc-"));
    const path = join(dir, "chatLanguageModels.json");
    writeFileSync(path, "[]\n");
    const h = harness({ io: { stdinIsTTY: true } });
    expect(await main(["setup", "vscode", "--write", "--config", path, "--yes"], h.io)).toBe(2);
    expect(h.err()).toContain("SubQ");
  });

  it("mergeCodexToml replaces an old subq table and is idempotent", () => {
    const old = 'model = "a"\n\n[model_providers.subq]\nname = "old"\nbase_url = "x"\n\n[other]\nk = 1\n';
    const once = mergeCodexToml(old, "/h");
    expect(once).not.toContain('name = "old"');
    expect(once).toContain("[other]\nk = 1");
    expect(mergeCodexToml(once, "/h")).toBe(once);
  });

  it("setVscodeModels finds a SubQ key or named group", () => {
    const root = { groups: { SubQ: { models: [] } } };
    expect(setVscodeModels(root, vscodeModels())).toBe(true);
    expect((root.groups.SubQ.models as unknown[]).length).toBe(1);
    expect(setVscodeModels({ other: [] }, vscodeModels())).toBe(false);
  });

  it("lineDiff marks changes", () => {
    expect(lineDiff("a\nb\n", "a\nc\n")).toBe("  a\n- b\n+ c\n");
  });
});

describe("doctor", () => {
  const okFetch = (date = new Date()) =>
    vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "subq-savant-1.4" }, { id: "subq-snap-1.3" }] }), { status: 200, headers: { date: date.toUTCString() } }));

  it("all good → 0", async () => {
    const h = harness({ env: withKey, io: { fetch: okFetch() as unknown as typeof fetch, nodeVersion: "24.1.0" } });
    expect(await main(["doctor"], h.io)).toBe(0);
    expect(h.out()).toContain("2 models");
    expect(h.out()).toContain("All good");
  });

  it("no key → 3, still checks reachability", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 401, headers: { date: new Date().toUTCString() } }));
    const h = harness({ io: { fetch: f as unknown as typeof fetch, nodeVersion: "22.0.0" } });
    expect(await main(["doctor"], h.io)).toBe(3);
    expect(h.out()).toContain("is reachable");
    expect(h.out()).toContain("fix:");
  });

  it("refused key → 3", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ error: { code: "invalid_api_key", message: "bad" } }), { status: 401 }));
    const h = harness({ env: withKey, io: { fetch: f as unknown as typeof fetch, nodeVersion: "22.0.0" } });
    expect(await main(["doctor"], h.io)).toBe(3);
  });

  it("network failure → 5 with a fix", async () => {
    const f = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const h = harness({ env: withKey, io: { fetch: f as unknown as typeof fetch, nodeVersion: "22.0.0" } });
    expect(await main(["doctor"], h.io)).toBe(5);
    expect(h.out()).toContain("internet connection");
  });

  it("old Node → 1", async () => {
    const h = harness({ env: withKey, io: { fetch: okFetch() as unknown as typeof fetch, nodeVersion: "20.11.0" } });
    expect(await main(["doctor"], h.io)).toBe(1);
    expect(h.out()).toContain("Node 22 or later");
  });

  it("clock drift is a warning", async () => {
    const h = harness({ env: withKey, io: { fetch: okFetch(new Date(Date.now() - 10 * 60_000)) as unknown as typeof fetch, nodeVersion: "22.0.0" } });
    expect(await main(["doctor", "--json"], h.io)).toBe(0);
    const clock = JSON.parse(h.out()).checks.find((c: { name: string }) => c.name === "clock");
    expect(clock).toMatchObject({ ok: true, warning: true });
    expect(clock.detail).toContain("ahead of");
  });
});
