// Docker: build cache and images nothing uses. Volumes hold data and
// containers hold state: this plugin has no command that touches either.
import { spawnSync } from "node:child_process";
import { which } from "../util.js";
import type { PluginSettings } from "../config.js";
import type { CommandAction, Plugin } from "./types.js";
import { emptyPlan, sec } from "./types.js";

/** Docker prints decimal units: "11.7GB", "204MB", "512kB", "0B". */
export function dockerSize(text: string): number | null {
  const m = /([\d.]+)\s*(B|kB|KB|MB|GB|TB)/.exec(text);
  if (!m) return null;
  const pow = { B: 0, kB: 1, KB: 1, MB: 2, GB: 3, TB: 4 }[m[2] as "B"]!;
  return Math.round(Number(m[1]) * 1000 ** pow);
}

const reclaimed = (out: string): number | null => {
  const m = /Total reclaimed space:\s*(.+)/i.exec(out);
  return m ? dockerSize(m[1]!) : null;
};

/**
 * Every command this plugin can ever run. One place, so one test can prove
 * that none of them names a volume, a container, or `system prune`.
 */
export function dockerCommands(bin: string, cfg: PluginSettings, reclaimable: { buildCache: number | null; images: number | null }): CommandAction[] {
  const hours = (key: string): string => `until=${Math.round(sec(cfg, key) / 3600)}h`;
  const cmds: CommandAction[] = [
    {
      describe: `build cache unused for ${Math.round(sec(cfg, "builderUntil") / 3600)}h (estimate: all reclaimable build cache)`,
      argv: [bin, "builder", "prune", "--force", "--filter", hours("builderUntil")],
      estimateBytes: reclaimable.buildCache,
      freedFrom: reclaimed,
    },
  ];
  const images = cfg["images"] as string;
  if (images === "dangling") {
    cmds.push({
      describe: `dangling images (no tag, no container) older than ${Math.round(sec(cfg, "imagesUntil") / 3600)}h`,
      argv: [bin, "image", "prune", "--force", "--filter", hours("imagesUntil")],
      estimateBytes: null,
      freedFrom: reclaimed,
    });
  } else if (images === "unused") {
    cmds.push({
      describe: `images no container uses, older than ${Math.round(sec(cfg, "imagesUntil") / 3600)}h (estimate: all reclaimable images)`,
      argv: [bin, "image", "prune", "--all", "--force", "--filter", hours("imagesUntil")],
      estimateBytes: reclaimable.images,
      freedFrom: reclaimed,
    });
  }
  return cmds;
}

export const docker: Plugin = {
  name: "docker",
  summary: "docker build cache and dangling images (never volumes, never containers)",
  fields: {
    bin: { type: "string", def: null, doc: "path of the docker program (default: docker on PATH)" },
    builderUntil: { type: "duration", def: "72h", doc: "build cache unused for this long" },
    images: { type: "enum", def: "dangling", values: ["dangling", "unused", "off"], doc: "dangling: untagged only; unused: every image no container uses (locally built images included)" },
    imagesUntil: { type: "duration", def: "168h", doc: "images created longer ago than this" },
  },
  async plan(ctx) {
    const plan = emptyPlan();
    const bin = (ctx.cfg["bin"] as string | null) ?? which("docker", ctx.env);
    if (!bin) {
      plan.skipped = "docker not found";
      return plan;
    }
    const df = spawnSync(bin, ["system", "df", "--format", "{{json .}}"], { encoding: "utf8", timeout: 120000 });
    if (df.error || df.status !== 0) {
      plan.skipped = "the docker daemon is not reachable";
      return plan;
    }
    const reclaimable: { buildCache: number | null; images: number | null } = { buildCache: null, images: null };
    for (const l of df.stdout.split("\n")) {
      try {
        const row = JSON.parse(l) as { Type?: string; Reclaimable?: string };
        if (row.Type === "Build Cache") reclaimable.buildCache = dockerSize(row.Reclaimable ?? "");
        if (row.Type === "Images") reclaimable.images = dockerSize(row.Reclaimable ?? "");
      } catch {
        // not a JSON line
      }
    }
    plan.commands = dockerCommands(bin, ctx.cfg, reclaimable);
    return plan;
  },
};
