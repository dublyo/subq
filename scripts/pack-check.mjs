// Package check (SPEC §10.1): npm pack, install the tarball into an empty temp
// project, then import + require every public entry, check isSubqError across
// entries and module formats, run the bin, and check the packed file list.
// Run with `npm run test:pack` after `npm run build`. Uses no SubQ key and calls no SubQ API.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const failures = [];
const check = (ok, label) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
  if (!ok) failures.push(label);
};

if (!existsSync(join(root, "dist", "index.mjs"))) {
  console.error("pack-check: dist/ is missing. Run `npm run build` first.");
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "subq-pack-"));
try {
  // 1. Pack.
  const packJson = execFileSync(npm, ["pack", "--json", "--pack-destination", work], { cwd: root, encoding: "utf8" });
  const [info] = JSON.parse(packJson);
  const tarball = join(work, info.filename);
  const files = info.files.map((f) => f.path).sort();
  console.log(`packed ${info.filename}: ${files.length} files, ${info.size} bytes`);

  // 2. Packed file list: dist/**, README.md, LICENSE, CHANGELOG.md, package.json only.
  const allowed = (p) => p.startsWith("dist/") || ["README.md", "LICENSE", "CHANGELOG.md", "package.json"].includes(p);
  const extra = files.filter((p) => !allowed(p));
  check(extra.length === 0, `packed files limited to dist/, README.md, LICENSE, CHANGELOG.md, package.json${extra.length ? ` (extra: ${extra.join(", ")})` : ""}`);
  for (const must of ["README.md", "LICENSE", "CHANGELOG.md", "package.json", "dist/index.mjs", "dist/index.cjs", "dist/index.d.mts", "dist/index.d.cts", "dist/decisions.mjs", "dist/decisions.cjs", "dist/decisions.d.mts", "dist/decisions.d.cts", "dist/node.mjs", "dist/node.cjs", "dist/node.d.mts", "dist/node.d.cts", "dist/cli.mjs"]) {
    check(files.includes(must), `tarball contains ${must}`);
  }
  check(!files.some((p) => p.startsWith("research/") || p.startsWith("src/") || p.startsWith("test/") || p.includes(".env")), "no research/, src/, test/ or .env in the tarball");

  // 3. Install into an empty project.
  const app = join(work, "app");
  execFileSync("mkdir", ["-p", app]);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "pack-check-app", version: "0.0.0", private: true }, null, 2));
  execFileSync(npm, ["install", "--no-audit", "--no-fund", "--loglevel=error", tarball], { cwd: app, stdio: "inherit" });

  // 4. ESM import of every entry + cross-entry and cross-format isSubqError.
  writeFileSync(
    join(app, "esm.mjs"),
    `
import { createRequire } from "node:module";
import * as main from "subq-toolkit";
import * as dec from "subq-toolkit/decisions";
import * as node from "subq-toolkit/node";
const require = createRequire(import.meta.url);
const cjsDec = require("subq-toolkit/decisions");
const out = {
  mainCreateSubq: typeof main.createSubq,
  decCreate: typeof dec.createDecisions,
  nodePack: typeof node.packContext,
  nodeFileFromPath: typeof node.fileFromPath,
};
const e = new dec.SubqValidationError("x", { endpoint: "local" });
out.crossEntryIsSubq = main.isSubqError(e);
out.crossEntryInstanceof = e instanceof main.SubqError; // same ESM chunk
const ce = new cjsDec.SubqValidationError("y", { endpoint: "local" });
out.crossFormatIsSubq = main.isSubqError(ce) && dec.isSubqError(ce);
out.plainErrorIsSubq = main.isSubqError(new Error("z"));
let noKey = null;
const saved = { a: process.env.SUBQ_API_KEY, b: process.env.SUBQUADRATIC_API_KEY };
delete process.env.SUBQ_API_KEY; delete process.env.SUBQUADRATIC_API_KEY;
try { main.createSubq({}); } catch (err) { noKey = err.name; }
out.noKeyError = noKey;
console.log(JSON.stringify(out));
`,
  );
  const esm = JSON.parse(execFileSync(process.execPath, ["esm.mjs"], { cwd: app, encoding: "utf8" }));
  check(esm.mainCreateSubq === "function", "import subq-toolkit");
  check(esm.decCreate === "function", "import subq-toolkit/decisions");
  check(esm.nodePack === "function" && esm.nodeFileFromPath === "function", "import subq-toolkit/node");
  check(esm.crossEntryIsSubq === true, "isSubqError across main and /decisions (ESM)");
  check(esm.crossEntryInstanceof === true, "instanceof SubqError across main and /decisions (ESM, shared chunk)");
  check(esm.crossFormatIsSubq === true, "isSubqError on a CJS error from ESM");
  check(esm.plainErrorIsSubq === false, "isSubqError(new Error()) is false");
  check(esm.noKeyError === "SubqAuthError", "createSubq without a key throws SubqAuthError");

  // 5. CJS require of every entry.
  writeFileSync(
    join(app, "cjs.cjs"),
    `
const main = require("subq-toolkit");
const dec = require("subq-toolkit/decisions");
const node = require("subq-toolkit/node");
const e = new dec.SubqGuardError("x", { endpoint: "local", code: "temperature_not_1" });
console.log(JSON.stringify({
  mainCreateSubq: typeof main.createSubq,
  decCreate: typeof dec.createDecisions,
  nodePack: typeof node.packContext,
  crossEntryIsSubq: main.isSubqError(e),
  crossEntryInstanceof: e instanceof main.SubqError,
  q: JSON.stringify(dec.q.yesNo("Spam?")),
}));
`,
  );
  const cjs = JSON.parse(execFileSync(process.execPath, ["cjs.cjs"], { cwd: app, encoding: "utf8" }));
  check(cjs.mainCreateSubq === "function", "require subq-toolkit");
  check(cjs.decCreate === "function", "require subq-toolkit/decisions");
  check(cjs.nodePack === "function", "require subq-toolkit/node");
  check(cjs.crossEntryIsSubq === true, "isSubqError across main and /decisions (CJS)");
  check(cjs.crossEntryInstanceof === true, "instanceof SubqError across main and /decisions (CJS, shared chunk)");
  check(cjs.q === JSON.stringify({ type: "noul", instructions: "Spam?" }), "q.yesNo works from CJS");

  // 6. The bin.
  const bin = join(app, "node_modules", ".bin", process.platform === "win32" ? "subq-toolkit.cmd" : "subq-toolkit");
  check(existsSync(bin), "bin subq-toolkit is linked");
  const help = execFileSync(bin, ["--help"], { cwd: app, encoding: "utf8", env: { ...process.env, SUBQ_API_KEY: "", NO_COLOR: "1" } });
  check(help.includes("unofficial, not affiliated with Subquadratic"), "subq-toolkit --help prints the footer");
} catch (err) {
  failures.push(String(err?.stack ?? err));
  console.error(err);
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\npack-check: ${failures.length} failure(s)`);
  process.exit(1);
}
console.log("\npack-check: all good");
