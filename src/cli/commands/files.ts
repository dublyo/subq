// `subq-toolkit files ls | upload <path...> | rm <id...> | rm --all` (SPEC §9).
import {
  buildClient,
  CliExit,
  EXIT,
  fmtBytes,
  isInteractive,
  printJson,
  readLine,
  requireKey,
  runCommand,
  SHARED_HELP,
  table,
  usageError,
  type CliClient,
  type CliFile,
  type CliIO,
  type Ctx,
} from "../util";

export const FILES_HELP = `Usage: subq-toolkit files <ls | upload | rm> [flags]

  files ls                    List the files in your SubQ organisation
  files upload <path...>      Upload files and wait until they are processed
  files rm <id...>            Delete files by id
  files rm --all              Delete every file (asks you to type "delete all", or pass --yes)

Uploaded files are kept until you delete them.

Flags:
  --all          With rm: delete every file
  --yes, -y      With rm --all: skip the typed confirmation

${SHARED_HELP}`;

const OPTIONS = {
  all: { type: "boolean" },
  yes: { type: "boolean", short: "y" },
} as const;

/** The exact text `files rm --all` asks for. */
export const DELETE_ALL_PHRASE = "delete all";

async function collectFiles(client: CliClient): Promise<CliFile[]> {
  if (client.files.listAll) {
    const out: CliFile[] = [];
    for await (const f of client.files.listAll()) out.push(f);
    return out;
  }
  const page = await client.files.list?.();
  const data = page && typeof page === "object" ? (page as { data?: unknown }).data : undefined;
  return Array.isArray(page) ? (page as CliFile[]) : Array.isArray(data) ? (data as CliFile[]) : [];
}

const fileDate = (s?: number) => (typeof s === "number" ? new Date(s * 1000).toISOString().slice(0, 16).replace("T", " ") : "");

function printFiles(ctx: Ctx, files: CliFile[]): void {
  if (!files.length) {
    ctx.out("No files.\n");
    return;
  }
  const rows = [["ID", "FILENAME", "SIZE", "STATUS", "CREATED (UTC)"], ...files.map((f) => [f.id, f.filename ?? "", typeof f.bytes === "number" ? fmtBytes(f.bytes) : "", f.status ?? "", fileDate(f.created_at)])];
  ctx.out(table(rows));
}

export async function filesCommand(argv: string[], io: CliIO): Promise<number> {
  return runCommand(argv, io, OPTIONS, FILES_HELP, async (p, ctx) => {
    const [sub, ...args] = p.positionals;
    if (!sub) throw usageError("files needs a subcommand: ls, upload or rm.");
    if (p.values.all !== undefined && sub !== "rm") throw usageError("--all only goes with files rm.");

    switch (sub) {
      case "ls":
      case "list": {
        if (args.length) throw usageError("files ls takes no arguments.");
        const files = await collectFiles(await buildClient(ctx, requireKey(ctx)));
        if (ctx.flags.json) printJson(ctx, files);
        else printFiles(ctx, files);
        return EXIT.OK;
      }

      case "upload": {
        if (!args.length) throw usageError("files upload needs at least one path.");
        const client = await buildClient(ctx, requireKey(ctx));
        const uploaded: CliFile[] = [];
        for (const path of args) {
          ctx.info(ctx.c.dim(`uploading ${path}…`));
          const f = await client.files.upload(path, io.signal ? { signal: io.signal } : undefined);
          uploaded.push(f);
          if (!ctx.flags.json) ctx.out(`${f.id}  ${f.filename ?? path}  ${f.status ?? ""}\n`);
        }
        if (ctx.flags.json) printJson(ctx, uploaded);
        return EXIT.OK;
      }

      case "rm":
      case "delete": {
        const all = p.values.all === true;
        if (all && args.length) throw usageError("Pass ids or --all, not both.");
        if (!all && !args.length) throw usageError("files rm needs file ids, or --all.");
        const client = await buildClient(ctx, requireKey(ctx));

        if (!all) {
          for (const id of args) {
            await client.files.delete(id);
            if (!ctx.flags.json) ctx.out(`deleted ${id}\n`);
          }
          if (ctx.flags.json) printJson(ctx, { deleted: args });
          return EXIT.OK;
        }

        // rm --all: typed confirmation unless --yes.
        if (p.values.yes !== true) {
          if (!isInteractive(io)) throw usageError("files rm --all deletes every file and needs --yes when not run in a terminal.");
          const count = (await collectFiles(client)).length;
          if (count === 0) {
            ctx.out("No files to delete.\n");
            return EXIT.OK;
          }
          ctx.err(`This permanently deletes all ${count} file${count === 1 ? "" : "s"} in your SubQ organisation. Type "${DELETE_ALL_PHRASE}" to go on: `);
          const typed = (await readLine(io.stdin)).trim();
          if (typed !== DELETE_ALL_PHRASE) throw new CliExit("Not confirmed; nothing was deleted.", EXIT.USAGE);
        }
        const result = await client.files.deleteAll({ confirm: true, ...(io.signal ? { signal: io.signal } : {}) });
        const failed = failedDeletes(result);
        if (ctx.flags.json) printJson(ctx, { result: result ?? null });
        else ctx.out(`Deleted ${describeDeleted(result)}.\n`);
        if (failed.length > 0) {
          ctx.err(`Could not delete ${failed.length} file${failed.length === 1 ? "" : "s"}; they are still on your account:\n`);
          for (const f of failed) ctx.err(`  ${f.id}${f.message ? `  ${f.message}` : ""}\n`);
          ctx.err("Run subq-toolkit files rm --all again, or delete them by id.\n");
          return EXIT.API;
        }
        return EXIT.OK;
      }

      default:
        throw usageError(`Unknown files subcommand "${sub}". Use ls, upload or rm.`);
    }
  });
}

/** The `failed` entries of a `{ deleted, failed }` result, if any. */
function failedDeletes(result: unknown): Array<{ id: string; message?: string }> {
  const f = result && typeof result === "object" ? (result as { failed?: unknown }).failed : undefined;
  if (!Array.isArray(f)) return [];
  return f.map((x) => {
    const o = (x && typeof x === "object" ? x : {}) as { id?: unknown; error?: unknown };
    const err = o.error as { message?: unknown } | undefined;
    return { id: typeof o.id === "string" ? o.id : String(x), ...(typeof err?.message === "string" ? { message: err.message } : {}) };
  });
}

/** deleteAll may return a count, a list of ids, or `{ deleted }`. */
function describeDeleted(result: unknown): string {
  const n = (x: number) => `${x} file${x === 1 ? "" : "s"}`;
  if (typeof result === "number") return n(result);
  if (Array.isArray(result)) return n(result.length);
  if (result && typeof result === "object") {
    const d = (result as { deleted?: unknown }).deleted;
    if (typeof d === "number") return n(d);
    if (Array.isArray(d)) return n(d.length);
  }
  return "every file";
}
