// Package-manager and compiler caches: bounded by size, trimmed least
// recently used first. A cache is only built in when its tool treats a
// missing entry as a miss and fetches or rebuilds it.
import type { Stats } from "node:fs";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { PluginSettings } from "../config.js";
import type { KeepCode } from "../safety.js";
import { neverPath, protectedName } from "../safety.js";
import type { Measure } from "../walk.js";
import { absPath, ConfigError, fmtAge, fmtBytes, parseSize } from "../util.js";
import { diskBytes, measure } from "../walk.js";
import type { Plan, Plugin, PluginContext } from "./types.js";
import { emptyPlan, sec } from "./types.js";

export interface CacheSpec {
  name: string;
  /** The first of these that exists is the cache. */
  paths: string[];
  /** file: every file is an entry. dir: every directory at `depth` is an entry, removed whole. */
  granularity: "file" | "dir";
  depth?: number;
  /** Entries named `<kind>-<number>`: the highest number of every kind is never trimmed. */
  keepNewestPerKind?: boolean;
  capBytes?: number;
}

/** The built-in caches for a home directory. */
export function knownCaches(home: string, platform: NodeJS.Platform): CacheSpec[] {
  const h = (...p: string[]): string => join(home, ...p);
  const mac = platform === "darwin";
  const cache = (name: string): string[] => (mac ? [h("Library", "Caches", name), h(".cache", name)] : [h(".cache", name)]);
  return [
    { name: "npm", paths: [h(".npm", "_cacache")], granularity: "file" },
    { name: "yarn-berry", paths: [h(".yarn", "berry", "cache")], granularity: "file" },
    { name: "bun", paths: [h(".bun", "install", "cache")], granularity: "dir", depth: 1 },
    { name: "cargo-registry", paths: [h(".cargo", "registry", "cache")], granularity: "file" },
    { name: "cargo-src", paths: [h(".cargo", "registry", "src")], granularity: "dir", depth: 2 },
    { name: "go-build", paths: cache("go-build"), granularity: "file" },
    { name: "sccache", paths: mac ? [h("Library", "Caches", "Mozilla.sccache"), h(".cache", "sccache")] : [h(".cache", "sccache")], granularity: "file" },
    { name: "ccache", paths: [...cache("ccache"), h(".ccache")], granularity: "file" },
    { name: "gradle-build-cache", paths: [h(".gradle", "caches", "build-cache-1")], granularity: "file" },
    { name: "homebrew", paths: cache("Homebrew"), granularity: "file" },
    { name: "playwright", paths: cache("ms-playwright"), granularity: "dir", depth: 1, keepNewestPerKind: true },
  ];
}

function customCaches(cfg: PluginSettings, baseDir: string, home: string): CacheSpec[] {
  const out: CacheSpec[] = [];
  (cfg["custom"] as Record<string, unknown>[]).forEach((c, i) => {
    const where = `plugins.caches.custom[${i}]`;
    for (const k of Object.keys(c)) if (!["name", "path", "granularity", "depth", "cap"].includes(k)) throw new ConfigError(`${where}.${k}: unknown setting (known: name, path, granularity, depth, cap)`);
    if (typeof c["name"] !== "string" || !c["name"]) throw new ConfigError(`${where}.name: expected a name`);
    if (typeof c["path"] !== "string" || !c["path"]) throw new ConfigError(`${where}.path: expected a path`);
    if (c["granularity"] !== "file" && c["granularity"] !== "dir") throw new ConfigError(`${where}.granularity: "file" (any file can be removed alone) or "dir" (entries are whole directories)`);
    const depth = c["depth"] ?? 1;
    if (typeof depth !== "number" || !Number.isInteger(depth) || depth < 1 || depth > 4) throw new ConfigError(`${where}.depth: a whole number from 1 to 4`);
    let capBytes: number | undefined;
    if (c["cap"] !== undefined) {
      try {
        capBytes = parseSize(String(c["cap"]));
      } catch (e) {
        throw new ConfigError(`${where}.cap: ${(e as Error).message}`);
      }
      if (!(capBytes >= 1024 * 1024)) throw new ConfigError(`${where}.cap: at least 1MB; refused`);
    }
    out.push({ name: c["name"], paths: [absPath(c["path"], baseDir, home)], granularity: c["granularity"], depth, capBytes });
  });
  return out;
}

/** A directory with repositories or a database server's data in it is not a cache of independent files. */
function holdsMoreThanCache(m: Measure): { code: KeepCode; detail: string } | null {
  if (m.bareRepos.length > 0 || m.gitEntries.length > 0) return { code: "GIT-BARE", detail: `holds a git repository (${m.bareRepos[0] ?? m.gitEntries[0]})` };
  if (m.protectedHits.length > 0) return { code: "PROTECTED", detail: `${m.protectedHits[0]!.why}: ${m.protectedHits[0]!.path}` };
  return null;
}

function kindOf(name: string): { kind: string; version: number } | null {
  const m = /^(.*?)[-_]?(\d+)$/.exec(name);
  return m ? { kind: m[1]!, version: Number(m[2]) } : null;
}

async function planCache(spec: CacheSpec, cap: number, minAgeSec: number, ctx: PluginContext, plan: Plan): Promise<void> {
  const path = spec.paths.find((p) => {
    try {
      lstatSync(p);
      return true;
    } catch {
      return false;
    }
  });
  if (!path) return;
  if (lstatSync(path).isSymbolicLink()) {
    plan.keeps.push({ path, code: "SYMLINK", detail: `the ${spec.name} cache is a symbolic link: not entered` });
    return;
  }
  const real = realpathSync(path);
  const never = neverPath(real, ctx.home);
  if (never) {
    plan.keeps.push({ path, code: "NEVER-PATH", detail: never });
    return;
  }
  const old = (lastUsedMs: number): boolean => (ctx.now - lastUsedMs) / 1000 >= minAgeSec;

  if (spec.granularity === "file") {
    const files: { path: string; bytes: number; lastUsedMs: number }[] = [];
    const m = await measure(real, {
      maxEntries: 3_000_000,
      protect: protectedName("recreatable"),
      // A file with links elsewhere (a store hard-linked into projects) frees nothing when removed here.
      onFile: (p: string, st: Stats) => files.push({ path: p, bytes: st.nlink > 1 ? 0 : diskBytes(st), lastUsedMs: Math.max(st.atimeMs, st.mtimeMs) }),
    });
    const notACache = holdsMoreThanCache(m);
    if (notACache) {
      plan.keeps.push({ path, code: notACache.code, detail: `${spec.name}: ${notACache.detail}; not trimmed file by file` });
      return;
    }
    if (m.crossedMount || m.truncated || m.errors.length > 0) {
      plan.keeps.push({ path, code: m.crossedMount ? "MOUNT" : "UNKNOWN", detail: m.crossedMount ? `another filesystem is mounted at ${m.crossedMount}` : "could not be measured completely" });
      return;
    }
    // The cap is on what trimming can free: the files, not the directories that hold them.
    const size = files.reduce((n, f) => n + f.bytes, 0);
    if (size <= cap) {
      plan.info.push(`${spec.name}: ${fmtBytes(size)} of its ${fmtBytes(cap)} cap (${path})`);
      return;
    }
    files.sort((a, b) => a.lastUsedMs - b.lastUsedMs || a.path.localeCompare(b.path));
    let need = size - cap;
    const entries = [];
    for (const f of files) {
      if (need <= 0 || !old(f.lastUsedMs)) break;
      entries.push(f);
      need -= f.bytes;
    }
    if (entries.length === 0) {
      plan.keeps.push({ path, code: "YOUNG", detail: `${spec.name}: ${fmtBytes(size)} is over the cap of ${fmtBytes(cap)}, but everything was used in the last ${fmtAge(minAgeSec)}` });
      return;
    }
    plan.batches.push({
      name: spec.name,
      root: real,
      reason: `${spec.name} cache: ${fmtBytes(size)}, cap ${fmtBytes(cap)}; ${entries.length} least recently used files`,
      minAgeSec,
      entries,
    });
    return;
  }

  // One walk of the whole cache, summed per entry. The engine measures the
  // entries that are selected again, exactly, before anything is removed.
  const depth = spec.depth ?? 1;
  const prefix = real.endsWith("/") ? real : real + "/";
  const byEntry = new Map<string, { bytes: number; lastUsedMs: number }>();
  const whole = await measure(real, {
    maxEntries: 3_000_000,
    onFile: (p: string, st: Stats) => {
      const parts = p.slice(prefix.length).split("/");
      if (parts.length <= depth) return; // a loose file above the entry level
      const key = prefix + parts.slice(0, depth).join("/");
      const e = byEntry.get(key) ?? { bytes: 0, lastUsedMs: 0 };
      e.bytes += diskBytes(st);
      e.lastUsedMs = Math.max(e.lastUsedMs, st.atimeMs, st.mtimeMs);
      byEntry.set(key, e);
    },
  });
  if (whole.crossedMount || whole.truncated || whole.errors.length > 0) {
    plan.keeps.push({ path, code: whole.crossedMount ? "MOUNT" : "UNKNOWN", detail: whole.crossedMount ? `another filesystem is mounted at ${whole.crossedMount}` : "could not be measured completely" });
    return;
  }
  const entries = [...byEntry.entries()].map(([p, e]) => ({ path: p, ...e }));
  const total = entries.reduce((n, e) => n + e.bytes, 0);
  if (total <= cap) {
    plan.info.push(`${spec.name}: ${fmtBytes(total)} of its ${fmtBytes(cap)} cap (${path})`);
    return;
  }
  const newest = new Map<string, number>();
  if (spec.keepNewestPerKind) {
    for (const e of entries) {
      const k = kindOf(e.path.split("/").pop()!);
      if (k) newest.set(k.kind, Math.max(newest.get(k.kind) ?? -1, k.version));
    }
  }
  entries.sort((a, b) => a.lastUsedMs - b.lastUsedMs || a.path.localeCompare(b.path));
  let need = total - cap;
  for (const e of entries) {
    if (need <= 0) break;
    const k = spec.keepNewestPerKind ? kindOf(e.path.split("/").pop()!) : null;
    if (k && newest.get(k.kind) === k.version) {
      plan.keeps.push({ path: e.path, code: "NEWEST", detail: `the newest ${k.kind} build is never trimmed` });
      continue;
    }
    if (!old(e.lastUsedMs)) continue;
    plan.candidates.push({
      path: e.path,
      kind: "tree",
      reason: `${spec.name} cache: ${fmtBytes(total)}, cap ${fmtBytes(cap)}; last used ${fmtAge((ctx.now - e.lastUsedMs) / 1000)} ago`,
      profile: "recreatable",
      minAgeSec,
      root: real,
    });
    need -= e.bytes;
  }
}

export const caches: Plugin = {
  name: "caches",
  summary: "package-manager and compiler caches over their size cap, least recently used first",
  fields: {
    cap: { type: "size", def: "5GB", doc: "size cap for every cache without its own" },
    caps: { type: "sizes", def: {}, doc: "cap per cache name, e.g. {\"npm\": \"2GB\"}" },
    minAge: { type: "duration", def: "24h", doc: "entries used more recently than this are never trimmed, cap or not" },
    disable: { type: "strings", def: [], doc: "built-in caches to leave alone, by name" },
    custom: { type: "objects", def: [], doc: "more caches: {name, path, granularity: file|dir, depth, cap}" },
  },
  async plan(ctx) {
    const plan = emptyPlan();
    const disabled = new Set(ctx.cfg["disable"] as string[]);
    const caps = ctx.cfg["caps"] as Record<string, number>;
    const builtin = knownCaches(ctx.home, ctx.platform);
    for (const name of [...disabled, ...Object.keys(caps)]) {
      if (!builtin.some((c) => c.name === name)) throw new ConfigError(`plugins.caches: no built-in cache named "${name}" (known: ${builtin.map((c) => c.name).join(", ")})`);
    }
    const specs = [...builtin.filter((c) => !disabled.has(c.name)), ...customCaches(ctx.cfg, ctx.config.baseDir, ctx.home)];
    for (const spec of specs) {
      await planCache(spec, spec.capBytes ?? caps[spec.name] ?? (ctx.cfg["cap"] as number), sec(ctx.cfg, "minAge"), ctx, plan);
    }
    return plan;
  },
};
