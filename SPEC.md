# subq-toolkit — Specification

**Status:** draft 2, 5 Dec 2026. Draft 1 was fact-checked against the SubQ docs and design-reviewed against `openai` 7.71.0, and every finding is fixed here. The live suite ran on 5 Dec 2026 and its results are folded in (§10.2). Nothing is pushed or published yet.
**Owner:** drhema (npm user `drhema`). Repo: `github.com/dublyo/subq`.
**Source of truth for API facts:** `research/subq-docs-2026-12-05.txt`, a dated copy of https://docs.subq.ai/llms-full.txt. "doc Lnnn" below means a line in that file. The audits are `research/audit-*.md`. **`research/` is private and is never pushed.**

This file is the source of truth for the package. If the code and this spec disagree, change one of them on purpose and record which.

---

## 1. Summary

`subq-toolkit` is an **unofficial** TypeScript toolkit and CLI for the SubQ API by Subquadratic.

- **SubQ Savant** (long context, 4M tokens) builds on the official `openai` npm package. On top of it the toolkit adds:
  - guards that fix SubQ's documented 400 errors before sending;
  - typed SubQ-only fields;
  - Responses, Conversations and Files helpers;
  - cost estimates;
  - errors for replies that come back cut off or empty.
- **SubQ Snap** (typed decisions) gets a small typed client for `POST /v1/systemone` that has no dependencies and doesn't need `openai`.
- **The `npx subq-toolkit` CLI** lets anyone ask a question about a folder in about 10 seconds.

**Why it exists:** SubQ ships no JavaScript SDK. The docs say to use the OpenAI SDK with a changed base URL, and plain OpenAI code then breaks on SubQ's rules: `temperature` must be 1, `reasoning_effort` can't be `"none"`, `tool_choice` can't force a call, and so on. The existing npm packages cover Snap, mostly on old limits or retired model IDs. Nobody covers Savant's Responses, Conversations and Files APIs, guards or costs.

**Why the owner builds it:** an honest, useful package that earns downloads and points readers to wln.ai, the owner's BYOK Mac AI chat with SubQ built in.

### Decisions made with the owner (5 Dec 2026)

| # | Question | Decision |
|---|---|---|
| 1 | Main scope of 1.0 | A complete Savant toolkit with a small Snap client, built on the `openai` package |
| 2 | Name | `subq-toolkit`, unscoped, published by npm user `drhema`. Source in `github.com/dublyo/subq` (the owner's choice, given after question 6) |
| 3 | Rejected parameters | **Fix and warn once.** `strict: true` turns every fix into an error |
| 4 | Runtimes and CLI | Node, Bun, Deno and edge runtimes, ESM and CJS, browser only with an explicit flag, **and** a CLI. **Node floor changed from 18 to 22**, because `openai` 7.x requires Node 22 and Node 18 and 20 are end-of-life (see §3) |
| 5 | Backlink | A new page `wln.ai/developers/subq-toolkit` is the `homepage`, with a credit in the README and in the CLI's `--help` |
| 6 | Models, tests, release | Pinned model IDs; mocked CI plus a live suite on the owner's key, capped at about $1 in total; MIT licence; release from GitHub Actions with provenance; `0.1.0` first, `1.0.0` after the owner tests it |

---

## 2. Goals and non-goals

### Goals for 1.0
1. Code written for OpenAI runs on SubQ Savant **without edits**, through the guards.
2. Every failure SubQ documents as silent becomes a **typed error**. That covers replies cut off at the token limit, streams that end early, and empty replies where reasoning used up the allowance.
3. Full coverage of Savant's documented API: Chat Completions, Responses (with web search, `previous_response_id` and `conversation`), Conversations, Files and Models.
4. A Snap client with answer types inferred from the questions. It validates against the limits of the chosen model.
5. Cost estimates from SubQ's published prices.
6. A CLI that is useful in its first minute, with `ask`, `decide`, `models`, `files`, `cost`, `setup` and `doctor`.
7. It runs on Node 22+, Bun, Deno, Cloudflare Workers and Vercel Edge, with ESM and CJS builds and full types.
8. It is clearly unofficial, and its backlink to wln.ai is honest.

### Not in 1.0
- **A Vercel AI SDK provider:** `@ai-sdk/subquadratic` exists and is published by Vercel. The README may say how to use both side by side, without comparing them.
- **An MCP server:** a 1.1 candidate.
- **A balance or spend API:** SubQ has none; balance lives in the console only. Never promise one.
- **Automatic image downscaling:** it would need a native dependency.
- **A real tokenizer:** SubQ publishes none, so token counts are labelled estimates.
- **Any claim about a 12M context:** the docs call it research only.
- **A weekly GitHub Action that watches SubQ's docs:** a 1.1 candidate.
- **Comparisons of SubQ with other services**, anywhere: README, page or CLI. This is the owner's rule.

---

## 3. Package identity

| Field | Value |
|---|---|
| name | `subq-toolkit` |
| description | `Unofficial TypeScript toolkit and CLI for the SubQ API (Savant + Snap): OpenAI-SDK guards, Responses/Files/Conversations helpers, typed decisions, cost estimates. Not affiliated with Subquadratic.` |
| version | `0.1.0` first, then `1.0.0` after the owner tests it |
| license | MIT |
| author | `{ "name": "drhema", "url": "https://wln.ai" }` |
| contributors | `[{ "name": "WLN", "url": "https://wln.ai" }]`: the toolkit is developed by WLN (owner request, 5 Dec 2026) |
| homepage | `https://wln.ai/developers/subq-toolkit` once the page is live; until then `https://github.com/dublyo/subq#readme` |
| repository | `{ "type": "git", "url": "git+https://github.com/dublyo/subq.git" }` |
| bugs | `https://github.com/dublyo/subq/issues` |
| bin | `{ "subq-toolkit": "dist/cli.mjs" }`, built with a `#!/usr/bin/env node` banner. Never claim a `subq` bin. |
| engines | `node >=22` (the floor `openai` 7.x sets; also gives global `fetch`, `util.parseArgs` and `AbortSignal.any`) |
| dependencies | `openai` `>=7.71.0 <8` as a **regular** dependency, so `npx` and the main entry always work. `ignore` is the only other dependency. |
| keywords | `subq`, `subq-savant`, `savant`, `subq-snap`, `subquadratic`, `openai-compatible`, `long-context`, `llm`, `ai`, `decisions`, `classification`, `sdk`, `cli`, `typescript` |
| files | `dist/`, `README.md`, `LICENSE`, `CHANGELOG.md` |

**Entry points (`exports`):**

| Import path | Contains | Runtimes |
|---|---|---|
| `subq-toolkit` | `createSubq`, guards, errors, cost, models, response helpers | all |
| `subq-toolkit/decisions` | the Snap client; **never imports `openai`** | all |
| `subq-toolkit/node` | `packContext`, `fileFromPath`, a `createSubq` whose `files.upload` also takes a path | Node, Bun, Deno |

The CLI has no `exports` entry and is reached only through `bin`.

**Build rules:**
- **Bundling:** `tsup` with `splitting: true` for both formats, so the main entry and `/decisions` share one copy of `errors.ts`. Output is ESM (`.mjs`) and CJS (`.cjs`), with `.d.mts` and `.d.cts` types and `"sideEffects": false`.
- **Imports:** `src/errors.ts`, `src/transport/*`, `src/decisions/*` and `src/cost.ts` must **not** import `openai`. Only `client.ts` and `resources/*` may.
  - `openai` errors are recognised by duck typing (`status`, `error`, `headers`), not `instanceof`.
  - Every `SubqError` carries a `Symbol.for("subq-toolkit.error")` brand, and `isSubqError(e)` is exported. This makes the checks work across the ESM and CJS copies.
- **Main and `/decisions` entries:**
  - No `node:*` imports, no `Buffer`, and no unguarded `process`. Environment reads go through `typeof process !== "undefined"`, and base64 uses `atob`/`btoa` helpers.
  - On Workers without `nodejs_compat`, `apiKey` must be passed explicitly.
- **`openai` 7.x minor releases sometimes change types.** CI has one extra job against `openai@latest`, and the dependency range widens only after that job passes.

---

## 4. API facts the toolkit relies on (as of 5 Dec 2026)

### 4.1 Basics
- **Base URL:** `https://api.subq.ai/v1`. Auth: `Authorization: Bearer <key>`.
- **Key environment variables:** `SUBQ_API_KEY` (the docs' name), then `SUBQUADRATIC_API_KEY` (the name Vercel's provider uses).
- **Endpoints:**
  - `POST /chat/completions`
  - `POST /responses`
  - `/conversations` (create, retrieve, update, delete, items)
  - `/files` (upload, list, retrieve, delete)
  - `GET /models`
  - `POST /systemone` (Decisions)
  - `GET` and `DELETE /responses/{id}` are **not documented and don't exist**: both answer 404 "route not found" (live test, §10.2).
- **Request ID:** in the `x-request-id` header; the Files API sends none.
- **Retry headers:** no `Retry-After` and no `x-ratelimit-*` headers.

### 4.2 Models

| ID | What it is | Context | Endpoints | Status in the toolkit |
|---|---|---|---|---|
| `subq-savant-1.4` | text in and out, image in, always reasons | 4,000,000, input and output combined | Chat, Responses | Preview; **default** |
| `subq-savant-latest` | alias | same | same | allowed; counts in the **shared** limit pool |
| `subq-snap-1.3` | decisions; text and image in | 393,216 (384K) | Decisions | **default** |
| `subq-snap-latest` | alias | same | Decisions | allowed; shared pool. Replies echo `"model": "subq-snap-latest"`, not the version (live test) |
| `subq-snap-1.2` | retired 4 Dec 2026, routed to 1.3 | | Decisions | warn. Its own limits, `SNAP_LIMITS_1_2`: 1.3's limits except **255** choice options (live test: 5 images and 129 questions accepted, 255 options accepted, 256 rejected with 400 `validation_error`; 1.3 accepted 256). The docs disagreed (doc L411–414 vs L4113–4116) |
| `subq-snap-1.1`, `subq-snap-preview` | retired 11 Nov 2026, routed to 1.3; keep the old limits of 4 images, 128 questions and 255 options | | Decisions | warn |
| `subq-preview`, `subq-1p2-medium` | shut down 25 Nov 2026; return an error | | | local error, with a hint to use `subq-savant-1.4` |

- **Output length:** there is no separate documented output cap. Input plus `max_tokens` must fit in 4,000,000, or the call fails with 400 `context_length_exceeded`. `suggestedMaxOutput: 128_000` comes from SubQ's VS Code example; it is advice, not a limit.

**Prices** (USD per 1M tokens, as of 5 Dec 2026):

| Model | Text input | Image input | Cached input | Output |
|---|---|---|---|---|
| Savant | 0.10 | 0.20 | 0.01 | 0.50 (includes reasoning) |
| Snap | 0.04 | 0.08 | n/a | 0 |

**Default rate limits** (per organisation):

| Model | Requests/min | Tokens/min | Input/min | Output/min | Concurrent requests | Concurrent input tokens | Pool |
|---|---|---|---|---|---|---|---|
| `subq-savant-1.4` | 250 | 5.5M | 5M | 500K | 10 | 5M | separate |
| `subq-snap-1.3` | 1,200 | 6M | 6M | 6M | 100 | 6M | separate |

- These are defaults; each org's own limits are on the console's Organization page.
- Token limits are checked against an estimate when the request arrives, so a large request can be refused before it runs.
- The `-latest` aliases count in an org-wide **shared** pool whose numbers aren't documented.
- A 429 is not charged.

### 4.3 Savant rules the guards enforce (§6)
- **`temperature`:** any value other than 1 returns 400 `unsupported_value` on Chat. On Responses it is accepted and ignored.
- **Turning reasoning off is rejected.** `reasoning_effort: "none"`, `reasoning: {effort:"none"}` and `reasoning: {enabled:false}` all return 400.
  - Valid efforts are `low`, `high` (the default) and `max`.
  - `minimal`, `medium` and `xhigh` are accepted and run as `low`, `high` and `max`.
- **Return 400 `unsupported_parameter`:**
  - `logprobs: true`, `top_logprobs` from 1 to 20, or a non-empty `logit_bias`;
  - `audio`, or `modalities` containing `"audio"`;
  - `web_search_options`;
  - `functions` and `function_call`.
- **`tool_choice`** accepts only `"auto"` or `"none"`. Live test: `"required"` on Chat returns 200 with `finish_reason: "stop"` and **no tool call**, so SubQ silently ignores forced calls.
- **Use `max_tokens`, not `max_completion_tokens`.** Live test: Chat accepts `max_completion_tokens` (200), but the docs only describe `max_tokens`. The cap includes reasoning. The docs recommend more than 16,000 **or omitting it**; omitted, the reply can use all the remaining context.
- **On Responses, `max_output_tokens` must be at least 16.**
- **Chat content:**
  - Images only as base64 data URIs; an `http(s)` URL returns 400.
  - File parts take exactly one of `file_data` or `file_id`.
  - Live test: the nested OpenAI shape `{type:"file", file:{file_id}}` works **only for PDFs** (a `.txt` returns 400 `unsupported_file_type` "Nested file parts support only PDF files"). The flat SubQ shape `{type:"file", filename?, file_data|file_id}` works for other documents.
  - Live test: a file part pointing at an uploaded **image** returns 400 `unsupported_file_type` ("is an image, which is not supported as document input"). Images on Chat must be `image_url` parts with base64 data URIs; on Responses, `input_image` with a `file_id` works.
  - Live test: `response_format: {type:"json_object"}` works, and `stream_options.include_usage` sends a usage chunk before `[DONE]`.
  - No file URLs, audio or video parts.
  - Inline data is capped at 25 MiB per request (about 18 MiB of file bytes).
  - **Inline PDF and Word data on Chat is stored, and the API can't delete it.** Under zero data retention (ZDR) it returns 400 `document_source_unsupported`.
- **Responses content:**
  - `input_file` and `input_image` take `file_id` only.
  - An image sent as `input_file`, or a document sent as `input_image`, returns 400 `unsupported_file_type`.
  - `conversation` and `previous_response_id` can't be sent together.
- **Files:**
  - Upload limits are 50 MiB per file and 10 MiB per image.
  - An upload returns `status: "uploaded"`, and the file must reach `processed` before use, or you get 409 `file_not_ready`.
  - `error` can later flip back to `processed`.
- **Metadata:**
  - At most 16 keys; keys up to 64 characters, values up to 512.
  - Numbers and booleans are turned into strings. Objects, arrays and other non-string values such as `null` return 400 `validation_error`.
  - A `null` or `{}` for the whole field means no metadata.
- **Strict schemas** (tools with `strict: true`, `json_schema`):
  - The root must be `type: "object"`.
  - Every object needs `additionalProperties: false`, and every property must be listed in `required`.
  - Optional fields use `["T","null"]`.
- **Silent failures:**
  - Chat can return `content: null` with `finish_reason: "length"`.
  - Responses can report `status: "completed"` and `incomplete_details: null` when the reply was cut off; the only sign is `usage.output_tokens >= max_output_tokens`.
  - A Chat stream that fails after its first chunk just closes, so it must end with `[DONE]`.
  - A Responses stream must end with `response.completed`; it can instead end with `response.failed`.
  - Responses streams send `: keepalive` every 15 s (doc L6148). Chat keepalives were seen only in WLN's live tests. Neither is guaranteed.

### 4.4 Error shapes

**Chat, Responses, Conversations and Files** use `{error:{message, type, code, param?}}`. Branch on `code`.

| Status | `code` values |
|---|---|
| 400 | `validation_error`, `unsupported_value`, `unsupported_parameter`, `context_length_exceeded`, `unsupported_file_type`, `invalid_file_content`, `document_source_unsupported` |
| 400, 413, 422 | `model_rejected_request` |
| 401 | `invalid_api_key` |
| 402 | `insufficient_credits` |
| 403 | `model_not_allowed`, `zero_data_retention`, `access_denied`, `org_suspended` |
| 404 | `response_not_found` (its `type` is oddly `server_error`), `conversation_not_found`, `item_not_found`, `file_not_found`, `not_found` (Files API) |
| 409 | `file_not_ready` |
| 413 | `file_too_large` |
| 429 | `rate_limit_exceeded`, `model_rejected_request` |
| 502 | `model_backend_unavailable`, `model_backend_error`, `upstream_error` |
| 503 | `authorization_failed` |
| 504 | `model_backend_timeout` |
| 529 | `model_overloaded` |

**Decisions** uses `{detail:{error_type, message}}`.
- The documented `error_type` values are `validation_error`, `rate_limit_error` and `overloaded_error`. Treat the field as an open string.
- Also accept `detail` as an array of `{loc, msg, type}` or as a plain string.
- A Savant ID sent to Decisions returns 422.

### 4.5 Data retention (for the README, §12.2)
- Chat and Decisions inputs and outputs are deleted within 60 days.
- Responses turns are kept until their conversation is deleted.
- Uploaded files are kept until you delete them.
- Inline PDF and Word data sent on Chat is kept, and the API can't delete it.
- SubQ always logs the model, token counts, timing and your `metadata`; prompts are not part of that log.
- Customer data is not used for training.
- With ZDR: Responses doesn't save turns, so `previous_response_id` doesn't work and the full input must be resent, and Conversations returns 403 `zero_data_retention`.

---

## 5. Library API

### 5.1 Client
```ts
import { createSubq } from "subq-toolkit";

const subq = createSubq({
  apiKey?: string,              // default SUBQ_API_KEY, then SUBQUADRATIC_API_KEY; throws SubqAuthError locally if none
  baseURL?: string,             // default https://api.subq.ai/v1
  strict?: boolean,             // default false = fix + warn; true = throw SubqGuardError
  onWarning?: (w: SubqWarning) => void, // default console.warn, once per warning code per client
  savantModel?: string,         // default "subq-savant-1.4"
  snapModel?: string,           // default "subq-snap-1.3"
  timeoutMs?: number,           // default 1_800_000 (30 min) until response headers arrive (see §7.5)
  streamIdleTimeoutMs?: number, // default 120_000: an SSE body silent this long (keepalives count) is cancelled → SubqStreamIncompleteError
  maxRetries?: number,          // default 4 (§7.3)
  concurrency?: { savant?: number|false, snap?: number|false, shared?: number|false }, // default 8 / 80 / 4 (§7.4)
  fetchRemoteImages?: boolean,  // default false in the library, true in the CLI (§6.1)
  autoUploadFiles?: boolean,    // default true: Responses inline files/images go through the Files API first (§6.2)
  uploadInlineDocuments?: boolean, // default false: Chat inline PDF/Word go through the Files API instead (§6.1)
  throwOnLength?: boolean,      // default false (§6.3)
  replayReasoningTrace?: boolean, // default false (§5.7)
  prices?: Partial<PriceTable>, // override the bundled prices
  dangerouslyAllowBrowser?: boolean, // default false: throws in a browser without it
  fetch?: typeof fetch,         // base fetch (tests, proxies, an undici Agent)
  openaiOptions?: Omit<ClientOptions, "baseURL"|"apiKey"|"adminAPIKey"|"organization"|"project"|"webhookSecret"|"fetch"|"maxRetries"|"timeout"|"dangerouslyAllowBrowser">
});
```

**What the client offers:**
- **`subq.openai`:** the underlying OpenAI instance. Guards, retries, the limiter and stream checks still apply, but its errors are `openai`'s own classes (§7.1).
- **Chat and Responses:**
  - `subq.chat.completions.create(params, opts?)`: guarded, typed with SubQ fields.
  - `subq.responses.create(params, opts?)`: guarded; `stream: true` returns a checked stream.
- **Conversations:**
  - `subq.conversations.create`, `.retrieve`, `.update` (replaces all metadata) and `.delete`.
  - `subq.conversations.items.create`, `.list`, `.retrieve` and `.delete`.
  - `subq.conversations.seed(messages: string[])`: up to 20 user messages, text only, checked locally.
- **Files:**
  - `subq.files.upload(input, opts?)`: takes a `Blob`, `File`, `Uint8Array` or `ArrayBuffer` with a `filename`, and waits for `processed` by default.
  - `subq.files.list(opts?)` and `subq.files.listAll()`, an async iterator over `last_id` pages.
  - `subq.files.retrieve(id)` and `subq.files.delete(id)`.
  - `subq.files.waitUntilProcessed(id, { timeoutMs, signal })`: polls with backoff. On `error` it keeps polling until `timeoutMs`, then throws `SubqFileError` with the last status.
  - `subq.files.deleteAll({ confirm: true })`: refuses without `confirm: true`.
- **Models:**
  - `subq.models.list()`: `GET /models`.
  - `subq.models.check()`: compares the live list with the bundled table (§5.6).
- **Snap:** `subq.decide(request)` (§5.4), plus the shortcuts `subq.yesNo()`, `subq.choose()` and `subq.score()`.
- **One-liner:** `subq.ask(prompt, opts?)` (§5.3).
- **Undocumented Responses calls:** `subq.responses.retrieve(id)` and `.delete(id)` are **not shipped**: the live test found both endpoints answer 404 "route not found" (§10.2).

### 5.2 SubQ fields in the types
Exported interfaces extend the OpenAI types; nothing global is patched.
- **`SubqChatCompletion`:**
  - `choices[].message.reasoning?: string | null`
  - `usage.completion_tokens_details.reasoning_tokens`
  - `usage.prompt_tokens_details.cached_tokens`
  - `usage.prompt_tokens_details.multimodal_tokens?{image,audio,video}`
- **`SubqChatCompletionChunk`:** `choices[].delta.reasoning?: string`.
- **`SubqReasoningEffort`:** `"low" | "high" | "max" | "minimal" | "medium" | "xhigh"`. Params accept `max` even where the installed `openai` union doesn't.
- **Responses output items:** message items gain `phase?: "final_answer" | string`, and reasoning items gain `content[].type: "reasoning_text"`.

### 5.3 Savant helpers
- **`subq.ask(prompt, opts?)`** returns `Promise<{ text, reasoning, usage, cost, requestId, truncated }>`.
  - Options: `{ system?, effort?, maxTokens?, files?, onDelta?, endpoint?: "chat"|"responses", webSearch?, signal? }`.
  - It always streams internally and assembles the result, because of Node's 300 s header timeout (§7.5).
  - It uses Chat by default.
  - `webSearch: true` uses Responses with `tools:[{type:"web_search_preview"}]`. `tool_choice` stays `auto`, so the model decides whether to search; following the docs' advice, the toolkit adds one line to the instructions asking it to search.
- **`finalText(response)`** returns the text of the **last** `message` item, preferring `phase:"final_answer"`. It never uses the joined `output_text`, because that glues a preamble onto the answer when tools run.
- **`reasoningText(responseOrCompletion)`** returns readable reasoning only; it drops encrypted traces (§5.7).
- **`webSearchQueries(response)`** returns every `action.queries` entry from the `web_search_call` items.
- **`runTools({ client, endpoint, input, tools: { [name]: { description, parameters, strict?, run(args, { signal }) } }, maxRounds = 8 })`**:
  - It runs parallel calls together and streams internally.
  - On Responses it chains with `previous_response_id`, and resends `tools` and `instructions` every turn because they aren't inherited. It sends `function_call_output` only for the calls of the immediately preceding response.
  - Under ZDR (`403 zero_data_retention`, or `404 response_not_found` as the docs list for `previous_response_id`, on the first chain step), it falls back to resending the full input.
  - When it reaches `maxRounds`, it throws `SubqToolLoopError`.

### 5.4 Snap decisions (`subq-toolkit/decisions`, also on the main client)
```ts
import { createDecisions, q } from "subq-toolkit/decisions";

const snap = createDecisions({ apiKey?, baseURL?, model? = "subq-snap-1.3", validate? = true, fetch?,
  timeoutMs? = 120_000, maxRetries? = 4, concurrency? = 80, fetchRemoteImages? = false,
  dangerouslyAllowBrowser? = false });

const res = await snap.decide({
  state: string | object | unknown[],
  questions: {
    spam:    q.yesNo("Is this message spam?", { true: "...", false: "..." }),  // criteria optional
    topic:   q.choice("Which team should handle it?", { billing: "money issues", tech: null, not_found: null }),
    urgency: q.score("How urgent is it?", ["low", "medium", "high"]),
  },
  images?: SubqImageInput[],   // Uint8Array | ArrayBuffer | Blob | { base64, mediaType } | "data:..." string | https URL (only with fetchRemoteImages)
}, { signal? });

res.answers.spam.noul                 // number: the probability of yes
res.answers.topic.choice              // "billing" | "tech" | "not_found", typed from the options
res.answers.topic.probabilities; res.answers.topic.confidence
res.answers.urgency.score             // a number between levels, e.g. 1.86
res.answers.urgency.label             // added: legend[String(Math.round(score))]
res.usage; res.cost; res.requestId
```

**Shortcuts:**
- `snap.yesNo(state, question, criteria?, { threshold = 0.5 })` returns `{ yes, p }`.
- `snap.choose(state, question, options)` returns `{ choice, probabilities, confidence }`.
- `snap.score(state, question, levels)` returns `{ score, label, probabilities, confidence }`.

**Browser check:** `createDecisions` runs the same check as `openai` (a `window` or `document`, or a `WorkerGlobalScope` that isn't Workers, Deno or Node) and throws without `dangerouslyAllowBrowser`.

**Local validation** is keyed by model ID; `validate: false` skips it.

| Limit | 1.3 and `subq-snap-latest` | 1.2 (live-tested 5 Dec 2026) | 1.1 and `preview` (documented, untested) |
|---|---|---|---|
| questions | 1–256 | 1–256 | 1–128 |
| question name length | ≤ 100 characters | ≤ 100 characters | ≤ 100 characters |
| choice options | 2–2,500 | **2–255** | 2–255 |
| score levels | 2–10 | 2–10 | 2–10 |
| images | ≤ 16 | ≤ 16 | ≤ 4 |
| size of each image (decoded) | ≤ 4 MiB | ≤ 4 MiB | ≤ 4 MiB |
| all images together (decoded) | ≤ 8 MiB | ≤ 8 MiB | ≤ 8 MiB |
| request body | ≤ 13 MiB | ≤ 13 MiB | ≤ 13 MiB |

The 1.2 column was live-tested for images (5), questions (129) and options (255 accepted, 256 rejected); its other limits are assumed to be 1.3's.

- **Criteria:** `noul` criteria are optional and use the keys `"true"` and `"false"`. `choice` needs a `criteria` object. `score` needs a `criteria` array of levels.
- **Model:** a `subq-savant-*` model is rejected locally, naming the right endpoint.
- **Images:**
  - Any `data:...;base64,` prefix is stripped.
  - PNG, JPEG or WebP is detected from the magic bytes. A wrong declared `mediaType` is fixed with a warning, or throws in strict mode.
  - Width and height are read from the header without decoding the image.
  - Above about 1.6 megapixels the toolkit warns that each image costs 66 to about 1,600 input tokens depending on resolution, and that the docs advise downscaling to lower the cost.
- **Cost:** Snap's `usage` doesn't split text from image tokens. When images were sent, `cost` is a range from all-text to all-image pricing, with `approximate: true`.

### 5.5 Cost and size
- **`PRICES`** is bundled with `asOf: "2026-12-05"` and can be overridden through `createSubq({ prices })`.
- **`estimateCost(usage, { model, imagesSent? })`** returns `{ usd | { min, max }, breakdown, approximate }`. It handles:
  - **Chat:** `(prompt − cached − image) × input + image × imageIn + cached × cachedIn + completion × out`. If images were sent but `multimodal_tokens` is missing, it returns a range with `approximate: true`.
  - **Responses:** `input_tokens × input + output_tokens × out`, with no cache discount because `cached_tokens` is always 0. If `input_image` parts were sent, it returns the same kind of range.
  - **Decisions:** input only.
- **Pre-flight estimates** with web search are a lower bound, because input is counted again on every search round.
- **`estimateTokens(text)`** is a heuristic of characters ÷ 4, always labelled as an estimate.
- **`fitsContext({ inputTokens, maxTokens, model })`** checks against 4,000,000 for Savant and 393,216 for Snap, minus a 2% safety margin; the docs say requests "close to" the limit fail.

### 5.6 Models table
- **`MODELS`** records, for each known ID: kind, endpoints, context, `suggestedMaxOutput`, efforts, default rate limits, limit pool, status, retirement date, replacement, and Snap limits.
- **`subq.models.check()`** returns `{ live, unknown, retiredStillListed, missing }`. The CLI prints this as advice.
- **Unknown IDs** are sent as given. Their rules come from the `subq-savant-` or `subq-snap-` prefix, and they use the `shared` limiter pool.

### 5.7 Encrypted reasoning trace (decided by the live test)
- SubQ sometimes returns reasoning as an opaque token matching `^rt\d+\.\d+\.[A-Za-z0-9+/=]+$`, and it can be split across stream deltas. The docs don't mention it.
- **Default:** the raw value stays on the message. `reasoningText()` and `ask()` leave it out, and stream helpers buffer it so a half-token never reaches the user.
- **`replayReasoningTrace: true`** sends it back as `reasoning_content` on earlier assistant messages, which is what `@ai-sdk/subquadratic` does.
- **Live test (5 Dec 2026):** the `rt1.` trace is returned, and replaying it is accepted (200), but it showed **no memory benefit**: asked which fruit it had picked, the model said it couldn't know. So **`replayReasoningTrace` stays `false` by default.**

---

## 6. Guards (fix and warn once; `strict: true` throws `SubqGuardError`)

**How guards run:**
- Each guard has a stable `code`.
- **In fix mode** it rewrites the outgoing body and reports `SubqWarning { code, message, param, from, to }`, once per code per client. Exception: the auto-upload warnings (`inline_file`, `inline_image`, and `inline_document_retained` with `uploadInlineDocuments`) are sent on every call that uploads, because their `to` holds the new file IDs.
- **In strict mode** it throws instead.
- **Where they run:** in the fetch layer (§7.1), so they also cover calls made through `subq.openai`.
- **Which requests they touch:** only when `init.body` is a string and the content type is `application/json`. FormData, Blob, ReadableStream and `Request` inputs pass through untouched.

### 6.1 Chat Completions

| Code | Trigger | Fix |
|---|---|---|
| `temperature_not_1` | `temperature` set to anything but 1 | remove it |
| `effort_none` | `reasoning_effort: "none"` | `"low"` |
| `reasoning_disabled` | `reasoning: {effort:"none"}` or `{enabled:false}` | `reasoning_effort: "low"`, remove `reasoning` |
| `max_completion_tokens` | present | rename to `max_tokens`, **info level**: "SubQ accepts it but documents max_tokens; renamed so the reasoning budget is predictable" (live test: accepted) |
| `low_max_tokens` | `max_tokens` < 16,000 | **warn only** (reasoning shares this budget) |
| `logprobs` | `logprobs: true`, `top_logprobs` > 0, or a non-empty `logit_bias` | remove them |
| `audio` | `audio`, or `modalities` containing `"audio"` | remove `audio`; set `modalities: ["text"]` |
| `web_search_options` | present | remove it; the warning points to Responses with `web_search_preview` or `ask({ webSearch: true })` |
| `legacy_functions` | `functions` / `function_call` | convert to `tools` / `tool_choice` |
| `tool_choice_forced` | `"required"` or a named function | `"auto"`; on Chat the warning says SubQ silently ignores forced tool calls (live test: 200, no tool call) |
| `remote_image_url` | an `image_url` with an `http(s)` URL | with `fetchRemoteImages`, download it (https only, 10 s timeout, max 20 MiB, `image/*` content type) and inline it as a data URI; otherwise throw `SubqGuardError` with a hint to turn the option on |
| `image_as_file` | a `file` part (nested or flat) whose inline `file_data` bytes are PNG, JPEG or WebP | convert to an `image_url` part with a base64 data URI (live test: images as file input return 400 `unsupported_file_type`) |
| `nested_file_part` | a nested `{type:"file", file:{file_data\|file_id}}` part known not to be a PDF (sniffed `file_data` bytes, declared type, or filename) | flatten to the SubQ shape `{type:"file", filename, file_data\|file_id}` (live test: nested parts work only for PDFs). A nested `file_id` with no filename can't be checked and is left as sent |
| `unsupported_part` | `input_audio` or video parts, a file part with a URL, or one with both `file_data` and `file_id` | throw |
| `inline_too_large` | inline data would push the body over 25 MiB | throw, suggesting a Files API upload |
| `inline_document_retained` | a file part with `file_data` that is PDF or Word | **warn only**: SubQ keeps it and the API can't delete it. With `uploadInlineDocuments: true` it is uploaded through the Files API instead |
| `metadata_shape` | a non-string value, more than 16 keys, a key over 64 or a value over 512 characters | JSON-stringify objects and arrays, drop `null` values; throw when it can't fit |
| `strict_schema` | a `strict: true` tool or a `json_schema` that isn't in strict shape | add `additionalProperties:false`, make optional properties required with type `["T","null"]`; throw if the root isn't `type:"object"` |
| `stop_limits` | more than 4 stop sequences, or one over 256 characters | throw |
| `n_range` | `n` outside 1–8 | throw |
| `wrong_endpoint_model` | a `subq-snap-*` model | throw, pointing to `decide()` |
| `retired_model` | `subq-preview` or `subq-1p2-medium` | throw, with a hint to use `subq-savant-1.4` |

### 6.2 Responses

| Code | Trigger | Fix |
|---|---|---|
| `temperature_ignored` | `temperature` set | remove it (info level; the server ignores it) |
| `effort_none` | `reasoning.effort: "none"` | `"low"` |
| `min_output_tokens` | `max_output_tokens` < 16 | set to 16 |
| `low_max_tokens` | `max_output_tokens` < 16,000 | warn only |
| `conversation_and_previous` | both sent | **always throws** |
| `inline_file` | `input_file` with `file_data` | upload, wait for `processed`, swap in the `file_id` |
| `inline_image` | `input_image` with `image_url` (data URI, or `http(s)` with `fetchRemoteImages`) | upload (downloading first if remote), swap in the `file_id` |
| `part_type_mismatch` | an `input_file` whose bytes are PNG, JPEG or WebP, or an `input_image` whose bytes aren't | switch the part type |
| `tool_choice_forced` | `"required"` or a named function | `"auto"` |
| `metadata_shape` | as Chat | as Chat |
| `strict_schema` | as Chat, for `text.format` and tools | as Chat |
| `wrong_endpoint_model` | a `subq-snap-*` model | throw |
| `retired_model` | a shut-down Savant ID | throw, with a hint to use `subq-savant-1.4` |

**Auto-upload rules** (`inline_file`, `inline_image`):
- It runs **once per call**, before the concurrency slot is taken and outside the retry loop.
- It uses a raw multipart `POST /files` through the base fetch, not the `openai` client. It honours `init.signal` and uses no limiter pool.
- Sizes are checked before upload: 50 MiB per file, 10 MiB per image. Over the limit it throws `SubqPayloadTooLargeError` locally.
- In strict mode, or with `autoUploadFiles: false`, it throws `SubqGuardError`.
- Uploaded files are **not** deleted afterwards, because conversations may refer to them. The warning's `to` lists the new file IDs, and the README says how to clean up.

**Responses parameters SubQ doesn't document** (`store`, `include`, `parallel_tool_calls`, `top_p`, `truncation`, `user`, `background`, `service_tier`, `prompt_cache_key`, `reasoning.summary`, `text.verbosity`) pass through. The live suite (5 Dec 2026) found that SubQ **accepts every one of them** (200), so none gets a guard. Whether each one has an effect wasn't tested.

### 6.3 Always on (not guards; `strict` doesn't change them)
- **`SubqTruncatedError`** (it carries `.partial`, `.usage` and `.hint`: "raise max_tokens above 16,000 or lower the effort") is raised when:
  - on Chat, `finish_reason: "length"` arrives with `null` or empty content (reasoning used the whole allowance);
  - on Responses, `usage.output_tokens >= max_output_tokens` (the value taken from the request);
  - with `throwOnLength: true`, on any Chat `finish_reason: "length"`. Otherwise the result just carries `truncated: true`.
- **`SubqStreamIncompleteError`** is raised when:
  - a Chat stream closes before `data: [DONE]`;
  - a Responses stream closes before `response.completed`;
  - a Responses stream sends `response.failed` or `response.incomplete` (it becomes a typed error carrying `response.error.code`);
  - a stream stays silent past `streamIdleTimeoutMs`.
- **How the SSE check works:**
  - It parses events itself, handling lines split across chunks and `\r\n` endings.
  - It runs only when the response content type is `text/event-stream`.
  - A body the consumer cancels after the terminal event is not an error.
  - Keepalive comments are ignored but reset the idle timer.

---

## 7. Transport, errors, retries, concurrency, timeouts

### 7.1 How it fits together
- **Building the OpenAI client.** It is created as `new OpenAI({ baseURL, apiKey, adminAPIKey: null, organization: null, project: null, webhookSecret: null, fetch: subqFetch, maxRetries: 0, timeout })`.
  - `undefined` is never passed as `apiKey`, so `openai` can't fall back to `OPENAI_API_KEY` and send a user's OpenAI key to SubQ.
  - `subqFetch` removes the `openai-organization` and `openai-project` headers.
  - It warns once if `OPENAI_CUSTOM_HEADERS` is set, because those headers would go to SubQ.
- **What `subqFetch` does on each call, in order:**
  1. Applies the guards (§6), with the request path choosing the set. The rewritten body goes on with the other `init` fields unchanged (`signal`, `dispatcher`, `duplex`), and `content-length` is never set by hand.
  2. Waits for a concurrency slot (§7.4). The wait honours `init.signal`.
  3. Sends the request and retries per §7.3. The slot is released during backoff and taken again before the next attempt.
  4. **Non-SSE responses** are read in full inside `subqFetch` and returned as a new `Response`, so the slot is released at once and nothing leaks.
  5. **SSE responses** are wrapped with the completion and idle checks (§6.3). The slot is released at the end of the stream, on an error, when the wrapper is cancelled, or when `init.signal` aborts, whichever comes first.
  6. Strips the API key from every error message and `cause`.
- **Per-call settings** (`maxRetries`, `strict`, pool) reach `subqFetch` as private `x-subq-*` request headers, which `subqFetch` removes before sending.
- **SubQ-level methods** (`subq.chat…`, `subq.responses…`, `subq.files…`, `subq.conversations…`):
  - always force `maxRetries: 0` on the `openai` request options;
  - **unwrap first**: if a caught error's `cause` is a `SubqError`, rethrow that cause unchanged, because `openai` wraps anything thrown from `fetch` in `APIConnectionError` or `APIConnectionTimeoutError`;
  - then map `openai` `APIError`s (by duck typing) to `SubqError` subclasses;
  - run the truncation checks, and attach `requestId` and `cost`.
- **With `stream: true`** the SubQ methods return an `openai` `Stream` (from `"openai/streaming"`) built as `new Stream(wrappedIterator, original.controller)`. The wrapper maps errors to `SubqError` while iterating, and runs the truncation check after the terminal event.
- **`subq.openai` (escape hatch).** It keeps the guards, retries, limiter and stream checks, but surfaces `openai`'s own error classes. A local error (guard, file, stream) arrives inside `err.cause` of an `APIConnectionError`, or is thrown as-is while a stream is being iterated. The README documents this. It also warns that a per-request `maxRetries` on `subq.openai` adds `openai`'s retries on top of the toolkit's.
- **Decisions** uses the same transport code with its own small client and never imports `openai`.

### 7.2 Error classes
Every class extends `SubqError { status?, code?, type?, param?, requestId?, endpoint, raw, cause }` and carries the brand from §3.

| Class | When |
|---|---|
| `SubqAuthError` | 401, or no key found locally |
| `SubqInsufficientCreditsError` | 402 |
| `SubqPermissionError` | 403; `.code` tells `model_not_allowed`, `zero_data_retention`, `access_denied` and `org_suspended` apart |
| `SubqNotFoundError` | 404 |
| `SubqFileNotReadyError` | 409 |
| `SubqPayloadTooLargeError` | 413, or the local size checks |
| `SubqValidationError` | other 400 and 422 errors, and local validation |
| `SubqUnsupportedError` | 400 `unsupported_value` or `unsupported_parameter` that slipped past a guard |
| `SubqContextLengthError` | 400 `context_length_exceeded` |
| `SubqModelRejectedError` | `model_rejected_request` (400, 413, 422 or 429) |
| `SubqRateLimitError` | 429 `rate_limit_exceeded`, or Decisions `rate_limit_error` |
| `SubqOverloadedError` | 529 |
| `SubqServerError` | 502, 503, 504 and other 5xx |
| `SubqTimeoutError` | the client timeout |
| `SubqConnectionError` | a network failure |
| `SubqGuardError` | local; strict mode or a guard that can't fix |
| `SubqTruncatedError` | local (§6.3) |
| `SubqStreamIncompleteError` | local (§6.3) |
| `SubqFileError` | waiting for `processed` failed or timed out |
| `SubqToolLoopError` | `runTools` hit `maxRounds` |

- **One parser** handles `{error:{…}}`, `{detail:{…}}`, a `detail` array, a `detail` string and non-JSON bodies.
- **Every message** ends with `(request id: …)` when one is known.

### 7.3 Retries
- **Retried:**
  - 429 (both codes; not charged), 502, 503 and 529;
  - connection errors that happen **before the request was sent** (DNS failure, `ECONNREFUSED`, TLS failure).
- **Never retried:**
  - 400, 401, 402, 403, 404, 409, 413 and 422;
  - a timeout, or a reset after the request was sent;
  - 504 `model_backend_timeout` on any `POST` (`/chat/completions`, `/responses`, `/systemone`, `/files`, `/conversations`). The earlier attempt may still be running and billed, or may already have stored a copy; the live suite checks whether a 504 is billed. A 504 on GET or DELETE is retried;
  - any stream after its first byte.
- **Backoff:** 1 s, 2 s, 4 s, 8 s and so on, capped at 20 s, plus 0–25% jitter. Default `maxRetries` is 4.
- **Bodies that can be retried:** only string, `ArrayBuffer`, `Blob`, `FormData` and `URLSearchParams`. `ReadableStream` bodies are never retried.
- **409 `file_not_ready`** is handled only by `files.waitUntilProcessed`, never by quick retries.
- **README warning:** a cancelled Savant request may still be billed (WLN found this).

### 7.4 Concurrency
- **Pools follow SubQ's limit pools, not model families:**

  | Pool | Default slots | Used by |
  |---|---|---|
  | `savant` | 8, under SubQ's 10 | `subq-savant-1.4` |
  | `snap` | 80, under 100 | `subq-snap-1.3` |
  | `shared` | 4, because its limits aren't documented | the `-latest` aliases and unknown IDs |

- **Which calls take a slot:** `POST /chat/completions` and `POST /responses` use their model's pool, and `POST /systemone` uses the Snap pool. Files, Conversations, Models and all GET/DELETE calls use no pool.
- **Input budget:** the Savant pool also caps the summed **estimated input tokens** of in-flight requests, at 4.5M by default (SubQ's limit is 5M).
- **Turning a pool off:** set it to `false`.
- **Timeouts:** time spent waiting for a slot counts against `timeoutMs`.
- **The README explains** that SubQ's limits apply per organisation across all processes, so running several processes means setting lower numbers.

### 7.5 Timeouts on Node
- `openai` stops its own timer once response headers arrive, and it doesn't time stream bodies at all.
- Node's built-in fetch has a fixed 300 s headers timeout, which only the `undici` package can raise.
- So `ask()`, `runTools()` and the CLI always stream internally; the stream sends its headers quickly, and `streamIdleTimeoutMs` takes over from there.
- A plain non-streaming call on Node can fail after 300 s no matter what `timeoutMs` says. The README says so ("can", not "often": in the live test a max-effort non-streaming call sent its headers after 9.9 s), and shows how to pass `fetch` with an undici `Agent({ headersTimeout })`.

---

## 8. `subq-toolkit/node`: long-context packing

**`packContext(inputs: string | string[], opts?)`** returns `{ text, files: { path, bytes, estTokens }[], skipped: { path, reason }[], estTokens }`.

- **Inputs:** files, folders or glob patterns.
- **Skipped every time:** files covered by `.gitignore` or `.subqignore`, `node_modules`, `.git`, build folders, lock files, binary files (a NUL byte in the first 8 KB), and anything over `maxFileBytes` (default 2 MiB).
- **Secrets are skipped by default:** `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.p8`, `*.jks`, `*.keystore`, `*.ppk`, SSH keys (`id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`), `credentials*`, credential files (`.npmrc`, `.yarnrc.yml`, `.netrc`, `.git-credentials`, `.pypirc`, `.pgpass`, `.htpasswd`, `.dockercfg`, `gh/hosts.yml`), credential folders (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.azure`, `.gcloud`), and names containing `secret` or `keys`. Each is listed with the reason `secret`. `includeSecrets: true` overrides this, and the CLI never sets it.
- **Symlinks:** links to folders are not followed. A link to a file is packed only when its real path is inside one of the input folders (otherwise the reason is `symlink`), and the secret rules apply to the target's path too.
- **Format:** each file appears as `=== path/to/file.ts ===` followed by its contents. The headers give the model labels it can cite.
- **Budget:** `maxTokens` defaults to 3,800,000. When over, the largest files are left out first, each listed with the reason `budget`.
- **Order:** sorted by path, so the same folder always gives the same text, which helps Chat's prompt cache.

**Other exports:**
- **`fileFromPath(path)`** reads a file, sets its `filename` and detects its MIME type from the extension. Word files keep their `.doc` or `.docx` name.
- **`createSubq`** from `/node` returns a client whose `files.upload` also accepts a string path. The CLI uses this one.

---

## 9. CLI: `npx subq-toolkit <command>`

**Rules for every command:**
- **The API key** comes from `SUBQ_API_KEY`, then `SUBQUADRATIC_API_KEY`. `--api-key` works but warns about shell history. The key is never written to disk or printed; `doctor` shows its prefix only.
- **Shared flags:** `--json`, `--model`, `--quiet`, `--strict`.
- **Exit codes:**

  | Code | Meaning |
  |---|---|
  | 0 | OK |
  | 1 | Unexpected error |
  | 2 | Bad usage |
  | 3 | Missing or invalid key |
  | 4 | Over the cost cap and not confirmed |
  | 5 | API error |
  | 6 | Reply truncated |
  | 7 | Stream ended early |

- **The `--help` footer** is the only place the credit appears in normal use: `subq-toolkit by WLN (https://wln.ai) · developed by drhema · unofficial, not affiliated with Subquadratic · want a full SubQ chat app for Mac? https://wln.ai` (changed 5 Dec 2026 at the owner's request: the toolkit is developed by WLN)
- **Output:** `node:util` `parseArgs`, no extra CLI dependencies. Colour only on a TTY, and only when `NO_COLOR` is not set.
- **Remote images:** the CLI turns `fetchRemoteImages` on.

### `ask "<question>" [paths...]`
1. Packs the paths (§8).
2. Estimates tokens and cost, and warns above 2.5M estimated input tokens: a second big request within a minute will hit the 5M input-per-minute limit.
3. Stops if the estimate is over `--max-usd`, unless `--yes` is given.
4. Streams the answer to the terminal.
5. Prints the real cost at the end.

| Flag | Meaning |
|---|---|
| `--effort low\|high\|max` | default `low` in the CLI (the library default is SubQ's own `high`) |
| `--max-tokens` | default 32,000 |
| `--max-usd` | default 1.00 |
| `--yes` | skip the cost-cap prompt |
| `--web` | use Responses with web search |
| `--system` | system prompt |
| `--endpoint chat\|responses` | which API to call |
| `--dry-run` | list packed and skipped files, with reasons and the estimate; send nothing |
| `--show-reasoning` | print the reasoning text |

### Other commands

| Command | What it does |
|---|---|
| `decide "<state>"` (or `-` for stdin) | One of `--yes-no "<q>"`, `--choice "<q>" --options a,b,c` or `--score "<q>" --levels low,mid,high`. `--image <path or url>` can be repeated up to 16 times. Prints the answer with its probabilities. |
| `models` | Lists the live models and prints the `models.check()` advice. |
| `files ls` | Lists files. |
| `files upload <path...>` | Uploads files. |
| `files rm <id...>` | Deletes files. |
| `files rm --all` | Deletes every file. Needs typed confirmation, or `--yes`. |
| `cost` | Works offline. `--input N --output N [--cached N] [--image N] [--model]`, or `--usage <file.json>`. |
| `setup opencode` | Prints the `/connect` steps; SubQ is built into OpenCode. |
| `setup vscode` | Prints the `chatLanguageModels.json` block, keeping `thinking: true`, which stops VS Code sending `temperature`. |
| `setup codex` | Prints the model-catalog command and the `config.toml` provider block (`wire_api = "responses"`, `env_key = "SUBQ_API_KEY"`). |
| `doctor` | Checks the Node version, the key (prefix only), whether `GET /models` is reachable and how fast, and clock drift. Prints a fix for each failure. |

- **Every `setup` command** uses the **pinned** `subq-savant-1.4` instead of the cookbook's `subq-savant-latest`, and explains why: the alias uses the shared limit pool.
- **`setup … --write`** edits the config file only after showing a diff and asking `y/N`, and keeps a `.bak` copy.

---

## 10. Testing

### 10.1 CI (GitHub Actions, no key, no network)
- **Test runner:** `vitest` with a mocked `fetch`; fixtures are built from the docs' own examples.
- **Guards:** for every guard code, one test in fix mode and one in strict mode.
- **Stream fixtures:**
  - Chat ending with `[DONE]`, and Chat ending without it;
  - keepalive comments, an idle timeout, and an `rt1.` token split across deltas;
  - tool-call deltas by index, and a final usage-only chunk;
  - Responses ending with `response.completed`, ending with `response.failed`, and closing early;
  - `\r\n` line endings and events split across chunks.
- **Transport:**
  - an error thrown inside `fetch` comes out unwrapped from the SubQ methods, and arrives as `.cause` on `subq.openai`;
  - concurrency slots are released for unread JSON bodies, cancelled streams and aborted requests;
  - no `OpenAI-Organization` header is sent, even with `OPENAI_ORG_ID` set.
- **Errors:** every shape in §4.4, plus Decisions `detail` as an object, an array and a string.
- **Retries** (with fake timers):
  - the statuses that should retry do, and the others don't;
  - nothing is retried after a stream's first byte;
  - a 504 on chat or responses isn't retried.
- **Validation:** Decisions limits for each model ID, image magic bytes and sizes, and the megapixel warning.
- **Cost:** all three usage shapes, and the approximate ranges.
- **`packContext`:** the ignore rules, the secret, binary and budget skips, and a stable order.
- **Runtimes:**
  - Node 22 and 24 (each new LTS line is added as it ships);
  - a Bun smoke test, and a Deno smoke test using an `npm:` import;
  - an edge smoke test (`@edge-runtime/vm`) that imports the main and `/decisions` entries and runs a mocked chat call and a `decide()` with one image;
  - a browser check: it throws without `dangerouslyAllowBrowser`.
- **Package:**
  - `publint` and `@arethetypeswrong/cli` must pass;
  - `npm pack`, install into an empty project, then both `import` and `require` the main and `/decisions` entries;
  - `instanceof` and `isSubqError` must work across the two entries;
  - the packed contents must contain only the files listed in §3.
- **Forward compatibility:** a job against `openai@latest`.

### 10.2 Live suite (this Mac only, the owner's key, capped at about $1 in total)
- **How it runs:** `SUBQ_LIVE=1 npm run test:live`. It reads `SUBQ_API_KEY` from the environment only and never runs in CI.
- **Spend tracker:** it adds up `estimateCost` across the tests and stops before the next test would pass $1.00.
- **Savant settings:** effort `low` and small prompts.
- **Results** go to `research/live-results-<date>.md` (private), with no key and no personal data.

**Questions it settles before 1.0** (each result sets a guard or a default):
1. Does Chat accept, ignore or reject `max_completion_tokens`?
2. What does `tool_choice: "required"` return, and with which `code`?
3. Does `response_format: {type:"json_object"}` work on Chat?
4. Do Chat streams include usage with `stream_options.include_usage`?
5. Does a flat Chat `file` part with a `file_id` work for non-PDF documents and for images?
6. Does replaying the `rt1.` trace as `reasoning_content` work, and does it help (§5.7)?
7. Which undocumented Responses parameters are accepted, which ignored, and which rejected?
8. Do `GET` and `DELETE /responses/{id}` exist?
9. How many tokens does an image cost on Savant?
10. Does a `subq-snap-latest` reply echo the alias, or `subq-snap-1.3`?
11. Does `subq-snap-1.2` accept more than 4 images, 128 questions or 255 options?
12. How long do response headers take on a non-streaming call with a long reasoning phase? Is it over 300 s?
13. Is a 504 `model_backend_timeout` billed?
14. Does `api.subq.ai` send CORS headers?
15. A Snap 1.3 smoke test: one `noul`, one `choice` and one `score` question with one image. Do the answers match the types?

**Suite behaviour:** a free `GET /models` runs first, without retries. If it can't reach SubQ at all (sandbox, DNS, offline), the whole suite stops with one clear message, spends nothing and writes no results file, instead of recording a connection failure per test. Raw calls send `content-type` only with a body. The key is never written.

**Results (5 Dec 2026, about $0.01 in total; full log in `research/live-results-2026-12-05.md`):**
1. **`max_completion_tokens`:** accepted on Chat (200). Decision: keep the rename to `max_tokens`, at info level, so the reasoning budget is predictable.
2. **`tool_choice: "required"`:** 200, `finish_reason: "stop"`, no tool call; SubQ silently ignores it. Decision: keep the guard (send `"auto"`), and the Chat warning says so.
3. **`response_format: {type:"json_object"}`:** works on Chat. Decision: no guard touches it; a unit test checks that.
4. **`stream_options.include_usage`:** works on Chat; the stream ends with `[DONE]`.
5. **Chat file parts:** nested `{file:{file_id}}` for a `.txt` → 400 `unsupported_file_type` ("Nested file parts support only PDF files"); flat `{type:"file", file_id}` for a `.txt` works; a file part pointing at an uploaded image → 400 `unsupported_file_type`. Decision: new guards `nested_file_part` (flatten a nested non-PDF part) and `image_as_file` (inline PNG/JPEG/WebP file data becomes an `image_url` data URI); the README says uploaded image `file_id`s can't be used on Chat.
6. **`rt1.` trace replay:** the trace is returned; replaying it is accepted (200) but gave no memory benefit. Decision: `replayReasoningTrace` stays `false` (§5.7).
7. **Undocumented Responses parameters:** all eleven accepted (200). Decision: keep passing them through (§6.2).
8. **`GET` / `DELETE /responses/{id}`:** both 404 "route not found". Decision: `responses.retrieve` and `.delete` are not shipped.
9. **Savant image cost:** a 1×1 PNG cost 184 image tokens, reported in `usage.prompt_tokens_details.multimodal_tokens.image` on Chat. Noted in the README's cost section.
10. **`subq-snap-latest`:** replies echo `"model": "subq-snap-latest"` (the alias).
11. **`subq-snap-1.2`:** 5 images accepted, 129 questions accepted, 255 options accepted, 256 options rejected (400 `validation_error`); 1.3 accepts 256. Decision: `SNAP_LIMITS_1_2` (1.3's limits, 255 options); 1.1 and preview stay on `SNAP_LIMITS_OLD`, untested (§4.2, §5.4).
12. **Header time:** a max-effort non-streaming call sent headers after 9.9 s. Decision: keep streaming internally; the README says the 300 s limit "can" be hit, not that it is common.
13. **504 billing:** not settled; it can't be triggered on purpose.
14. **CORS:** preflight answers `access-control-allow-origin: *` for `authorization,content-type`. Decision: keep `dangerouslyAllowBrowser` (the risk is key exposure); the README says browsers technically can call the API, which is why the flag exists.
15. **Snap 1.3 smoke:** `noul`, `choice` and `score` answers matched their types.

---

## 11. Release

- **Repo:** `github.com/dublyo/subq`, public. It was empty with default branch `main` when checked on 5 Dec 2026.
  - `research/` and any `.env` files are git-ignored and never pushed.
  - The npm package name stays `subq-toolkit`.
- **Workflow:**
  - `main` is protected; changes go in through PRs.
  - Conventional commits.
  - `CHANGELOG.md` is kept by hand.
- **Publishing:**
  - A GitHub Actions workflow runs on every `v*` tag: build, test, `publint`, attw, then `npm publish --provenance --access public`.
  - It uses **npm trusted publishing** (GitHub OIDC), so no token is stored. The fallback is an `NPM_TOKEN` secret that the owner adds.
- **Versions:**
  - `0.1.0`: the owner tests a local `npm pack` build, then `npx`.
  - `0.x` fixes.
  - `1.0.0` on the owner's OK.
- **Needs the owner's explicit OK each time:**
  - the first push, and every push to `main`;
  - setting up npm trusted publishing or a token;
  - every publish;
  - the wln.ai page deploy;
  - running the live suite.

  Nothing is published, pushed or deployed without it.
- **Keeping up with SubQ:**
  - On every release, check SubQ's release notes against `MODELS` and refresh the dated docs snapshot.
  - After a model change, aim for a patch within a week.
  - 1.1 candidate: a weekly docs-watch action.

---

## 12. Backlink, brand and README

### 12.1 The wln.ai page: `https://wln.ai/developers/subq-toolkit`
- **Where it lives:** a content page in the wln.ai site, added to the sitemap.
- **What it contains:**
  1. a one-line description;
  2. install commands;
  3. three short examples: `ask`, `decide`, and guards on existing OpenAI code;
  4. a CLI quick start;
  5. links to npm and GitHub;
  6. a "Use SubQ in a Mac app" section linking to `/blog/subq-savant`, `/docs/subq-api-key` and `/download`;
  7. the not-affiliated line.
- **Deploy:** in the release window, only after the owner's OK.
- **Rules:**
  - no comparison with other services;
  - no SubQ logo;
  - only SubQ's published prices, with their "as of" date.

### 12.2 README structure
1. **Title and badges:** npm version, provenance, licence, CI.
2. **Description:** one line, then **"Unofficial, not affiliated with Subquadratic (SubQ)."**, then "Developed by [WLN](https://wln.ai) (drhema)."
   - After Install: a short "Want a SubQ chat app on your Mac?" section: WLN is a BYOK Mac AI chat app with SubQ Savant built in (your own key, chats with files, costs shown per reply), linking `https://wln.ai`, `https://wln.ai/blog/subq-savant` and `https://wln.ai/download`. Factual only; no comparisons.
3. **Install:** `npm i subq-toolkit`.
4. **A 60-second start:** `npx subq-toolkit ask "What does this project do?" .`
5. **Library examples:** `createSubq`, `ask`, existing OpenAI code with guards, streaming, Responses with web search, files, conversations, `decide` and its shortcuts, cost.
6. **What the guards change:** the table from §6.
7. **Errors, retries and timeouts:** from §7, including the `subq.openai` error behaviour and the Node 300 s note.
8. **Runtimes:** including the edge notes and the browser flag.
9. **CLI reference.**
10. **Data and privacy:** the points in §4.5, linking to SubQ's own pages. Include how to delete the files the toolkit uploaded for you (`files rm`, `deleteAll`).
11. **Credit:** "Developed by WLN (https://wln.ai) — drhema. WLN is a BYOK Mac AI chat app with SubQ built in." It links to `wln.ai/developers/subq-toolkit`.
12. **Licence and trademark:** MIT, plus "SubQ, SubQ Savant and SubQ Snap are trademarks of Subquadratic. This project is independent and unofficial."

### 12.3 Brand rules
- Never use the `@subq-ai` or `@subq` scopes, SubQ logos, or wording that reads as official ("the SubQ SDK", "official").
- Never compare SubQ with other services.
- Don't reserve other names with stub packages; npm forbids squatting.

---

## 13. Repository layout (planned)

```
subq/                      # github.com/dublyo/subq
  src/
    index.ts                # createSubq + re-exports
    client.ts               # SubqClient (may import openai)
    transport/fetch.ts      # subqFetch: guards, limiter, retries, body handling (no openai import)
    transport/sse.ts        # SSE completion + idle checks
    transport/limiter.ts    # pools + input-token budget
    guards/chat.ts  guards/responses.ts  guards/schema.ts  guards/content.ts  guards/warn.ts
    errors.ts               # classes, brand, parser for both shapes (no openai import)
    models.ts  prices.ts  cost.ts
    helpers/ask.ts  helpers/output.ts  helpers/tools.ts
    resources/files.ts  resources/conversations.ts  resources/models.ts
    decisions/index.ts  decisions/builders.ts  decisions/validate.ts  decisions/images.ts
    node/index.ts  node/pack.ts  node/file.ts
    cli/index.ts  cli/commands/*.ts
    util/env.ts  util/base64.ts  util/browser.ts
  test/unit/**  test/fixtures/**  test/live/**  test/runtimes/**  test/pack/**
  .github/workflows/ci.yml  release.yml
  README.md  CHANGELOG.md  LICENSE  SPEC.md
  package.json  tsconfig.json  tsup.config.ts  vitest.config.ts  .gitignore (includes research/)
```

---

## 14. Milestones

| # | Milestone | Done when |
|---|---|---|
| M0 | Scaffold | package.json, tsup (splitting), vitest, lint, CI on Node 22 and 24; `publint` and attw pass on an empty build |
| M1 | Transport | `subqFetch`, the limiter, SSE checks, the error parser and classes, retries, tested |
| M2 | Chat | the §6.1 guards, truncation checks, typed reasoning, `ask()` on Chat |
| M3 | Responses, Conversations, Files | the §6.2 guards and auto-upload, `finalText` and related helpers, `runTools`, `seed`, `listAll`, `waitUntilProcessed` |
| M4 | Decisions | the `/decisions` entry, builders, typed answers, validation for each model, images, shortcuts, browser check |
| M5 | Cost, models, packing | `PRICES`, `estimateCost`, `MODELS`, `models.check()`, `packContext`, `fileFromPath` |
| M6 | CLI | every command in §9, the exit codes, the help footer |
| M7 | Live suite | §10.2 runs under the $1 cap; results recorded; guards and defaults adjusted |
| M8 | Docs | README and CHANGELOG; the wln.ai page drafted (not deployed) |
| M9 | 0.1.0 | the owner tests the local `npm pack` build, then gives an explicit OK to push, publish and deploy |
| M10 | 1.0.0 | after the owner tests 0.1.0 |

---

## 15. Risks

| Risk | Handling |
|---|---|
| SubQ changes or retires models fast (5 IDs in about 2 months) | Pinned defaults, the `MODELS` table, rules from the ID prefix, `models check`, the release checklist |
| `openai` 7.x minor releases break types | A pinned range, the `openai@latest` CI job, and widening only after it passes |
| Users are told to install `openai` 7 but are on Node 20 | `engines` says `>=22`; the README says so up front; `doctor` checks it |
| A trademark request to rename | An unscoped descriptive name, "Unofficial" everywhere, no logo. If asked, deprecate with a pointer to the new name |
| Guards hide changes | A warning with `from` and `to` for every fix; `strict: true` |
| The docs contradict themselves (Chat file parts, Snap 1.2 limits, the deprecation table) | The live suite settles it; until then the more conservative reading wins |
| A key leaks (logs, `OPENAI_*` env fallback, browser) | Key redaction, `apiKey` never `undefined`, OpenAI org and project headers stripped, `dangerouslyAllowBrowser` |
| Cost surprises from big folders or `max` effort | CLI effort `low` by default, `--max-usd`, an estimate first, `--dry-run`, the input-per-minute warning |
| Billing on retries or cancels | No retry once a request may be running; README note |
| Low SEO value from nofollow links | The value is referral traffic and people citing the wln.ai page; the README stays honest |
