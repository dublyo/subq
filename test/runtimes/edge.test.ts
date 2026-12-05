// Edge smoke test (SPEC §10.1): the BUILT main and /decisions entries run inside
// @edge-runtime/vm (Vercel Edge primitives, no `process`, no `Buffer`, no node:*).
// The dist files are bundled with esbuild into one classic script, because EdgeVM
// evaluates scripts, not ES modules. fetch is mocked inside the VM; no network.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { EdgeVM } from "@edge-runtime/vm";

const root = fileURLToPath(new URL("../../", import.meta.url));
const distIndex = `${root}dist/index.mjs`;
const distDecisions = `${root}dist/decisions.mjs`;
const haveDist = existsSync(distIndex) && existsSync(distDecisions);

if (!haveDist) {
  if (process.env.SUBQ_REQUIRE_DIST === "1") throw new Error("dist/ is missing: run `npm run build` before the edge test.");
  console.warn("[edge.test] dist/ not built; skipping. Run `npm run build` first (CI sets SUBQ_REQUIRE_DIST=1).");
}

/** Bundle `code` (which imports from dist) into an IIFE script for the VM. */
async function bundle(code: string) {
  const out = await build({
    stdin: { contents: code, resolveDir: root, sourcefile: "edge-entry.mjs", loader: "js" },
    bundle: true,
    write: false,
    format: "iife",
    platform: "neutral",
    target: "es2022",
    mainFields: ["module", "main"],
    conditions: ["edge-light", "worker", "import", "default"],
    metafile: true,
    logLevel: "silent",
  });
  const file = out.outputFiles[0];
  if (!file) throw new Error("esbuild produced no output");
  return { text: file.text, inputs: Object.keys(out.metafile!.inputs) };
}

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// Runs inside the VM. Uses only the VM's own Response/Headers so nothing crosses realms.
const VM_TEST = `
(async () => {
  const { createSubq, createDecisions, q, isSubqError, SubqGuardError } = globalThis.__subq;
  const calls = [];
  const fetchMock = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("data:")) return new Response("");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const headers = new Headers(init?.headers);
    calls.push({ url, method: init?.method ?? "GET", body, auth: headers.get("authorization"), org: headers.get("openai-organization") });
    const reply = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json", "x-request-id": "req_edge" } });
    if (url.endsWith("/chat/completions")) {
      return reply({
        id: "chatcmpl_edge", object: "chat.completion", created: 1, model: body.model,
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "pong", reasoning: "r" } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    }
    if (url.endsWith("/systemone")) {
      return reply({
        model: "subq-snap-1.3",
        answers: {
          spam: { type: "noul", noul: 0.9 },
          team: { type: "choice", choice: "billing", probabilities: { billing: 0.8, tech: 0.2 }, confidence: 0.6 },
        },
        usage: { input_tokens: 120, output_tokens: 0 },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const warnings = [];
  const subq = createSubq({ apiKey: "sk-test-edge-fake", fetch: fetchMock, onWarning: (w) => warnings.push(w.code) });
  const chat = await subq.chat.completions.create({
    model: "subq-savant-1.4",
    temperature: 0.2,
    messages: [{ role: "user", content: "ping" }],
  });

  const snap = createDecisions({ apiKey: "sk-test-edge-fake", fetch: fetchMock });
  const decided = await snap.decide({
    state: "Refund me now",
    questions: { spam: q.yesNo("Is this spam?"), team: q.choice("Which team?", ["billing", "tech"]) },
    images: [{ base64: "${PNG_1X1}", mediaType: "image/png" }],
  });

  let strictErr = null;
  try {
    const strict = createSubq({ apiKey: "sk-test-edge-fake", fetch: fetchMock, strict: true, onWarning: () => {} });
    await strict.chat.completions.create({ model: "subq-savant-1.4", temperature: 0.5, messages: [{ role: "user", content: "x" }] });
  } catch (e) { strictErr = { isSubq: isSubqError(e), guard: e instanceof SubqGuardError, code: e.code }; }

  const chatCall = calls.find((c) => c.url.endsWith("/chat/completions"));
  const snapCall = calls.find((c) => c.url.endsWith("/systemone"));
  return JSON.stringify({
    hasProcess: typeof process !== "undefined",
    hasBuffer: typeof Buffer !== "undefined",
    edgeRuntime: typeof EdgeRuntime,
    text: chat.choices[0].message.content,
    requestId: chat.requestId,
    sentTemperature: "temperature" in chatCall.body,
    auth: chatCall.auth,
    org: chatCall.org,
    warnings,
    spam: decided.answers.spam.noul,
    team: decided.answers.team.choice,
    images: snapCall.body.images,
    cost: decided.cost,
    strictErr,
  });
})()
`;

describe.skipIf(!haveDist)("edge runtime (@edge-runtime/vm) with the built dist", () => {
  it("runs a mocked chat call and a decide() with one PNG", async () => {
    const { text } = await bundle(
      `import { createSubq, isSubqError, SubqGuardError } from "./dist/index.mjs";
       import { createDecisions, q } from "./dist/decisions.mjs";
       globalThis.__subq = { createSubq, createDecisions, q, isSubqError, SubqGuardError };`,
    );
    const vm = new EdgeVM();
    vm.evaluate(text);
    const out = JSON.parse(await vm.evaluate<Promise<string>>(VM_TEST));

    expect(out.hasProcess).toBe(false);
    expect(out.hasBuffer).toBe(false);
    expect(out.edgeRuntime).toBe("string");

    expect(out.text).toBe("pong");
    expect(out.requestId).toBe("req_edge");
    expect(out.sentTemperature).toBe(false); // guard removed temperature != 1
    expect(out.warnings).toContain("temperature_not_1");
    expect(out.auth).toBe("Bearer sk-test-edge-fake");
    expect(out.org).toBeNull();

    expect(out.spam).toBe(0.9);
    expect(out.team).toBe("billing");
    expect(out.images).toHaveLength(1);
    expect(out.cost).toBeTruthy();

    expect(out.strictErr).toEqual({ isSubq: true, guard: true, code: "temperature_not_1" });
  });

  it("the /decisions bundle pulls in no openai code", async () => {
    const { inputs, text } = await bundle(`export * from "./dist/decisions.mjs";`);
    expect(inputs.some((p) => p.includes("node_modules/openai"))).toBe(false);
    expect(inputs.some((p) => p.includes("chunk-"))).toBe(true);
    expect(text).not.toMatch(/from ["']openai/);
  });
});
