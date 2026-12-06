import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import type { RunOptions, RunReport } from "../src/engine.js";
import { run } from "../src/engine.js";
import type { InUse } from "../src/inuse.js";
import { pluginFields } from "../src/plugins/index.js";
import type { Candidate, Plugin } from "../src/plugins/types.js";
import { emptyPlan } from "../src/plugins/types.js";

let cleanPath: string | undefined;
/**
 * PATH for fixtures: the host's PATH without the programs that make plugins
 * act on the host (a docker with a reachable daemon adds build-cache and image
 * prune candidates to every default run). Built once per process from symlinks.
 */
export function hermeticPath(): string {
  if (cleanPath !== undefined) return cleanPath;
  const bin = join(realpathSync(mkdtempSync(join(tmpdir(), "hgc-path-"))), "bin");
  mkdirSync(bin);
  const hidden = new Set(["docker", "podman"]);
  for (const d of (process.env["PATH"] ?? "").split(delimiter)) {
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    for (const n of names) {
      if (hidden.has(n)) continue;
      try {
        symlinkSync(join(d, n), join(bin, n));
      } catch {
        // an earlier PATH entry already provides it
      }
    }
  }
  cleanPath = bin;
  process.on("exit", () => rmSync(dirname(bin), { recursive: true, force: true }));
  return bin;
}

export const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
export const DAY = 86400;

/** A fake machine: a root to collect in, a home directory, a state directory. Nothing else is touched. */
export interface Box {
  base: string;
  root: string;
  home: string;
  state: string;
}

export function box(): Box {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "hgc-")));
  const b = { base, root: join(base, "root"), home: join(base, "home"), state: join(base, "state") };
  mkdirSync(b.root);
  mkdirSync(b.home);
  return b;
}

export function put(root: string, rel: string, content: string | Buffer = "x"): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

export function dir(root: string, rel: string): string {
  const path = join(root, rel);
  mkdirSync(path, { recursive: true });
  return path;
}

/** Make a file or a whole tree look `days` old (mtime and atime), deepest entries first. */
export function age(path: string, days: number): void {
  const st = lstatSync(path);
  if (st.isDirectory()) for (const name of readdirSync(path)) age(join(path, name), days);
  const t = new Date(Date.now() - days * DAY * 1000);
  lutimesSync(path, t, t);
}

export const NOT_IN_USE = (): InUse => ({ cwds: [], files: [], cmdlines: [], complete: true, source: "test" });

export function config(b: Box, raw: Record<string, unknown> = {}): Config {
  const file = join(b.base, "hgc.json");
  writeFileSync(file, JSON.stringify({ roots: [b.root], alarm: { minFree: null }, ...raw }));
  return loadConfig({ file, cwd: b.root, home: b.home, env: {}, stateDir: b.state, plugins: pluginFields() });
}

/** A plugin that proposes exactly the given candidates: for testing the engine's own rules. */
export function proposing(candidates: Partial<Candidate>[], b: Box): Plugin {
  return {
    name: "test",
    summary: "test",
    fields: {},
    plan: async () => ({
      ...emptyPlan(),
      candidates: candidates.map((c) => ({ kind: "tree", reason: "test", profile: "strict", minAgeSec: DAY, root: b.root, path: "", ...c }) as Candidate),
    }),
  };
}

export async function engine(b: Box, opts: Partial<RunOptions> & { raw?: Record<string, unknown>; lines?: string[] } = {}): Promise<RunReport> {
  const { raw, lines, ...rest } = opts;
  return run({
    config: config(b, raw),
    apply: false,
    home: b.home,
    env: { PATH: hermeticPath() },
    inUse: NOT_IN_USE,
    emit: (l) => lines?.push(l),
    showKeeps: true,
    ...rest,
  });
}

/** Run the engine with one candidate; return why it was kept ("" when it was not). */
export async function verdict(b: Box, c: Partial<Candidate>, opts: Partial<RunOptions> & { raw?: Record<string, unknown> } = {}): Promise<string> {
  const r = await engine(b, { plugins: [proposing([c], b)], ...opts });
  const k = r.plugins[0]!.kept[0];
  return k ? k.code : "";
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The real CLI in a subprocess, with the box's home and state directory. */
export function cli(b: Box, args: string[], opts: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {}): CliResult {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd ?? b.root,
    input: opts.input,
    encoding: "utf8",
    env: { PATH: hermeticPath(), HOME: b.home, HGC_STATE_DIR: b.state, TMPDIR: process.env["TMPDIR"], ...opts.env },
    timeout: 120000,
  });
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"],
      HOME: join(cwd, ".no-home"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

/** A repository with one commit. With `remote`, a bare repository it was cloned from, everything pushed. */
export function repo(path: string, opts: { remote?: string; files?: Record<string, string> } = {}): string {
  mkdirSync(path, { recursive: true });
  if (opts.remote) {
    mkdirSync(opts.remote, { recursive: true });
    git(opts.remote, "init", "-q", "--bare", "-b", "main");
  }
  git(path, "init", "-q", "-b", "main");
  for (const [rel, content] of Object.entries({ "README.md": "# demo\n", ...(opts.files ?? {}) })) put(path, rel, content);
  git(path, "add", "-A");
  git(path, "commit", "-q", "-m", "first");
  if (opts.remote) {
    git(path, "remote", "add", "origin", opts.remote);
    git(path, "push", "-q", "-u", "origin", "main");
  }
  return path;
}

export const exists = (p: string): boolean => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

export const isRoot = (): boolean => typeof process.getuid === "function" && process.getuid() === 0;
export { existsSync };
