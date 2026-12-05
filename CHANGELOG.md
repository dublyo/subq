# Changelog

All notable changes to `subq-toolkit` are recorded here by hand. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [semantic versioning](https://semver.org/).

## [0.1.0] - 2026-12-05

The first release, for testing before 1.0.0.

**The live suite (SPEC §10.2) ran on 5 Dec 2026 against the real API, for about $0.01.** The mocked suite is built from SubQ's documentation as of 5 Dec 2026; the live results below settled the points where the docs were unclear.

### Added

- **`createSubq()`**: a client built on `openai` 7.x. It includes:
  - guarded `chat.completions.create` and `responses.create`, with checked streams;
  - `conversations` (with `seed`), `files` (`upload` waits for `processed`, plus `listAll`, `waitUntilProcessed` and `deleteAll`), and `models` (`list` and `check`);
  - the escape hatch `subq.openai`.
- **Guards** for every row in SPEC §6.1 (Chat) and §6.2 (Responses). They fix and warn once per code, or throw with `strict: true`. Inline files and images on Responses are uploaded automatically.
- **Typed errors**, all extending `SubqError`, recognised across ESM and CJS by `isSubqError`. Replies cut off at the limit throw `SubqTruncatedError`, and streams that end early throw `SubqStreamIncompleteError`.
- **Transport**:
  - retries with backoff (never on a 504 for any POST, never after a stream's first byte);
  - concurrency pools that follow SubQ's limit pools, plus a Savant input-token budget;
  - an idle timeout for streams;
  - key redaction.
- **Helpers**: `ask()`, `runTools()`, `finalText()`, `reasoningText()`, `webSearchQueries()` and handling of encrypted reasoning traces.
- **`subq-toolkit/decisions`**: a Snap client that doesn't need `openai`. It offers:
  - `q.yesNo`, `q.choice` and `q.score` builders, with answer types inferred from the questions;
  - local validation against each model's limits;
  - image type detection from the bytes, and a megapixel warning;
  - the `yesNo`, `choose` and `score` shortcuts.
- **Cost**: `PRICES` (as of 2026-12-05), `estimateCost`, `estimateRequestCost`, `estimateTokens` and `fitsContext`.
- **`subq-toolkit/node`**: `packContext` (ignore rules, secret and binary skips, token budget, stable order), `fileFromPath`, and a `createSubq` whose `files.upload` also accepts a path.
- **CLI** (`npx subq-toolkit`): `ask`, `decide`, `models`, `files`, `cost`, `setup` (opencode, vscode, codex) and `doctor`, with fixed exit codes.
- **Chat file-part guards** from the live test: `image_as_file` sends an inline PNG, JPEG or WebP file part as an `image_url` data URI, and `nested_file_part` flattens a nested non-PDF `{file:{…}}` part to SubQ's flat shape.
- **Credit**: the package lists WLN (https://wln.ai) as a contributor, and the CLI `--help` footer names WLN and points to its SubQ chat app for Mac.
- **Builds and checks**: ESM and CJS builds with `.d.mts` and `.d.cts` types, `publint` and `@arethetypeswrong/cli`, an edge-runtime smoke test, and a check that installs the packed tarball.

### Live-tested (5 Dec 2026)

- **`max_completion_tokens` on Chat** is accepted. The guard still renames it to the documented `max_tokens` so the reasoning budget is predictable, now as an info-level warning.
- **`tool_choice: "required"` on Chat** returns 200 with `finish_reason: "stop"` and no tool call: SubQ silently ignores forced tool calls. The guard keeps sending `"auto"`, and its warning now says so.
- **`response_format: {type:"json_object"}`** works on Chat; no guard touches it.
- **`stream_options.include_usage`** works on Chat, and the stream ends with `[DONE]`.
- **Chat file parts:** a nested `{type:"file", file:{file_id}}` part for a `.txt` file returns 400 `unsupported_file_type` (nested parts support only PDFs); the flat `{type:"file", file_id}` shape works. A file part that points at an uploaded image returns 400 `unsupported_file_type`, so images on Chat must go as `image_url` data URIs. Two new guards follow from this (see Added).
- **Encrypted reasoning trace:** the `rt1.` trace is returned, and replaying it as `reasoning_content` is accepted, but it showed no multi-turn memory benefit. `replayReasoningTrace` stays off by default.
- **Undocumented Responses parameters** (`store`, `include`, `parallel_tool_calls`, `top_p`, `truncation`, `user`, `background`, `service_tier`, `prompt_cache_key`, `reasoning.summary`, `text.verbosity`) are all accepted. They keep passing through unchanged.
- **`GET` and `DELETE /responses/{id}`** both answer 404 "route not found". They don't exist, so the toolkit doesn't ship `responses.retrieve` or `responses.delete`.
- **Savant image cost:** a 1×1 PNG cost 184 image tokens, reported in `usage.prompt_tokens_details.multimodal_tokens.image` on Chat.
- **`subq-snap-latest`** replies name the alias, not the version behind it.
- **`subq-snap-1.2`** accepted 5 images and 129 questions, accepted 255 choice options and refused 256 (400 `validation_error`); 1.3 accepted 256. `subq-snap-1.2` now has its own limits (1.3's, except 255 options). 1.1 and preview keep the older documented limits, untested.
- **Header time:** a non-streaming max-effort call sent its headers after about 10 s, well under Node's 300 s. `ask()`, `runTools()` and the CLI still stream internally.
- **CORS:** `api.subq.ai` answers preflights with `access-control-allow-origin: *` for `authorization` and `content-type`. `dangerouslyAllowBrowser` stays, because the risk is exposing the key.
- **Snap 1.3 smoke test** (yes/no, choice and score with one image) returned answers of the expected types.
- Not settled: whether a 504 `model_backend_timeout` is billed (it can't be triggered on purpose).

### Not in this release

- `responses.retrieve` and `responses.delete`: the live test found that SubQ has no such endpoints.
