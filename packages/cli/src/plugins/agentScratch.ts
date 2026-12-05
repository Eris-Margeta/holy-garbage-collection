// Agent scratch: what coding agents leave in their temporary directories.
// Every direct child of a scratch directory is one unit: a session's folder,
// a stray clone, a download. Strict profile: anything that might be work,
// data or a secret keeps the whole unit.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { badRoot, KEEP_MARKER } from "../safety.js";
import { absPath, fmtAge } from "../util.js";
import type { Plugin } from "./types.js";
import { emptyPlan, sec, strs } from "./types.js";

/** Written by the session-start hook into the directory it creates. */
export const SESSION_MARKER = ".hgc-session.json";

function ended(dir: string): boolean {
  try {
    const m = JSON.parse(readFileSync(join(dir, SESSION_MARKER), "utf8")) as { ended?: unknown };
    return typeof m.ended === "string";
  } catch {
    return false;
  }
}

export const agentScratch: Plugin = {
  name: "agent-scratch",
  summary: "leftovers in agent scratch directories (<root>/.hgc/scratch and the directories you list)",
  fields: {
    dirs: { type: "strings", def: [], doc: "more scratch directories; each direct child is one unit" },
    minAge: { type: "duration", def: "24h", doc: "nothing changed under the unit for this long" },
    endedMinAge: { type: "duration", def: "1h", doc: "the same, for a session the session-end hook marked as ended" },
  },
  async plan(ctx) {
    const plan = emptyPlan();
    const dirs = [
      ...ctx.config.roots.map((r) => join(r, ".hgc", "scratch")),
      ...strs(ctx.cfg, "dirs").map((d) => absPath(d, ctx.config.baseDir, ctx.home)),
    ];
    const seen = new Set<string>();
    for (const dir of dirs) {
      let real: string;
      try {
        if (lstatSync(dir).isSymbolicLink()) {
          plan.keeps.push({ path: dir, code: "SYMLINK", detail: "a scratch directory that is a symbolic link is not entered" });
          continue;
        }
        real = realpathSync(dir);
      } catch {
        continue; // not on this machine
      }
      if (seen.has(real)) continue;
      seen.add(real);
      const bad = real === ctx.home ? "the home directory" : badRoot(real, ctx.home);
      if (bad) {
        plan.keeps.push({ path: dir, code: "NEVER-PATH", detail: `${bad} cannot be a scratch directory` });
        continue;
      }
      for (const name of readdirSync(real).sort()) {
        if (name === KEEP_MARKER || name === ".gitkeep" || name === ".gitignore") continue;
        const path = join(real, name);
        let isDir: boolean;
        try {
          isDir = lstatSync(path).isDirectory();
        } catch {
          continue;
        }
        const done = isDir && ended(path);
        const minAgeSec = done ? sec(ctx.cfg, "endedMinAge") : sec(ctx.cfg, "minAge");
        plan.candidates.push({
          path,
          kind: isDir ? "tree" : "file",
          reason: done ? `agent scratch: session ended, idle over ${fmtAge(minAgeSec)}` : `agent scratch: idle over ${fmtAge(minAgeSec)}`,
          profile: "strict",
          minAgeSec,
          root: real,
        });
      }
    }
    return plan;
  },
};
