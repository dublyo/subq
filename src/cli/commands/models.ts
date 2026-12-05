// `subq-toolkit models` (SPEC §9): list the live models and compare them with the bundled table.
import { compareModels, MODELS, MODELS_AS_OF } from "../../models";
import { buildClient, EXIT, fmtInt, printJson, requireKey, runCommand, SHARED_HELP, table, usageError, type CliIO } from "../util";

export const MODELS_HELP = `Usage: subq-toolkit models [flags]

List the models your key can use (GET /models) and compare them with the
toolkit's bundled model table (as of ${MODELS_AS_OF}).

${SHARED_HELP}`;

/** `models.list()` may give an array, an openai Page (`.data`) or `{ data }`. */
function idsFrom(list: unknown): string[] {
  const arr = Array.isArray(list) ? list : list && typeof list === "object" && Array.isArray((list as { data?: unknown }).data) ? (list as { data: unknown[] }).data : [];
  return arr
    .map((m) => (typeof m === "string" ? m : m && typeof m === "object" ? (m as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === "string");
}

export async function modelsCommand(argv: string[], io: CliIO): Promise<number> {
  return runCommand(argv, io, {}, MODELS_HELP, async (p, ctx) => {
    if (p.positionals.length) throw usageError(`models takes no arguments (got ${p.positionals.join(" ")})`);
    const client = await buildClient(ctx, requireKey(ctx));
    const ids = idsFrom(await client.models.list());
    const check = compareModels(ids);

    if (ctx.flags.json) {
      printJson(ctx, { ...check, bundledAsOf: MODELS_AS_OF });
      return EXIT.OK;
    }
    const { c } = ctx;
    const rows = check.live.map((id) => {
      const m = MODELS[id];
      if (!m) return [id, c.yellow("not in the bundled table"), "", ""];
      const status = m.status === "alias" ? `alias of ${m.aliasOf}` : m.status === "current" ? "current" : `${m.status} ${m.retiredOn ?? ""}`.trim();
      return [id, m.kind, `${fmtInt(m.contextTokens)} tokens`, status + (m.pool === "shared" && m.status === "alias" ? " (shared limit pool)" : "")];
    });
    ctx.out(c.bold(`Live models (${check.live.length}):`) + "\n");
    ctx.out(rows.length ? table(rows.map((r) => ["  " + r[0]!, ...r.slice(1)])) : "  (none)\n");

    const advice: string[] = [];
    for (const id of check.unknown) advice.push(`${id} is new to this toolkit: it works, with rules taken from its name and the shared limit pool. Update subq-toolkit when a release knows it.`);
    for (const id of check.retiredStillListed) advice.push(`${id} is retired${MODELS[id]?.replacement ? `; use ${MODELS[id]?.replacement}` : ""}.`);
    for (const id of check.missing) advice.push(`${id} is in the bundled table but not live for your key.`);
    if (advice.length) {
      ctx.out("\n" + c.bold("Advice:") + "\n");
      for (const a of advice) ctx.out(`  - ${a}\n`);
    } else {
      ctx.out("\n" + c.green("The bundled model table matches the live list.") + "\n");
    }
    return EXIT.OK;
  });
}
