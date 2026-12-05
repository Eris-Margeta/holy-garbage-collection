// One bounded, parallel walk answers everything the keep rules need to know
// about a tree: its size on disk, the newest change in it, whether it leaves
// the filesystem, whether it holds git repositories, and whether any entry
// has a protected name. Symbolic links are never followed.
import type { Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { errText } from "./util.js";

export interface Measure {
  /**
   * Bytes that removing the tree gives back: allocated blocks. A hard-linked
   * file counts once, and only when every one of its links is inside the tree
   * (a file that also lives elsewhere frees nothing here).
   */
  bytes: number;
  files: number;
  dirs: number;
  symlinks: number;
  /** Newest mtime of any entry, the root included. */
  newestMtimeMs: number;
  /** Newest atime of any regular file (0 when none). */
  newestAtimeMs: number;
  /** First directory found on another filesystem; it was not entered. */
  crossedMount: string | null;
  /** Every `.git` entry (directory, or the link file of a worktree) below the root. */
  gitEntries: string[];
  /** Directories that are bare git repositories (HEAD, objects and refs, outside any `.git`). */
  bareRepos: string[];
  /** Entries whose name the caller's `protect` callback flagged: "why: path". */
  protectedHits: { why: string; path: string }[];
  /** The entry limit was reached: the numbers above are incomplete. */
  truncated: boolean;
  /** Entries that could not be read. */
  errors: string[];
  dev: number;
  ino: number;
  isDirectory: boolean;
  isSymlink: boolean;
}

export interface MeasureOptions {
  /** Stop after this many entries and set `truncated`. Default 1,000,000. */
  maxEntries?: number;
  /** Parallel directory reads. Default 16. */
  concurrency?: number;
  /** Return a reason to record a protected hit for this entry. */
  protect?: (name: string, isDir: boolean) => string | null;
  /** Called for every regular file. */
  onFile?: (path: string, st: Stats) => void;
  /** Stop recording protected hits after this many (the tree is kept anyway). */
  maxHits?: number;
  /** The device the tree is expected on (default: the root's own). Directories on any other are not entered. */
  dev?: number;
}

/** Bytes a file really occupies. `blocks` is in 512-byte units on Linux and macOS. */
export function diskBytes(st: Stats): number {
  return typeof st.blocks === "number" && st.blocks >= 0 ? st.blocks * 512 : st.size;
}

const SLICE = 64;

export async function measure(root: string, opts: MeasureOptions = {}): Promise<Measure> {
  const max = opts.maxEntries ?? 1_000_000;
  const conc = Math.max(1, opts.concurrency ?? 8);
  const maxHits = opts.maxHits ?? 200;
  const st0 = await lstat(root);
  const m: Measure = {
    bytes: !st0.isDirectory() && !st0.isSymbolicLink() && st0.nlink > 1 ? 0 : diskBytes(st0),
    files: 0,
    dirs: 0,
    symlinks: 0,
    newestMtimeMs: st0.mtimeMs,
    newestAtimeMs: 0,
    crossedMount: null,
    gitEntries: [],
    bareRepos: [],
    protectedHits: [],
    truncated: false,
    errors: [],
    dev: opts.dev ?? st0.dev,
    ino: st0.ino,
    isDirectory: st0.isDirectory(),
    isSymlink: st0.isSymbolicLink(),
  };
  if (st0.isSymbolicLink()) {
    m.symlinks = 1;
    return m;
  }
  if (!st0.isDirectory()) {
    m.files = 1;
    m.newestAtimeMs = st0.atimeMs;
    opts.onFile?.(root, st0);
    return m;
  }
  m.dirs = 1;
  const linksSeen = new Map<string, number>();
  let count = 0;
  const queue: string[] = [root];
  let active = 0;

  const visit = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (e) {
      m.errors.push(`${dir}: ${errText(e)}`);
      return;
    }
    if (names.includes("HEAD") && names.includes("objects") && names.includes("refs") && basename(dir) !== ".git" && !dir.includes(`${sep}.git${sep}`)) {
      m.bareRepos.push(dir);
    }
    const one = async (name: string): Promise<void> => {
      const full = join(dir, name);
      let st: Stats;
      try {
        st = await lstat(full);
      } catch (e) {
        // An entry that vanished while we looked is activity: the caller keeps the tree.
        m.errors.push(`${full}: ${errText(e)}`);
        return;
      }
      if (st.mtimeMs > m.newestMtimeMs) m.newestMtimeMs = st.mtimeMs;
      const isDir = st.isDirectory();
      if (opts.protect && m.protectedHits.length < maxHits) {
        const why = opts.protect(name, isDir);
        if (why) m.protectedHits.push({ why, path: full });
      }
      if (name === ".git") m.gitEntries.push(full);
      if (st.isSymbolicLink()) {
        m.symlinks++;
        m.bytes += diskBytes(st);
      } else if (isDir) {
        if (st.dev !== m.dev) {
          if (!m.crossedMount) m.crossedMount = full;
          return;
        }
        m.dirs++;
        m.bytes += diskBytes(st);
        queue.push(full);
      } else {
        m.files++;
        if (st.atimeMs > m.newestAtimeMs) m.newestAtimeMs = st.atimeMs;
        opts.onFile?.(full, st);
        if (st.nlink > 1) {
          const key = `${st.dev}:${st.ino}`;
          const n = (linksSeen.get(key) ?? 0) + 1;
          linksSeen.set(key, n);
          if (n < st.nlink) return; // other links remain: outside the tree, or not seen yet
        }
        m.bytes += diskBytes(st);
      }
    };
    // The entries of one directory are stat'ed together, a slice at a time.
    for (let i = 0; i < names.length; i += SLICE) {
      if (m.truncated) return;
      const slice = names.slice(i, i + SLICE);
      count += slice.length;
      if (count > max) {
        m.truncated = true;
        return;
      }
      await Promise.all(slice.map(one));
    }
  };

  await new Promise<void>((done) => {
    const pump = (): void => {
      if (m.truncated) queue.length = 0;
      while (active < conc && queue.length > 0) {
        const dir = queue.pop()!;
        active++;
        void visit(dir).then(() => {
          active--;
          pump();
        });
      }
      if (active === 0 && queue.length === 0) done();
    };
    pump();
  });
  return m;
}

export interface DuEntry {
  path: string;
  bytes: number;
  files: number;
  truncated: boolean;
  errors: number;
  otherFilesystem: boolean;
}

/** Disk usage of every child of `dir`, largest first. Children are measured in parallel, bounded. */
export async function duChildren(dir: string, opts: { maxEntries?: number; parallel?: number } = {}): Promise<DuEntry[]> {
  const names = await readdir(dir);
  const rootDev = (await lstat(dir)).dev;
  const out: DuEntry[] = [];
  const todo = [...names];
  const worker = async (): Promise<void> => {
    for (;;) {
      const name = todo.pop();
      if (name === undefined) return;
      const full = join(dir, name);
      try {
        const st = await lstat(full);
        if (st.isDirectory() && st.dev !== rootDev) {
          out.push({ path: full, bytes: 0, files: 0, truncated: false, errors: 0, otherFilesystem: true });
          continue;
        }
        const m = await measure(full, { maxEntries: opts.maxEntries ?? 2_000_000, concurrency: 8 });
        out.push({ path: full, bytes: m.bytes, files: m.files, truncated: m.truncated, errors: m.errors.length, otherFilesystem: false });
      } catch {
        out.push({ path: full, bytes: 0, files: 0, truncated: false, errors: 1, otherFilesystem: false });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.parallel ?? 4) }, worker));
  out.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  return out;
}
