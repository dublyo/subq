// `npx subq-toolkit <command>` entry point (SPEC §9). Built by tsup to dist/cli.mjs with a
// `#!/usr/bin/env node` banner. `main(argv, io)` is exported for tests; the process only
// runs it when this file is the program being executed.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { version as pkgVersion } from "../../package.json";
import { askCommand } from "./commands/ask";
import { costCommand } from "./commands/cost";
import { decideCommand } from "./commands/decide";
import { doctorCommand } from "./commands/doctor";
import { filesCommand } from "./commands/files";
import { modelsCommand } from "./commands/models";
import { setupCommand } from "./commands/setup";
import { EXIT, makeCtx, withFooter, type CliClient, type CliIO, type CliPackFn, type Command } from "./util";

export const VERSION: string = pkgVersion;

export const COMMANDS: Readonly<Record<string, Command>> = {
  ask: askCommand,
  decide: decideCommand,
  models: modelsCommand,
  files: filesCommand,
  cost: costCommand,
  setup: setupCommand,
  doctor: doctorCommand,
};

export const MAIN_HELP = `subq-toolkit ${VERSION}: an unofficial CLI for the SubQ API (Savant + Snap)

Usage: subq-toolkit <command> [flags]

Commands:
  ask "<question>" [paths...]   Ask Savant about files and folders (streams the answer)
  decide "<state>"              One typed Snap decision: --yes-no, --choice or --score
  models                        List live models and check the bundled model table
  files ls | upload | rm        Manage files uploaded to SubQ
  cost                          Estimate a cost offline from token counts
  setup opencode|vscode|codex   Use SubQ Savant in a coding agent
  doctor                        Check Node, the key, the API and the clock

Run "subq-toolkit <command> --help" for a command's flags.

The key comes from SUBQ_API_KEY, then SUBQUADRATIC_API_KEY. It is never written
to disk or printed.

Exit codes: 0 ok · 1 unexpected error · 2 bad usage · 3 missing or invalid key ·
4 over the cost cap · 5 API error · 6 reply truncated · 7 stream ended early

Quick start:
  npx subq-toolkit ask "What does this project do?" .`;

/** Dispatch one command line. Returns the exit code; never calls process.exit. */
export async function main(argv: string[], io: CliIO): Promise<number> {
  const [first, ...rest] = argv;
  const ctx = makeCtx(io, { json: false, quiet: false, strict: false });

  if (first === undefined) {
    ctx.err(withFooter(MAIN_HELP));
    return EXIT.USAGE;
  }
  if (first === "--help" || first === "-h") {
    ctx.out(withFooter(MAIN_HELP));
    return EXIT.OK;
  }
  if (first === "help") {
    const cmd = rest[0] !== undefined ? COMMANDS[rest[0]] : undefined;
    if (cmd) return cmd(["--help"], io);
    ctx.out(withFooter(MAIN_HELP));
    return rest[0] === undefined ? EXIT.OK : EXIT.USAGE;
  }
  if (first === "--version" || first === "-v" || first === "version") {
    ctx.out(`${VERSION}\n`);
    return EXIT.OK;
  }
  const cmd = Object.hasOwn(COMMANDS, first) ? COMMANDS[first] : undefined;
  if (!cmd) {
    ctx.err(`${ctx.c.red("error")}: unknown command "${first}". Commands: ${Object.keys(COMMANDS).join(", ")}.\nRun subq-toolkit --help for usage.\n`);
    return EXIT.USAGE;
  }
  return cmd(rest, io);
}

/** The real process IO. Library modules load lazily so `--help` and `cost` start fast. */
export function defaultIO(signal?: AbortSignal): CliIO {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    env: process.env,
    isTTY: Boolean(process.stdout.isTTY),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    createClient: async (opts) => {
      const { createSubq } = await import("../node");
      return createSubq(opts as never) as unknown as CliClient;
    },
    packContext: (async (inputs, opts) => {
      const { packContext } = await import("../node");
      return (packContext as unknown as CliPackFn)(inputs, opts);
    }) as CliPackFn,
    signal,
  };
}

/** True when this module is the executed program (also through npm's bin symlinks). */
function isEntryPoint(): boolean {
  try {
    const argv1 = process.argv[1];
    return argv1 !== undefined && realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function run(): Promise<void> {
  const controller = new AbortController();
  let interrupted = false;
  process.on("SIGINT", () => {
    // First Ctrl-C cancels the request cleanly; a second one quits at once.
    if (interrupted) process.exit(130);
    interrupted = true;
    controller.abort(new Error("Cancelled with Ctrl-C"));
  });
  // A closed pipe (e.g. `| head`) is not an error.
  process.stdout.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EPIPE") process.exit(0);
  });
  const code = await main(process.argv.slice(2), defaultIO(controller.signal));
  process.exitCode = interrupted ? 130 : code;
}

if (isEntryPoint()) {
  run().catch((e: unknown) => {
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = EXIT.UNEXPECTED;
  });
}
