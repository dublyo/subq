// Runtime smoke test for Bun and Deno (and Node): import the BUILT main and
// /decisions entries, run one mocked chat call and one decide() with a tiny PNG.
// No network, no real key. Usage: `bun scripts/runtime-smoke.mjs`,
// `deno run --allow-read --allow-env scripts/runtime-smoke.mjs`, `node scripts/runtime-smoke.mjs`.
import { createSubq, isSubqError, SubqGuardError } from "../dist/index.mjs";
import { createDecisions, q, SubqValidationError } from "../dist/decisions.mjs";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : typeof Deno !== "undefined" ? `deno ${Deno.version.deno}` : `node ${process.version}`;

const calls = [];
const reply = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json", "x-request-id": "req_smoke" } });
const fetchMock = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("data:")) return new Response("");
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
  calls.push({ url, body });
  if (url.endsWith("/chat/completions")) {
    return reply({
      id: "chatcmpl_smoke", object: "chat.completion", created: 1, model: body.model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "pong" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  }
  if (url.endsWith("/systemone")) {
    return reply({ model: "subq-snap-1.3", answers: { spam: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 80, output_tokens: 0 } });
  }
  return new Response("not found", { status: 404 });
};

function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL (${runtime}): ${msg}`);
    if (typeof Deno !== "undefined") Deno.exit(1);
    process.exit(1);
  }
}

const warnings = [];
const subq = createSubq({ apiKey: "sk-test-smoke-fake", fetch: fetchMock, onWarning: (w) => warnings.push(w.code) });
const chat = await subq.chat.completions.create({ model: "subq-savant-1.4", temperature: 0, messages: [{ role: "user", content: "ping" }] });
assert(chat.choices[0].message.content === "pong", "chat content");
assert(chat.requestId === "req_smoke", "requestId");
assert(!("temperature" in calls[0].body), "temperature guard");
assert(warnings.includes("temperature_not_1"), "warning emitted");

const snap = createDecisions({ apiKey: "sk-test-smoke-fake", fetch: fetchMock });
const res = await snap.decide({
  state: "Buy cheap pills now",
  questions: { spam: q.yesNo("Is this spam?") },
  images: [{ base64: PNG_1X1, mediaType: "image/png" }],
});
assert(res.answers.spam.noul === 0.9, "decide answer");
assert(calls.at(-1).body.images.length === 1, "image sent");

let caught;
try {
  await snap.decide({ state: "x", questions: {} });
} catch (e) {
  caught = e;
}
assert(caught instanceof SubqValidationError && isSubqError(caught), "local validation error is a SubqError");
assert(new SubqGuardError("g", { endpoint: "local" }).name === "SubqGuardError", "error names survive bundling");

console.log(`runtime-smoke ok (${runtime})`);
