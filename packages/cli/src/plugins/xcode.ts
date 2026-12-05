// Xcode leftovers (macOS): DerivedData of projects not built lately, device
// support files of old iOS versions, simulator caches, and simulator devices
// whose runtime is gone.
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fmtAge, which } from "../util.js";
import type { Plan, Plugin } from "./types.js";
import { emptyPlan, num, sec } from "./types.js";

function children(dir: string): string[] {
  try {
    return readdirSync(dir)
      .map((n) => join(dir, n))
      .filter((p) => {
        try {
          const st = lstatSync(p);
          return st.isDirectory() && !st.isSymbolicLink();
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

/** "17.4 (21E213)" -> [17, 4]. */
function version(name: string): number[] {
  return (/^[\d.]+/.exec(name)?.[0] ?? "0").split(".").map(Number);
}

function newerFirst(a: string, b: string): number {
  const x = version(a.split("/").pop()!);
  const y = version(b.split("/").pop()!);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  return b.localeCompare(a);
}

/** How many simulator devices have no runtime, or null when simctl cannot say. */
export function unavailableSimulators(xcrun: string): number | null {
  const r = spawnSync(xcrun, ["simctl", "list", "devices", "unavailable", "-j"], { encoding: "utf8", timeout: 120000 });
  if (r.error || r.status !== 0) return null;
  try {
    const devices = (JSON.parse(r.stdout) as { devices?: Record<string, unknown[]> }).devices ?? {};
    return Object.values(devices).reduce((n, list) => n + (Array.isArray(list) ? list.length : 0), 0);
  } catch {
    return null;
  }
}

export const xcode: Plugin = {
  name: "xcode",
  summary: "macOS: idle DerivedData, old iOS DeviceSupport, simulator caches, unavailable simulators",
  fields: {
    derivedDataIdle: { type: "duration", def: "14d", min: 86400, doc: "DerivedData and caches unchanged for this long" },
    deviceSupportKeep: { type: "int", def: 2, min: 1, doc: "newest iOS DeviceSupport versions that always stay" },
    simulators: { type: "bool", def: true, doc: "run `xcrun simctl delete unavailable`" },
    bin: { type: "string", def: null, doc: "path of xcrun (default: xcrun on PATH)" },
  },
  async plan(ctx) {
    const plan: Plan = emptyPlan();
    if (ctx.platform !== "darwin") {
      plan.skipped = "macOS only";
      return plan;
    }
    const idle = sec(ctx.cfg, "derivedDataIdle");
    const dev = join(ctx.home, "Library", "Developer");
    const derived = join(dev, "Xcode", "DerivedData");
    for (const path of children(derived)) {
      plan.candidates.push({ path, kind: "tree", reason: `DerivedData not built for over ${fmtAge(idle)}; Xcode rebuilds it`, profile: "recreatable", minAgeSec: idle, root: derived });
    }
    const support = join(dev, "Xcode", "iOS DeviceSupport");
    const versions = children(support).sort(newerFirst);
    versions.forEach((path, i) => {
      if (i < num(ctx.cfg, "deviceSupportKeep")) plan.keeps.push({ path, code: "NEWEST", detail: `one of the newest ${num(ctx.cfg, "deviceSupportKeep")} device-support versions` });
      else plan.candidates.push({ path, kind: "tree", reason: "device support of an old iOS version; copied again from a device when needed", profile: "recreatable", minAgeSec: idle, root: support });
    });
    const simCaches = join(dev, "CoreSimulator", "Caches");
    for (const path of children(simCaches)) {
      plan.candidates.push({ path, kind: "tree", reason: `simulator cache unchanged for over ${fmtAge(idle)}`, profile: "recreatable", minAgeSec: idle, root: simCaches });
    }
    if (ctx.cfg["simulators"] === true) {
      const xcrun = (ctx.cfg["bin"] as string | null) ?? which("xcrun", ctx.env);
      if (!xcrun) {
        plan.notes.push("xcrun not found: simulators not checked");
      } else {
        const n = unavailableSimulators(xcrun);
        if (n === null) plan.notes.push("simctl could not list devices: simulators not checked");
        else if (n > 0) {
          plan.commands.push({
            describe: `${n} simulator device${n === 1 ? "" : "s"} whose runtime is no longer installed`,
            argv: [xcrun, "simctl", "delete", "unavailable"],
            estimateBytes: null,
            verify: () => {
              const left = unavailableSimulators(xcrun);
              return left === 0 ? null : `${left ?? "an unknown number of"} unavailable simulator devices remain`;
            },
          });
        }
      }
    }
    return plan;
  },
};
