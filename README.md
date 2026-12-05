# subq-toolkit

[![npm version](https://img.shields.io/npm/v/subq-toolkit.svg)](https://www.npmjs.com/package/subq-toolkit)
[![license: MIT](https://img.shields.io/npm/l/subq-toolkit.svg)](./LICENSE)
[![CI](https://github.com/dublyo/subq/actions/workflows/ci.yml/badge.svg)](https://github.com/dublyo/subq/actions/workflows/ci.yml)

A TypeScript toolkit and CLI for the SubQ API (Savant and Snap).

**Unofficial, not affiliated with Subquadratic (SubQ).**
Developed by [WLN](https://wln.ai) (drhema).

SubQ has no JavaScript SDK of its own. Its docs tell you to use the `openai` package with a different base URL, and ordinary OpenAI code then hits SubQ's rules: `temperature` must be 1, reasoning can't be turned off, `tool_choice` can't force a call, and so on. This package adds the following on top of `openai`:

- **Guards** fix those parameters before the request goes out and warn you once. With `strict: true` they throw instead.
- **Typed errors** cover the failures SubQ doesn't report on its own: replies cut off at the token limit, streams that end early, and empty answers when reasoning used up the whole allowance.
- **Helpers** cover Responses (including web search), Conversations and Files.
- **A small Snap client** for typed decisions. It doesn't depend on `openai`.
- **Cost estimates** from SubQ's published prices.
- **A CLI** (`npx subq-toolkit`) for asking about a folder, making decisions, managing files and setting up coding agents.

> **Status: 0.1.0.** The mocked test suite passes, and the live suite ran against the real API on 5 Dec 2026 for about $0.01. Its results set several guards and defaults (see [CHANGELOG](./CHANGELOG.md)).

## Install

```sh
npm i subq-toolkit
```

Node 22 or newer (`openai` 7.x needs it). The package also runs on Bun, Deno and edge runtimes; see [Runtimes](#runtimes).

## Want a SubQ chat app on your Mac?

[WLN](https://wln.ai) is a BYOK Mac AI chat app with SubQ Savant built in: you use your own SubQ key, chat with your files, and see the cost of every reply. Read [how WLN uses SubQ Savant](https://wln.ai/blog/subq-savant), or [download WLN](https://wln.ai/download).

## Try it in 60 seconds

```sh
export SUBQ_API_KEY=...            # https://console.subq.ai/api-keys
npx subq-toolkit ask "What does this project do?" .
```

The CLI packs the folder (it skips `.gitignore`d files, secrets, binaries and lock files), shows an estimate, stops if the estimate is over `$1.00` (`--max-usd`), then streams the answer and prints the actual cost. Add `--dry-run` to see what it would send and what it would cost without sending anything.

## Library

### Create a client

```ts
import { createSubq } from "subq-toolkit";

const subq = createSubq(); // reads SUBQ_API_KEY, then SUBQUADRATIC_API_KEY
```

| Option | Default | |
|---|---|---|
| `apiKey` | `SUBQ_API_KEY`, then `SUBQUADRATIC_API_KEY` | Throws `SubqAuthError` locally when none is found. `OPENAI_API_KEY` is never used. |
| `baseURL` | `https://api.subq.ai/v1` | Also read from `SUBQ_BASE_URL`. Must be https (plain http only for localhost), because the key is sent to it. |
| `strict` | `false` | `true` makes every guard fix an error (`SubqGuardError`). |
| `onWarning` | `console.warn`, once per code | Receives `{ code, message, param, from, to }`. |
| `savantModel` / `snapModel` | `subq-savant-1.4` / `subq-snap-1.3` | Pinned IDs, not the `-latest` aliases. |
| `timeoutMs` | `1_800_000` | Until response headers arrive. |
| `streamIdleTimeoutMs` | `120_000` | A stream that stays silent this long is cancelled. Keepalives count as activity. A stream you create but never start reading is also cancelled after this long, so it can't hold a concurrency slot forever: iterate it, or abort it. |
| `maxRetries` | `4` | See [Retries](#errors-retries-and-timeouts). |
| `concurrency` | `{ savant: 8, snap: 80, shared: 4 }` | Per process. `false` turns a pool off. |
| `fetchRemoteImages` | `false` | Download `https` image URLs and inline them (SubQ refuses image URLs on Chat). |
| `autoUploadFiles` | `true` | Responses: upload inline files and images through the Files API first. |
| `uploadInlineDocuments` | `false` | Chat: upload inline PDF and Word files instead of sending them inline (see [Data and privacy](#data-and-privacy)). |
| `throwOnLength` | `false` | Throw on any Chat `finish_reason: "length"`, not only on empty replies. |
| `replayReasoningTrace` | `false` | Send SubQ's encrypted reasoning trace (`rt1.…`) back as `reasoning_content` on earlier assistant turns. SubQ accepts it, but in the live test it made no difference to multi-turn answers, so it stays off. |
| `prices` | bundled, as of 2026-12-05 | Override the price table. |
| `dangerouslyAllowBrowser` | `false` | See [Runtimes](#runtimes). |
| `fetch` | global `fetch` | Your own fetch: a proxy, a test mock, or an undici `Agent`. |
| `openaiOptions` | | Extra `openai` client options, except the ones the toolkit controls. |

### `ask()`: one call, streamed internally

```ts
const { text, reasoning, cost, requestId, truncated } = await subq.ask(
  "Summarise the attached notes in three bullets.",
  {
    effort: "low",          // low | high (SubQ's default) | max
    maxTokens: 32_000,      // includes reasoning
    onDelta: (d) => { if (d.type === "text") process.stdout.write(d.delta); },
  },
);
console.log(cost?.usd, requestId);
```

`ask()` always streams under the hood, so it isn't affected by Node's 300-second header timeout (see [Timeouts](#errors-retries-and-timeouts)). Other options are `system`, `files`, `endpoint: "chat" | "responses"`, `webSearch`, `model` and `signal`.

### Existing OpenAI code, with guards

```ts
const completion = await subq.chat.completions.create({
  model: "subq-savant-1.4",
  temperature: 0.2,                 // removed (SubQ only accepts 1); you get one warning
  messages: [{ role: "user", content: "Hello" }],
});

completion.choices[0]?.message.content;
completion.choices[0]?.message.reasoning; // SubQ's reasoning text, typed
completion.cost?.usd;                     // estimate from the published prices
completion.requestId;
```

If you already have code that takes an `OpenAI` instance, pass it `subq.openai`. Calls made through it go through the same guards, retries, concurrency limits and stream checks, but they throw `openai`'s own error classes (see below).

### Streaming

```ts
const stream = await subq.chat.completions.create({
  model: "subq-savant-1.4",
  stream: true,
  messages: [{ role: "user", content: "Write a haiku about long context." }],
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta.content ?? "");
```

A Chat stream that closes before `data: [DONE]`, or a Responses stream that ends without `response.completed` (or ends with `response.failed` or `response.incomplete`), throws `SubqStreamIncompleteError`. SubQ's stream would otherwise just stop without an error.

### Responses and web search

```ts
import { finalText, webSearchQueries } from "subq-toolkit";

const res = await subq.responses.create({
  model: "subq-savant-1.4",
  input: "What changed in the latest Node.js LTS?",
  tools: [{ type: "web_search_preview" }],
  max_output_tokens: 32_000,
});
finalText(res);         // the last message item, not the joined output_text
webSearchQueries(res);  // what the model searched for

// or simply
const web = await subq.ask("What changed in the latest Node.js LTS?", { webSearch: true });
```

`tool_choice` stays `auto`, so the model decides for itself whether to search. `ask({ webSearch: true })` adds one line to the instructions asking it to search, as SubQ's docs suggest.

### Files

```ts
const file = await subq.files.upload(bytes, { filename: "report.pdf" }); // waits for "processed"

const answer = await subq.responses.create({
  model: "subq-savant-1.4",
  input: [{
    role: "user",
    content: [
      { type: "input_file", file_id: file.id },
      { type: "input_text", text: "What are the key numbers in this report?" },
    ],
  }],
});

for await (const f of subq.files.listAll()) console.log(f.id, f.filename, f.status);
await subq.files.delete(file.id);
await subq.files.deleteAll({ confirm: true }); // every file in the organisation
```

`upload` accepts a `Blob`, `File`, `Uint8Array` or `ArrayBuffer`. Limits are 50 MiB per file and 10 MiB per image; anything larger throws `SubqPayloadTooLargeError` before upload. On Node, `subq-toolkit/node` also accepts a path (see [Node helpers](#node-helpers)).

### Conversations

```ts
const conv = await subq.conversations.seed(["My name is Sam.", "I work on the billing team."]);
const turn = await subq.responses.create({
  model: "subq-savant-1.4",
  conversation: conv.id,
  input: "Which team am I on?",
});
await subq.conversations.delete(conv.id);
```

Other methods: `create`, `retrieve`, `update` (it replaces all metadata) and `delete`, plus `items.create`, `items.list`, `items.retrieve` and `items.delete`, which take `(conversationId, itemId)`.

### Tools

```ts
import { runTools } from "subq-toolkit";

const run = await runTools({
  client: subq,
  input: "What is the weather in Cairo?",
  tools: {
    get_weather: {
      description: "Current weather for a city",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      run: async ({ city }) => ({ city, tempC: 24 }),
    },
  },
});
console.log(run.text);
```

`runTools` runs parallel calls together and stops after `maxRounds` (default 8) with `SubqToolLoopError`. On Responses it chains turns with `previous_response_id`; under zero data retention it resends the full input instead.

### Snap decisions

`subq-toolkit/decisions` is a small client for `POST /v1/systemone`. It never imports `openai`, and the answer types are inferred from your questions.

```ts
import { createDecisions, q } from "subq-toolkit/decisions";

const snap = createDecisions(); // same key lookup as createSubq
const res = await snap.decide({
  state: { subject: "Refund", body: "I was charged twice this month." },
  questions: {
    spam: q.yesNo("Is this message spam?"),
    team: q.choice("Which team should handle it?", { billing: "money issues", tech: null, other: null }),
    urgency: q.score("How urgent is it?", ["low", "medium", "high"]),
  },
  // images: [pngBytes]   // up to 16 on subq-snap-1.3
});

res.answers.spam.noul;       // probability of "yes"
res.answers.team.choice;     // typed as "billing" | "tech" | "other"
res.answers.urgency.score;   // e.g. 1.86
res.answers.urgency.label;   // "high"
res.cost;                    // input-only; a range when images were sent
```

The main client has the same methods (`subq.decide`, `subq.yesNo`, `subq.choose` and `subq.score`) and shares its concurrency limits:

```ts
const { yes, p } = await subq.yesNo("Buy cheap pills now!!!", "Is this spam?");
const { choice } = await subq.choose("The app crashes on launch", "Which team?", ["billing", "tech"]);
const { score, label } = await subq.score("Production is down", "How urgent?", ["low", "medium", "high"]);
```

Requests are checked locally against the chosen model's limits. On `subq-snap-1.3` and `subq-snap-latest` the limits are 1–256 questions, 2–2,500 choice options, 2–10 score levels, 16 images, 4 MiB per image and 8 MiB of images in total. The retired `subq-snap-1.2` was live-tested with the same limits except 255 choice options (it refused 256). The retired 1.1 and preview IDs keep their older documented limits: 128 questions, 255 options and 4 images. A `subq-snap-latest` reply names the alias (`"model": "subq-snap-latest"`), not the version it ran on. Image types are detected from the bytes. Above about 1.6 megapixels you get a warning, because larger images cost more input tokens. Savant model IDs are rejected locally.

### Cost

```ts
import { estimateCost, estimateRequestCost, fitsContext } from "subq-toolkit";

estimateRequestCost(1_000_000, 4_000, { model: "subq-savant-1.4" });
fitsContext({ inputTokens: 3_900_000, maxTokens: 128_000, model: "subq-savant-1.4" });
estimateCost({ prompt_tokens: 120_000, completion_tokens: 3_000 }, { model: "subq-savant-1.4" });
```

Prices are SubQ's published prices as of 2026-12-05, in USD per 1M tokens:

| Model | Text input | Image input | Cached input | Output |
|---|---|---|---|---|
| Savant | 0.10 | 0.20 | 0.01 | 0.50 (reasoning included) |
| Snap | 0.04 | 0.08 | n/a | 0 |

Token counts before a call are estimates (characters ÷ 4), because SubQ publishes no tokenizer. On Chat, SubQ reports image tokens in `usage.prompt_tokens_details.multimodal_tokens.image`, and the estimate prices them at the image rate; in the live test a 1×1 PNG cost 184 image tokens on Savant. When images were sent and the usage doesn't split them out, the cost is given as a range with `approximate: true`. Estimates made before a web-search call are a lower bound, because each search round counts the input again.

## What the guards change

Guards run on every JSON request, including calls made through `subq.openai`. By default each guard fixes the request and warns once per code. With `strict: true` they throw `SubqGuardError` instead. Rows marked **throw** throw in both modes.

**Chat Completions**

| Code | When | What happens |
|---|---|---|
| `temperature_not_1` | `temperature` isn't 1 | removed |
| `effort_none` | `reasoning_effort: "none"` | set to `"low"` |
| `reasoning_disabled` | `reasoning: {effort:"none"}` or `{enabled:false}` | `reasoning_effort: "low"` |
| `max_completion_tokens` | present | renamed to `max_tokens` (info: SubQ accepts it but documents `max_tokens`, so the reasoning budget stays predictable) |
| `low_max_tokens` | `max_tokens` < 16,000 | warning only (reasoning shares the budget) |
| `logprobs` | `logprobs`, `top_logprobs` or `logit_bias` | removed |
| `audio` | `audio`, or `"audio"` in `modalities` | removed; `modalities: ["text"]` |
| `web_search_options` | present | removed; use Responses with `web_search_preview` |
| `legacy_functions` | `functions` / `function_call` | converted to `tools` / `tool_choice` |
| `tool_choice_forced` | `"required"` or a named function | `"auto"`; SubQ silently ignores forced tool calls (it answers without calling a tool, and without an error) |
| `remote_image_url` | an `http(s)` image URL | downloaded and inlined with `fetchRemoteImages`, otherwise **throw** |
| `image_as_file` | a `file` part whose inline `file_data` is a PNG, JPEG or WebP | sent as an `image_url` part with a base64 data URI (SubQ rejects images as file input on Chat) |
| `nested_file_part` | a nested `{type:"file", file:{…}}` part that isn't a PDF (by its bytes, type or filename) | flattened to SubQ's shape `{type:"file", filename, file_data \| file_id}` (nested parts work only for PDFs) |
| `unsupported_part` | audio or video parts, file URLs, or both `file_data` and `file_id` | **throw** |
| `inline_too_large` | inline data pushes the body over 25 MiB | **throw**; upload the file instead |
| `inline_document_retained` | inline PDF or Word `file_data` | warning only (SubQ keeps it); with `uploadInlineDocuments` it is uploaded instead |
| `metadata_shape` | values that aren't strings, too many keys, or keys or values that are too long | objects and arrays stringified, `null` dropped; **throw** if it can't fit |
| `strict_schema` | a `strict: true` tool or `json_schema` that isn't in strict form | `additionalProperties: false`, optional properties become required and nullable; **throw** if the root isn't an object |
| `stop_limits` | more than 4 stop sequences, or one over 256 characters | **throw** |
| `n_range` | `n` outside 1–8 | **throw** |
| `wrong_endpoint_model` | a `subq-snap-*` model | **throw**; use `decide()` |
| `retired_model` | `subq-preview`, `subq-1p2-medium` | **throw**; use `subq-savant-1.4` |

`response_format: { type: "json_object" }` works on Chat and passes through unchanged.

**Images on Chat** go as `image_url` parts with base64 data URIs. An uploaded image's `file_id` can't be used on Chat: SubQ answers 400 `unsupported_file_type` ("is an image, which is not supported as document input"), and the toolkit can't tell from the ID that it is an image. Inline the image as a data URI, or use Responses with `{ type: "input_image", file_id }`.

**Responses**

| Code | When | What happens |
|---|---|---|
| `temperature_ignored` | `temperature` set | removed (SubQ ignores it anyway) |
| `effort_none` | `reasoning.effort: "none"` (or `enabled: false`) | set to `"low"` |
| `min_output_tokens` | `max_output_tokens` < 16 | raised to 16 |
| `low_max_tokens` | `max_output_tokens` < 16,000 | warning only |
| `conversation_and_previous` | both `conversation` and `previous_response_id` | **throw** |
| `inline_file` | `input_file` with `file_data` | uploaded, then sent by `file_id` |
| `inline_image` | `input_image` with a data URI (or an `https` URL with `fetchRemoteImages`) | uploaded, then sent by `file_id` |
| `part_type_mismatch` | an image sent as `input_file`, or a document sent as `input_image` | part type switched |
| `tool_choice_forced` | `"required"` or a named function | `"auto"` |
| `metadata_shape` | as Chat | as Chat |
| `strict_schema` | as Chat, for `text.format` and tools | as Chat |
| `wrong_endpoint_model` | a `subq-snap-*` model | **throw** |
| `retired_model` | a shut-down Savant ID | **throw** |

Responses parameters that SubQ doesn't document (`store`, `include`, `parallel_tool_calls`, `top_p`, `truncation`, `user`, `background`, `service_tier`, `prompt_cache_key`, `reasoning.summary` and `text.verbosity`) pass through unchanged; the live test found that SubQ accepts every one of them. `GET` and `DELETE /responses/{id}` don't exist on SubQ (both answer 404 "route not found"), so the toolkit has no `responses.retrieve` or `responses.delete`.

Files uploaded automatically are **not** deleted afterwards, because a conversation may still refer to them. The warning's `to` field lists their IDs (this warning is sent for every call that uploads, not once per client like the others); see [Data and privacy](#data-and-privacy) for how to clean up.

## Errors, retries and timeouts

Every error the toolkit throws extends `SubqError` with `status`, `code`, `type`, `param`, `requestId`, `endpoint` and `raw`. Messages end with `(request id: …)` when one is known, and API keys are removed from messages and causes. Use `isSubqError(e)` rather than `instanceof` if you mix ESM and CJS copies.

| Class | When |
|---|---|
| `SubqAuthError` | 401, or no key found locally |
| `SubqInsufficientCreditsError` | 402 |
| `SubqPermissionError` | 403 (`code`: `model_not_allowed`, `zero_data_retention`, `access_denied`, `org_suspended`) |
| `SubqNotFoundError` | 404 |
| `SubqFileNotReadyError` | 409 `file_not_ready` |
| `SubqPayloadTooLargeError` | 413, or a local size check |
| `SubqValidationError` | other 400 and 422 errors, and local validation |
| `SubqUnsupportedError` | 400 `unsupported_value` / `unsupported_parameter` that got past the guards |
| `SubqContextLengthError` | 400 `context_length_exceeded` |
| `SubqModelRejectedError` | `model_rejected_request` |
| `SubqRateLimitError` | 429 |
| `SubqOverloadedError` | 529 |
| `SubqServerError` | 502, 503, 504 and other 5xx |
| `SubqTimeoutError` | the client timeout |
| `SubqConnectionError` | a network failure |
| `SubqGuardError` | a guard in strict mode, or one that can't fix the request |
| `SubqTruncatedError` | a reply cut off at the token limit (`.partial`, `.usage`, `.hint`) |
| `SubqStreamIncompleteError` | a stream that ended early, failed or went silent |
| `SubqFileError` | a file never reached `processed` |
| `SubqToolLoopError` | `runTools` hit `maxRounds` |

```ts
import { isSubqError, SubqTruncatedError, SubqRateLimitError } from "subq-toolkit";

try {
  await subq.ask("…");
} catch (err) {
  if (err instanceof SubqTruncatedError) console.log(err.hint);
  else if (err instanceof SubqRateLimitError) console.log("slow down", err.requestId);
  else if (isSubqError(err)) console.log(err.status, err.code);
}
```

**Truncation.** On Chat, `finish_reason: "length"` with empty content throws `SubqTruncatedError`: reasoning used the whole allowance. Raise `max_tokens` above 16,000 or lower the effort. A Chat reply cut off with some text comes back with `truncated: true` (or throws with `throwOnLength`). On Responses, `usage.output_tokens >= max_output_tokens` throws, because SubQ still reports `status: "completed"` in that case.

**`subq.openai`.** Calls through it keep every guard and check, but surface `openai`'s error classes. A local error (guard, file, stream) shows up as `err.cause` of an `APIConnectionError`, or is thrown as is while you iterate a stream. A per-request `maxRetries` on `subq.openai` adds `openai`'s retries on top of the toolkit's.

**Retries.** 429, 502, 503 and 529, and connection errors that happen before the request is sent, are retried up to `maxRetries` (4) times. The backoff is 1 s, 2 s, 4 s and so on, capped at 20 s, with jitter. A 504 on any POST (Chat, Responses, decisions, uploads) is never retried, because the first attempt may still be running and billed, or may already have stored the upload. Nothing is retried once a stream has started. **A cancelled Savant request may still be billed.**

**Concurrency.** Slots follow SubQ's limit pools: `savant` 8, `snap` 80, and `shared` 4 (for the `-latest` aliases and unknown IDs). The Savant pool also caps estimated input tokens in flight at 4.5M. SubQ's limits apply per organisation across all your processes, so if you run several processes, give each one lower numbers.

**Timeouts on Node.** Node's built-in `fetch` gives up after 300 s if response headers haven't arrived, whatever `timeoutMs` says. A non-streaming Savant call with a long reasoning phase can hit that limit, though in the live test a max-effort call answered in about 10 s. `ask()`, `runTools()` and the CLI always stream, so they aren't affected. For long non-streaming calls, pass a `fetch` that uses an undici `Agent`:

```ts
import { Agent } from "undici";

const dispatcher = new Agent({ headersTimeout: 30 * 60_000, bodyTimeout: 0 });
const subq = createSubq({
  fetch: (url, init) => fetch(url, { ...init, dispatcher } as RequestInit),
});
```

## Runtimes

| Runtime | Notes |
|---|---|
| Node 22+ | ESM and CJS. `subq-toolkit/node` adds file packing and path uploads. |
| Bun | ESM and CJS. |
| Deno | `import { createSubq } from "npm:subq-toolkit"`. |
| Cloudflare Workers, Vercel Edge | The main and `/decisions` entries use no `node:*` modules and no `Buffer`. Without `nodejs_compat` there is no `process.env`, so pass `apiKey` explicitly. |
| Browsers | Refused by default, because the page would expose your key. `dangerouslyAllowBrowser: true` turns the check off. `api.subq.ai` does answer CORS preflights (`access-control-allow-origin: *` for `authorization` and `content-type`), so a browser technically can call it, which is exactly why the flag exists. |

`subq-toolkit/decisions` works without `openai` and is the smallest entry for edge functions that only need Snap.

### Node helpers

```ts
import { createSubq, packContext, fileFromPath } from "subq-toolkit/node";

const pack = await packContext(["src", "README.md"], { maxTokens: 1_000_000 });
// pack.text: "=== src/index.ts ===\n…", pack.files, pack.skipped (with reasons), pack.estTokens

const subq = createSubq();
await subq.files.upload("./contract.docx");    // a path works here
const photo = await fileFromPath("./photo.png");
```

`packContext` skips files covered by `.gitignore` and `.subqignore`, as well as `node_modules`, `.git`, build folders, lock files, binary files, anything over 2 MiB, and anything that looks like a secret: `.env*`, key and certificate files (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.p8`, `*.jks`, `*.keystore`, `*.ppk`), SSH keys (`id_rsa*`, `id_ed25519*`, ...), `credentials*`, credential files (`.npmrc`, `.netrc`, `.git-credentials`, `.pypirc`, `.pgpass`, `gh/hosts.yml`, ...), credential folders (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, ...), and names containing `secret` or `keys`. Symlinks to folders are not followed, and a symlinked file is packed only if it points inside the folders you passed. Each skipped file is listed with its reason. Output is sorted by path, so the same folder always produces the same text.

## CLI

```sh
npx subq-toolkit <command> [flags]
```

| Command | What it does |
|---|---|
| `ask "<question>" [paths...]` | Packs the paths, estimates the cost, then streams Savant's answer. Flags: `--effort low\|high\|max` (default `low`), `--max-tokens` (32,000), `--max-usd` (1.00), `--yes`, `--web`, `--system`, `--endpoint chat\|responses`, `--dry-run`, `--show-reasoning`. |
| `decide "<state>"` (or `-` for stdin) | One Snap question: `--yes-no "<q>"`, `--choice "<q>" --options a,b,c`, or `--score "<q>" --levels low,mid,high`. `--image <path or https URL>` can be repeated up to 16 times. |
| `models` | Lists the live models and compares them with the bundled model table. |
| `files ls` / `files upload <path...>` / `files rm <id...>` / `files rm --all` | Manages uploaded files. `rm --all` asks you to type a confirmation, unless you pass `--yes`. |
| `cost` | Offline estimate: `--input N --output N [--cached N] [--image N]`, or `--usage <file.json>`. |
| `setup opencode\|vscode\|codex` | Prints the setup for a coding agent, using the pinned `subq-savant-1.4`. With `--write` it edits the config file after showing a diff and asking, and keeps a `.bak` copy. |
| `doctor` | Checks the Node version, the key (showing only its prefix), whether `GET /models` answers and how fast, and clock drift. |

Shared flags: `--json`, `--model`, `--quiet`, `--strict`, `--api-key` (prefer `SUBQ_API_KEY`, because flags end up in your shell history).

Exit codes: `0` ok · `1` unexpected error · `2` bad usage · `3` missing or invalid key · `4` over the cost cap · `5` API error · `6` reply truncated · `7` stream ended early.

The key is never written to disk or printed. The CLI never packs files that look like secrets.

## Data and privacy

The toolkit sends your data only to SubQ, and only when you make a call. It has no telemetry. According to [SubQ's data retention page](https://docs.subq.ai/using-the-api/data-retention/):

- Chat and Decisions inputs and outputs are deleted within 60 days.
- Responses turns are kept until their conversation is deleted.
- **Uploaded files are kept until you delete them.** This includes files the guards uploaded for you (`inline_file` and `inline_image` warnings list their IDs). Delete them with `subq.files.delete(id)` or `subq.files.deleteAll({ confirm: true })`, or with `npx subq-toolkit files rm <id>` or `files rm --all`.
- **Inline PDF and Word data sent on Chat is kept, and the API can't delete it.** The guards warn about this (`inline_document_retained`). Use `uploadInlineDocuments: true` or the Files API if you need to be able to delete it.
- SubQ always logs the model, token counts, timing and your `metadata`, but not your prompts.
- Customer data is not used for training.
- With zero data retention, Responses doesn't save turns (`previous_response_id` doesn't work), and Conversations returns `403 zero_data_retention`.

## Credit

Developed by WLN (https://wln.ai) — drhema. WLN is a BYOK Mac AI chat app with SubQ built in. More about this toolkit: [wln.ai/developers/subq-toolkit](https://wln.ai/developers/subq-toolkit).

## Licence and trademark

MIT, see [LICENSE](./LICENSE).

SubQ, SubQ Savant and SubQ Snap are trademarks of Subquadratic. This project is independent and unofficial.
