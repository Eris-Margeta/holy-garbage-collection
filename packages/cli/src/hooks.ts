// hooks install|uninstall|status, hook <event>, and doctor.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { freeSpace, readRuns } from "./engine.js";
import { hookMain } from "./hookRuntime.js";
import { snapshotInUse } from "./inuse.js";
import { pluginFields } from "./plugins/index.js";
import { scheduleStatus } from "./schedule.js";
import { errText, fmtBytes, NAME, parseArgs, UsageError, which } from "./util.js";

const SCRIPT = `${NAME}.mjs`;
type Scope = "project" | "local" | "user";

interface HookEntry {
  matcher?: string;
  hooks: { type: string; command: string; timeout?: number }[];
}
type Settings = { hooks?: Record<string, HookEntry[]> } & Record<string, unknown>;

const EVENTS: { event: string; arg: string; matcher?: string }[] = [
  { event: "SessionStart", arg: "session-start", matcher: "startup|resume|clear|compact" },
  { event: "PreToolUse", arg: "pre-tool-use", matcher: "Bash" },
  { event: "SessionEnd", arg: "session-end" },
];

function runtimeSource(): string {
  return readFileSync(fileURLToPath(new URL("./hookRuntime.js", import.meta.url)), "utf8");
}

function paths(dir: string, scope: Scope): { settings: string; script: string; command: (arg: string) => string } {
  if (scope === "user") {
    const base = join(homedir(), ".claude");
    const script = join(base, "hooks", SCRIPT);
    return { settings: join(base, "settings.json"), script, command: (arg) => `node "${script}" ${arg}` };
  }
  return {
    settings: join(dir, ".claude", scope === "local" ? "settings.local.json" : "settings.json"),
    script: join(dir, ".claude", "hooks", SCRIPT),
    command: (arg) => `node "$CLAUDE_PROJECT_DIR/.claude/hooks/${SCRIPT}" ${arg}`,
  };
}

function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not an object");
    return v as Settings;
  } catch (e) {
    throw new UsageError(`${path} is not valid JSON (${errText(e)}); fix it first, it is not overwritten`);
  }
}

const ours = (e: HookEntry): boolean => Array.isArray(e.hooks) && e.hooks.some((h) => typeof h.command === "string" && h.command.includes(SCRIPT));

function put(path: string, content: string, written: string[], unchanged: string[]): void {
  if (existsSync(path) && readFileSync(path, "utf8") === content) {
    unchanged.push(path);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  written.push(path);
}

/** Copy the hook runtime and merge our entries into the settings file. Other hooks are kept. */
export function installHooks(dir: string, scope: Scope = "project"): { written: string[]; unchanged: string[] } {
  const p = paths(dir, scope);
  const written: string[] = [];
  const unchanged: string[] = [];
  put(p.script, runtimeSource(), written, unchanged);
  const s = readSettings(p.settings);
  const hooks: Record<string, HookEntry[]> = { ...(s.hooks ?? {}) };
  for (const ev of EVENTS) {
    const entry: HookEntry = { ...(ev.matcher ? { matcher: ev.matcher } : {}), hooks: [{ type: "command", command: p.command(ev.arg), timeout: 15 }] };
    hooks[ev.event] = [...(hooks[ev.event] ?? []).filter((e) => !ours(e)), entry];
  }
  put(p.settings, JSON.stringify({ ...s, hooks }, null, 2) + "\n", written, unchanged);
  return { written, unchanged };
}

export function uninstallHooks(dir: string, scope: Scope = "project"): string[] {
  const p = paths(dir, scope);
  const changed: string[] = [];
  if (existsSync(p.settings)) {
    const s = readSettings(p.settings);
    const hooks: Record<string, HookEntry[]> = {};
    for (const [event, list] of Object.entries(s.hooks ?? {})) {
      const kept = list.filter((e) => !ours(e));
      if (kept.length > 0) hooks[event] = kept;
    }
    const next: Settings = { ...s, hooks };
    if (Object.keys(hooks).length === 0) delete next.hooks;
    const text = JSON.stringify(next, null, 2) + "\n";
    if (text !== readFileSync(p.settings, "utf8")) {
      writeFileSync(p.settings, text);
      changed.push(p.settings);
    }
  }
  if (existsSync(p.script)) {
    unlinkSync(p.script);
    changed.push(p.script);
  }
  return changed;
}

/** What is wrong with the hook installation, as a list; empty when it is complete and current. */
export function hookProblems(dir: string, scope: Scope = "project"): string[] {
  const p = paths(dir, scope);
  const problems: string[] = [];
  if (!existsSync(p.script)) problems.push(`${p.script} is missing`);
  else if (readFileSync(p.script, "utf8") !== runtimeSource()) problems.push(`${p.script} is not the hook script of this version`);
  let s: Settings = {};
  try {
    s = readSettings(p.settings);
  } catch (e) {
    problems.push(errText(e));
  }
  for (const ev of EVENTS) {
    if (!(s.hooks?.[ev.event] ?? []).some((e) => ours(e) && e.hooks.some((h) => h.command.endsWith(` ${ev.arg}`)))) problems.push(`${p.settings} has no ${ev.event} hook of ours`);
  }
  if ((s as { disableAllHooks?: unknown }).disableAllHooks === true) problems.push(`${p.settings} sets disableAllHooks`);
  return problems;
}

function scopeOf(flags: Set<string>): Scope {
  if (flags.has("--user")) return "user";
  return flags.has("--local") ? "local" : "project";
}

export const HOOKS_HELP = `Usage: ${NAME} hooks <install|uninstall|status> [path] [options]

The agent hooks (Claude Code):
  SessionStart   creates .hgc/scratch/<session>, exports HGC_SCRATCH, tells the
                 agent the four rules and the free space
  PreToolUse     blocks the "cleanup" commands that destroy work: rm -r on /, ~,
                 .., .git or a bare variable; git clean -x; docker volume
                 removal; find / -delete
  SessionEnd     marks the session's scratch directory as ended (removes it
                 when it is empty); the engine collects it later

install copies one self-contained script to .claude/hooks/${SCRIPT}
and merges three entries into .claude/settings.json. Hooks you already have
are kept. Running it again changes nothing.

Options:
  --local    use .claude/settings.local.json (not committed)
  --user     install for every project of this user (~/.claude)

Switch parts off in .hgc.json: {"hooks": {"guard": false, "scratch": false}}`;

export function hooksCommand(argv: string[]): number {
  const p = parseArgs(argv, { flags: ["--local", "--user"] });
  const [action, path] = p.positionals;
  if (!action || !["install", "uninstall", "status"].includes(action) || p.positionals.length > 2) throw new UsageError("say what to do: install, uninstall or status");
  const dir = resolve(path ?? ".");
  if (!existsSync(dir)) throw new UsageError(`no such directory: ${dir}`);
  const scope = scopeOf(p.flags);
  if (action === "install") {
    const r = installHooks(dir, scope);
    for (const f of r.written) process.stdout.write(`wrote      ${f}\n`);
    for (const f of r.unchanged) process.stdout.write(`unchanged  ${f}\n`);
    return 0;
  }
  if (action === "uninstall") {
    const changed = uninstallHooks(dir, scope);
    for (const f of changed) process.stdout.write(`removed    ${f}\n`);
    if (changed.length === 0) process.stdout.write("nothing to remove\n");
    return 0;
  }
  const problems = hookProblems(dir, scope);
  if (problems.length === 0) {
    process.stdout.write("hooks: installed and current\n");
    return 0;
  }
  for (const x of problems) process.stdout.write(`hooks: ${x}\n`);
  return 1;
}

export const HOOK_HELP = `Usage: ${NAME} hook <session-start|pre-tool-use|session-end>

Run one hook event: reads the event as JSON on stdin, as Claude Code sends it.
For wiring the hooks by hand, and for agents that can run a command per event.
pre-tool-use exits 2 with the reason on stderr when it blocks a command.`;

export function hookCommand(argv: string[]): number {
  const event = argv[0];
  if (!event || !["session-start", "pre-tool-use", "session-end"].includes(event)) throw new UsageError("which event: session-start, pre-tool-use or session-end");
  return hookMain(event);
}

export const DOCTOR_HELP = `Usage: ${NAME} doctor [path] [options]

Checks that garbage collection is really set up here, and exits 1 when it is
not: the configuration loads, the hooks are installed, current and blocking,
the in-use probe works, a schedule is installed, the disk is above the alarm
threshold, the last scheduled run had no errors.

Options:
  --config <file>   the configuration to check
  --no-schedule     do not require an installed schedule (CI, containers)
  --no-hooks        do not require the agent hooks`;

export function doctorCommand(argv: string[]): number {
  const p = parseArgs(argv, { flags: ["--no-schedule", "--no-hooks"], values: ["--config"] });
  if (p.positionals.length > 1) throw new UsageError("give at most one path");
  const dir = resolve(p.positionals[0] ?? ".");
  if (!existsSync(dir)) throw new UsageError(`no such directory: ${dir}`);
  let failed = 0;
  const ok = (text: string): boolean => process.stdout.write(`ok    ${text}\n`);
  const warn = (text: string): boolean => process.stdout.write(`warn  ${text}\n`);
  const fail = (text: string, fix: string): void => {
    failed++;
    process.stdout.write(`FAIL  ${text}\n      fix: ${fix}\n`);
  };

  let config = null;
  try {
    config = loadConfig({ file: p.values.get("--config")?.[0], cwd: dir, plugins: pluginFields() });
    if (config.file) ok(`configuration ${config.file}: ${config.roots.length} root(s)`);
    else warn(`no configuration file: defaults, root = ${dir} (\`${NAME} init\` writes one)`);
  } catch (e) {
    fail(`configuration: ${errText(e)}`, "correct the file; nothing runs with a refused configuration");
  }

  if (!p.flags.has("--no-hooks")) {
    const problems = hookProblems(dir);
    if (problems.length > 0) {
      for (const x of problems) fail(`hooks: ${x}`, `${NAME} hooks install`);
    } else {
      ok("hooks installed and current");
      const script = join(dir, ".claude", "hooks", SCRIPT);
      const r = spawnSync(process.execPath, [script, "pre-tool-use"], {
        input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm -rf ~/" }, cwd: dir }),
        encoding: "utf8",
        env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
        timeout: 15000,
      });
      if (r.status === 2) ok("the guard blocks `rm -rf ~/`");
      else fail("the guard does not block `rm -rf ~/`", 'remove "guard": false from the hooks section of .hgc.json');
    }
  }

  const probe = snapshotInUse();
  if (probe.complete) ok(`in-use probe works (${probe.source}: ${probe.cwds.length + probe.files.length} open paths seen)`);
  else fail(`in-use probe: ${probe.source}; nothing can be proven unused, so nothing will be deleted`, process.platform === "linux" ? "mount /proc" : "install lsof");
  if (which("git")) ok("git found");
  else warn("git not found: paths inside repositories cannot be checked and are kept");

  if (!p.flags.has("--no-schedule")) {
    const s = scheduleStatus(homedir(), process.env, process.platform);
    if (s.installed) ok(`schedule: ${s.detail}`);
    else fail("no schedule installed: garbage is only collected when someone remembers", `${NAME} schedule install`);
  }

  if (config) {
    for (const path of config.alarm.paths) {
      const f = freeSpace(path);
      const min = config.alarm.minFree;
      if (!f || !min) continue;
      const low = min.bytes !== undefined ? f.free < min.bytes : (f.free / f.total) * 100 < min.percent!;
      if (low) fail(`free space on ${path}: ${fmtBytes(f.free)}, under the alarm threshold ${min.text}`, `${NAME} scan, then clean --apply; ${NAME} du to see where the space is`);
      else ok(`free space on ${path}: ${fmtBytes(f.free)} (alarm under ${min.text})`);
    }
    const runs = readRuns(config.stateDir);
    const last = runs[runs.length - 1];
    if (!last) warn("no applying run recorded yet");
    else if (last.errors > 0) fail(`the last applying run (${last.time}) had ${last.errors} error(s)`, `read ${join(config.stateDir, "actions.log")}`);
    else ok(`last applying run ${last.time}: freed ${fmtBytes(last.freed)}, no errors`);
  }

  process.stdout.write(failed === 0 ? "\ndoctor: OK\n" : `\ndoctor: ${failed} problem(s)\n`);
  return failed === 0 ? 0 : 1;
}
