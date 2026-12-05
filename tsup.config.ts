import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: { index: "src/index.ts", decisions: "src/decisions/index.ts", node: "src/node/index.ts" },
    format: ["esm", "cjs"],
    dts: true,
    splitting: true,
    sourcemap: false,
    clean: true,
    treeshake: true,
    target: "es2022",
    platform: "neutral",
    // Keep "node:" specifiers: Deno only resolves built-ins with the prefix.
    removeNodeProtocol: false,
    external: ["openai", "ignore", /^node:/],
    outExtension: ({ format }) =>
      format === "esm" ? { js: ".mjs", dts: ".d.mts" } : { js: ".cjs", dts: ".d.cts" },
  },
  {
    entry: { cli: "src/cli/index.ts" },
    format: ["esm"],
    dts: false,
    splitting: false,
    clean: false,
    target: "node22",
    platform: "node",
    removeNodeProtocol: false,
    external: ["openai", "ignore"],
    outExtension: () => ({ js: ".mjs" }),
    banner: { js: "#!/usr/bin/env node" },
  },
]);
