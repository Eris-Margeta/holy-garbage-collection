// Linked git worktrees whose work is finished: clean, HEAD on a remote or
// merged into the main worktree, idle. Removed with `git worktree remove`,
// never forced. Branches are left alone; nothing remote is touched.
import { lstatSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { isMainRepo, listWorktrees } from "../git.js";
import { isContainerStorage } from "../safety.js";
import { errText, fmtAge, isInside, which } from "../util.js";
import type { Plugin } from "./types.js";
import { emptyPlan, num, sec } from "./types.js";

const SKIP = new Set(["node_modules", "target", "dist", "build", "vendor", "Pods", "DerivedData"]);

/** Main working trees (directories with a `.git` directory) under `root`, to a bounded depth. */
export function findRepos(root: string, maxDepth: number, limit = 100_000): string[] {
  const repos: string[] = [];
  const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0 && visited < limit) {
    const { dir, depth } = stack.pop()!;
    visited++;
    if (isMainRepo(dir)) repos.push(dir);
    if (depth >= maxDepth) continue;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name === ".git" || SKIP.has(name)) continue;
      const full = join(dir, name);
      try {
        const st = lstatSync(full);
        if (st.isDirectory() && !st.isSymbolicLink() && !isContainerStorage(full)) stack.push({ dir: full, depth: depth + 1 });
      } catch {
        // vanished
      }
    }
  }
  return repos.sort();
}

export const worktrees: Plugin = {
  name: "worktrees",
  summary: "linked git worktrees that are clean and whose commits are pushed or merged",
  fields: {
    minAge: { type: "duration", def: "24h", doc: "nothing changed in the worktree for this long" },
    depth: { type: "int", def: 4, min: 0, doc: "how deep under each root to look for repositories" },
  },
  async plan(ctx) {
    const plan = emptyPlan();
    if (!which("git", ctx.env)) {
      plan.skipped = "git not found";
      return plan;
    }
    const minAgeSec = sec(ctx.cfg, "minAge");
    const seen = new Set<string>();
    for (const root of ctx.config.roots) {
      for (const repo of findRepos(root, num(ctx.cfg, "depth"))) {
        let list;
        try {
          list = listWorktrees(repo);
        } catch (e) {
          plan.notes.push(`${repo}: could not list worktrees (${errText(e)})`);
          continue;
        }
        const main = list[0];
        if (!main || list.length < 2) continue;
        const stale = list.slice(1).filter((w) => w.prunable).length;
        if (stale > 0) plan.notes.push(`${repo}: ${stale} worktree entr${stale === 1 ? "y points" : "ies point"} to a missing directory (git worktree prune)`);
        for (const w of list.slice(1)) {
          if (w.prunable || w.bare || seen.has(w.path)) continue;
          seen.add(w.path);
          if (w.locked) {
            plan.keeps.push({ path: w.path, code: "GIT-LOCKED", detail: "locked with git worktree lock" });
            continue;
          }
          const within = ctx.config.roots.find((r) => isInside(w.path, r)) ?? root;
          plan.candidates.push({
            path: w.path,
            kind: "worktree",
            reason: `worktree of ${basename(repo)} (${w.branch ? `branch ${w.branch}` : "detached"}): clean, pushed or merged, idle over ${fmtAge(minAgeSec)}`,
            profile: "strict",
            minAgeSec,
            root: within,
            repo: main.path,
            mergedInto: main.head || undefined,
          });
        }
      }
    }
    return plan;
  },
};
