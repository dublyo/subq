// packContext (SPEC §8): turn files, folders and glob patterns into one long-context prompt.
// Node-only module (node:fs/promises, node:path, process.cwd()).
//
// Output format: each file appears as `=== path/to/file.ts ===` followed by its contents, paths
// relative to the common root of the inputs, sorted by path so the same folder always gives the
// same text (good for Chat's prompt cache).
//
// Globs are matched by a small built-in matcher on top of our own directory walk rather than
// `fs.glob`: the walk has to prune ignored folders (node_modules, .gitignore'd build output) and
// read nested .gitignore/.subqignore files anyway, and `fs.glob` prints an ExperimentalWarning
// on Node 22.
import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ignore, { type Ignore } from "ignore";
import { estimateTokens } from "../cost";

/** Default token budget: below Savant's 4M context, leaving room for the question and the answer. */
export const DEFAULT_PACK_MAX_TOKENS = 3_800_000;
/** Default per-file size limit: 2 MiB. */
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Bytes checked for a NUL byte when deciding whether a file is binary. */
const BINARY_SNIFF_BYTES = 8 * 1024;
/** Files read at the same time. */
const READ_CONCURRENCY = 32;

/** Why a path was left out of the packed text. */
export type PackSkipReason =
  /** Matched a .gitignore or .subqignore rule. */
  | "ignored"
  /** On the always-skip list: node_modules, .git, build folders, lock files, ignore files. */
  | "excluded"
  /** Looks like a secret (.env*, *.pem, *.key, id_rsa*, .npmrc, .ssh/, ...). `includeSecrets: true` keeps it. */
  | "secret"
  /** A NUL byte in the first 8 KB. */
  | "binary"
  /** Bigger than `maxFileBytes`. */
  | "too-large"
  /** Left out to stay within `maxTokens` (largest files go first). */
  | "budget"
  /** A symlink to a folder (not followed, to avoid loops), or to a file outside the input folders. */
  | "symlink"
  /** The input path does not exist. */
  | "not-found"
  /** Could not be read (permissions, vanished mid-walk, ...). */
  | "unreadable";

export interface PackOptions {
  /** Token budget for the packed text (estimated). Default 3,800,000. */
  maxTokens?: number;
  /** Skip files larger than this. Default 2 MiB. */
  maxFileBytes?: number;
  /** Keep files that look like secrets. Default false; the CLI never sets it. */
  includeSecrets?: boolean;
  /** Base folder for relative inputs. Default `process.cwd()`. */
  cwd?: string;
}

export interface PackedFile {
  /** Path relative to the common root, with forward slashes (as in the `===` header). */
  path: string;
  /** File size in bytes. */
  bytes: number;
  /** Estimated tokens this file adds to the text, header included. */
  estTokens: number;
}

export interface SkippedPath {
  /** Path relative to the common root (folders end with `/`), or the input as given for `not-found`. */
  path: string;
  reason: PackSkipReason;
}

export interface PackResult {
  /** The packed text. Empty when nothing was packed. */
  text: string;
  /** Packed files, sorted by path. */
  files: PackedFile[];
  /** Skipped paths with reasons, sorted by path. */
  skipped: SkippedPath[];
  /** Estimated tokens of `text`. */
  estTokens: number;
  /** Absolute common root the paths are relative to. */
  root: string;
}

// ---------------------------------------------------------------------------
// Always-skip and secret rules
// ---------------------------------------------------------------------------

/** Folders never walked into (dependencies, VCS data, build and cache output). */
const SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", ".next", ".nuxt", ".output",
  ".svelte-kit", ".vercel", ".netlify", ".wrangler", ".turbo", ".cache", ".parcel-cache", "coverage",
  ".nyc_output", "target", "__pycache__", ".pytest_cache", ".mypy_cache", ".venv", "venv", ".tox",
  ".gradle", "Pods", "DerivedData", ".build", "bower_components", "jspm_packages",
]);

/** Lock files, the ignore files themselves and OS litter, never packed. */
const SKIP_FILES = new Set([
  ".gitignore", ".subqignore",
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "deno.lock", "Cargo.lock", "Gemfile.lock", "poetry.lock", "Pipfile.lock", "composer.lock", "go.sum",
  "uv.lock", "Package.resolved", "flake.lock", ".DS_Store", "Thumbs.db",
]);

function isExcludedFile(name: string): boolean {
  return SKIP_FILES.has(name) || name.toLowerCase().endsWith(".lock");
}

/** Exact file names that hold credentials. */
const SECRET_FILES = new Set([
  ".npmrc", ".yarnrc.yml", ".pypirc", ".netrc", "_netrc", ".git-credentials", ".pgpass", ".htpasswd", ".dockercfg",
]);
/** Folder names that hold credentials (home-folder config dirs). */
const SECRET_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".gcloud"]);
/** Key and certificate stores. */
const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".p8", ".jks", ".keystore", ".ppk"];

/**
 * Names that look like secrets (SPEC §8): `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.p8`,
 * `*.jks`, `*.keystore`, `*.ppk`, SSH keys (`id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`),
 * `credentials*`, credential files (`.npmrc`, `.netrc`, `.git-credentials`, `.pypirc`,
 * `.pgpass`, ...), credential folders (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, ...), and
 * names containing `secret` or `keys`. Case-insensitive. Applied to file and folder names alike.
 */
export function isSecretName(name: string): boolean {
  const n = name.toLowerCase();
  return (
    n.startsWith(".env") ||
    SECRET_EXTENSIONS.some((ext) => n.endsWith(ext)) ||
    /^id_(rsa|dsa|ecdsa|ed25519)/.test(n) ||
    n.startsWith("credentials") ||
    SECRET_FILES.has(n) ||
    SECRET_DIRS.has(n) ||
    n.includes("secret") ||
    n.includes("keys")
  );
}

/** The GitHub CLI's token file, `gh/hosts.yml`. */
function isGhHosts(abs: string): boolean {
  return basename(abs).toLowerCase() === "hosts.yml" && basename(dirname(abs)).toLowerCase() === "gh";
}

/**
 * A relative path is secret when any of its segments is (or it is `gh/hosts.yml`). Only the
 * part below the input folder counts, so a project that lives under `~/secrets/` still packs.
 */
function isSecretRelPath(rel: string): boolean {
  return rel.split(/[\\/]+/).filter(Boolean).some(isSecretName) || isGhHosts(rel);
}

/** True when `child` is `parent` or inside it. */
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// ---------------------------------------------------------------------------
// Glob matching
// ---------------------------------------------------------------------------

const GLOB_CHARS = /[*?[\]{}]/;

/** True when the input contains glob syntax (`*`, `?`, `[...]`, `{a,b}`). */
export function isGlob(input: string): boolean {
  return GLOB_CHARS.test(input);
}

/**
 * Convert a glob (forward slashes) to a RegExp over forward-slash relative paths.
 * Supports `**` (any number of folders), `*`, `?`, `[abc]`/`[!abc]` and `{a,b}` (nestable).
 * `*` also matches names starting with a dot.
 */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` matches zero or more folders; a trailing `**` matches everything below.
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end === -1) {
        re += "\\[";
      } else {
        let cls = glob.slice(i + 1, end);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        re += "[" + cls.replace(/\\/g, "\\\\") + "]";
        i = end;
      }
    } else if (c === "{") {
      braces++;
      re += "(?:";
    } else if (c === "}" && braces > 0) {
      braces--;
      re += ")";
    } else if (c === "," && braces > 0) {
      re += "|";
    } else {
      re += c.replace(/[.+^$()|\\{}\]]/g, "\\$&");
    }
  }
  return new RegExp("^" + re + "$");
}

/** Split a glob into the static folder before the first glob segment and the pattern after it. */
function splitGlob(pattern: string): { base: string; rest: string } {
  const parts = pattern.replace(/\\/g, "/").split("/");
  const staticParts: string[] = [];
  while (parts.length > 0 && !isGlob(parts[0]!)) staticParts.push(parts.shift()!);
  const base = staticParts.join("/") || (pattern.startsWith("/") ? "/" : ".");
  return { base, rest: parts.join("/") };
}

// ---------------------------------------------------------------------------
// .gitignore / .subqignore
// ---------------------------------------------------------------------------

const IGNORE_FILES = [".gitignore", ".subqignore"] as const;

interface IgnoreLevel {
  dir: string;
  ig: Ignore;
}

const toPosix = (p: string) => (sep === "/" ? p : p.split(sep).join("/"));

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Loads ignore rules per folder and answers "is this path ignored?" the way git does for nested
 * ignore files: rules from every folder between the top folder and the path apply, deeper rules win.
 */
class IgnoreRules {
  private readonly perDir = new Map<string, Promise<Ignore | null>>();
  private readonly gitRoots = new Map<string, Promise<string | undefined>>();

  /** Rules defined in `dir` itself (both ignore files merged), or null if it has none. */
  private rulesIn(dir: string): Promise<Ignore | null> {
    let p = this.perDir.get(dir);
    if (!p) {
      p = (async () => {
        let ig: Ignore | null = null;
        for (const name of IGNORE_FILES) {
          try {
            const content = await readFile(join(dir, name), "utf8");
            ig ??= ignore();
            ig.add(content);
          } catch {
            // No such ignore file here.
          }
        }
        return ig;
      })();
      this.perDir.set(dir, p);
    }
    return p;
  }

  /** The nearest folder at or above `dir` that contains `.git`, if any. */
  gitRoot(dir: string): Promise<string | undefined> {
    let p = this.gitRoots.get(dir);
    if (!p) {
      p = (async () => {
        if (await exists(join(dir, ".git"))) return dir;
        const parent = dirname(dir);
        return parent === dir ? undefined : this.gitRoot(parent);
      })();
      this.gitRoots.set(dir, p);
    }
    return p;
  }

  /**
   * The folder whose ignore files apply first for paths under `start`: the git repository root if
   * `start` is inside one (so a repo's root .gitignore applies when packing a subfolder), else `start`.
   */
  async topFor(start: string): Promise<string> {
    return (await this.gitRoot(start)) ?? start;
  }

  /** Rule levels from `top` down to `dir` (inclusive). `dir` must be `top` or below it. */
  async chain(top: string, dir: string): Promise<IgnoreLevel[]> {
    const dirs: string[] = [];
    let d = dir;
    for (;;) {
      dirs.unshift(d);
      if (d === top) break;
      const parent = dirname(d);
      if (parent === d) break;
      d = parent;
    }
    const levels: IgnoreLevel[] = [];
    for (const dd of dirs) {
      const ig = await this.rulesIn(dd);
      if (ig) levels.push({ dir: dd, ig });
    }
    return levels;
  }

  /** Is `abs` (a file, or a folder when `isDir`) ignored by the given rule levels? */
  static isIgnored(levels: IgnoreLevel[], abs: string, isDir: boolean): boolean {
    let ignored = false;
    for (const { dir, ig } of levels) {
      const rel = toPosix(relative(dir, abs));
      if (!rel || rel.startsWith("..")) continue;
      const r = ig.test(isDir ? rel + "/" : rel);
      if (r.ignored) ignored = true;
      else if (r.unignored) ignored = false;
    }
    return ignored;
  }
}

// ---------------------------------------------------------------------------
// Walking
// ---------------------------------------------------------------------------

interface Candidate {
  abs: string;
  bytes: number;
}

interface WalkState {
  rules: IgnoreRules;
  includeSecrets: boolean;
  maxFileBytes: number;
  /** Candidate files keyed by absolute path (dedupes overlapping inputs). */
  files: Map<string, Candidate>;
  /** Skips keyed by absolute path (folders end with a separator marker). */
  skipped: Map<string, { abs: string; isDir: boolean; reason: PackSkipReason }>;
  /** Real paths of the input folders: a symlinked file is packed only if it points inside one. */
  roots: string[];
}

function skip(state: WalkState, abs: string, isDir: boolean, reason: PackSkipReason): void {
  const key = isDir ? abs + sep : abs;
  if (!state.skipped.has(key)) state.skipped.set(key, { abs, isDir, reason });
}

/**
 * Checks shared by walked and explicitly named files: lock files, secrets, ignore rules and size.
 * Returns the reason to skip, or undefined to keep it as a candidate.
 */
function fileSkipReason(state: WalkState, abs: string, size: number, levels: IgnoreLevel[]): PackSkipReason | undefined {
  const name = basename(abs);
  if (isExcludedFile(name)) return "excluded";
  if (!state.includeSecrets && (isSecretName(name) || isGhHosts(abs))) return "secret";
  if (IgnoreRules.isIgnored(levels, abs, false)) return "ignored";
  if (size > state.maxFileBytes) return "too-large";
  return undefined;
}

/**
 * Walk `dir` recursively. With `match`, only files whose path relative to `matchBase` matches are
 * considered, and only those files are reported as skipped (a glob should not list unrelated paths).
 */
async function walk(
  state: WalkState,
  top: string,
  dir: string,
  match?: { base: string; re: RegExp },
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    if (!match) skip(state, dir, true, "unreadable");
    return;
  }
  const levels = await state.rules.chain(top, dir);
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const subdirs: string[] = [];
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    let size = -1;
    let linkTarget: string | undefined;

    if (entry.isSymbolicLink()) {
      try {
        const s = await stat(abs);
        isDir = s.isDirectory();
        isFile = s.isFile();
        size = s.size;
        if (isFile) linkTarget = await realpath(abs);
      } catch {
        continue; // Broken link: nothing to pack.
      }
      if (isDir) {
        if (!match) skip(state, abs, true, "symlink");
        continue;
      }
    }

    if (isDir) {
      let reason: PackSkipReason | undefined;
      if (SKIP_DIRS.has(entry.name)) reason = "excluded";
      else if (!state.includeSecrets && isSecretName(entry.name)) reason = "secret";
      else if (IgnoreRules.isIgnored(levels, abs, true)) reason = "ignored";
      if (reason) {
        if (!match) skip(state, abs, true, reason);
      } else {
        subdirs.push(abs);
      }
      continue;
    }
    if (!isFile) continue; // Sockets, FIFOs, devices.

    if (match && !match.re.test(toPosix(relative(match.base, abs)))) continue;
    if (linkTarget !== undefined) {
      // A link must not pull in a file from outside the folders being packed, and the secret
      // check applies to where it points, not only to the link's own name.
      const target = linkTarget;
      const root = state.roots.find((r) => isInside(r, target));
      if (root === undefined) {
        skip(state, abs, false, "symlink");
        continue;
      }
      if (!state.includeSecrets && isSecretRelPath(relative(root, target))) {
        skip(state, abs, false, "secret");
        continue;
      }
    }
    if (size < 0) {
      try {
        size = (await stat(abs)).size;
      } catch {
        skip(state, abs, false, "unreadable");
        continue;
      }
    }
    const reason = fileSkipReason(state, abs, size, levels);
    if (reason) skip(state, abs, false, reason);
    else state.files.set(abs, { abs, bytes: size });
  }

  for (const sub of subdirs) await walk(state, top, sub, match);
}

/** Longest common folder of absolute paths. */
function commonRoot(dirs: string[]): string {
  if (dirs.length === 0) return process.cwd();
  let root = dirs[0]!;
  for (const d of dirs.slice(1)) {
    while (root !== d && !d.startsWith(root.endsWith(sep) ? root : root + sep)) {
      const parent = dirname(root);
      if (parent === root) break;
      root = parent;
    }
  }
  return root;
}

/** Run `fn` over items with at most `limit` in flight, keeping result order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function hasNul(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < end; i++) if (bytes[i] === 0) return true;
  return false;
}

/** One file's block in the packed text, ending with a blank line. */
function fileBlock(path: string, content: string): string {
  return `=== ${path} ===\n${content}${content.endsWith("\n") ? "" : "\n"}\n`;
}

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// ---------------------------------------------------------------------------
// packContext
// ---------------------------------------------------------------------------

/**
 * Pack files, folders and glob patterns into one text for a long-context request (SPEC §8).
 *
 * - Skips .gitignore/.subqignore matches, node_modules, .git, build folders, lock files,
 *   binary files (NUL in the first 8 KB) and files over `maxFileBytes`.
 * - Skips secrets (reason `"secret"`) unless `includeSecrets: true`.
 * - Stays within `maxTokens` by leaving out the largest files first (reason `"budget"`).
 * - Sorted by path; each file is headed `=== path ===`.
 */
export async function packContext(inputs: string | string[], opts: PackOptions = {}): Promise<PackResult> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const maxTokens = opts.maxTokens ?? DEFAULT_PACK_MAX_TOKENS;
  const state: WalkState = {
    rules: new IgnoreRules(),
    includeSecrets: opts.includeSecrets === true,
    maxFileBytes: opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    files: new Map(),
    skipped: new Map(),
    roots: [],
  };
  const addRoot = async (dir: string) => {
    try {
      state.roots.push(await realpath(dir));
    } catch {
      state.roots.push(dir);
    }
  };
  const notFound: SkippedPath[] = [];
  const bases: string[] = [];
  const list = (Array.isArray(inputs) ? inputs : [inputs]).filter((s) => s.trim() !== "");

  for (const input of list) {
    if (isGlob(input)) {
      const { base, rest } = splitGlob(input);
      const absBase = isAbsolute(base) ? base : resolve(cwd, base);
      let ok = false;
      try {
        ok = (await stat(absBase)).isDirectory();
      } catch {
        ok = false;
      }
      if (!ok) {
        notFound.push({ path: input, reason: "not-found" });
        continue;
      }
      bases.push(absBase);
      await addRoot(absBase);
      const top = await state.rules.topFor(absBase);
      await walk(state, top, absBase, { base: absBase, re: globToRegExp(rest) });
      continue;
    }

    const abs = resolve(cwd, input);
    let s: Stats;
    try {
      s = await stat(abs);
    } catch {
      notFound.push({ path: input, reason: "not-found" });
      continue;
    }
    if (s.isDirectory()) {
      bases.push(abs);
      await addRoot(abs);
      await walk(state, await state.rules.topFor(abs), abs);
    } else if (s.isFile()) {
      // An explicitly named file still goes through every rule ("skipped every time").
      const parent = dirname(abs);
      bases.push(parent);
      const levels = await state.rules.chain(await state.rules.topFor(parent), parent);
      const reason = fileSkipReason(state, abs, s.size, levels);
      if (reason) skip(state, abs, false, reason);
      else state.files.set(abs, { abs, bytes: s.size });
    }
  }

  const root = commonRoot(bases);
  const display = (abs: string, isDir = false) => {
    const rel = toPosix(relative(root, abs)) || basename(abs);
    return isDir ? rel + "/" : rel;
  };

  // Read candidates, dropping binary and unreadable files.
  const candidates = [...state.files.values()];
  type ReadResult = { c: Candidate; content: string } | { c: Candidate; reason: "binary" | "unreadable" };
  const read = await mapLimit(candidates, READ_CONCURRENCY, async (c): Promise<ReadResult> => {
    try {
      const bytes = await readFile(c.abs);
      if (hasNul(bytes)) return { c, reason: "binary" };
      const content = new TextDecoder("utf-8").decode(bytes);
      return { c, content };
    } catch {
      return { c, reason: "unreadable" };
    }
  });

  interface Block extends PackedFile {
    block: string;
  }
  const blocks: Block[] = [];
  for (const r of read) {
    if ("reason" in r) {
      skip(state, r.c.abs, false, r.reason);
      continue;
    }
    const path = display(r.c.abs);
    const block = fileBlock(path, r.content);
    blocks.push({ path, bytes: r.c.bytes, estTokens: estimateTokens(block), block });
  }

  // Budget: leave out the largest files first until the sum fits. Since estimateTokens rounds up
  // per block, the sum is an upper bound on the estimate of the joined text.
  let total = blocks.reduce((n, b) => n + b.estTokens, 0);
  const dropped = new Set<Block>();
  if (total > maxTokens) {
    const largestFirst = [...blocks].sort((a, b) => b.estTokens - a.estTokens || byPath(a, b));
    for (const b of largestFirst) {
      if (total <= maxTokens) break;
      dropped.add(b);
      total -= b.estTokens;
    }
  }

  const kept = blocks.filter((b) => !dropped.has(b)).sort(byPath);
  // Blocks end with a blank line; drop the very last newline so the text ends with exactly one.
  const joined = kept.map((b) => b.block).join("");
  const text = joined.endsWith("\n\n") ? joined.slice(0, -1) : joined;

  const skipped: SkippedPath[] = [
    ...[...state.skipped.values()].map((s) => ({ path: display(s.abs, s.isDir), reason: s.reason })),
    ...[...dropped].map((b) => ({ path: b.path, reason: "budget" as const })),
    ...notFound,
  ].sort(byPath);

  return {
    text,
    files: kept.map(({ path, bytes, estTokens }) => ({ path, bytes, estTokens })),
    skipped,
    estTokens: estimateTokens(text),
    root,
  };
}
