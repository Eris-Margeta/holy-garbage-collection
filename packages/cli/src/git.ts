// Read-only git questions. Every call is local: no fetch, no push, nothing
// that talks to a remote. GIT_OPTIONAL_LOCKS=0 keeps `git status` from
// rewriting the index of a repository we only look at.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

export class GitError extends Error {}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function git(cwd: string, args: string[]): GitResult {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
  });
  if (r.error) throw new GitError(`git ${args[0]}: ${r.error.message}`);
  if (r.status === null) throw new GitError(`git ${args[0]}: killed (${r.signal ?? "timeout"})`);
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function must(cwd: string, args: string[]): string {
  const r = git(cwd, args);
  if (r.code !== 0) throw new GitError(`git ${args.join(" ")} in ${cwd}: ${r.stderr.trim().split("\n")[0] ?? `exit ${r.code}`}`);
  return r.stdout;
}

/** The working tree that contains `path` (nearest ancestor with a `.git` entry), or null. */
export function repoOf(path: string): string | null {
  let dir = dirname(path);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * How git sees a path inside a working tree.
 * `tracked`: git has files under it. `visible`: `git status` reports something
 * under it (modified, or untracked and not ignored). A path that is neither is
 * ignored output: deleting it loses nothing git knows about.
 */
export function pathState(repo: string, path: string): { tracked: boolean; visible: boolean } {
  const tracked = must(repo, ["ls-files", "-z", "--", path]).length > 0;
  const visible = must(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--", path]).length > 0;
  return { tracked, visible };
}

export function isTracked(repo: string, file: string): boolean {
  return git(repo, ["ls-files", "--error-unmatch", "--", file]).code === 0;
}

const OPS = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"];

/**
 * Why a working tree (a clone, or one linked worktree) still holds work that
 * exists nowhere else, or null when it does not:
 * modified or untracked files, an operation in progress, a stash, commits that
 * are on no remote-tracking ref (and, when `mergedInto` is given, not in that
 * commit either).
 */
export function workLeft(tree: string, opts: { mergedInto?: string; wholeRepo?: boolean } = {}): string | null {
  const status = must(tree, ["status", "--porcelain=v1", "--untracked-files=normal"]);
  if (status.length > 0) {
    const n = status.split("\n").filter(Boolean).length;
    return `GIT-DIRTY ${n} modified or untracked file(s)`;
  }
  const gitDir = must(tree, ["rev-parse", "--absolute-git-dir"]).trim();
  for (const op of OPS) if (existsSync(join(gitDir, op))) return `GIT-OPERATION ${op} in progress`;
  const head = git(tree, ["rev-parse", "--verify", "-q", "HEAD"]);
  const hasCommits = head.code === 0;
  if (opts.wholeRepo) {
    if (git(tree, ["rev-parse", "--verify", "-q", "refs/stash"]).code === 0) return "GIT-STASH the repository has stashed changes";
    const wt = join(gitDir, "worktrees");
    if (existsSync(wt) && readdirSync(wt).length > 0) return "GIT-WORKTREES other worktrees hang off this repository";
    if (hasCommits) {
      const local = must(tree, ["rev-list", "-n", "1", "--branches", "--tags", "HEAD", "--not", "--remotes"]).trim();
      if (local) return `GIT-UNPUSHED commit ${local.slice(0, 9)} is on no remote-tracking ref`;
    }
    return null;
  }
  if (!hasCommits) return null;
  const sha = head.stdout.trim();
  const onRemote = must(tree, ["rev-list", "-n", "1", "HEAD", "--not", "--remotes"]).trim() === "";
  if (onRemote) return null;
  if (opts.mergedInto && git(tree, ["merge-base", "--is-ancestor", sha, opts.mergedInto]).code === 0) return null;
  return `GIT-UNPUSHED HEAD ${sha.slice(0, 9)} is on no remote-tracking ref and not merged`;
}

export interface Worktree {
  path: string;
  head: string;
  branch: string | null;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  bare: boolean;
}

/** `git worktree list --porcelain`: the main worktree first, then the linked ones. */
export function listWorktrees(repo: string): Worktree[] {
  const out = must(repo, ["worktree", "list", "--porcelain"]);
  const list: Worktree[] = [];
  let cur: Worktree | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), head: "", branch: null, detached: false, locked: false, prunable: false, bare: false };
      list.push(cur);
    } else if (cur) {
      if (line.startsWith("HEAD ")) cur.head = line.slice(5);
      else if (line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
      else if (line === "detached") cur.detached = true;
      else if (line === "bare") cur.bare = true;
      else if (line === "locked" || line.startsWith("locked ")) cur.locked = true;
      else if (line === "prunable" || line.startsWith("prunable ")) cur.prunable = true;
    }
  }
  return list;
}

/** Is `<dir>/.git` a directory (a main working tree), as opposed to a worktree link file? */
export function isMainRepo(dir: string): boolean {
  try {
    return lstatSync(join(dir, ".git")).isDirectory();
  } catch {
    return false;
  }
}

/** Newest mtime among the files git touches on commit, checkout and fetch: a cheap activity signal. */
export function gitActivityMs(repo: string): number {
  let gitDir = join(repo, ".git");
  try {
    if (!lstatSync(gitDir).isDirectory()) gitDir = must(repo, ["rev-parse", "--absolute-git-dir"]).trim();
  } catch {
    return 0;
  }
  let newest = 0;
  for (const f of ["HEAD", "index", "logs/HEAD", "FETCH_HEAD", "ORIG_HEAD"]) {
    try {
      const t = lstatSync(join(gitDir, f)).mtimeMs;
      if (t > newest) newest = t;
    } catch {
      // not every file exists in every repository
    }
  }
  return newest;
}
