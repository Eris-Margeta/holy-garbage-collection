// init: configuration, agent skill, AGENTS.md section and hooks for one repository.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_NAME } from "./config.js";
import { installHooks } from "./hooks.js";
import { NAME, one, parseArgs, UsageError } from "./util.js";

const START = `<!-- ${NAME}:start -->`;
const END = `<!-- ${NAME}:end -->`;

function template(name: string): string {
  const dir = fileURLToPath(new URL("../../templates/", import.meta.url));
  return readFileSync(join(dir, name), "utf8");
}

/** Insert or replace the marked section. Running it twice changes nothing. */
export function upsertSection(existing: string, section: string): string {
  const block = `${START}\n${section.trim()}\n${END}`;
  const a = existing.indexOf(START);
  const b = existing.indexOf(END);
  if (a >= 0 && b > a) return existing.slice(0, a) + block + existing.slice(b + END.length);
  const sep = existing.length === 0 ? "" : existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  return existing + sep + block + "\n";
}

function ensureIgnored(dir: string): boolean {
  const path = join(dir, ".gitignore");
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (/^\/?\.hgc\/?$/m.test(text)) return false;
  writeFileSync(path, text + (text.length === 0 || text.endsWith("\n") ? "" : "\n") + ".hgc/\n");
  return true;
}

/** The starter configuration: the defaults, written out so they can be read and changed. */
export const STARTER_CONFIG = `{
  "roots": ["."],
  "minAge": "24h",
  "maxDeletePerRun": "100GB",
  "pins": [],
  "alarm": { "minFree": "5%" },
  "plugins": {
    "agent-scratch": { "enabled": true, "dirs": [] },
    "worktrees": { "enabled": true, "minAge": "24h" },
    "build": { "enabled": true, "idle": "14d" },
    "caches": { "enabled": true, "cap": "5GB" },
    "docker": { "enabled": true, "builderUntil": "72h", "images": "dangling" },
    "logs": { "enabled": true, "dirs": [] },
    "xcode": { "enabled": true }
  }
}
`;

export interface InitResult {
  written: string[];
  unchanged: string[];
}

export function init(dir: string, opts: { agentsFile?: string; skillDir?: string; noAgents?: boolean; noHooks?: boolean; noConfig?: boolean } = {}): InitResult {
  const written: string[] = [];
  const unchanged: string[] = [];
  const put = (path: string, content: string): void => {
    if (existsSync(path) && readFileSync(path, "utf8") === content) {
      unchanged.push(path);
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    written.push(path);
  };
  if (!opts.noConfig) {
    // A configuration that exists is the user's: never overwritten.
    const cfg = join(dir, CONFIG_NAME);
    if (existsSync(cfg)) unchanged.push(cfg);
    else put(cfg, STARTER_CONFIG);
  }
  put(join(dir, opts.skillDir ?? join(".claude", "skills", NAME), "SKILL.md"), template("SKILL.md"));
  if (!opts.noAgents) {
    const agents = join(dir, opts.agentsFile ?? "AGENTS.md");
    const before = existsSync(agents) ? readFileSync(agents, "utf8") : "";
    put(agents, upsertSection(before, template("AGENTS-section.md")));
  }
  if (!opts.noHooks) {
    const h = installHooks(dir, "project");
    written.push(...h.written);
    unchanged.push(...h.unchanged);
  }
  if (ensureIgnored(dir)) written.push(join(dir, ".gitignore"));
  else unchanged.push(join(dir, ".gitignore"));
  return { written, unchanged };
}

export const INIT_HELP = `Usage: ${NAME} init [path] [options]

Set a repository up for garbage collection:
  - writes ${CONFIG_NAME} with the defaults spelled out (an existing one is kept)
  - writes the agent skill to .claude/skills/${NAME}/SKILL.md
  - adds a short, marked section to AGENTS.md (created if missing)
  - installs the agent hooks: .claude/hooks/${NAME}.mjs and three
    entries merged into .claude/settings.json (existing hooks are kept);
    see \`${NAME} hooks --help\`
  - adds .hgc/ (session scratch) to .gitignore

Nothing is deleted and nothing is scheduled. Next: \`scan\`, then
\`schedule install\` when the plan is what you expect.

Running it again updates the files in place and changes nothing else.

Options:
  --skill-dir <dir>     where SKILL.md goes (default .claude/skills/${NAME})
  --agents-file <file>  default AGENTS.md
  --no-agents           do not touch AGENTS.md
  --no-hooks            do not install the hooks
  --no-config           do not write ${CONFIG_NAME}
  --print-prompt        print a prompt you can paste into any coding agent, and exit`;

export function initCommand(argv: string[]): number {
  const p = parseArgs(argv, { flags: ["--no-agents", "--no-hooks", "--no-config", "--print-prompt"], values: ["--skill-dir", "--agents-file"] });
  if (p.flags.has("--print-prompt")) {
    process.stdout.write(template("PROMPT.md"));
    return 0;
  }
  if (p.positionals.length > 1) throw new UsageError("give at most one path");
  const dir = resolve(p.positionals[0] ?? ".");
  if (!existsSync(dir)) throw new UsageError(`no such directory: ${dir}`);
  const r = init(dir, { agentsFile: one(p, "--agents-file"), skillDir: one(p, "--skill-dir"), noAgents: p.flags.has("--no-agents"), noHooks: p.flags.has("--no-hooks"), noConfig: p.flags.has("--no-config") });
  for (const f of r.written) process.stdout.write(`wrote      ${f}\n`);
  for (const f of r.unchanged) process.stdout.write(`unchanged  ${f}\n`);
  process.stdout.write(`\nNothing was deleted. Next:\n  npx ${NAME} scan               # the plan: what would go, and why the rest stays\n  npx ${NAME} clean --apply      # delete it, every delete verified\n  npx ${NAME} schedule install   # once a day, at idle priority\n`);
  return 0;
}
