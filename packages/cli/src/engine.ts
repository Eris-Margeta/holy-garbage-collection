// The engine. Plugins propose; this file decides, deletes, verifies and
// reports. Every candidate goes through every keep rule, in one place, and a
// rule that cannot be evaluated counts as "keep".
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, closeSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync,
} from "node:fs";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import type { Config } from "./config.js";
import { realHome } from "./config.js";
import { git, GitError, isTracked, pathState, repoOf, workLeft } from "./git.js";
import type { InUse } from "./inuse.js";
import { snapshotInUse, usedBy } from "./inuse.js";
import { PLUGINS } from "./plugins/index.js";
import type { Batch, Candidate, CommandAction, Plugin } from "./plugins/types.js";
import { present, removeVerified } from "./remove.js";
import type { KeepCode } from "./safety.js";
import { neverPath, pinnedBy, protectedName } from "./safety.js";
import { ConfigError, errText, fmtAge, fmtBytes, fmtBytesKv, isInside, isInsideOrSame, tilde } from "./util.js";
import type { Measure } from "./walk.js";
import { diskBytes, measure } from "./walk.js";

export interface Decision {
  delete: boolean;
  code?: KeepCode;
  detail: string;
  bytes: number;
  /** The path with every directory above it resolved. */
  real: string;
  measure?: Measure;
  /** Rules passed, in order: for `explain`. */
  trace: string[];
}

export interface DecideEnv {
  config: Config;
  home: string;
  now: number;
  inUse: InUse;
}

function keep(code: KeepCode, detail: string, real: string, trace: string[], m?: Measure): Decision {
  return { delete: false, code, detail, bytes: m?.bytes ?? 0, real, measure: m, trace };
}

function codeOf(why: string): { code: KeepCode; detail: string } {
  const i = why.indexOf(" ");
  return { code: why.slice(0, i) as KeepCode, detail: why.slice(i + 1) };
}

/** Run every keep rule against one candidate. Never throws: an error is a reason to keep. */
export async function decide(c: Candidate, env: DecideEnv): Promise<Decision> {
  const trace: string[] = [];
  let real = c.path;
  let m: Measure | undefined;
  try {
    let st;
    try {
      st = lstatSync(c.path);
    } catch (e) {
      return keep("CHANGED", `no longer there (${errText(e)})`, real, trace);
    }
    if (st.isSymbolicLink()) return keep("SYMLINK", "a symbolic link is never followed and never selected", real, trace);
    trace.push("not a symbolic link");

    real = join(realpathSync(dirname(c.path)), basename(c.path));
    const root = realpathSync(c.root);
    if (!isInside(real, root)) return keep("OUTSIDE-ROOT", `not inside ${root}`, real, trace);
    trace.push(`inside the root ${root}`);

    const never = neverPath(real, env.home, root);
    if (never) return keep("NEVER-PATH", never, real, trace);
    trace.push("not a protected location");

    const self = protectedName(c.profile)(basename(real), st.isDirectory());
    if (self) return keep("PROTECTED", `${self}: ${real}`, real, trace);

    const pin = pinnedBy(real, root, env.config.pins);
    if (pin) return keep("PIN", pin, real, trace);
    trace.push("not pinned");

    if (!env.inUse.complete) return keep("IN-USE-UNKNOWN", `cannot see what is in use (${env.inUse.source})`, real, trace);
    const user = usedBy(env.inUse, real) ?? (real !== c.path ? usedBy(env.inUse, c.path) : null);
    if (user) return keep("IN-USE", user, real, trace);
    trace.push("no process uses it");

    m = c.measured ?? (await measure(real, { protect: protectedName(c.profile) }));
    if (m.crossedMount) return keep("MOUNT", `another filesystem is mounted at ${m.crossedMount}`, real, trace, m);
    if (m.truncated) return keep("UNKNOWN", "too large to check completely", real, trace, m);
    if (m.errors.length > 0) return keep("UNKNOWN", `could not read ${m.errors.length} entr${m.errors.length === 1 ? "y" : "ies"} (${m.errors[0]})`, real, trace, m);
    trace.push("one filesystem, fully readable");

    const ageSec = (env.now - m.newestMtimeMs) / 1000;
    if (ageSec < c.minAgeSec) return keep("YOUNG", `newest change ${fmtAge(ageSec)} ago (min age ${fmtAge(c.minAgeSec)})`, real, trace, m);
    trace.push(`nothing newer than ${fmtAge(c.minAgeSec)} (newest change ${fmtAge(ageSec)} ago)`);

    // A bare repository has no working tree to be clean and, cloned bare, no remote-tracking refs:
    // whether its commits exist anywhere else cannot be told from here.
    if (m.bareRepos.length > 0) return keep("GIT-BARE", `a bare git repository inside (${m.bareRepos[0]}): its commits may exist only here`, real, trace, m);

    // Git repositories inside the candidate: each must hold nothing that exists only here.
    const own = join(real, ".git");
    const nested = m.gitEntries.filter((g) => !(c.kind === "worktree" && g === own));
    if (nested.length > 50) return keep("UNKNOWN", `${nested.length} git repositories inside: not checked one by one`, real, trace, m);
    const trees: string[] = c.kind === "worktree" ? [real] : [];
    for (const g of nested) {
      const tree = dirname(g);
      const why = workLeft(tree, { wholeRepo: lstatSync(g).isDirectory() });
      if (why) {
        const k = codeOf(why);
        return keep(k.code, `${k.detail} (${tree})`, real, trace, m);
      }
      trees.push(tree);
    }
    if (nested.length > 0) trace.push(`${nested.length} git repositor${nested.length === 1 ? "y" : "ies"} inside: clean and pushed`);

    // Protected names. A file that git tracks in a clean, pushed tree exists elsewhere and does not count.
    for (const hit of m.protectedHits) {
      if (m.gitEntries.some((g) => isInside(hit.path, g))) continue;
      const owner = trees.filter((t) => isInside(hit.path, t)).sort((a, b) => b.length - a.length)[0];
      if (owner && isTracked(owner, hit.path)) continue;
      return keep("PROTECTED", `${hit.why}: ${hit.path}`, real, trace, m);
    }
    trace.push(`no protected names (${c.profile} scan)`);

    if (c.kind === "worktree") {
      const why = workLeft(real, { mergedInto: c.mergedInto });
      if (why) {
        const k = codeOf(why);
        return keep(k.code, k.detail, real, trace, m);
      }
      trace.push("worktree clean; HEAD is on a remote or merged");
    } else {
      // A path inside a working tree must be output git ignores, with no tracked file in it.
      const repo = repoOf(real);
      if (repo) {
        const s = pathState(repo, real);
        if (s.tracked) return keep("GIT-TRACKED", `git tracks files in it (${repo})`, real, trace, m);
        if (s.visible) return keep("GIT-VISIBLE", `untracked and not ignored in ${repo}: it may be work`, real, trace, m);
        trace.push(`ignored by git in ${repo}, nothing tracked`);
      } else {
        trace.push("not inside a git working tree");
      }
    }
    return { delete: true, detail: c.reason, bytes: m.bytes, real, measure: m, trace };
  } catch (e) {
    // A repository git cannot read (a worktree whose main repository is gone, a damaged clone) is a
    // fact about the tree, not a failure of this run: kept, every time, without failing the run.
    if (e instanceof GitError) return keep("UNKNOWN", `git could not check it, kept: ${e.message}`, real, trace, m);
    return keep("ERROR", `check failed, kept: ${errText(e)}`, real, trace, m);
  }
}

export interface Action {
  plugin: string;
  verdict: "would-delete" | "deleted" | "would-compress" | "compressed" | "would-trim" | "trimmed" | "would-run" | "ran" | "error";
  path: string;
  bytes: number;
  reason: string;
  error?: string;
  entries?: number;
}

export interface Kept {
  plugin: string;
  code: KeepCode;
  path: string;
  detail: string;
  bytes: number;
}

export interface PluginReport {
  name: string;
  skipped?: string;
  notes: string[];
  info: string[];
  actions: Action[];
  kept: Kept[];
  wouldFree: number;
  freed: number;
  errors: number;
  budgetRefused: boolean;
  seconds: number;
}

export interface FreeSpace {
  path: string;
  free: number;
  total: number;
}

export interface RunReport {
  version: 1;
  mode: "dry-run" | "apply";
  started: string;
  seconds: number;
  config: string | null;
  roots: string[];
  plugins: PluginReport[];
  wouldFree: number;
  freed: number;
  deleted: number;
  candidates: number;
  kept: number;
  errors: number;
  freeBefore: FreeSpace[];
  freeAfter: FreeSpace[];
  alarms: string[];
  exitCode: number;
  summary: string;
}

export interface RunOptions {
  config: Config;
  apply: boolean;
  only?: string[];
  home?: string;
  platform?: NodeJS.Platform;
  now?: number;
  env?: NodeJS.ProcessEnv;
  /** Replaces the process probe (tests). */
  inUse?: () => InUse;
  emit?: (line: string) => void;
  showKeeps?: boolean;
  plugins?: Plugin[];
}

export class LockError extends Error {}

export function freeSpace(path: string): FreeSpace | null {
  try {
    // Not a named import: Node before 18.15 has no statfs, and then `df` answers.
    const s = fs.statfsSync(path);
    return { path, free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
  } catch {
    const r = spawnSync("df", ["-Pk", path], { encoding: "utf8" });
    const cols = (r.stdout ?? "").trim().split("\n").pop()?.split(/\s+/) ?? [];
    const total = Number(cols[1]) * 1024;
    const free = Number(cols[3]) * 1024;
    return Number.isFinite(total) && Number.isFinite(free) ? { path, free, total } : null;
  }
}

function freeAll(paths: string[]): FreeSpace[] {
  const out: FreeSpace[] = [];
  const seen = new Set<number>();
  for (const p of paths) {
    try {
      const dev = statSync(p).dev;
      if (seen.has(dev)) continue;
      seen.add(dev);
    } catch {
      continue;
    }
    const f = freeSpace(p);
    if (f) out.push(f);
  }
  return out;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** One applying run at a time. Returns the function that releases the lock. */
export function lock(stateDir: string): () => void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, "lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => {
        try {
          unlinkSync(path);
        } catch {
          // already gone
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(readFileSync(path, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) throw new LockError(`another run is in progress (pid ${pid}, lock ${path})`);
      unlinkSync(path);
    }
  }
  throw new LockError(`could not take the lock ${path}`);
}

const LOG_MAX = 5 * 1024 * 1024;

/** Append to a file that bounds itself: past 5 MB the old half moves to `<name>.1`. */
export function appendBounded(path: string, text: string): void {
  try {
    if (statSync(path).size > LOG_MAX) renameSync(path, path + ".1");
  } catch {
    // first line
  }
  appendFileSync(path, text);
}

async function sha256(path: string, gunzip: boolean): Promise<{ hash: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const count = async function* (src: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    for await (const chunk of src) {
      bytes += chunk.length;
      hash.update(chunk);
      yield chunk;
    }
  };
  const sink = async (src: AsyncIterable<Buffer>): Promise<void> => {
    for await (const _ of src) void _;
  };
  if (gunzip) await pipeline(createReadStream(path), createGunzip(), count, sink);
  else await pipeline(createReadStream(path), count, sink);
  return { hash: hash.digest("hex"), bytes };
}

/**
 * Compress a file to `<path>.gz`, prove the copy decompresses to the same
 * bytes, keep the original's times on it, then remove the original.
 * Returns the bytes freed.
 */
export async function gzipVerified(path: string, identity: { dev: number; ino: number }): Promise<number> {
  const st = lstatSync(path);
  if (!st.isFile() || st.dev !== identity.dev || st.ino !== identity.ino) throw new Error(`${path} is not the file that was planned`);
  const target = path + ".gz";
  if (present(target)) throw new Error(`${target} already exists`);
  const tmp = target + ".hgc-tmp";
  try {
    await pipeline(createReadStream(path), createGzip({ level: 6 }), createWriteStream(tmp, { flags: "wx", mode: st.mode & 0o777 }));
    const a = await sha256(path, false);
    const b = await sha256(tmp, true);
    if (a.hash !== b.hash || a.bytes !== b.bytes) throw new Error("the compressed copy does not match the original");
    utimesSync(tmp, st.atime, st.mtime);
    renameSync(tmp, target);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // never written
    }
    throw e;
  }
  const after = lstatSync(path);
  if (after.mtimeMs !== st.mtimeMs || after.size !== st.size) {
    unlinkSync(target);
    throw new Error(`${path} changed while it was being compressed`);
  }
  unlinkSync(path);
  if (present(path)) throw new Error(`${path} still exists after removal`);
  return Math.max(0, diskBytes(st) - diskBytes(lstatSync(target)));
}

const VERB: Record<Action["verdict"], string> = {
  "would-delete": "WOULD",
  deleted: "DELETED",
  "would-compress": "WOULD",
  compressed: "GZIPPED",
  "would-trim": "WOULD",
  trimmed: "TRIMMED",
  "would-run": "WOULD",
  ran: "RAN",
  error: "ERROR",
};

function line(verb: string, mid: string, plugin: string, path: string, tail: string): string {
  return `${verb.padEnd(8)} ${mid.padStart(9)}  ${plugin.padEnd(13)} ${path}${tail ? `  (${tail})` : ""}`;
}

export async function run(opts: RunOptions): Promise<RunReport> {
  const t0 = Date.now();
  const config = opts.config;
  const home = realHome(opts.home);
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const emit = opts.emit ?? (() => undefined);
  const probe = opts.inUse ?? (() => snapshotInUse(platform));
  const all = opts.plugins ?? PLUGINS;
  const show = (p: string): string => tilde(p, home);
  const selected = all.filter((p) => (opts.only ? opts.only.includes(p.name) : true));
  const alarmPaths = config.alarm.paths.filter((p) => existsSync(p));
  const freeBefore = freeAll(alarmPaths);
  const release = opts.apply ? lock(config.stateDir) : () => undefined;
  const actionLog = join(config.stateDir, "actions.log");
  const log = (text: string): void => {
    if (opts.apply) appendBounded(actionLog, `${new Date().toISOString()} ${text}\n`);
  };
  const reports: PluginReport[] = [];

  try {
    let inUse = probe();
    for (const plugin of selected) {
      const p0 = Date.now();
      const rep: PluginReport = { name: plugin.name, notes: [], info: [], actions: [], kept: [], wouldFree: 0, freed: 0, errors: 0, budgetRefused: false, seconds: 0 };
      reports.push(rep);
      const cfg = config.plugins[plugin.name] ?? { enabled: true };
      if (cfg["enabled"] === false) {
        rep.skipped = "disabled in the configuration";
        continue;
      }
      let plan;
      try {
        plan = await plugin.plan({ cfg, config, home, platform, now, env });
      } catch (e) {
        if (e instanceof ConfigError) throw e;
        rep.errors++;
        rep.actions.push({ plugin: plugin.name, verdict: "error", path: "-", bytes: 0, reason: "planning failed; nothing deleted", error: errText(e) });
        emit(line("ERROR", "", plugin.name, "-", `planning failed, nothing deleted: ${errText(e)}`));
        log(`ERROR ${plugin.name} - planning failed: ${errText(e)}`);
        continue;
      }
      rep.notes = plan.notes;
      rep.info = plan.info;
      if (opts.showKeeps) for (const i of plan.info) emit(line("INFO", "", plugin.name, i, ""));
      if (plan.skipped) {
        rep.skipped = plan.skipped;
        continue;
      }
      const keepLine = (k: Kept): void => {
        rep.kept.push(k);
        if (opts.showKeeps) emit(line("KEEP", k.code, plugin.name, show(k.path), k.detail));
      };
      for (const k of plan.keeps) keepLine({ plugin: plugin.name, code: k.code, path: k.path, detail: k.detail, bytes: 0 });

      // Decide.
      const dEnv: DecideEnv = { config, home, now, inUse };
      const deletes: { c: Candidate; d: Decision }[] = [];
      for (const c of plan.candidates) {
        const d = await decide(c, dEnv);
        if (d.delete) deletes.push({ c, d });
        else {
          keepLine({ plugin: plugin.name, code: d.code!, path: c.path, detail: d.detail, bytes: d.bytes });
          if (d.code === "ERROR") {
            rep.errors++;
            emit(line("ERROR", "", plugin.name, show(c.path), d.detail));
            log(`ERROR ${plugin.name} ${c.path} ${d.detail}`);
          }
        }
      }
      const batches: { b: Batch; real: string; bytes: number }[] = [];
      for (const b of plan.batches) {
        const why = batchKeep(b, dEnv);
        const bytes = b.entries.reduce((n, e) => n + e.bytes, 0);
        if (why) keepLine({ plugin: plugin.name, code: why.code, path: b.root, detail: why.detail, bytes });
        else batches.push({ b, real: realpathSync(b.root), bytes });
      }

      // Budget: a plan this large is more likely a rule bug than garbage.
      const planned = deletes.reduce((n, x) => n + x.d.bytes, 0) + batches.reduce((n, x) => n + x.bytes, 0);
      if (planned > config.maxDeletePerRun) {
        rep.budgetRefused = true;
        const detail = `this plugin's plan is ${fmtBytes(planned)}, over maxDeletePerRun ${fmtBytes(config.maxDeletePerRun)}: nothing of it is deleted; look at the plan, then raise the limit`;
        for (const x of deletes) keepLine({ plugin: plugin.name, code: "BUDGET", path: x.c.path, detail, bytes: x.d.bytes });
        for (const x of batches) keepLine({ plugin: plugin.name, code: "BUDGET", path: x.b.root, detail, bytes: x.bytes });
        emit(line("REFUSED", fmtBytes(planned), plugin.name, "-", detail));
        log(`REFUSED ${plugin.name} BUDGET ${planned} bytes planned, limit ${config.maxDeletePerRun}`);
        rep.seconds = (Date.now() - p0) / 1000;
        continue;
      }

      if (!opts.apply) {
        for (const { c, d } of deletes) {
          const verdict = c.kind === "gzip" ? "would-compress" : "would-delete";
          rep.actions.push({ plugin: plugin.name, verdict, path: c.path, bytes: d.bytes, reason: c.kind === "gzip" ? `gzip: ${c.reason}` : c.reason });
          // A compressed log still takes space: do not count its full size as freed.
          if (c.kind !== "gzip") rep.wouldFree += d.bytes;
          emit(line("WOULD", fmtBytes(d.bytes), plugin.name, show(c.path), c.kind === "gzip" ? `gzip: ${c.reason}` : c.reason));
        }
        for (const { b, bytes } of batches) {
          rep.actions.push({ plugin: plugin.name, verdict: "would-trim", path: b.root, bytes, reason: b.reason, entries: b.entries.length });
          rep.wouldFree += bytes;
          emit(line("WOULD", fmtBytes(bytes), plugin.name, show(b.root), b.reason));
        }
        for (const cmd of plan.commands) {
          rep.actions.push({ plugin: plugin.name, verdict: "would-run", path: cmd.argv.join(" "), bytes: cmd.estimateBytes ?? 0, reason: cmd.describe });
          rep.wouldFree += cmd.estimateBytes ?? 0;
          emit(line("WOULD", cmd.estimateBytes === null ? "?" : `~${fmtBytes(cmd.estimateBytes)}`, plugin.name, cmd.argv.join(" "), cmd.describe));
        }
        rep.seconds = (Date.now() - p0) / 1000;
        continue;
      }

      // Apply. Look again at what is in use: planning took time.
      if (deletes.length + batches.length > 0) inUse = probe();
      for (const { c, d } of deletes) {
        try {
          const changed = recheck(c, d, inUse, now);
          if (changed) {
            keepLine({ plugin: plugin.name, code: changed.code, path: c.path, detail: changed.detail, bytes: d.bytes });
            continue;
          }
          const id = { dev: d.measure!.dev, ino: d.measure!.ino };
          let freed = d.bytes;
          let verdict: Action["verdict"] = "deleted";
          if (c.kind === "gzip") {
            freed = await gzipVerified(d.real, id);
            verdict = "compressed";
          } else if (c.kind === "worktree") {
            // Never forced: git itself refuses a worktree with changes.
            const r = git(c.repo!, ["worktree", "remove", d.real]);
            if (r.code !== 0) throw new Error(`git worktree remove: ${r.stderr.trim().split("\n")[0] ?? `exit ${r.code}`}`);
            if (present(d.real)) throw new Error("the worktree still exists after git worktree remove");
          } else {
            removeVerified(d.real, id);
          }
          rep.freed += freed;
          rep.actions.push({ plugin: plugin.name, verdict, path: c.path, bytes: freed, reason: c.reason });
          emit(line(VERB[verdict], fmtBytes(freed), plugin.name, show(c.path), c.reason));
          log(`${VERB[verdict]} ${freed} ${plugin.name} ${c.path} ${c.reason}`);
        } catch (e) {
          rep.errors++;
          rep.actions.push({ plugin: plugin.name, verdict: "error", path: c.path, bytes: 0, reason: c.reason, error: errText(e) });
          emit(line("ERROR", "", plugin.name, show(c.path), errText(e)));
          log(`ERROR ${plugin.name} ${c.path} ${errText(e)}`);
        }
      }
      for (const { b, real } of batches) {
        const r = trimBatch(b, real, inUse);
        rep.freed += r.freed;
        rep.actions.push({ plugin: plugin.name, verdict: "trimmed", path: b.root, bytes: r.freed, reason: b.reason, entries: r.removed });
        emit(line("TRIMMED", fmtBytes(r.freed), plugin.name, show(b.root), `${r.removed} of ${b.entries.length} files removed and verified, ${r.skipped} skipped (in use or changed); ${b.reason}`));
        log(`TRIMMED ${r.freed} ${plugin.name} ${b.root} entries=${r.removed} verified=${r.removed} skipped=${r.skipped} failed=${r.failures.length}`);
        for (const f of r.failures) {
          rep.errors++;
          rep.actions.push({ plugin: plugin.name, verdict: "error", path: f.path, bytes: 0, reason: b.reason, error: f.error });
          emit(line("ERROR", "", plugin.name, show(f.path), f.error));
          log(`ERROR ${plugin.name} ${f.path} ${f.error}`);
        }
      }
      for (const cmd of plan.commands) runCommand(cmd, plugin.name, rep, emit, log);
      rep.seconds = (Date.now() - p0) / 1000;
    }
  } finally {
    release();
  }

  const freeAfter = freeAll(alarmPaths);
  const alarms: string[] = [];
  const minFree = config.alarm.minFree;
  if (minFree) {
    for (const f of freeAfter) {
      const low = minFree.bytes !== undefined ? f.free < minFree.bytes : (f.free / f.total) * 100 < minFree.percent!;
      if (low) alarms.push(`ALARM hgc free=${fmtBytesKv(f.free)} < ${minFree.text} (${f.path})`);
    }
  }

  const sum = (f: (r: PluginReport) => number): number => reports.reduce((n, r) => n + f(r), 0);
  const errors = sum((r) => r.errors);
  const freed = sum((r) => r.freed);
  const wouldFree = sum((r) => r.wouldFree);
  const done = sum((r) => r.actions.filter((a) => ["deleted", "compressed", "trimmed", "ran"].includes(a.verdict)).length);
  const candidates = sum((r) => r.actions.filter((a) => a.verdict.startsWith("would-")).length);
  const kept = sum((r) => r.kept.length);
  const budget = reports.some((r) => r.budgetRefused);
  const free = freeAfter[0] ? ` free=${fmtBytesKv(freeAfter[0].free)}` : "";
  const exitCode = errors > 0 ? 1 : budget ? 4 : alarms.length > 0 ? 3 : 0;
  const state = errors > 0 || budget ? "NOT OK" : "OK";
  const summary = opts.apply
    ? `${state} hgc freed=${fmtBytesKv(freed)} deleted=${done} kept=${kept} errors=${errors}${budget ? " budget=refused" : ""}${free}`
    : `${errors > 0 || budget ? "NOT OK" : "DRY"} hgc would-free=${fmtBytesKv(wouldFree)} candidates=${candidates} kept=${kept} errors=${errors}${budget ? " budget=refused" : ""}${free}`;
  const report: RunReport = {
    version: 1,
    mode: opts.apply ? "apply" : "dry-run",
    started: new Date(t0).toISOString(),
    seconds: (Date.now() - t0) / 1000,
    config: config.file,
    roots: config.roots,
    plugins: reports,
    wouldFree,
    freed,
    deleted: done,
    candidates,
    kept,
    errors,
    freeBefore,
    freeAfter,
    alarms,
    exitCode,
    summary,
  };

  if (opts.apply) {
    try {
      const ledger = join(config.stateDir, "runs.tsv");
      if (!existsSync(ledger)) writeFileSync(ledger, "# time\tmode\tfreed-bytes\tdeleted\tkept\terrors\tfree-before\tfree-after\tseconds\texit\n");
      appendBounded(ledger, [report.started, report.mode, freed, done, kept, errors, freeBefore[0]?.free ?? "", freeAfter[0]?.free ?? "", report.seconds.toFixed(1), exitCode].join("\t") + "\n");
      writeFileSync(join(config.stateDir, "last-run.json"), JSON.stringify(report, null, 2) + "\n");
      for (const a of alarms) log(a);
    } catch (e) {
      emit(`WARN     could not write the run ledger in ${config.stateDir}: ${errText(e)}`);
    }
  }
  if (alarms.length > 0 && config.alarm.command) {
    const [prog, ...args] = config.alarm.command;
    const r = spawnSync(prog!, args, { stdio: "ignore", timeout: 60000, env: { ...env, HGC_ALARM: alarms.join("\n"), HGC_FREE_BYTES: String(freeAfter[0]?.free ?? "") } });
    if (r.error || r.status !== 0) emit(`WARN     alarm.command failed: ${r.error ? errText(r.error) : `exit ${r.status}`}`);
  }
  return report;
}

/** The root-level keep rules of a file-granular cache trim. */
function batchKeep(b: Batch, env: DecideEnv): { code: KeepCode; detail: string } | null {
  try {
    if (lstatSync(b.root).isSymbolicLink()) return { code: "SYMLINK", detail: "the cache directory is a symbolic link" };
    const real = realpathSync(b.root);
    const never = neverPath(real, env.home);
    if (never) return { code: "NEVER-PATH", detail: never };
    const pin = pinnedBy(real, real, env.config.pins);
    if (pin) return { code: "PIN", detail: pin };
    if (!env.inUse.complete) return { code: "IN-USE-UNKNOWN", detail: `cannot see what is in use (${env.inUse.source})` };
    for (const c of env.inUse.cwds) if (isInsideOrSame(c, real)) return { code: "IN-USE", detail: `working directory of a running process (${c})` };
    for (const e of b.entries) if (!isInside(e.path, real) && !isInside(e.path, b.root)) return { code: "OUTSIDE-ROOT", detail: `${e.path} is not inside the cache` };
    return null;
  } catch (e) {
    return { code: "ERROR", detail: `check failed, kept: ${errText(e)}` };
  }
}

function trimBatch(b: Batch, _real: string, inUse: InUse): { freed: number; removed: number; skipped: number; failures: { path: string; error: string }[] } {
  const open = new Set(inUse.files);
  let freed = 0;
  let removed = 0;
  let skipped = 0;
  const failures: { path: string; error: string }[] = [];
  for (const e of b.entries) {
    try {
      const st = lstatSync(e.path);
      // Only a plain file, unused since the plan, not open anywhere.
      if (!st.isFile() || Math.max(st.mtimeMs, st.atimeMs) > e.lastUsedMs || open.has(e.path)) {
        skipped++;
        continue;
      }
      unlinkSync(e.path);
      if (present(e.path)) throw new Error("still exists after removal");
      freed += st.nlink > 1 ? 0 : diskBytes(st);
      removed++;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") skipped++;
      else failures.push({ path: e.path, error: errText(err) });
    }
  }
  return { freed, removed, skipped, failures };
}

/** Right before a delete: is it still the same thing, still unused, still old? */
function recheck(c: Candidate, d: Decision, inUse: InUse, now: number): { code: KeepCode; detail: string } | null {
  const st = lstatSync(d.real);
  if (st.dev !== d.measure!.dev || st.ino !== d.measure!.ino) return { code: "CHANGED", detail: "replaced since the plan" };
  if (st.mtimeMs > d.measure!.newestMtimeMs || (now - st.mtimeMs) / 1000 < c.minAgeSec) return { code: "CHANGED", detail: "modified since the plan" };
  if (!inUse.complete) return { code: "IN-USE-UNKNOWN", detail: `cannot see what is in use (${inUse.source})` };
  const user = usedBy(inUse, d.real);
  if (user) return { code: "IN-USE", detail: user };
  return null;
}

function runCommand(cmd: CommandAction, plugin: string, rep: PluginReport, emit: (l: string) => void, log: (l: string) => void): void {
  const shown = cmd.argv.join(" ");
  const r = spawnSync(cmd.argv[0]!, cmd.argv.slice(1), { encoding: "utf8", timeout: 30 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
  const failed = r.error ? errText(r.error) : r.status !== 0 ? `exit ${r.status}: ${(r.stderr ?? "").trim().split("\n")[0] ?? ""}` : (cmd.verify?.() ?? null);
  if (failed) {
    rep.errors++;
    rep.actions.push({ plugin, verdict: "error", path: shown, bytes: 0, reason: cmd.describe, error: failed });
    emit(line("ERROR", "", plugin, shown, failed));
    log(`ERROR ${plugin} ${shown} ${failed}`);
    return;
  }
  const freed = cmd.freedFrom?.(r.stdout ?? "") ?? 0;
  rep.freed += freed;
  rep.actions.push({ plugin, verdict: "ran", path: shown, bytes: freed, reason: cmd.describe });
  emit(line("RAN", fmtBytes(freed), plugin, shown, cmd.describe));
  log(`RAN ${freed} ${plugin} ${shown} ${cmd.describe}`);
}

export interface LedgerRun {
  time: string;
  mode: string;
  freed: number;
  deleted: number;
  kept: number;
  errors: number;
  freeBefore: number | null;
  freeAfter: number | null;
  seconds: number;
  exit: number;
}

export function readRuns(stateDir: string): LedgerRun[] {
  let text: string;
  try {
    text = readFileSync(join(stateDir, "runs.tsv"), "utf8");
  } catch {
    return [];
  }
  const runs: LedgerRun[] = [];
  for (const l of text.split("\n")) {
    if (!l || l.startsWith("#")) continue;
    const c = l.split("\t");
    if (c.length < 10) continue;
    const n = (s: string): number | null => (s === "" ? null : Number(s));
    runs.push({ time: c[0]!, mode: c[1]!, freed: Number(c[2]), deleted: Number(c[3]), kept: Number(c[4]), errors: Number(c[5]), freeBefore: n(c[6]!), freeAfter: n(c[7]!), seconds: Number(c[8]), exit: Number(c[9]) });
  }
  return runs;
}
