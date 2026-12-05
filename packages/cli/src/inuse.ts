// What is in use right now: every process's working directory, open files,
// running binary and command line. A path any of them points into is never
// deleted. If the probe cannot run, `complete` is false and the engine keeps
// everything (fail closed).
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isInsideOrSame } from "./util.js";

export interface InUse {
  cwds: string[];
  files: string[];
  cmdlines: string[];
  /** False when the probe failed: nothing can be proven unused. */
  complete: boolean;
  source: string;
}

function linuxSnapshot(): InUse {
  const cwds = new Set<string>();
  const files = new Set<string>();
  const cmdlines: string[] = [];
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((n) => /^\d+$/.test(n));
  } catch {
    return { cwds: [], files: [], cmdlines: [], complete: false, source: "/proc not readable" };
  }
  // Our own command line and our callers' (a shell, a timer unit) name the paths we were asked about.
  const skip = new Set<string>([String(process.pid)]);
  let up = String(process.ppid);
  for (let i = 0; i < 32 && up !== "0" && up !== "1" && !skip.has(up); i++) {
    skip.add(up);
    try {
      const stat = readFileSync(`/proc/${up}/stat`, "utf8");
      up = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1] ?? "0";
    } catch {
      break;
    }
  }
  for (const pid of pids) {
    const base = `/proc/${pid}`;
    try {
      cwds.add(readlinkSync(`${base}/cwd`));
    } catch {
      // Another user's process, or it exited: not visible to us.
    }
    try {
      files.add(readlinkSync(`${base}/exe`));
    } catch {
      // same
    }
    try {
      for (const fd of readdirSync(`${base}/fd`)) {
        try {
          const target = readlinkSync(`${base}/fd/${fd}`);
          if (target.startsWith("/")) files.add(target);
        } catch {
          // closed meanwhile
        }
      }
    } catch {
      // same
    }
    if (!skip.has(pid)) {
      try {
        const cmd = readFileSync(`${base}/cmdline`, "utf8").replace(/\0/g, " ").trim();
        if (cmd) cmdlines.push(cmd);
      } catch {
        // same
      }
    }
  }
  return { cwds: [...cwds], files: [...files], cmdlines, complete: true, source: "/proc" };
}

function lsofSnapshot(): InUse {
  // -F n: one "n<name>" line per open file, cwd and program text included.
  const r = spawnSync("lsof", ["-nP", "-Fn"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 60000 });
  if (r.error || !r.stdout) return { cwds: [], files: [], cmdlines: [], complete: false, source: "lsof failed or missing" };
  const files = new Set<string>();
  for (const line of r.stdout.split("\n")) if (line.startsWith("n/")) files.add(line.slice(1));
  const ps = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 30000 });
  if (ps.error || ps.status !== 0) return { cwds: [], files: [], cmdlines: [], complete: false, source: "ps failed" };
  const rows: { pid: number; ppid: number; cmd: string }[] = [];
  for (const line of ps.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3]! });
  }
  const skip = new Set<number>([process.pid]);
  let up = process.ppid;
  for (let i = 0; i < 32 && up > 1 && !skip.has(up); i++) {
    skip.add(up);
    up = rows.find((r) => r.pid === up)?.ppid ?? 0;
  }
  const cmdlines = rows.filter((r) => !skip.has(r.pid)).map((r) => r.cmd);
  // lsof lists working directories among the names; they are checked like files.
  return { cwds: [], files: [...files], cmdlines, complete: true, source: "lsof + ps" };
}

export function snapshotInUse(platform: NodeJS.Platform = process.platform): InUse {
  return platform === "linux" ? linuxSnapshot() : lsofSnapshot();
}

const WORD = /[A-Za-z0-9._-]/;

/** Does `text` mention `path` as a whole path (not as a prefix of a longer name)? */
export function mentions(text: string, path: string): boolean {
  let from = 0;
  for (;;) {
    const i = text.indexOf(path, from);
    if (i < 0) return false;
    const next = text[i + path.length];
    if (next === undefined || !WORD.test(next)) return true;
    from = i + 1;
  }
}

/** A short description of what uses `path`, or null when nothing we can see does. */
export function usedBy(s: InUse, path: string): string | null {
  for (const c of s.cwds) if (isInsideOrSame(c, path)) return `working directory of a running process (${c})`;
  for (const f of s.files) if (isInsideOrSame(f.replace(/ \(deleted\)$/, ""), path)) return `open in a running process (${f})`;
  for (const c of s.cmdlines) if (mentions(c, path)) return `named on a running command line (${c.length > 80 ? c.slice(0, 77) + "..." : c})`;
  return null;
}
