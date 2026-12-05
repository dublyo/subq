// `subq-toolkit setup opencode | vscode | codex [--write]` (SPEC §9).
// Prints the SubQ cookbook's coding-agent steps (docs "Use Savant in a coding agent"),
// with the pinned subq-savant-1.4 instead of the cookbook's subq-savant-latest.
// `--write` edits the config file only after a diff and a y/N answer, keeping a .bak copy.
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DEFAULT_SAVANT_MODEL } from "../../models";
import { DEFAULT_BASE_URL } from "../../util/env";
import {
  CliExit,
  confirm,
  EXIT,
  isInteractive,
  KEY_URL,
  lineDiff,
  printJson,
  runCommand,
  SHARED_HELP,
  str,
  usageError,
  type CliIO,
  type Ctx,
} from "../util";

export const SETUP_HELP = `Usage: subq-toolkit setup <opencode | vscode | codex> [--write] [flags]

Print the steps to use SubQ Savant in a coding agent.

  setup opencode   OpenCode: SubQ is built in, connect it with /connect
  setup vscode     VS Code Chat: the chatLanguageModels.json block
  setup codex      Codex CLI: the model-catalog command and the config.toml provider

Flags:
  --write          Edit the config file for you (vscode, codex): shows a diff,
                   asks y/N, and keeps a .bak copy of the old file
  --config <path>  The config file to edit (default: the agent's usual path)
  --yes, -y        With --write: don't ask

${SHARED_HELP}`;

const OPTIONS = {
  write: { type: "boolean" },
  config: { type: "string" },
  yes: { type: "boolean", short: "y" },
} as const;

/** Model id used by every setup text. */
export const SETUP_MODEL = DEFAULT_SAVANT_MODEL;

/** Why setup pins the model (SPEC §9). */
export const PINNED_EXPLANATION =
  `This uses the pinned ${SETUP_MODEL} instead of the cookbook's subq-savant-latest: ` +
  "the -latest alias counts in SubQ's shared limit pool, whose limits aren't documented, " +
  `and it can move to a new model without notice. Change the id yourself when you choose to upgrade.`;

const CHECK_PROMPT =
  "Review this repository for error-handling gaps, edge cases, and maintainability issues, and list the highest-impact fixes.";

// ---------------------------------------------------------------------------
// Texts
// ---------------------------------------------------------------------------

export function opencodeText(): string {
  return `OpenCode: SubQ is built in, so there is nothing to install or edit.

1. Launch OpenCode:
     opencode
2. Run /connect
3. Select SubQ.
4. Paste your SubQ API key (create one at ${KEY_URL}).
5. Select the model SubQ Savant 1.4 (${SETUP_MODEL}).
6. Select Default for variant.

Check it with this prompt:
  ${CHECK_PROMPT}

${PINNED_EXPLANATION}
`;
}

/** The `models` array for the SubQ group in VS Code's chatLanguageModels.json. */
export function vscodeModels(): Array<Record<string, unknown>> {
  return [
    {
      id: SETUP_MODEL,
      name: "SubQ Savant",
      url: `${DEFAULT_BASE_URL}/chat/completions`,
      toolCalling: true,
      vision: true,
      thinking: true,
      maxInputTokens: 3872000,
      maxOutputTokens: 128000,
    },
  ];
}

export function vscodeText(configPath: string): string {
  const block = `"models": ${JSON.stringify(vscodeModels(), null, 2)}`;
  return `VS Code (Chat with GitHub Copilot, 1.148 or later). On Copilot Business or Enterprise,
an admin must first allow "Bring Your Own Language Model Key in VS Code".

1. Command Palette → "Chat: Chat Settings", turn on chat.agentHost.byokModels.enabled,
   then restart VS Code.
2. Command Palette → "Chat: Manage Language Models" → Add Models → Custom Endpoint.
3. Group name: SubQ. Add a display name, enter your SubQ API key (${KEY_URL}),
   and select Chat Completions as the API type.
4. VS Code opens chatLanguageModels.json (${configPath}).
   In the SubQ group, set "models" to this and leave the rest of the file as is:

${indent(block, 3)}

   - maxInputTokens + maxOutputTokens add up to Savant's 4M context.
   - Keep "thinking": true. It stops VS Code from sending a temperature,
     which Savant rejects unless it is 1.
   - Don't add a key here: the file's own apiKey line already points to the key from step 3.
5. Set the session target below the chat input to Copilot, open the model picker,
   switch to the SubQ tab and select SubQ Savant.
6. Check it with this prompt:
     ${CHECK_PROMPT}

${PINNED_EXPLANATION}

Or let this tool do step 4 after you've done steps 1–3:
  npx subq-toolkit setup vscode --write
`;
}

export function codexCatalogCommand(): string {
  return `codex debug models --bundled | jq '{models: [.models[0]
  | .slug = "${SETUP_MODEL}" | .display_name = "SubQ Savant"
  | .context_window = 4000000 | .max_context_window = 4000000
  | .default_reasoning_level = "low"
  | .supported_reasoning_levels = [
      {effort: "low", description: "Fastest"},
      {effort: "high", description: "Deeper"},
      {effort: "max", description: "Deepest"}]
  | .service_tiers = [] | .default_service_tier = null
  | .additional_speed_tiers = [] | .apply_patch_tool_type = null
  | .supports_reasoning_summary_parameter = false
  | .support_verbosity = false]}' > ~/.codex/subq-models.json`;
}

/** The three top-level lines Codex needs (they must stay above any [table]). */
export function codexTopLines(home: string): string[] {
  return [`model = "${SETUP_MODEL}"`, `model_provider = "subq"`, `model_catalog_json = "${join(home, ".codex", "subq-models.json")}"`];
}

export function codexProviderBlock(): string[] {
  return ["[model_providers.subq]", `name = "SubQ"`, `base_url = "${DEFAULT_BASE_URL}"`, `env_key = "SUBQ_API_KEY"`, `wire_api = "responses"`];
}

export function codexText(home: string, configPath: string): string {
  return `Codex CLI (0.173 or later).

1. Keep SUBQ_API_KEY in its own file and load it from your shell profile:
     mkdir -p ~/.config/subq
     echo 'export SUBQ_API_KEY="your_api_key_here"' > ~/.config/subq/env
     chmod 600 ~/.config/subq/env
     echo '[ -f "$HOME/.config/subq/env" ] && source "$HOME/.config/subq/env"' >> ~/.zshrc
     source ~/.zshrc
   On bash, use ~/.bashrc instead of ~/.zshrc. Get a key at ${KEY_URL}.

2. Create a model catalog for Savant (needs jq). It has a 4M context window
   and the default reasoning level low:

${indent(codexCatalogCommand(), 5)}

3. Add SubQ as a provider in ${configPath}. Keep the first three lines
   above any [table]:

${indent([...codexTopLines(home), "", ...codexProviderBlock()].join("\n"), 5)}

   - env_key takes the variable's name, not the key itself.

4. If you've used Codex before, exit open sessions and restart its background server:
     codex app-server daemon restart

5. Check it from your project root:
     codex "${CHECK_PROMPT}"

${PINNED_EXPLANATION}

Or let this tool do step 3 (step 2 still needs the command above):
  npx subq-toolkit setup codex --write
`;
}

const indent = (text: string, n: number) =>
  text
    .split("\n")
    .map((l) => (l ? " ".repeat(n) + l : l))
    .join("\n");

// ---------------------------------------------------------------------------
// Config editing
// ---------------------------------------------------------------------------

/** Default chatLanguageModels.json path for VS Code's user profile. */
export function vscodeConfigPath(home: string, platform: string, env: Record<string, string | undefined>): string {
  if (platform === "darwin") return join(home, "Library", "Application Support", "Code", "User", "chatLanguageModels.json");
  if (platform === "win32") return join(env.APPDATA ?? join(home, "AppData", "Roaming"), "Code", "User", "chatLanguageModels.json");
  return join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "Code", "User", "chatLanguageModels.json");
}

export const codexConfigPath = (home: string) => join(home, ".codex", "config.toml");

const TABLE_HEADER = /^\s*\[/;
const TOP_KEYS = /^\s*(model|model_provider|model_catalog_json)\s*=/;
const SUBQ_TABLE = /^\s*\[\s*model_providers\.subq\s*\]\s*(#.*)?$/;

/**
 * Put SubQ into a Codex config.toml: the three top-level keys go first (replacing old values),
 * and the [model_providers.subq] table is replaced or appended. Everything else is kept.
 */
export function mergeCodexToml(existing: string, home: string): string {
  const lines = existing === "" ? [] : existing.replace(/\n$/, "").split("\n");
  const firstTable = lines.findIndex((l) => TABLE_HEADER.test(l));
  const topEnd = firstTable === -1 ? lines.length : firstTable;
  const top = lines.slice(0, topEnd).filter((l) => !TOP_KEYS.test(l));
  const rest = lines.slice(topEnd);

  // Drop an existing [model_providers.subq] table (up to the next table header).
  const kept: string[] = [];
  let inSubq = false;
  for (const l of rest) {
    if (TABLE_HEADER.test(l)) inSubq = SUBQ_TABLE.test(l);
    if (!inSubq) kept.push(l);
  }
  while (top.length && top[0]!.trim() === "") top.shift();
  while (kept.length && kept[kept.length - 1]!.trim() === "") kept.pop();

  const out = [...codexTopLines(home)];
  if (top.length) out.push(...top);
  if (kept.length) {
    if (out[out.length - 1]?.trim() !== "") out.push("");
    out.push(...kept);
  }
  out.push("", ...codexProviderBlock());
  return out.join("\n") + "\n";
}

/** Parse JSON that may contain comments and trailing commas (VS Code's JSONC). */
export function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // fall through to the comment-stripping parser
  }
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
      i++;
    } else if (ch === '"') {
      inString = true;
      out += ch;
      i++;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      i = i === -1 ? text.length : i + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** Find the SubQ group (an object named "SubQ", or a "SubQ" key) and set its models. Returns false if none. */
export function setVscodeModels(root: unknown, models: unknown[]): boolean {
  const isSubq = (v: unknown) => typeof v === "string" && v.trim().toLowerCase() === "subq";
  const visit = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(visit);
    if (!node || typeof node !== "object") return false;
    const obj = node as Record<string, unknown>;
    if (isSubq(obj.name) || isSubq(obj.group)) {
      obj.models = models;
      return true;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === "models") continue;
      if (isSubq(k) && v && typeof v === "object" && !Array.isArray(v)) {
        (v as Record<string, unknown>).models = models;
        return true;
      }
      if (visit(v)) return true;
    }
    return false;
  };
  return visit(root);
}

export function mergeVscodeJson(existing: string): string {
  let root: unknown;
  try {
    root = parseJsonc(existing);
  } catch {
    throw new CliExit("chatLanguageModels.json isn't valid JSON, so it was left alone.", EXIT.USAGE, "Fix the file in VS Code, or paste the block printed by `setup vscode` by hand.");
  }
  if (!setVscodeModels(root, vscodeModels())) {
    throw new CliExit(
      'No "SubQ" group in chatLanguageModels.json yet.',
      EXIT.USAGE,
      "In VS Code, do steps 1–3 of `npx subq-toolkit setup vscode` first (Add Models → Custom Endpoint, group name SubQ), then run --write again.",
    );
  }
  const indentUnit = /^\{?\s*\n(\t)/.test(existing) ? "\t" : (/\n( +)\S/.exec(existing)?.[1] ?? "  ");
  return JSON.stringify(root, null, indentUnit) + "\n";
}

/** Pick a backup name that doesn't overwrite an older backup. */
function backupPath(path: string): string {
  if (!existsSync(`${path}.bak`)) return `${path}.bak`;
  for (let n = 2; ; n++) if (!existsSync(`${path}.bak.${n}`)) return `${path}.bak.${n}`;
}

/** Lines that might hold secrets are masked in the diff. */
const SECRET_LINE = /api[-_]?key|secret|token|password|bearer/i;

async function writeWithConfirm(ctx: Ctx, path: string, before: string | undefined, after: string, yes: boolean): Promise<number> {
  if (before === after) {
    ctx.out(`${path} already has the SubQ settings; nothing to change.\n`);
    return EXIT.OK;
  }
  ctx.out(ctx.c.bold(`${before === undefined ? "Create" : "Change"} ${path}:`) + "\n");
  for (const line of lineDiff(before ?? "", after, { hide: SECRET_LINE }).split("\n")) {
    if (!line) continue;
    ctx.out((line.startsWith("+") ? ctx.c.green(line) : line.startsWith("-") ? ctx.c.red(line) : ctx.c.dim(line)) + "\n");
  }
  if (!yes) {
    if (!isInteractive(ctx.io)) throw usageError("--write needs a terminal to confirm the change, or --yes.");
    if (!(await confirm(ctx, "Write this change?"))) {
      ctx.out("Not written.\n");
      return EXIT.OK;
    }
  }
  if (before !== undefined) {
    // The backup gets the original's permissions: config files often hold tokens.
    const mode = (await stat(path)).mode & 0o777;
    const bak = backupPath(path);
    await writeFile(bak, before, { mode, flag: "wx" });
    await chmod(bak, mode);
    ctx.out(`Saved the old file as ${bak}\n`);
    await writeAtomic(path, after, mode);
  } else {
    await mkdir(dirname(path), { recursive: true });
    await writeAtomic(path, after);
  }
  ctx.out(ctx.c.green(`Wrote ${path}`) + "\n");
  return EXIT.OK;
}

/**
 * Write through a temporary file in the same folder, then rename it over the target, so a
 * crash never leaves a half-written config. A symlinked config is written at its real path.
 */
async function writeAtomic(path: string, content: string, mode?: number): Promise<void> {
  let target = path;
  try {
    target = await realpath(path);
  } catch {
    // New file: write it where asked.
  }
  const tmp = join(dirname(target), `.${basename(target)}.subq-${process.pid}-${Date.now().toString(36)}.tmp`);
  try {
    await writeFile(tmp, content, { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined) await chmod(tmp, mode);
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

export async function setupCommand(argv: string[], io: CliIO): Promise<number> {
  return runCommand(argv, io, OPTIONS, SETUP_HELP, async (p, ctx) => {
    const [target, ...extra] = p.positionals;
    if (!target) throw usageError("setup needs a target: opencode, vscode or codex.");
    if (extra.length) throw usageError(`Unexpected arguments: ${extra.join(" ")}`);
    if (ctx.flags.model) throw usageError(`setup always uses the pinned ${SETUP_MODEL}; edit the id in the config if you want another.`);
    const home = io.homeDir ?? homedir();
    const platform = io.platform ?? process.platform;
    const write = p.values.write === true;
    const yes = p.values.yes === true;
    const configFlag = str(p.values.config);

    switch (target) {
      case "opencode": {
        if (ctx.flags.json) printJson(ctx, { target, model: SETUP_MODEL, explanation: PINNED_EXPLANATION, steps: opencodeText() });
        else ctx.out(opencodeText());
        if (write) ctx.out("\nNothing to write: OpenCode keeps the key itself after /connect.\n");
        return EXIT.OK;
      }
      case "vscode": {
        const path = configFlag ?? vscodeConfigPath(home, platform, io.env);
        if (!write) {
          if (ctx.flags.json) printJson(ctx, { target, model: SETUP_MODEL, explanation: PINNED_EXPLANATION, configPath: path, models: vscodeModels() });
          else ctx.out(vscodeText(path));
          return EXIT.OK;
        }
        const before = await readIfExists(path);
        if (before === undefined) {
          throw new CliExit(
            `${path} doesn't exist yet.`,
            EXIT.USAGE,
            "In VS Code, do steps 1–3 of `npx subq-toolkit setup vscode` first, or pass --config <path>.",
          );
        }
        return writeWithConfirm(ctx, path, before, mergeVscodeJson(before), yes);
      }
      case "codex": {
        const path = configFlag ?? codexConfigPath(home);
        if (!write) {
          if (ctx.flags.json) {
            printJson(ctx, {
              target,
              model: SETUP_MODEL,
              explanation: PINNED_EXPLANATION,
              configPath: path,
              catalogCommand: codexCatalogCommand(),
              config: [...codexTopLines(home), "", ...codexProviderBlock()].join("\n") + "\n",
            });
          } else ctx.out(codexText(home, path));
          return EXIT.OK;
        }
        const before = await readIfExists(path);
        const code = await writeWithConfirm(ctx, path, before, mergeCodexToml(before ?? "", home), yes);
        ctx.out(`\nStill to do: create the model catalog (step 2 of \`npx subq-toolkit setup codex\`):\n${indent(codexCatalogCommand(), 2)}\n`);
        return code;
      }
      default:
        throw usageError(`Unknown setup target "${target}". Use opencode, vscode or codex.`);
    }
  });
}
