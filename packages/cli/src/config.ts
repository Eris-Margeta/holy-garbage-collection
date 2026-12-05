// Configuration: one JSON file, validated before anything runs. A value out
// of bounds or a key we do not know is an error (exit 2), never a silent
// default: a typo in a cleanup rule must not turn into a different rule.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { badRoot } from "./safety.js";
import { absPath, ConfigError, parseDuration, parseSize, UsageError } from "./util.js";

/** No age rule may be shorter than this. A file written a minute ago is never garbage. */
export const MIN_AGE_FLOOR_SEC = 3600;
export const CONFIG_NAME = ".hgc.json";

export type FieldSpec =
  | { type: "bool"; def: boolean; doc: string }
  | { type: "duration"; def: string; min?: number; doc: string }
  | { type: "size"; def: string; doc: string }
  | { type: "int"; def: number; min: number; doc: string }
  | { type: "strings"; def: string[]; doc: string }
  | { type: "string"; def: string | null; doc: string }
  | { type: "enum"; def: string; values: string[]; doc: string }
  | { type: "sizes"; def: Record<string, string>; doc: string }
  | { type: "objects"; def: Record<string, unknown>[]; doc: string };

export type PluginSettings = Record<string, unknown>;

export interface MinFree {
  bytes?: number;
  percent?: number;
  text: string;
}

export interface Config {
  /** The file this came from, or null for built-in defaults. */
  file: string | null;
  baseDir: string;
  /** Real, absolute, existing directories. Nothing outside them is ever touched by a root-based plugin. */
  roots: string[];
  minAgeSec: number;
  maxDeletePerRun: number;
  pins: string[];
  alarm: { minFree: MinFree | null; paths: string[]; command: string[] | null };
  stateDir: string;
  plugins: Record<string, PluginSettings>;
}

function duration(v: unknown, where: string, min: number): number {
  if (typeof v !== "string" && typeof v !== "number") throw new ConfigError(`${where}: expected a duration such as "24h"`);
  let sec: number;
  try {
    sec = parseDuration(String(v));
  } catch (e) {
    throw new ConfigError(`${where}: ${(e as Error).message}`);
  }
  if (!(sec >= min)) throw new ConfigError(`${where}: ${v} is below the floor of ${min / 3600} h; refused`);
  return sec;
}

function size(v: unknown, where: string): number {
  if (typeof v !== "string" && typeof v !== "number") throw new ConfigError(`${where}: expected a size such as "5GB"`);
  let n: number;
  try {
    n = parseSize(String(v));
  } catch (e) {
    throw new ConfigError(`${where}: ${(e as Error).message}`);
  }
  if (!(n >= 1024 * 1024)) throw new ConfigError(`${where}: ${v} is not a usable size (at least 1MB); refused`);
  return n;
}

function strings(v: unknown, where: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.length === 0)) throw new ConfigError(`${where}: expected a list of strings`);
  return v as string[];
}

function object(v: unknown, where: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ConfigError(`${where}: expected an object`);
  return v as Record<string, unknown>;
}

/** Validate one plugin's settings against its field list; fill in defaults. Durations become seconds, sizes bytes. */
export function pluginSettings(name: string, fields: Record<string, FieldSpec>, raw: unknown): PluginSettings {
  const given = raw === undefined ? {} : object(raw, `plugins.${name}`);
  for (const key of Object.keys(given)) {
    if (key !== "enabled" && !(key in fields)) throw new ConfigError(`plugins.${name}.${key}: unknown setting (known: enabled, ${Object.keys(fields).join(", ")})`);
  }
  const out: PluginSettings = {};
  const enabled = given["enabled"] ?? true;
  if (typeof enabled !== "boolean") throw new ConfigError(`plugins.${name}.enabled: expected true or false`);
  out["enabled"] = enabled;
  for (const [key, spec] of Object.entries(fields)) {
    const where = `plugins.${name}.${key}`;
    const v = given[key] ?? spec.def;
    switch (spec.type) {
      case "bool":
        if (typeof v !== "boolean") throw new ConfigError(`${where}: expected true or false`);
        out[key] = v;
        break;
      case "duration":
        out[key] = duration(v, where, spec.min ?? MIN_AGE_FLOOR_SEC);
        break;
      case "size":
        out[key] = size(v, where);
        break;
      case "int":
        if (typeof v !== "number" || !Number.isInteger(v) || v < spec.min) throw new ConfigError(`${where}: expected a whole number >= ${spec.min}`);
        out[key] = v;
        break;
      case "strings":
        out[key] = strings(v, where);
        break;
      case "string":
        if (v !== null && typeof v !== "string") throw new ConfigError(`${where}: expected a string`);
        out[key] = v;
        break;
      case "enum":
        if (typeof v !== "string" || !spec.values.includes(v)) throw new ConfigError(`${where}: expected one of ${spec.values.join(", ")}`);
        out[key] = v;
        break;
      case "sizes": {
        const o = object(v, where);
        const sizes: Record<string, number> = {};
        for (const [k, s] of Object.entries(o)) sizes[k] = size(s, `${where}.${k}`);
        out[key] = sizes;
        break;
      }
      case "objects":
        if (!Array.isArray(v)) throw new ConfigError(`${where}: expected a list`);
        out[key] = v.map((x, i) => object(x, `${where}[${i}]`));
        break;
    }
  }
  return out;
}

export function parseMinFree(v: unknown, where: string): MinFree {
  if (typeof v !== "string") throw new ConfigError(`${where}: expected "5%" or a size such as "20GB"`);
  const pct = /^(\d+(?:\.\d+)?)\s*%$/.exec(v.trim());
  if (pct) {
    const percent = Number(pct[1]);
    if (!(percent > 0 && percent < 100)) throw new ConfigError(`${where}: a percentage between 0 and 100`);
    return { percent, text: `${percent}%` };
  }
  return { bytes: size(v, where), text: v.trim() };
}

export interface LoadOptions {
  /** `--config`. */
  file?: string;
  cwd: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** `--root` (repeatable): replaces the roots of the file. */
  roots?: string[];
  stateDir?: string;
  /** name -> field list of every known plugin. */
  plugins: Record<string, Record<string, FieldSpec>>;
}

const TOP_KEYS = ["$schema", "roots", "minAge", "maxDeletePerRun", "pins", "alarm", "stateDir", "plugins", "hooks"];

/** Where the configuration would be read from, without reading it. */
export function findConfig(opts: { file?: string; cwd: string; home?: string; env?: NodeJS.ProcessEnv }): string | null {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  if (opts.file) {
    const f = absPath(opts.file, opts.cwd, home);
    if (!existsSync(f)) throw new UsageError(`no such config file: ${f}`);
    return f;
  }
  if (env["HGC_CONFIG"]) {
    const f = absPath(env["HGC_CONFIG"], opts.cwd, home);
    if (!existsSync(f)) throw new ConfigError(`HGC_CONFIG points to a missing file: ${f}`);
    return f;
  }
  const local = join(opts.cwd, CONFIG_NAME);
  if (existsSync(local)) return local;
  const user = join(env["XDG_CONFIG_HOME"] || join(home, ".config"), "holy-garbage-collection", "config.json");
  return existsSync(user) ? user : null;
}

export function defaultStateDir(home: string, env: NodeJS.ProcessEnv): string {
  return join(env["XDG_STATE_HOME"] || join(home, ".local", "state"), "holy-garbage-collection");
}

export function loadConfig(opts: LoadOptions): Config {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const file = findConfig(opts);
  let raw: Record<string, unknown> = {};
  if (file) {
    try {
      raw = object(JSON.parse(readFileSync(file, "utf8")), file);
    } catch (e) {
      if (e instanceof ConfigError) throw e;
      throw new ConfigError(`${file}: not valid JSON (${(e as Error).message})`);
    }
  }
  for (const key of Object.keys(raw)) if (!TOP_KEYS.includes(key)) throw new ConfigError(`${file}: unknown setting "${key}" (known: ${TOP_KEYS.slice(1).join(", ")})`);
  const baseDir = file ? dirname(file) : opts.cwd;

  const rootInputs = opts.roots && opts.roots.length > 0 ? opts.roots.map((r) => absPath(r, opts.cwd, home)) : strings(raw["roots"] ?? ["."], "roots").map((r) => absPath(r, baseDir, home));
  if (rootInputs.length === 0) throw new ConfigError("roots: at least one root is needed");
  const roots: string[] = [];
  for (const r of rootInputs) {
    let real: string;
    try {
      real = realpathSync(r);
      if (!statSync(real).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new ConfigError(`roots: ${r} does not exist or is not a directory; refused`);
    }
    const bad = badRoot(real, realHome(home));
    if (bad) throw new ConfigError(`roots: ${r} is ${bad}; refused`);
    if (!roots.includes(real)) roots.push(real);
  }

  const minAgeSec = duration(raw["minAge"] ?? "24h", "minAge", MIN_AGE_FLOOR_SEC);
  const maxDeletePerRun = size(raw["maxDeletePerRun"] ?? "100GB", "maxDeletePerRun");
  const pins = strings(raw["pins"] ?? [], "pins").map((p) => absPath(p, baseDir, home));

  const alarmRaw = raw["alarm"] === undefined ? {} : object(raw["alarm"], "alarm");
  for (const key of Object.keys(alarmRaw)) if (!["minFree", "paths", "command"].includes(key)) throw new ConfigError(`alarm.${key}: unknown setting (known: minFree, paths, command)`);
  const minFree = alarmRaw["minFree"] === null || alarmRaw["minFree"] === false ? null : parseMinFree(alarmRaw["minFree"] ?? "5%", "alarm.minFree");
  const alarmPaths = alarmRaw["paths"] === undefined ? roots : strings(alarmRaw["paths"], "alarm.paths").map((p) => absPath(p, baseDir, home));
  const command = alarmRaw["command"] === undefined || alarmRaw["command"] === null ? null : strings(alarmRaw["command"], "alarm.command");
  if (command && command.length === 0) throw new ConfigError("alarm.command: a command needs at least a program name");

  if (raw["hooks"] !== undefined) {
    const h = object(raw["hooks"], "hooks");
    for (const [k, v] of Object.entries(h)) {
      if (!["guard", "scratch"].includes(k)) throw new ConfigError(`hooks.${k}: unknown setting (known: guard, scratch)`);
      if (typeof v !== "boolean") throw new ConfigError(`hooks.${k}: expected true or false`);
    }
  }

  const pluginsRaw = raw["plugins"] === undefined ? {} : object(raw["plugins"], "plugins");
  for (const key of Object.keys(pluginsRaw)) if (!(key in opts.plugins)) throw new ConfigError(`plugins.${key}: unknown plugin (known: ${Object.keys(opts.plugins).join(", ")})`);
  const plugins: Record<string, PluginSettings> = {};
  for (const [name, fields] of Object.entries(opts.plugins)) plugins[name] = pluginSettings(name, fields, pluginsRaw[name]);

  let stateDir = opts.stateDir ?? env["HGC_STATE_DIR"];
  if (!stateDir && raw["stateDir"] !== undefined) {
    if (typeof raw["stateDir"] !== "string") throw new ConfigError("stateDir: expected a path");
    stateDir = absPath(raw["stateDir"], baseDir, home);
  }
  return {
    file,
    baseDir,
    roots,
    minAgeSec,
    maxDeletePerRun,
    pins,
    alarm: { minFree, paths: alarmPaths, command },
    stateDir: resolve(stateDir ?? defaultStateDir(home, env)),
    plugins,
  };
}

/** The home directory with symbolic links resolved (on macOS /var is one). */
export function realHome(home: string = homedir()): string {
  try {
    return realpathSync(home);
  } catch {
    return home;
  }
}
