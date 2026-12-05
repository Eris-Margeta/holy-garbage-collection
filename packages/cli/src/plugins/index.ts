import type { FieldSpec } from "../config.js";
import { agentScratch } from "./agentScratch.js";
import { build } from "./build.js";
import { caches } from "./caches.js";
import { docker } from "./docker.js";
import { logs } from "./logs.js";
import type { Plugin } from "./types.js";
import { worktrees } from "./worktrees.js";
import { xcode } from "./xcode.js";

/** Every plugin, in the order they run: what agents leave first, tools' own caches last. */
export const PLUGINS: Plugin[] = [agentScratch, worktrees, build, caches, docker, logs, xcode];

export function pluginFields(plugins: Plugin[] = PLUGINS): Record<string, Record<string, FieldSpec>> {
  return Object.fromEntries(plugins.map((p) => [p.name, p.fields]));
}
