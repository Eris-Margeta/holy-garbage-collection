// Logs in the directories you list: compress the old, delete the very old,
// and always keep the newest few of every series.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { absPath, fmtAge, globToRegExp } from "../util.js";
import type { Plugin } from "./types.js";
import { emptyPlan, num, sec, strs } from "./types.js";

const COMPRESSED = /\.(gz|zst|xz|bz2|zip|lz4)$/i;

/** Files that are one log over time share a key: digits (dates, counters) do not count. */
export function seriesKey(dir: string, name: string): string {
  return `${dir}/${name.replace(COMPRESSED, "").replace(/\d+/g, "#")}`;
}

interface LogFile {
  path: string;
  name: string;
  mtimeMs: number;
}

function collect(dir: string, depth: number, patterns: RegExp[], out: Map<string, LogFile[]>): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    let st;
    try {
      st = lstatSync(path);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (depth > 0 && !name.startsWith(".")) collect(path, depth - 1, patterns, out);
    } else if (st.isFile() && patterns.some((re) => re.test(name))) {
      const key = seriesKey(dir, name);
      out.set(key, [...(out.get(key) ?? []), { path, name, mtimeMs: st.mtimeMs }]);
    }
  }
}

export const logs: Plugin = {
  name: "logs",
  summary: "old log files in the directories you list: gzip, then delete; the newest of each series stay",
  fields: {
    dirs: { type: "strings", def: [], doc: "log directories (none by default: this plugin does nothing until you list some)" },
    patterns: { type: "strings", def: ["*.log", "*.log.*", "*.out", "*.err"], doc: "file names that are logs" },
    gzipAfter: { type: "duration", def: "30d", min: 86400, doc: "compress logs older than this" },
    deleteAfter: { type: "duration", def: "90d", min: 86400, doc: "delete logs older than this" },
    keepNewest: { type: "int", def: 3, min: 1, doc: "the newest files of every series are never touched" },
    depth: { type: "int", def: 3, min: 0, doc: "how deep under each directory to look" },
  },
  async plan(ctx) {
    const plan = emptyPlan();
    const dirs = strs(ctx.cfg, "dirs").map((d) => absPath(d, ctx.config.baseDir, ctx.home));
    if (dirs.length === 0) {
      plan.skipped = "no log directories configured (plugins.logs.dirs)";
      return plan;
    }
    const patterns = strs(ctx.cfg, "patterns").map(globToRegExp);
    const gzipAfter = sec(ctx.cfg, "gzipAfter");
    const deleteAfter = sec(ctx.cfg, "deleteAfter");
    const keepNewest = num(ctx.cfg, "keepNewest");
    for (const dir of dirs) {
      const series = new Map<string, LogFile[]>();
      collect(dir, num(ctx.cfg, "depth"), patterns, series);
      for (const files of series.values()) {
        files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
        files.forEach((f, i) => {
          const ageSec = (ctx.now - f.mtimeMs) / 1000;
          if (i < keepNewest) {
            if (ageSec >= gzipAfter) plan.keeps.push({ path: f.path, code: "NEWEST", detail: `one of the newest ${keepNewest} of its series` });
            return;
          }
          if (ageSec >= deleteAfter) {
            plan.candidates.push({ path: f.path, kind: "file", reason: `log ${fmtAge(ageSec)} old (delete after ${fmtAge(deleteAfter)})`, profile: "strict", minAgeSec: deleteAfter, root: dir });
          } else if (ageSec >= gzipAfter && !COMPRESSED.test(f.name)) {
            plan.candidates.push({ path: f.path, kind: "gzip", reason: `log ${fmtAge(ageSec)} old (compress after ${fmtAge(gzipAfter)})`, profile: "strict", minAgeSec: gzipAfter, root: dir });
          }
        });
      }
    }
    return plan;
  },
};
