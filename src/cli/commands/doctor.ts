// `subq-toolkit doctor` (SPEC §9): Node version, key (prefix only), GET /models reachability
// and speed, and clock drift. Prints a fix for each failure.
import { parseErrorBody } from "../../errors";
import { DEFAULT_BASE_URL, normalizeBaseURL } from "../../util/env";
import { EXIT, findKey, keyPrefix, MISSING_KEY_HINT, printJson, runCommand, SHARED_HELP, usageError, type CliIO, type ExitCode } from "../util";

export const DOCTOR_HELP = `Usage: subq-toolkit doctor [flags]

Check that this machine can use SubQ: the Node version, the API key (only its
prefix is shown), whether GET /models answers and how fast, and clock drift.

${SHARED_HELP}`;

const MIN_NODE_MAJOR = 22;
const MAX_DRIFT_MS = 60_000;
const TIMEOUT_MS = 15_000;

interface Check {
  name: string;
  ok: boolean;
  /** A problem worth fixing that doesn't fail the run. */
  warning?: boolean;
  detail: string;
  fix?: string;
  /** Exit code if this check failed. */
  exit?: ExitCode;
}

export async function doctorCommand(argv: string[], io: CliIO): Promise<number> {
  return runCommand(argv, io, {}, DOCTOR_HELP, async (p, ctx) => {
    if (p.positionals.length) throw usageError("doctor takes no arguments.");
    const checks: Check[] = [];
    const now = io.now ?? Date.now;

    // 1. Node version.
    const nodeVersion = io.nodeVersion ?? process.versions.node;
    const major = Number(nodeVersion.split(".")[0]);
    checks.push(
      major >= MIN_NODE_MAJOR
        ? { name: "node", ok: true, detail: `Node ${nodeVersion}` }
        : { name: "node", ok: false, detail: `Node ${nodeVersion} is too old`, fix: `Install Node ${MIN_NODE_MAJOR} or later (the openai package 7.x needs it).`, exit: EXIT.UNEXPECTED },
    );

    // 2. Key (prefix only; never the key).
    const key = findKey(ctx);
    if (key) {
      ctx.addSecret(key.key);
      checks.push({ name: "key", ok: true, detail: `${key.source}: ${keyPrefix(key.key)}` });
      if (key.source === "--api-key") ctx.warn("--api-key can end up in your shell history. Prefer the SUBQ_API_KEY environment variable.");
    } else {
      checks.push({ name: "key", ok: false, detail: "No key in SUBQ_API_KEY or SUBQUADRATIC_API_KEY", fix: MISSING_KEY_HINT, exit: EXIT.KEY });
    }

    // 3. GET /models (without a key it still shows whether the API is reachable) and 4. clock drift.
    // The key is sent here: the same https rule as the library (throws for a bad SUBQ_BASE_URL).
    const base = normalizeBaseURL(io.env.SUBQ_BASE_URL?.trim() || DEFAULT_BASE_URL);
    const doFetch = io.fetch ?? globalThis.fetch;
    const started = now();
    try {
      const signal = io.signal ? AbortSignal.any([io.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS);
      const res = await doFetch(`${base}/models`, {
        headers: key ? { authorization: `Bearer ${key.key}` } : {},
        signal,
      });
      const ms = Math.round(now() - started);
      const bodyText = await res.text().catch(() => "");
      if (res.ok) {
        let count = 0;
        try {
          const data = (JSON.parse(bodyText) as { data?: unknown }).data;
          count = Array.isArray(data) ? data.length : 0;
        } catch {
          // a non-JSON 200 still proves reachability
        }
        checks.push({ name: "api", ok: true, detail: `GET ${base}/models answered in ${ms} ms (${count} model${count === 1 ? "" : "s"})` });
      } else if (res.status === 401) {
        checks.push(
          key
            ? { name: "api", ok: false, detail: `GET /models: the key was refused (401) after ${ms} ms`, fix: `Check the key at https://console.subq.ai/api-keys and set SUBQ_API_KEY again.`, exit: EXIT.KEY }
            : { name: "api", ok: true, detail: `${base} is reachable (${ms} ms); add a key to check it fully` },
        );
      } else {
        const parsed = parseErrorBody(bodyText);
        checks.push({
          name: "api",
          ok: false,
          detail: `GET /models returned ${res.status}${parsed.code ? ` ${parsed.code}` : ""}${parsed.message ? `: ${parsed.message}` : ""} (${ms} ms)`,
          fix: res.status === 403 ? "Your organisation or key can't use the API; check the SubQ console." : "Try again in a minute; if it persists, check SubQ's status.",
          exit: EXIT.API,
        });
      }

      const date = res.headers.get("date");
      const serverMs = date ? Date.parse(date) : NaN;
      if (Number.isFinite(serverMs)) {
        // The Date header has 1 s resolution; compare with the middle of the request.
        const drift = Math.round((started + now()) / 2 - serverMs);
        const secs = Math.round(drift / 1000);
        checks.push(
          Math.abs(drift) <= MAX_DRIFT_MS
            ? { name: "clock", ok: true, detail: `Clock within ${Math.max(1, Math.abs(secs))} s of the server` }
            : { name: "clock", ok: true, warning: true, detail: `Clock is ${Math.abs(secs)} s ${drift > 0 ? "ahead of" : "behind"} the server`, fix: "Turn on automatic date and time; a wrong clock can break TLS and confuse request logs." },
        );
      } else {
        checks.push({ name: "clock", ok: true, warning: true, detail: "Couldn't check the clock: no Date header" });
      }
    } catch (e) {
      const err = e as Error;
      const timedOut = err.name === "TimeoutError" || err.name === "AbortError";
      checks.push({
        name: "api",
        ok: false,
        detail: timedOut ? `GET ${base}/models got no answer within ${TIMEOUT_MS / 1000} s` : `Can't reach ${base}: ${err.message}${err.cause instanceof Error ? ` (${err.cause.message})` : ""}`,
        fix: "Check your internet connection, proxy and firewall" + (io.env.SUBQ_BASE_URL ? `, and SUBQ_BASE_URL (${base})` : "") + ".",
        exit: EXIT.API,
      });
    }

    // Report.
    const failed = checks.filter((c) => !c.ok);
    if (ctx.flags.json) {
      printJson(ctx, { ok: failed.length === 0, checks: checks.map(({ exit: _exit, ...c }) => c) });
    } else {
      const { c } = ctx;
      for (const ch of checks) {
        const mark = !ch.ok ? c.red("✗") : ch.warning ? c.yellow("!") : c.green("✓");
        ctx.out(`${mark} ${ch.name.padEnd(6)} ${ch.detail}\n`);
        if (ch.fix && (!ch.ok || ch.warning)) ctx.out(`  ${c.dim("fix:")} ${ch.fix}\n`);
      }
      ctx.out(failed.length ? `\n${c.red(`${failed.length} problem${failed.length === 1 ? "" : "s"} found.`)}\n` : `\n${c.green("All good.")}\n`);
    }
    return failed[0]?.exit ?? EXIT.OK;
  });
}
