// Build artefacts of projects nobody is working on: dependency trees and
// compiler output that the project's own tools recreate. An artefact is only
// taken when an identity marker proves what it is (node_modules next to a
// package.json), and when the project around it has been idle.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gitActivityMs, repoOf } from "../git.js";
import { isContainerStorage, neverPath } from "../safety.js";
import { fmtAge, globToRegExp } from "../util.js";
import type { Plugin } from "./types.js";
import { emptyPlan, num, sec, strs } from "./types.js";

interface Artefact {
  name: string;
  /** Files next to the directory that prove what it is. Empty: the name is proof enough. */
  markers: string[];
  /** Weak names (dist, build, out) are common words: only taken when git ignores them. */
  weak?: boolean;
  /** Outside a git repository: one of these must exist inside, as a second proof. */
  inside?: string[];
}

const NODE = ["package.json"];
const GRADLE = ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"];
export const ARTEFACTS: Artefact[] = [
  { name: "node_modules", markers: NODE },
  { name: ".next", markers: NODE },
  { name: ".nuxt", markers: NODE },
  { name: ".turbo", markers: NODE },
  { name: ".svelte-kit", markers: NODE },
  { name: ".parcel-cache", markers: NODE },
  { name: ".angular", markers: NODE },
  { name: ".vite", markers: NODE },
  { name: "dist", markers: NODE, weak: true },
  { name: "out", markers: NODE, weak: true },
  { name: "build", markers: NODE, weak: true },
  { name: "coverage", markers: NODE, weak: true },
  { name: "target", markers: ["Cargo.toml", "pom.xml"], inside: ["CACHEDIR.TAG", ".rustc_info.json", "debug", "release", "classes", "maven-status"] },
  { name: ".gradle", markers: GRADLE },
  { name: "build", markers: GRADLE, weak: true },
  { name: ".pytest_cache", markers: [] },
  { name: ".mypy_cache", markers: [] },
  { name: ".ruff_cache", markers: [] },
  { name: ".tox", markers: ["tox.ini", "pyproject.toml", "setup.py", "setup.cfg"] },
  { name: "DerivedData", markers: ["*.xcodeproj", "*.xcworkspace", "Package.swift"] },
  { name: ".build", markers: ["Package.swift"] },
  { name: "Pods", markers: ["Podfile"], weak: true },
  { name: ".dart_tool", markers: ["pubspec.yaml"] },
  { name: "_build", markers: ["mix.exs"], weak: true },
  { name: "zig-cache", markers: ["build.zig"] },
  { name: ".zig-cache", markers: ["build.zig"] },
  { name: "zig-out", markers: ["build.zig"], weak: true },
];
const NAMES = new Set(ARTEFACTS.map((a) => a.name));

function hasMarker(siblings: string[], markers: string[]): boolean {
  if (markers.length === 0) return true;
  return markers.some((m) => (m.includes("*") ? siblings.some((s) => globToRegExp(m).test(s)) : siblings.includes(m)));
}

/** Which artefact, if any, is the directory `name` whose siblings are `siblings`? */
export function identify(name: string, siblings: string[]): Artefact | null {
  let weak: Artefact | null = null;
  for (const a of ARTEFACTS) {
    if (a.name !== name || !hasMarker(siblings, a.markers)) continue;
    if (!a.weak) return a;
    weak ??= a;
  }
  return weak;
}

export interface Found {
  path: string;
  project: string;
  artefact: Artefact;
}

/** Artefact directories under `root`. Hidden directories and found artefacts are not entered. */
export function findArtefacts(root: string, home: string, maxDepth: number, exclude: Set<string>, limit = 200_000): Found[] {
  const found: Found[] = [];
  const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0 && visited < limit) {
    const { dir, depth } = stack.pop()!;
    visited++;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const full = join(dir, name);
      let isDir = false;
      try {
        const st = lstatSync(full);
        isDir = st.isDirectory() && !st.isSymbolicLink();
      } catch {
        continue;
      }
      if (!isDir) continue;
      if (NAMES.has(name) && !exclude.has(name)) {
        const a = identify(name, names);
        if (a) {
          found.push({ path: full, project: dir, artefact: a });
          continue;
        }
      }
      if (name.startsWith(".") || depth + 1 > maxDepth) continue;
      if ((dir === home && neverPath(full, home)) || isContainerStorage(full)) continue;
      stack.push({ dir: full, depth: depth + 1 });
    }
  }
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

/** Newest change in a project's own files (not its artefacts), from a small bounded walk plus git's activity files. */
export function projectActivityMs(project: string, limit = 5000, maxDepth = 3): number {
  let newest = 0;
  let count = 0;
  const visit = (dir: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (++count > limit) return;
      if (NAMES.has(name) || name === ".git") continue;
      try {
        const st = lstatSync(join(dir, name));
        if (st.mtimeMs > newest) newest = st.mtimeMs;
        if (st.isDirectory() && depth < maxDepth && !name.startsWith(".")) visit(join(dir, name), depth + 1);
      } catch {
        // vanished
      }
    }
  };
  visit(project, 0);
  const repo = lstatExists(join(project, ".git")) ? project : repoOf(join(project, "x"));
  if (repo) newest = Math.max(newest, gitActivityMs(repo));
  return newest;
}

function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export const build: Plugin = {
  name: "build",
  summary: "dependency and build output (node_modules, target, .next, .gradle, dist, ...) of idle projects",
  fields: {
    idle: { type: "duration", def: "14d", min: 86400, doc: "the project and the artefact unchanged for this long" },
    depth: { type: "int", def: 6, min: 0, doc: "how deep under each root to look" },
    exclude: { type: "strings", def: [], doc: "artefact names never to take, e.g. [\"dist\"]" },
  },
  async plan(ctx) {
    const plan = emptyPlan();
    const idle = sec(ctx.cfg, "idle");
    const exclude = new Set(strs(ctx.cfg, "exclude"));
    const activity = new Map<string, number>();
    for (const root of ctx.config.roots) {
      for (const f of findArtefacts(root, ctx.home, num(ctx.cfg, "depth"), exclude)) {
        const inGit = repoOf(f.path) !== null;
        if (f.artefact.weak && !inGit) {
          plan.keeps.push({ path: f.path, code: "NOT-PROVEN", detail: `"${f.artefact.name}" is a common name and this is not a git repository: cannot prove it is ignored build output` });
          continue;
        }
        if (f.artefact.inside && !inGit && !f.artefact.inside.some((n) => lstatExists(join(f.path, n)))) {
          plan.keeps.push({ path: f.path, code: "NOT-PROVEN", detail: `not a git repository, and nothing inside says a build tool made it (${f.artefact.inside.slice(0, 3).join(", ")}, ...)` });
          continue;
        }
        let newest = activity.get(f.project);
        if (newest === undefined) {
          newest = projectActivityMs(f.project);
          activity.set(f.project, newest);
        }
        const ageSec = (ctx.now - newest) / 1000;
        if (ageSec < idle) {
          plan.keeps.push({ path: f.path, code: "ACTIVE-PROJECT", detail: `the project changed ${fmtAge(ageSec)} ago (idle rule ${fmtAge(idle)})` });
          continue;
        }
        plan.candidates.push({
          path: f.path,
          kind: "tree",
          reason: `${f.artefact.name} of a project idle ${fmtAge(ageSec)}; recreated by its build`,
          profile: "recreatable",
          minAgeSec: idle,
          root,
        });
      }
    }
    return plan;
  },
};
