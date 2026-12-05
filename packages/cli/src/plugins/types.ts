import type { Config, FieldSpec, PluginSettings } from "../config.js";
import type { KeepCode, Profile } from "../safety.js";
import type { Measure } from "../walk.js";

/** Something a plugin proposes for deletion. The engine decides; a plugin never deletes. */
export interface Candidate {
  /** Absolute path. */
  path: string;
  /**
   * tree/file: remove. gzip: compress in place (verified), remove the original.
   * worktree: `git worktree remove` (never forced).
   */
  kind: "tree" | "file" | "gzip" | "worktree";
  /** Why it qualifies, for the report: "project idle 41d". */
  reason: string;
  profile: Profile;
  /** Nothing under the path may be newer than this. */
  minAgeSec: number;
  /** The directory this candidate must be strictly inside. */
  root: string;
  /** worktree: the main working tree, and the commit a merged branch must be contained in. */
  repo?: string;
  mergedInto?: string;
  /** A walk the plugin already did with the right `protect` callback; saves a second one. */
  measured?: Measure;
}

/** A file-granular cache trim: the least recently used files that bring a cache under its cap. */
export interface Batch {
  /** Cache name for the report. */
  name: string;
  /** The cache directory. Every entry is inside it. */
  root: string;
  reason: string;
  minAgeSec: number;
  entries: { path: string; bytes: number; lastUsedMs: number }[];
}

/** A cleanup only a tool can do (docker, simctl). The argv is fixed by the plugin; no shell. */
export interface CommandAction {
  describe: string;
  argv: string[];
  /** Best estimate of what it frees, or null when unknown. */
  estimateBytes: number | null;
  /** Bytes freed, read from the command's output. */
  freedFrom?: (stdout: string) => number | null;
  /** After the command: null when it did what it said, else what is wrong. */
  verify?: () => string | null;
}

/** A path the plugin looked at and decided to keep before the engine's own rules. */
export interface PreKeep {
  path: string;
  code: KeepCode;
  detail: string;
}

export interface Plan {
  candidates: Candidate[];
  batches: Batch[];
  commands: CommandAction[];
  keeps: PreKeep[];
  notes: string[];
  /** Facts worth seeing with --keeps but not every day: "npm: 349 MB of 5 GB". */
  info: string[];
  /** Set when the plugin does not apply here ("not macOS", "docker not found"). */
  skipped?: string;
}

export function emptyPlan(): Plan {
  return { candidates: [], batches: [], commands: [], keeps: [], notes: [], info: [] };
}

export interface PluginContext {
  /** This plugin's validated settings: durations in seconds, sizes in bytes. */
  cfg: PluginSettings;
  config: Config;
  /** The home directory, symbolic links resolved. */
  home: string;
  platform: NodeJS.Platform;
  /** Milliseconds; every age is measured against this. */
  now: number;
  env: NodeJS.ProcessEnv;
}

export interface Plugin {
  name: string;
  summary: string;
  fields: Record<string, FieldSpec>;
  plan(ctx: PluginContext): Promise<Plan>;
}

export const sec = (cfg: PluginSettings, key: string): number => cfg[key] as number;
export const num = (cfg: PluginSettings, key: string): number => cfg[key] as number;
export const strs = (cfg: PluginSettings, key: string): string[] => cfg[key] as string[];
