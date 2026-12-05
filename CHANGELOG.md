# Changelog

All notable changes to `subq-toolkit` are recorded here by hand. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [semantic versioning](https://semver.org/).

## [0.1.0] - 2026-12-05

The first release, for testing before 1.0.0.

**The live suite (SPEC §10.2) has not been run yet.** Every test so far runs against mocked `fetch`, built from SubQ's documentation as of 5 Dec 2026. Until the live run, the guards and defaults follow the more cautious reading of the docs wherever they are unclear.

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
- **Builds and checks**: ESM and CJS builds with `.d.mts` and `.d.cts` types, `publint` and `@arethetypeswrong/cli`, an edge-runtime smoke test, and a check that installs the packed tarball.

### Not in this release

- `responses.retrieve` and `responses.delete`: SubQ doesn't document them, so they wait for the live test.
- Whether undocumented Responses parameters (`store`, `include`, `top_p`, …) need guards. They pass through unchanged for now.
- Replaying the encrypted reasoning trace stays off by default (`replayReasoningTrace: false`) until the live test shows whether it helps.
