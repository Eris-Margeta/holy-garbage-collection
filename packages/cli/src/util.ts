import { homedir } from "node:os";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";

/** A mistake in how the command was called. Exit code 125, like timeout(1). */
export class UsageError extends Error {}

/** A configuration the tool refuses to run with. Exit code 2; nothing is deleted. */
export class ConfigError extends Error {}

/** "90", "90s", "15m", "1.5h", "2d", "3w" -> seconds. */
export function parseDuration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)?$/.exec(String(text).trim());
  if (!m) throw new UsageError(`not a duration: "${text}" (use 90s, 15m, 24h, 14d)`);
  const n = Number(m[1]);
  const unit = m[2] ?? "s";
  const mult = unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86400 : 604800;
  return n * mult;
}

/** "500MB", "10GB", "1.5G", "200k", "4096" -> bytes (binary units). */
export function parseSize(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt])?(i?b)?$/i.exec(String(text).trim());
  if (!m) throw new UsageError(`not a size: "${text}" (use 500MB, 10GB)`);
  const unit = (m[2] ?? "").toLowerCase();
  const pow = unit === "k" ? 1 : unit === "m" ? 2 : unit === "g" ? 3 : unit === "t" ? 4 : 0;
  return Math.round(Number(m[1]) * 1024 ** pow);
}

/** Bytes -> "0 B", "812 KB", "41.3 MB", "1.84 GB". */
export function fmtBytes(n: number): string {
  if (!Number.isFinite(n)) return "?";
  const abs = Math.abs(n);
  if (abs < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (Math.abs(v) >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const digits = Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 10 ? 1 : 2;
  return `${v.toFixed(digits)} ${units[i]}`;
}

/** The same without the space, for key=value lines: freed=1.84GB. */
export function fmtBytesKv(n: number): string {
  return fmtBytes(n).replace(" ", "");
}

/** Seconds -> "40s", "12m", "3.5h", "9d". For ages, not for stopwatches. */
export function fmtAge(sec: number): string {
  if (!Number.isFinite(sec)) return "?";
  if (sec < 0) sec = 0;
  if (sec < 90) return `${Math.round(sec)}s`;
  if (sec < 5400) return `${Math.round(sec / 60)}m`;
  if (sec < 172800) return `${(sec / 3600).toFixed(sec < 36000 ? 1 : 0)}h`;
  return `${Math.round(sec / 86400)}d`;
}

export interface Parsed {
  flags: Set<string>;
  values: Map<string, string[]>;
  positionals: string[];
}

/** A small argument parser. `flags` take no value, `values` take one (repeatable; `--name value` or `--name=value`). */
export function parseArgs(argv: string[], spec: { flags?: string[]; values?: string[] }): Parsed {
  const flags = new Set<string>();
  const values = new Map<string, string[]>();
  const positionals: string[] = [];
  const isFlag = new Set(spec.flags ?? []);
  const isValue = new Set(spec.values ?? []);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (isFlag.has(name) && eq < 0) {
        flags.add(name);
      } else if (isValue.has(name)) {
        const v = eq < 0 ? argv[++i] : a.slice(eq + 1);
        if (v === undefined) throw new UsageError(`${name} needs a value`);
        values.set(name, [...(values.get(name) ?? []), v]);
      } else {
        throw new UsageError(`unknown option ${name}`);
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, values, positionals };
}

export function one(p: Parsed, name: string): string | undefined {
  const v = p.values.get(name);
  return v ? v[v.length - 1] : undefined;
}

/** `~` and `~/x` -> the home directory. Everything else is returned as is. */
export function expandHome(p: string, home: string = homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

/** Absolute path from user input; relative paths resolve against `base`. */
export function absPath(p: string, base: string, home: string = homedir()): string {
  const e = expandHome(p, home);
  return isAbsolute(e) ? resolve(e) : resolve(base, e);
}

/** Is `child` strictly inside `parent`? Both must be absolute and normalised. */
export function isInside(child: string, parent: string): boolean {
  if (child === parent) return false;
  const p = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(p);
}

export function isInsideOrSame(child: string, parent: string): boolean {
  return child === parent || isInside(child, parent);
}

/** Glob with `*`, `?` and `**` -> anchored RegExp over a path. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/** Path with the home directory shortened to `~`, for printing. */
export function tilde(p: string, home: string = homedir()): string {
  if (home.length > 1 && isInsideOrSame(p, home)) return "~" + p.slice(home.length);
  return p;
}

export function errText(e: unknown): string {
  if (e instanceof Error) {
    const code = (e as NodeJS.ErrnoException).code;
    return code ? `${code}: ${e.message}` : e.message;
  }
  return String(e);
}

export const REPO = "https://github.com/Eris-Margeta/holy-garbage-collection";
export const DOCS = `${REPO}/blob/main/docs`;
export const NAME = "holy-garbage-collection";

/** Find a program on PATH without running anything. */
export function which(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (name.includes(sep)) return name;
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, name);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      // not here
    }
  }
  return null;
}
