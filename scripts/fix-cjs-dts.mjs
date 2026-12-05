// tsup names the CommonJS declaration files `.d.ts` because package.json says
// "type": "commonjs". The exports map points at `.d.cts`, so rename them and
// point their relative imports at the `.cjs` twins (which TypeScript maps to `.d.cts`).
import { readdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";

const dir = new URL("../dist/", import.meta.url).pathname;
const files = (await readdir(dir)).filter((f) => f.endsWith(".d.ts"));
if (files.length === 0) {
  console.error("fix-cjs-dts: no .d.ts files found in dist/ (did tsup run?)");
  process.exit(1);
}
for (const f of files) {
  const src = await readFile(join(dir, f), "utf8");
  const out = src.replace(/(from\s+['"]\.\/[^'"]+?)\.js(['"])/g, "$1.cjs$2").replace(/(import\(['"]\.\/[^'"]+?)\.js(['"]\))/g, "$1.cjs$2");
  await writeFile(join(dir, f.replace(/\.d\.ts$/, ".d.cts")), out);
  await rm(join(dir, f));
}
console.log(`fix-cjs-dts: renamed ${files.length} declaration files to .d.cts`);
