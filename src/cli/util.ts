// Shared CLI plumbing (SPEC §9): the injectable IO, flag parsing, key handling,
// colour, prompts, exit codes, error reporting and a tiny line diff.
// Node-only (src/cli may use node:*).
import { parseArgs, type ParseArgsConfig } from "node:util";
import {
  isSubqError,
  redactKeys,
  SubqAuthError,
  SubqGuardError,
  SubqPayloadTooLargeError,
  SubqStreamIncompleteError,
  SubqTruncatedError,
  SubqValidationError,
  type SubqError,
} from "../errors";
import type { SubqWarning } from "../types";
import type { CostEstimate } from "../cost";

// ---------------------------------------------------------------------------
// Exit codes (SPEC §9)
// ---------------------------------------------------------------------------

export const EXIT = {
  OK: 0,
  UNEXPECTED: 1,
  USAGE: 2,
  KEY: 3,
  COST_CAP: 4,
  API: 5,
  TRUNCATED: 6,
  STREAM: 7,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** The only place the credit appears in normal use (SPEC §9). Verbatim. */
export const HELP_FOOTER =
  "subq-toolkit by WLN (https://wln.ai) · developed by drhema · unofficial, not affiliated with Subquadratic · want a full SubQ chat app for Mac? https://wln.ai";

export const KEY_URL = "https://console.subq.ai/api-keys";

/** Thrown inside commands to stop with a message and an exit code. */
export class CliExit extends Error {
  constructor(
    message: string,
    readonly exitCode: ExitCode,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "CliExit";
  }
}

export const usageError = (message: string, hint?: string) => new CliExit(message, EXIT.USAGE, hint);

// ---------------------------------------------------------------------------
// The client surface the CLI uses (structural, so tests can inject a fake)
// ---------------------------------------------------------------------------

export interface CliClientOptions {
  apiKey: string;
  strict: boolean;
  savantModel?: string;
  snapModel?: string;
  /** The CLI always turns this on (SPEC §9). */
  fetchRemoteImages: boolean;
  onWarning: (w: SubqWarning) => void;
  baseURL?: string;
}

export interface CliAskOptions {
  system?: string;
  effort?: string;
  maxTokens?: number;
  endpoint?: "chat" | "responses";
  webSearch?: boolean;
  /** Receives streamed text. Tolerates either a plain string or a `{ text | reasoning }` style delta. */
  onDelta?: (delta: unknown, kind?: unknown) => void;
  signal?: AbortSignal;
}

export interface CliAskResult {
  text: string;
  reasoning?: string | null;
  usage?: unknown;
  cost?: CostEstimate | null;
  requestId?: string | null;
  truncated?: boolean;
}

export interface CliFile {
  id: string;
  filename?: string;
  bytes?: number;
  status?: string;
  created_at?: number;
  [k: string]: unknown;
}

export interface CliClient {
  ask(prompt: string, opts?: CliAskOptions): Promise<CliAskResult>;
  decide(request: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<Record<string, unknown>>;
  models: { list(): Promise<unknown> | unknown };
  files: {
    list?(opts?: unknown): Promise<unknown> | unknown;
    listAll?(): AsyncIterable<CliFile>;
    upload(input: string, opts?: unknown): Promise<CliFile>;
    delete(id: string): Promise<unknown>;
    deleteAll(opts: { confirm: true; signal?: AbortSignal }): Promise<unknown>;
  };
}

/** Result of `packContext` (SPEC §8), as the CLI reads it. */
export interface CliPackResult {
  text: string;
  files: Array<{ path: string; bytes: number; estTokens: number }>;
  skipped: Array<{ path: string; reason: string }>;
  estTokens: number;
}

export type CliPackFn = (
  inputs: string | string[],
  opts?: { maxTokens?: number },
) => CliPackResult | Promise<CliPackResult>;

export interface Writer {
  write(chunk: string): unknown;
}

/** Everything a command touches; tests inject fakes. */
export interface CliIO {
  stdout: Writer;
  stderr: Writer;
  /** Any async iterable of chunks (process.stdin, a Readable.from(...) in tests). */
  stdin: AsyncIterable<string | Uint8Array>;
  env: Record<string, string | undefined>;
  /** stdout is a terminal: enables colour (unless NO_COLOR). */
  isTTY: boolean;
  /** stdin is a terminal: enables interactive prompts. Defaults to `isTTY`. */
  stdinIsTTY?: boolean;
  /** Builds the library client (default: createSubq from subq-toolkit/node). */
  createClient: (opts: CliClientOptions) => CliClient | Promise<CliClient>;
  /** Test hook; defaults to `packContext` from subq-toolkit/node. */
  packContext?: CliPackFn;
  /** Used by `doctor` for its raw GET /models. Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Aborted on Ctrl-C. */
  signal?: AbortSignal;
  /** Overrides for `setup --write` paths. */
  homeDir?: string;
  platform?: string;
  /** For `doctor`; defaults to process.versions.node. */
  nodeVersion?: string;
  /** For `doctor`; defaults to Date.now. */
  now?: () => number;
}

export type Command = (argv: string[], io: CliIO) => Promise<number>;

// ---------------------------------------------------------------------------
// Context: redacting writers, colour, warnings
// ---------------------------------------------------------------------------

export interface Colors {
  enabled: boolean;
  bold(s: string): string;
  dim(s: string): string;
  red(s: string): string;
  yellow(s: string): string;
  green(s: string): string;
  cyan(s: string): string;
}

/** Colour only on a TTY, and only when NO_COLOR is not set (https://no-color.org). */
export function colorEnabled(io: Pick<CliIO, "isTTY" | "env">): boolean {
  const noColor = io.env.NO_COLOR;
  return io.isTTY && (noColor === undefined || noColor === "");
}

export function makeColors(enabled: boolean): Colors {
  const wrap = (open: number, close: number) => (s: string) => (enabled ? `\u001b[${open}m${s}\u001b[${close}m` : s);
  return {
    enabled,
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    red: wrap(31, 39),
    yellow: wrap(33, 39),
    green: wrap(32, 39),
    cyan: wrap(36, 39),
  };
}

export interface SharedFlags {
  json: boolean;
  quiet: boolean;
  strict: boolean;
  model?: string;
  apiKey?: string;
}

/** Per-run context: writers that always scrub the key, colours and shared flags. */
export interface Ctx {
  io: CliIO;
  c: Colors;
  flags: SharedFlags;
  /** Write to stdout (key scrubbed). */
  out(s: string): void;
  /** Write to stderr (key scrubbed). */
  err(s: string): void;
  /** Informational stderr line, hidden by --quiet. */
  info(s: string): void;
  /** A warning line on stderr, hidden by --quiet. */
  warn(s: string): void;
  /** Registers a secret that must never reach the terminal. */
  addSecret(secret: string | undefined): void;
  scrub(s: string): string;
}

export function makeCtx(io: CliIO, flags: SharedFlags): Ctx {
  const secrets = new Set<string>();
  const scrub = (s: string) => {
    let out = s;
    for (const k of secrets) out = redactKeys(out, k);
    return out;
  };
  const c = makeColors(colorEnabled(io));
  const ctx: Ctx = {
    io,
    c,
    flags,
    out: (s) => void io.stdout.write(scrub(s)),
    err: (s) => void io.stderr.write(scrub(s)),
    info: (s) => {
      if (!flags.quiet) io.stderr.write(scrub(s.endsWith("\n") ? s : s + "\n"));
    },
    warn: (s) => {
      if (!flags.quiet) io.stderr.write(scrub(`${c.yellow("warning")}: ${s}${s.endsWith("\n") ? "" : "\n"}`));
    },
    addSecret: (secret) => {
      if (secret) secrets.add(secret);
    },
    scrub,
  };
  ctx.addSecret(flags.apiKey);
  return ctx;
}

/** Forwards library guard warnings to stderr (once per code, the library already dedupes). */
export function warningPrinter(ctx: Ctx): (w: SubqWarning) => void {
  return (w) => ctx.warn(`[${w.code}] ${w.message}`);
}

// ---------------------------------------------------------------------------
// Flag parsing
// ---------------------------------------------------------------------------

type OptionSpec = NonNullable<ParseArgsConfig["options"]>;

/** Flags every command accepts (SPEC §9). */
export const SHARED_OPTIONS: OptionSpec = {
  json: { type: "boolean" },
  model: { type: "string" },
  quiet: { type: "boolean", short: "q" },
  strict: { type: "boolean" },
  "api-key": { type: "string" },
  help: { type: "boolean", short: "h" },
};

export interface Parsed {
  values: Record<string, string | boolean | string[] | boolean[] | undefined>;
  positionals: string[];
  shared: SharedFlags;
  help: boolean;
}

/** `node:util` parseArgs with the shared flags added; any parse problem becomes exit code 2. */
export function parseFlags(argv: string[], options: OptionSpec): Parsed {
  let res: { values: Parsed["values"]; positionals: string[] };
  try {
    res = parseArgs({ args: argv, options: { ...SHARED_OPTIONS, ...options }, allowPositionals: true, strict: true }) as {
      values: Parsed["values"];
      positionals: string[];
    };
  } catch (e) {
    throw usageError((e as Error).message.replace(/^TypeError \[[A-Z_]+\]: /, ""));
  }
  const v = res.values;
  return {
    values: v,
    positionals: res.positionals,
    help: v.help === true,
    shared: {
      json: v.json === true,
      quiet: v.quiet === true,
      strict: v.strict === true,
      model: typeof v.model === "string" ? v.model : undefined,
      apiKey: typeof v["api-key"] === "string" ? (v["api-key"] as string) : undefined,
    },
  };
}

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : []);

/** Parse a non-negative integer flag (accepts 1_000, 1,000 and 32k / 2m suffixes). */
export function intFlag(name: string, raw: string | undefined, fallback: number, opts: { min?: number } = {}): number {
  if (raw === undefined) return fallback;
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(raw.replace(/[_,]/g, "").trim());
  const n = m ? Number(m[1]) * (m[2]?.toLowerCase() === "k" ? 1_000 : m[2]?.toLowerCase() === "m" ? 1_000_000 : 1) : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < (opts.min ?? 0)) {
    throw usageError(`--${name} must be a whole number${opts.min ? ` of at least ${opts.min}` : ""} (got "${raw}")`);
  }
  return n;
}

export function numFlag(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw.replace(/^\$/, ""));
  if (!Number.isFinite(n) || n < 0) throw usageError(`--${name} must be a positive number (got "${raw}")`);
  return n;
}

/** Split a comma list, trimming blanks. */
export function commaList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// API key (SPEC §9): env first, --api-key with a warning, never printed
// ---------------------------------------------------------------------------

export interface KeyInfo {
  key: string;
  source: "--api-key" | "SUBQ_API_KEY" | "SUBQUADRATIC_API_KEY";
}

export function findKey(ctx: Ctx): KeyInfo | undefined {
  const flagKey = ctx.flags.apiKey?.trim();
  if (flagKey) return { key: flagKey, source: "--api-key" };
  const env = ctx.io.env;
  const a = env.SUBQ_API_KEY?.trim();
  if (a) return { key: a, source: "SUBQ_API_KEY" };
  const b = env.SUBQUADRATIC_API_KEY?.trim();
  if (b) return { key: b, source: "SUBQUADRATIC_API_KEY" };
  return undefined;
}

export const MISSING_KEY_HINT = `Set SUBQ_API_KEY in your environment (create a key at ${KEY_URL}), e.g.  export SUBQ_API_KEY=...`;

/** Returns the key or throws exit code 3. Warns once when the key came from --api-key. */
export function requireKey(ctx: Ctx): KeyInfo {
  const info = findKey(ctx);
  if (!info) throw new CliExit("No SubQ API key found (looked at SUBQ_API_KEY, then SUBQUADRATIC_API_KEY).", EXIT.KEY, MISSING_KEY_HINT);
  ctx.addSecret(info.key);
  if (info.source === "--api-key") {
    ctx.warn("--api-key can end up in your shell history. Prefer the SUBQ_API_KEY environment variable.");
  }
  return info;
}

/** Show a key's prefix only (doctor). */
export function keyPrefix(key: string): string {
  if (key.length < 16) return `(${key.length} characters, too short to show a prefix)`;
  return `${key.slice(0, 6)}… (${key.length} characters)`;
}

/** Build the library client with the CLI's settings. */
export async function buildClient(ctx: Ctx, key: KeyInfo, extra: Partial<CliClientOptions> = {}): Promise<CliClient> {
  const baseURL = ctx.io.env.SUBQ_BASE_URL?.trim() || undefined;
  return await ctx.io.createClient({
    apiKey: key.key,
    strict: ctx.flags.strict,
    fetchRemoteImages: true,
    onWarning: warningPrinter(ctx),
    ...(baseURL ? { baseURL } : {}),
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// stdin helpers and prompts
// ---------------------------------------------------------------------------

const decoder = new TextDecoder();
const chunkText = (c: string | Uint8Array) => (typeof c === "string" ? c : decoder.decode(c, { stream: true }));

/** Read all of stdin as text. */
export async function readAll(stdin: AsyncIterable<string | Uint8Array>): Promise<string> {
  let text = "";
  for await (const chunk of stdin) text += chunkText(chunk);
  return text;
}

/** Read one line of stdin (without the newline). Empty string at end of input. */
export async function readLine(stdin: AsyncIterable<string | Uint8Array>): Promise<string> {
  let text = "";
  const it = stdin[Symbol.asyncIterator]();
  while (true) {
    const { value, done } = await it.next();
    if (done) break;
    text += chunkText(value);
    const nl = text.indexOf("\n");
    if (nl >= 0) return text.slice(0, nl).replace(/\r$/, "");
  }
  return text.replace(/\r?\n$/, "");
}

/** Ask a y/N question on stderr; anything but y/yes is a no. */
export async function confirm(ctx: Ctx, question: string): Promise<boolean> {
  ctx.err(`${question} [y/N] `);
  const answer = (await readLine(ctx.io.stdin)).trim().toLowerCase();
  return answer === "y" || answer === "yes";
}

export const isInteractive = (io: CliIO) => io.stdinIsTTY ?? io.isTTY;

/**
 * Remove terminal control characters (ESC sequences, OSC clipboard/title writes, C1 codes,
 * carriage returns) from untrusted text such as model output, keeping newlines and tabs.
 */
export function stripControlChars(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export const fmtInt = (n: number) => Math.round(n).toLocaleString("en-US");

export function fmtUsd(n: number): string {
  if (n === 0) return "$0.00";
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.0001) return `$${n.toFixed(4)}`;
  return `$${n.toPrecision(2)}`;
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

/** "$0.0123" or "$0.0100–$0.0200 (approximate)". */
export function fmtCost(cost: CostEstimate | null | undefined): string {
  if (!cost) return "unknown";
  if (cost.range) return `${fmtUsd(cost.range.min)}–${fmtUsd(cost.range.max)} (approximate)`;
  return fmtUsd(cost.usd);
}

/** Pull input/output token counts out of Chat, Responses or Decisions usage. */
export function usageTokens(usage: unknown): { input: number; output: number } | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" ? v : 0);
  if ("prompt_tokens" in u || "completion_tokens" in u) return { input: n(u.prompt_tokens), output: n(u.completion_tokens) };
  if ("input_tokens" in u || "output_tokens" in u) return { input: n(u.input_tokens), output: n(u.output_tokens) };
  return undefined;
}

export function printJson(ctx: Ctx, value: unknown): void {
  ctx.out(JSON.stringify(value, null, 2) + "\n");
}

/** Left-align columns of a small table. */
export function table(rows: string[][]): string {
  const widths: number[] = [];
  for (const r of rows) r.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  return rows.map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join("  ").trimEnd()).join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Errors → exit codes
// ---------------------------------------------------------------------------

/** Map anything thrown to an exit code (SPEC §9 table). */
export function exitCodeFor(err: unknown): ExitCode {
  if (err instanceof CliExit) return err.exitCode;
  if (err instanceof SubqAuthError) return EXIT.KEY;
  if (err instanceof SubqTruncatedError) return EXIT.TRUNCATED;
  if (err instanceof SubqStreamIncompleteError) return EXIT.STREAM;
  if (isSubqError(err)) {
    // Local checks (strict guards, Decisions validation) are a usage problem, not an API failure.
    // So is a payload SubQ never saw (inline_too_large, the Decisions image limit): no status.
    if (err.status === undefined && (err instanceof SubqGuardError || err instanceof SubqValidationError || err instanceof SubqPayloadTooLargeError)) {
      return EXIT.USAGE;
    }
    return EXIT.API;
  }
  return EXIT.UNEXPECTED;
}

function hintFor(err: unknown): string | undefined {
  if (err instanceof CliExit) return err.hint;
  if (err instanceof SubqAuthError) return `The key was refused or is missing. ${MISSING_KEY_HINT}`;
  if (err instanceof SubqTruncatedError) return err.hint;
  if (err instanceof SubqStreamIncompleteError) return "The stream closed before it finished. Try again; if it keeps happening, lower --effort or --max-tokens.";
  if (isSubqError(err)) {
    const e = err as SubqError;
    if (e.status === 402) return "Your SubQ balance is too low. Top up at https://console.subq.ai/billing";
    if (e.status === 429) return "Rate limit reached. Wait a minute and try again.";
    if (e.code === "context_length_exceeded") return "Too much input. Pass fewer paths, or lower --max-tokens.";
    if (e instanceof SubqGuardError) return "Drop --strict to let the toolkit fix this for you.";
  }
  return undefined;
}

/** Print an error (key scrubbed) and return its exit code. */
export function reportError(ctx: Ctx, err: unknown): ExitCode {
  const code = exitCodeFor(err);
  const msg = err instanceof Error ? err.message : String(err);
  ctx.err(`${ctx.c.red("error")}: ${msg}\n`);
  const hint = hintFor(err);
  if (hint) ctx.err(`${ctx.c.dim("fix")}: ${hint}\n`);
  if (code === EXIT.UNEXPECTED && err instanceof Error && err.stack && ctx.io.env.SUBQ_DEBUG) ctx.err(ctx.c.dim(err.stack) + "\n");
  return code;
}

/**
 * Run a command body with shared parsing and error handling.
 * `body` gets the parsed flags and a context; whatever it throws becomes an exit code.
 */
export async function runCommand(
  argv: string[],
  io: CliIO,
  options: OptionSpec,
  help: string,
  body: (p: Parsed, ctx: Ctx) => Promise<number>,
): Promise<number> {
  let ctx = makeCtx(io, { json: false, quiet: false, strict: false });
  let parsed: Parsed;
  try {
    parsed = parseFlags(argv, options);
  } catch (e) {
    const code = reportError(ctx, e);
    ctx.err(`Run with --help for usage.\n`);
    return code;
  }
  ctx = makeCtx(io, parsed.shared);
  if (parsed.help) {
    ctx.out(withFooter(help));
    return EXIT.OK;
  }
  try {
    return await body(parsed, ctx);
  } catch (e) {
    return reportError(ctx, e);
  }
}

export function withFooter(help: string): string {
  return `${help.trimEnd()}\n\n${HELP_FOOTER}\n`;
}

export const SHARED_HELP = `Shared flags:
  --json            Machine-readable output
  --model <id>      Model id (pinned defaults: subq-savant-1.4, subq-snap-1.3)
  --quiet, -q       Only print the result and errors
  --strict          Fail instead of fixing parameters SubQ rejects
  --api-key <key>   Key for this run (prefer SUBQ_API_KEY: flags land in shell history)
  --help, -h        Show help`;

// ---------------------------------------------------------------------------
// A small line diff for `setup --write`
// ---------------------------------------------------------------------------

/** Unified-style line diff (LCS). Lines matching `hide` have their values masked. */
export function lineDiff(before: string, after: string, opts: { context?: number; hide?: RegExp } = {}): string {
  const a = before === "" ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === "" ? [] : after.replace(/\n$/, "").split("\n");
  const n = a.length;
  const m = b.length;
  // LCS table, sized (n+1) x (m+1). Config files are small.
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const ops: Array<{ t: " " | "-" | "+"; s: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) ops.push({ t: " ", s: a[i++]! }), j++;
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) ops.push({ t: "-", s: a[i++]! });
    else ops.push({ t: "+", s: b[j++]! });
  }
  while (i < n) ops.push({ t: "-", s: a[i++]! });
  while (j < m) ops.push({ t: "+", s: b[j++]! });

  const ctxLines = opts.context ?? 3;
  const keep = ops.map(() => false);
  ops.forEach((op, k) => {
    if (op.t === " ") return;
    for (let x = Math.max(0, k - ctxLines); x <= Math.min(ops.length - 1, k + ctxLines); x++) keep[x] = true;
  });
  const mask = (s: string) => (opts.hide && opts.hide.test(s) ? s.replace(/([:=]\s*).*$/, "$1[hidden]") : s);
  const out: string[] = [];
  let skipping = false;
  ops.forEach((op, k) => {
    if (!keep[k]) {
      if (!skipping) out.push("@@");
      skipping = true;
      return;
    }
    skipping = false;
    out.push(`${op.t} ${mask(op.s)}`);
  });
  return out.join("\n") + (out.length ? "\n" : "");
}
