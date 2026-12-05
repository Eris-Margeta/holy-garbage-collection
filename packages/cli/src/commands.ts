// scan, clean, du, explain, status.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import type { Config } from "./config.js";
import { loadConfig, realHome } from "./config.js";
import type { RunReport } from "./engine.js";
import { decide, freeSpace, readRuns, run } from "./engine.js";
import { snapshotInUse } from "./inuse.js";
import { pluginFields, PLUGINS } from "./plugins/index.js";
import type { Profile } from "./safety.js";
import { scheduleStatus } from "./schedule.js";
import { fmtBytes, isInside, NAME, one, parseArgs, parseDuration, tilde, UsageError } from "./util.js";
import { duChildren } from "./walk.js";

const out = (s: string): boolean => process.stdout.write(s + "\n");

function config(p: ReturnType<typeof parseArgs>): Config {
  return loadConfig({
    file: one(p, "--config"),
    cwd: process.cwd(),
    roots: p.values.get("--root"),
    stateDir: one(p, "--state-dir"),
    plugins: pluginFields(),
  });
}

function only(p: ReturnType<typeof parseArgs>): string[] | undefined {
  const names = (p.values.get("--only") ?? []).flatMap((v) => v.split(",")).filter(Boolean);
  for (const n of names) if (!PLUGINS.some((x) => x.name === n)) throw new UsageError(`--only: no plugin "${n}" (known: ${PLUGINS.map((x) => x.name).join(", ")})`);
  return names.length > 0 ? names : undefined;
}

const RUN_OPTIONS = `  --config <file>   configuration (default: ./.hgc.json, then the user config,
                    then built-in defaults with the current directory as root)
  --root <dir>      root to work in; repeatable; replaces the configured roots
  --only <plugins>  only these plugins (comma-separated or repeated)
  --keeps           also print one KEEP line for everything that stays, with the rule
  --quiet           print only the summary line (and errors)
  --json            the full report as JSON on stdout
  --state-dir <d>   where the action log and the run ledger go`;

export const SCAN_HELP = `Usage: ${NAME} scan [options]

Plan a garbage collection and print it. Deletes nothing, ever: scan has no
--apply. One WOULD line per item with its size and the reason it qualifies.

${RUN_OPTIONS}

Exit: 0 plan printed, 1 a check failed, 2 configuration refused,
3 free space under the alarm threshold, 4 a plugin's plan is over the budget.`;

export const CLEAN_HELP = `Usage: ${NAME} clean [--apply] [options]

Without --apply this is \`scan\`: a dry run. With --apply the plan is carried
out: every item is checked again right before it goes, removed without a
shell, and verified gone. One line per action, one summary line at the end:

  OK hgc freed=1.84GB deleted=12 kept=40 errors=0 free=63.1GB

  --apply           really delete
${RUN_OPTIONS}

Exit: 0 done, 1 an action failed or could not be verified, 2 configuration
refused, 3 free space still under the alarm threshold, 4 a plugin's plan was
over maxDeletePerRun and was refused, 5 another run holds the lock.`;

async function runCommand(argv: string[], allowApply: boolean): Promise<number> {
  const p = parseArgs(argv, { flags: ["--keeps", "--quiet", "--json", ...(allowApply ? ["--apply"] : [])], values: ["--config", "--root", "--only", "--state-dir"] });
  if (p.positionals.length > 0) throw new UsageError(`unexpected argument "${p.positionals[0]}" (roots are given with --root)`);
  const cfg = config(p);
  const json = p.flags.has("--json");
  const quiet = p.flags.has("--quiet") || json;
  const apply = allowApply && p.flags.has("--apply");
  const report: RunReport = await run({
    config: cfg,
    apply,
    only: only(p),
    showKeeps: p.flags.has("--keeps"),
    emit: (l) => {
      if (!quiet || l.startsWith("ERROR") || l.startsWith("REFUSED")) (json ? process.stderr : process.stdout).write(l + "\n");
    },
  });
  if (json) {
    out(JSON.stringify(report, null, 2));
    return report.exitCode;
  }
  if (!quiet) {
    for (const r of report.plugins) {
      if (r.skipped) out(`SKIP     ${"".padStart(9)}  ${r.name.padEnd(13)} ${r.skipped}`);
      for (const n of r.notes) out(`NOTE     ${"".padStart(9)}  ${r.name.padEnd(13)} ${n}`);
    }
    if (!apply && report.candidates > 0) out(`\nNothing was deleted. To delete these ${report.candidates} item(s): ${NAME} clean --apply`);
    if (!p.flags.has("--keeps") && report.kept > 0) out(`${report.kept} item(s) are kept by a rule; --keeps shows each with its reason.`);
  }
  for (const a of report.alarms) out(a);
  out(report.summary);
  return report.exitCode;
}

export const scanCommand = (argv: string[]): Promise<number> => runCommand(argv, false);
export const cleanCommand = (argv: string[]): Promise<number> => runCommand(argv, true);

export const DU_HELP = `Usage: ${NAME} du [path] [options]

Where the space is: the size on disk of every child of a directory, largest
first. Children are measured in parallel, never across filesystems, hard
links once. Read-only.

Options:
  --top <n>    show the n largest (default 20)
  --json       machine-readable`;

export async function duCommand(argv: string[]): Promise<number> {
  const p = parseArgs(argv, { flags: ["--json"], values: ["--top"] });
  if (p.positionals.length > 1) throw new UsageError("give at most one path");
  const dir = resolve(p.positionals[0] ?? ".");
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) throw new UsageError(`not a directory: ${dir}`);
  const top = Number(one(p, "--top") ?? "20");
  if (!Number.isInteger(top) || top < 1) throw new UsageError("--top: a whole number >= 1");
  const t0 = Date.now();
  const entries = await duChildren(dir);
  const total = entries.reduce((n, e) => n + e.bytes, 0);
  if (p.flags.has("--json")) {
    out(JSON.stringify({ path: dir, total, seconds: (Date.now() - t0) / 1000, entries: entries.slice(0, top) }, null, 2));
    return 0;
  }
  for (const e of entries.slice(0, top)) {
    const flags = [e.otherFilesystem ? "other filesystem, not measured" : "", e.truncated ? "incomplete: very large" : "", e.errors > 0 ? `${e.errors} unreadable` : ""].filter(Boolean).join("; ");
    out(`${fmtBytes(e.bytes).padStart(9)}  ${tilde(e.path)}${flags ? `  (${flags})` : ""}`);
  }
  if (entries.length > top) out(`${"".padStart(9)}  ... and ${entries.length - top} smaller`);
  const f = freeSpace(dir);
  out(`${fmtBytes(total).padStart(9)}  total of ${entries.length} entries in ${tilde(dir)}${f ? `; ${fmtBytes(f.free)} free of ${fmtBytes(f.total)}` : ""}; ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return 0;
}

export const EXPLAIN_HELP = `Usage: ${NAME} explain <path> [options]

Run every keep rule against one path and say which one keeps it, or that none
does. Deletes nothing. Use it when you expected something to be collected and
it was not, or before removing something by hand.

Options:
  --config <file>   configuration (pins and roots come from it)
  --min-age <dur>   age rule to test with (default: minAge of the configuration)
  --recreatable     test with the name scan used for proven build output and
                    caches (default: the strict scan, as for scratch)`;

export async function explainCommand(argv: string[]): Promise<number> {
  const p = parseArgs(argv, { flags: ["--recreatable"], values: ["--config", "--min-age", "--root", "--state-dir"] });
  if (p.positionals.length !== 1) throw new UsageError("give exactly one path");
  const path = resolve(p.positionals[0]!);
  const cfg = config(p);
  const home = realHome();
  let real = path;
  try {
    real = realpathSync(dirname(path)) + path.slice(dirname(path).length);
  } catch {
    // decide() reports it
  }
  const root = cfg.roots.find((r) => isInside(real, r)) ?? dirname(real);
  const profile: Profile = p.flags.has("--recreatable") ? "recreatable" : "strict";
  const minAgeSec = one(p, "--min-age") ? Math.max(3600, parseDuration(one(p, "--min-age")!)) : cfg.minAgeSec;
  const kind = existsSync(path) && !lstatSync(path).isDirectory() ? "file" : "tree";
  const d = await decide({ path, kind, reason: "no rule keeps it", profile, minAgeSec, root }, { config: cfg, home, now: Date.now(), inUse: snapshotInUse() });
  out(`${tilde(path)}${d.measure ? `  ${fmtBytes(d.bytes)}, ${d.measure.files} files` : ""}`);
  for (const t of d.trace) out(`  ok    ${t}`);
  if (d.delete) {
    out(`  =>    no rule keeps it (${profile} scan, root ${root}). A plugin would still have to select it.`);
  } else {
    out(`  KEEP  ${d.code}: ${d.detail}`);
  }
  return 0;
}

export const STATUS_HELP = `Usage: ${NAME} status [options]

Free space against the alarm threshold, the schedule, and the last runs from
the ledger. Read-only.

Options:
  --config <file>   configuration
  --runs <n>        how many runs to show (default 7)
  --json            machine-readable

Exit: 0, or 3 when free space is under the alarm threshold.`;

export function statusCommand(argv: string[]): number {
  const p = parseArgs(argv, { flags: ["--json"], values: ["--config", "--runs", "--root", "--state-dir"] });
  const cfg = config(p);
  const n = Number(one(p, "--runs") ?? "7");
  if (!Number.isInteger(n) || n < 1) throw new UsageError("--runs: a whole number >= 1");
  const runs = readRuns(cfg.stateDir);
  const sched = scheduleStatus(homedir(), process.env, process.platform);
  const min = cfg.alarm.minFree;
  const disks = cfg.alarm.paths.flatMap((path) => {
    const f = freeSpace(path);
    if (!f) return [];
    const low = min ? (min.bytes !== undefined ? f.free < min.bytes : (f.free / f.total) * 100 < min.percent!) : false;
    return [{ ...f, low }];
  });
  const alarm = disks.some((d) => d.low);
  if (p.flags.has("--json")) {
    out(JSON.stringify({ config: cfg.file, roots: cfg.roots, disks, alarmUnder: min?.text ?? null, schedule: sched, runs: runs.slice(-n), totalFreed: runs.reduce((a, r) => a + r.freed, 0) }, null, 2));
    return alarm ? 3 : 0;
  }
  out(`config    ${cfg.file ?? "(none: built-in defaults)"}`);
  for (const d of disks) out(`${d.low ? "ALARM   " : "free    "}  ${fmtBytes(d.free)} of ${fmtBytes(d.total)} on ${tilde(d.path)}${min ? ` (alarm under ${min.text})` : ""}`);
  out(`schedule  ${sched.installed ? sched.detail : `not installed (${NAME} schedule install)`}`);
  if (runs.length === 0) out("runs      none recorded yet");
  for (const r of runs.slice(-n)) out(`run       ${r.time}  freed=${fmtBytes(r.freed)} deleted=${r.deleted} kept=${r.kept} errors=${r.errors} ${r.seconds}s exit=${r.exit}`);
  if (runs.length > 0) out(`total     ${fmtBytes(runs.reduce((a, r) => a + r.freed, 0))} freed in ${runs.length} recorded run(s)`);
  return alarm ? 3 : 0;
}
