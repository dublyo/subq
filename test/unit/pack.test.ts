// packContext and fileFromPath (SPEC §8, §10.1): ignore rules, secret/binary/size/budget skips,
// stable order, globs. Everything runs on a temp folder; no network.
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { estimateTokens } from "../../src/cost";
import { fileFromPath, mimeFromFilename } from "../../src/node/file";
import { globToRegExp, isSecretName, packContext } from "../../src/node/pack";

// The /node createSubq wraps the main client; replace it with a small class-based fake so the
// test checks only the wrapper (path → File, everything else passed through with `this` intact).
const uploads: { input: unknown; opts: unknown }[] = [];
vi.mock("../../src/client", () => {
  class FakeFiles {
    #calls = 0;
    async upload(input: unknown, opts?: unknown) {
      this.#calls++;
      uploads.push({ input, opts });
      return { id: `file-${this.#calls}`, status: "processed" };
    }
    async list() {
      return this.#calls;
    }
  }
  return {
    createSubq: (o: { apiKey?: string } = {}) => ({ apiKey: o.apiKey, files: new FakeFiles(), ask: async () => "ok" }),
  };
});

let root: string;

async function put(rel: string, content: string | Uint8Array): Promise<void> {
  const abs = join(root, rel);
  await mkdir(join(abs, ".."), { recursive: true });
  await writeFile(abs, content);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "subq-pack-"));
  // A fake repo: `.git` marks the root whose .gitignore applies to subfolders too.
  await mkdir(join(root, "repo", ".git"), { recursive: true });
  await put("repo/.git/config", "[core]\n");
  await put("repo/.gitignore", "*.log\ngenerated/\n");
  await put("repo/.subqignore", "docs/private.md\n");
  await put("repo/src/b.ts", "export const b = 2;\n");
  await put("repo/src/a.ts", "export const a = 1;");
  await put("repo/src/nested/.gitignore", "*.tmp\n!keep.tmp\n");
  await put("repo/src/nested/c.ts", "c");
  await put("repo/src/nested/drop.tmp", "tmp");
  await put("repo/src/nested/keep.tmp", "keep");
  await put("repo/debug.log", "log");
  await put("repo/generated/out.ts", "gen");
  await put("repo/docs/readme.md", "# Docs\n");
  await put("repo/docs/private.md", "private");
  await put("repo/node_modules/pkg/index.js", "module.exports = 1;");
  await put("repo/dist/bundle.js", "bundle");
  await put("repo/package-lock.json", "{}");
  await put("repo/.env", "SUBQ_API_KEY=test-not-a-key");
  await put("repo/.env.local", "X=1");
  await put("repo/certs/server.pem", "-----BEGIN-----");
  await put("repo/id_rsa", "key");
  await put("repo/config/credentials.json", "{}");
  await put("repo/my-secret-notes.txt", "shh");
  await put("repo/secrets/token.txt", "shh");
  await put("repo/image.bin", new Uint8Array([0x89, 0x50, 0x00, 0x47, 0x41]));
  await put("repo/big.txt", "x".repeat(3000));
  await put("repo/report.docx", new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const reasonOf = (r: { skipped: { path: string; reason: string }[] }, path: string) =>
  r.skipped.find((s) => s.path === path)?.reason;

describe("packContext", () => {
  it("packs a folder sorted by path with === headers relative to the root", async () => {
    const r = await packContext(join(root, "repo", "src"));
    expect(r.files.map((f) => f.path)).toEqual(["a.ts", "b.ts", "nested/c.ts", "nested/keep.tmp"]);
    expect(r.text).toBe(
      "=== a.ts ===\nexport const a = 1;\n\n" +
        "=== b.ts ===\nexport const b = 2;\n\n" +
        "=== nested/c.ts ===\nc\n\n" +
        "=== nested/keep.tmp ===\nkeep\n",
    );
    expect(r.estTokens).toBe(estimateTokens(r.text));
    expect(r.root).toBe(join(root, "repo", "src"));
    // Nested .gitignore with a negation.
    expect(reasonOf(r, "nested/drop.tmp")).toBe("ignored");
  });

  it("applies .gitignore, .subqignore and the always-skip list", async () => {
    const r = await packContext("repo", { cwd: root });
    const packed = r.files.map((f) => f.path);
    expect(packed).toContain("docs/readme.md");
    expect(packed).toContain("src/a.ts");
    expect(reasonOf(r, "debug.log")).toBe("ignored");
    expect(reasonOf(r, "generated/")).toBe("ignored");
    expect(reasonOf(r, "docs/private.md")).toBe("ignored");
    expect(reasonOf(r, "node_modules/")).toBe("excluded");
    expect(reasonOf(r, "dist/")).toBe("excluded");
    expect(reasonOf(r, ".git/")).toBe("excluded");
    expect(reasonOf(r, "package-lock.json")).toBe("excluded");
    expect(r.text).not.toContain("module.exports");
  });

  it("skips secrets by default and keeps them with includeSecrets", async () => {
    const r = await packContext(join(root, "repo"));
    for (const p of [".env", ".env.local", "certs/server.pem", "id_rsa", "config/credentials.json", "my-secret-notes.txt", "secrets/"]) {
      expect(reasonOf(r, p), p).toBe("secret");
    }
    expect(r.text).not.toContain("test-not-a-key");

    const all = await packContext(join(root, "repo"), { includeSecrets: true });
    expect(all.files.map((f) => f.path)).toEqual(expect.arrayContaining([".env", "id_rsa", "secrets/token.txt"]));
    expect(all.text).toContain("=== .env ===\nSUBQ_API_KEY=test-not-a-key\n");
  });

  it("skips binary files and files over maxFileBytes", async () => {
    const r = await packContext(join(root, "repo"), { maxFileBytes: 2000 });
    expect(reasonOf(r, "image.bin")).toBe("binary");
    expect(reasonOf(r, "big.txt")).toBe("too-large");
    const r2 = await packContext(join(root, "repo"));
    expect(r2.files.map((f) => f.path)).toContain("big.txt");
  });

  it("drops the largest files first to stay within maxTokens", async () => {
    const full = await packContext(join(root, "repo"));
    const big = full.files.find((f) => f.path === "big.txt")!;
    expect(big.estTokens).toBeGreaterThan(700);
    const limit = full.estTokens - 10;
    const r = await packContext(join(root, "repo"), { maxTokens: limit });
    expect(reasonOf(r, "big.txt")).toBe("budget");
    expect(r.files.map((f) => f.path)).not.toContain("big.txt");
    expect(r.files.length).toBe(full.files.length - 1);
    expect(r.estTokens).toBeLessThanOrEqual(limit);
  });

  it("gives the same text every time, whatever the input order", async () => {
    const a = await packContext([join(root, "repo", "src"), join(root, "repo", "docs")]);
    const b = await packContext([join(root, "repo", "docs"), join(root, "repo", "src")]);
    expect(a.text).toBe(b.text);
    expect(a.files.map((f) => f.path)).toEqual(["docs/readme.md", "src/a.ts", "src/b.ts", "src/nested/c.ts", "src/nested/keep.tmp"]);
    expect(a.root).toBe(join(root, "repo"));
  });

  it("dedupes overlapping inputs and applies the rules to explicit files", async () => {
    const r = await packContext(["repo/src", "repo/src/a.ts", "repo/.env", "repo/debug.log"], { cwd: root });
    expect(r.files.filter((f) => f.path === "src/a.ts")).toHaveLength(1);
    expect(reasonOf(r, ".env")).toBe("secret");
    expect(reasonOf(r, "debug.log")).toBe("ignored");
  });

  it("expands globs", async () => {
    const r = await packContext("repo/**/*.ts", { cwd: root });
    expect(r.files.map((f) => f.path)).toEqual(["src/a.ts", "src/b.ts", "src/nested/c.ts"]);
    // node_modules/dist are pruned, so their files never appear, not even as skipped.
    expect(r.skipped.map((s) => s.path)).not.toContain("node_modules/");
    const braces = await packContext("repo/src/{a,b}.ts", { cwd: root });
    expect(braces.files.map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("reports missing inputs as not-found", async () => {
    const r = await packContext(["repo/nope.ts", "repo/src/a.ts"], { cwd: root });
    expect(reasonOf(r, "repo/nope.ts")).toBe("not-found");
    expect(r.files.map((f) => f.path)).toEqual(["a.ts"]);
  });

  it("returns empty text when nothing is packed", async () => {
    const r = await packContext([], { cwd: root });
    expect(r).toMatchObject({ text: "", files: [], skipped: [], estTokens: 0 });
  });
});

describe("helpers", () => {
  it("isSecretName matches the SPEC patterns", () => {
    for (const n of [".env", ".env.production", "a.pem", "server.KEY", "id_rsa.pub", "cert.p12", "credentials.yml", "mySecret.ts", "apikeys.json"]) {
      expect(isSecretName(n), n).toBe(true);
    }
    for (const n of ["index.ts", "README.md", "environment.ts", "keyboard.ts"]) expect(isSecretName(n), n).toBe(false);
  });

  it("isSecretName also covers other key files, credential files and credential folders", () => {
    for (const n of [
      "id_ed25519", "id_ecdsa.pub", "id_dsa", "AuthKey_ABC123.p8", "cert.pfx", "release.jks", "app.keystore", "putty.ppk",
      ".npmrc", ".git-credentials", ".netrc", ".pypirc", ".pgpass", ".ssh", ".aws", ".gnupg", ".kube", ".docker",
    ]) {
      expect(isSecretName(n), n).toBe(true);
    }
    for (const n of ["identity.ts", "id_card.md", "docker-compose.yml", "Dockerfile"]) expect(isSecretName(n), n).toBe(false);
  });

  it("symlinked files are not followed out of the input folder, and links are checked by their target", async () => {
    const base = await mkdtemp(join(tmpdir(), "subq-pack-link-"));
    try {
      await mkdir(join(base, "outside"), { recursive: true });
      await writeFile(join(base, "outside", "creds_file"), "TOKEN=outside");
      await mkdir(join(base, "proj", "docs"), { recursive: true });
      await mkdir(join(base, "proj", "keys"), { recursive: true });
      await writeFile(join(base, "proj", "keys", "deploy.txt"), "TOKEN=inside");
      await writeFile(join(base, "proj", "real.md"), "real");
      await symlink(join(base, "outside", "creds_file"), join(base, "proj", "docs", "notes.md"));
      await symlink(join(base, "proj", "keys", "deploy.txt"), join(base, "proj", "docs", "deploy.md"));
      await symlink(join(base, "proj", "real.md"), join(base, "proj", "docs", "alias.md"));
      await mkdir(join(base, "proj", "gh"), { recursive: true });
      await writeFile(join(base, "proj", "gh", "hosts.yml"), "oauth_token: x");

      const r = await packContext(".", { cwd: join(base, "proj") });
      expect(r.text).not.toContain("TOKEN=");
      expect(r.text).not.toContain("oauth_token");
      expect(reasonOf(r, "docs/notes.md")).toBe("symlink");
      expect(reasonOf(r, "docs/deploy.md")).toBe("secret");
      expect(reasonOf(r, "gh/hosts.yml")).toBe("secret");
      expect(r.files.map((f) => f.path)).toEqual(expect.arrayContaining(["docs/alias.md", "real.md"]));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("globToRegExp handles **, *, ?, classes and braces", () => {
    expect(globToRegExp("**/*.ts").test("a/b/c.ts")).toBe(true);
    expect(globToRegExp("**/*.ts").test("c.ts")).toBe(true);
    expect(globToRegExp("*.ts").test("a/c.ts")).toBe(false);
    expect(globToRegExp("file?.md").test("file1.md")).toBe(true);
    expect(globToRegExp("[!a]*.md").test("a.md")).toBe(false);
    expect(globToRegExp("*.{ts,tsx}").test("x.tsx")).toBe(true);
    expect(globToRegExp("a.b").test("axb")).toBe(false);
  });
});

describe("fileFromPath", () => {
  it("returns a File with the name and MIME type from the extension", async () => {
    const f = await fileFromPath(join(root, "repo", "docs", "readme.md"));
    expect(f).toBeInstanceOf(Blob);
    expect(f.name).toBe("readme.md");
    expect(f.type).toBe("text/markdown");
    expect(await f.text()).toBe("# Docs\n");
  });

  it("keeps the .docx name and type", async () => {
    const f = await fileFromPath(join(root, "repo", "report.docx"));
    expect(f.name).toBe("report.docx");
    expect(f.type).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(f.size).toBe(4);
  });

  it("maps extensions to MIME types", () => {
    expect(mimeFromFilename("a.PDF")).toBe("application/pdf");
    expect(mimeFromFilename("a.doc")).toBe("application/msword");
    expect(mimeFromFilename("a.ts")).toBe("text/plain");
    expect(mimeFromFilename("a.jsonl")).toBe("application/jsonl");
    expect(mimeFromFilename("a.unknownext")).toBe("application/octet-stream");
  });
});

describe("createSubq from /node", () => {
  it("files.upload accepts a path and passes other inputs through", async () => {
    const { createSubq } = await import("../../src/node/index");
    const subq = createSubq({ apiKey: "test-key" });

    const first = await subq.files.upload(join(root, "repo", "report.docx"), { waitUntilProcessed: false });
    expect(first).toMatchObject({ id: "file-1" });
    const sent = uploads[0]!;
    expect(sent.input).toBeInstanceOf(File);
    expect((sent.input as File).name).toBe("report.docx");
    expect(sent.opts).toEqual({ filename: "report.docx", waitUntilProcessed: false });

    // A caller-chosen filename wins.
    await subq.files.upload(join(root, "repo", "docs", "readme.md"), { filename: "notes.md" });
    expect((uploads[1]!.opts as { filename: string }).filename).toBe("notes.md");

    // Non-string input goes to the main client unchanged.
    const bytes = new Uint8Array([1, 2, 3]);
    await subq.files.upload(bytes, { filename: "x.txt" });
    expect(uploads[2]).toEqual({ input: bytes, opts: { filename: "x.txt" } });

    // Other members keep working (methods stay bound to the real instance).
    expect(await subq.files.list()).toBe(3);
    expect(await (subq as unknown as { ask: () => Promise<string> }).ask()).toBe("ok");
  });

  it("re-exports packContext and fileFromPath", async () => {
    const mod = await import("../../src/node/index");
    expect(mod.packContext).toBe(packContext);
    expect(mod.fileFromPath).toBe(fileFromPath);
  });
});
