// schedule: run `clean --apply` once a day, at low priority, from the
// platform's own scheduler. A scheduled run deletes without anyone watching,
// so it only exists for a written configuration file.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultStateDir, findConfig } from "./config.js";
import { NAME, one, parseArgs, REPO, UsageError, which } from "./util.js";

export type Kind = "systemd" | "launchd" | "cron";
export const LABEL = "io.github.eris-margeta.holy-garbage-collection";
const CRON_MARK = `# ${NAME}`;

export interface Spec {
  kind: Kind;
  /** The full command: program and arguments. */
  command: string[];
  hour: number;
  minute: number;
  logFile: string;
}

function systemdQuote(arg: string): string {
  const s = arg.replace(/%/g, "%%").replace(/\$/g, "$$$$");
  return /[\s"'\\;]/.test(s) ? `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : s;
}

function shQuote(arg: string): string {
  return /^[A-Za-z0-9_\/.:=@+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const two = (n: number): string => String(n).padStart(2, "0");

export function cronLine(spec: Spec): string {
  return `${spec.minute} ${spec.hour} * * * ${spec.command.map(shQuote).join(" ")} >> ${shQuote(spec.logFile)} 2>&1 ${CRON_MARK}`;
}

/** The files a schedule consists of. cron has none: it is one line in the crontab. */
export function scheduleFiles(spec: Spec, home: string, env: NodeJS.ProcessEnv): { path: string; content: string }[] {
  if (spec.kind === "systemd") {
    const dir = join(env["XDG_CONFIG_HOME"] || join(home, ".config"), "systemd", "user");
    return [
      {
        path: join(dir, `${NAME}.service`),
        content: `[Unit]
Description=${NAME}: daily disk garbage collection
Documentation=${REPO}

[Service]
Type=oneshot
ExecStart=${spec.command.map(systemdQuote).join(" ")}
# Cleanup must never compete with real work.
Nice=19
IOSchedulingClass=idle
`,
      },
      {
        path: join(dir, `${NAME}.timer`),
        content: `[Unit]
Description=${NAME}: daily disk garbage collection
Documentation=${REPO}

[Timer]
OnCalendar=*-*-* ${two(spec.hour)}:${two(spec.minute)}:00
# A machine that was off at that time runs it at the next start.
Persistent=true
RandomizedDelaySec=10m

[Install]
WantedBy=timers.target
`,
      },
    ];
  }
  if (spec.kind === "launchd") {
    return [
      {
        path: join(home, "Library", "LaunchAgents", `${LABEL}.plist`),
        content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${spec.command.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>${spec.hour}</integer><key>Minute</key><integer>${spec.minute}</integer></dict>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>19</integer>
  <key>StandardOutPath</key><string>${xml(spec.logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(spec.logFile)}</string>
</dict>
</plist>
`,
      },
    ];
  }
  return [];
}

export function defaultKind(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Kind {
  if (platform === "darwin") return "launchd";
  return which("systemctl", env) ? "systemd" : "cron";
}

function sh(cmd: string, args: string[], input?: string): { code: number; out: string; err: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", input, timeout: 30000 });
  return { code: r.error ? 127 : (r.status ?? 1), out: r.stdout ?? "", err: (r.stderr ?? "") + (r.error ? r.error.message : "") };
}

export interface ScheduleStatus {
  kind: Kind | null;
  installed: boolean;
  detail: string;
}

/** Is any schedule of ours installed for this user? */
export function scheduleStatus(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, probeCron = true): ScheduleStatus {
  const dummy: Spec = { kind: "systemd", command: [], hour: 0, minute: 0, logFile: "" };
  const timer = scheduleFiles(dummy, home, env)[1]!.path;
  if (platform !== "darwin" && existsSync(timer)) {
    const m = /OnCalendar=(.*)/.exec(readFileSync(timer, "utf8"));
    return { kind: "systemd", installed: true, detail: `systemd user timer ${timer} (${m?.[1] ?? "?"})` };
  }
  const plist = scheduleFiles({ ...dummy, kind: "launchd" }, home, env)[0]!.path;
  if (existsSync(plist)) return { kind: "launchd", installed: true, detail: `launchd agent ${plist}` };
  if (probeCron && which("crontab", env)) {
    const line = sh("crontab", ["-l"]).out.split("\n").find((l) => l.includes(CRON_MARK) && !l.trim().startsWith("#"));
    if (line) return { kind: "cron", installed: true, detail: `crontab line: ${line}` };
  }
  return { kind: null, installed: false, detail: "no schedule installed" };
}

export const SCHEDULE_HELP = `Usage: ${NAME} schedule <print|install|uninstall|status> [options]

Run \`clean --apply\` once a day from the platform's scheduler, at the lowest
CPU and I/O priority.

  print       show what would be installed; change nothing
  install     write it and switch it on
  uninstall   switch it off and remove it
  status      say whether a schedule is installed

A scheduled run deletes with nobody watching. It is only installed for a
configuration file that exists (--config, ./.hgc.json, or the user config):
run \`${NAME} init\` first, then \`${NAME} scan\` until the plan is what
you expect.

Options:
  --kind <k>      systemd (user timer; Linux default), launchd (macOS default), cron
  --at <HH:MM>    time of day (default 04:30)
  --config <f>    the configuration the scheduled run uses
  --no-enable     write the files but do not start anything (cron: print the line)`;

function cliPath(): string {
  return realpathSync(fileURLToPath(new URL("./cli.js", import.meta.url)));
}

export function scheduleCommand(argv: string[]): number {
  const p = parseArgs(argv, { flags: ["--no-enable"], values: ["--kind", "--at", "--config"] });
  const action = p.positionals[0];
  if (!action || !["print", "install", "uninstall", "status"].includes(action) || p.positionals.length > 1) throw new UsageError("say what to do: print, install, uninstall or status");
  const env = process.env;
  const home = homedir();
  const out = (s: string): boolean => process.stdout.write(s + "\n");

  if (action === "status") {
    const s = scheduleStatus(home, env, process.platform);
    out(s.installed ? `installed: ${s.detail}` : "not installed: garbage is only collected when someone remembers to run it");
    return s.installed ? 0 : 1;
  }

  const kindText = one(p, "--kind") ?? defaultKind(process.platform, env);
  if (!["systemd", "launchd", "cron"].includes(kindText)) throw new UsageError(`--kind: systemd, launchd or cron (not "${kindText}")`);
  const kind = kindText as Kind;

  if (action === "uninstall") {
    if (kind === "systemd") sh("systemctl", ["--user", "disable", "--now", `${NAME}.timer`]);
    if (kind === "launchd") sh("launchctl", ["bootout", `gui/${userInfo().uid}/${LABEL}`]);
    if (kind === "cron") {
      const cur = sh("crontab", ["-l"]);
      if (cur.code === 0 && cur.out.includes(CRON_MARK)) {
        const kept = cur.out.split("\n").filter((l) => !l.includes(CRON_MARK)).join("\n");
        const w = sh("crontab", ["-"], kept.endsWith("\n") ? kept : kept + "\n");
        if (w.code !== 0) {
          process.stderr.write(`could not rewrite the crontab: ${w.err.trim()}\n`);
          return 1;
        }
        out("removed   the crontab line");
      }
    }
    for (const f of scheduleFiles({ kind, command: [], hour: 0, minute: 0, logFile: "" }, home, env)) {
      if (existsSync(f.path)) {
        unlinkSync(f.path);
        out(`removed   ${f.path}`);
      }
    }
    if (kind === "systemd") sh("systemctl", ["--user", "daemon-reload"]);
    return 0;
  }

  const at = /^(\d{1,2}):(\d{2})$/.exec(one(p, "--at") ?? "04:30");
  if (!at || Number(at[1]) > 23 || Number(at[2]) > 59) throw new UsageError("--at: a time of day such as 04:30");
  const config = findConfig({ file: one(p, "--config"), cwd: process.cwd(), home, env });
  if (!config) throw new UsageError(`no configuration file found. A scheduled run needs one: \`${NAME} init\`, or --config <file>`);
  const cli = cliPath();
  if (/[\\/]_npx[\\/]|[\\/]bunx-/.test(cli)) {
    throw new UsageError(`this copy of ${NAME} lives in a temporary npx/bunx directory (${dirname(cli)}) that will not exist tomorrow. Install it (npm install -g ${NAME}, or bun add -g ${NAME}) and run \`schedule ${action}\` from that copy.`);
  }
  const stateDir = env["HGC_STATE_DIR"] || defaultStateDir(home, env);
  const spec: Spec = { kind, command: [process.execPath, cli, "clean", "--apply", "--config", realpathSync(config)], hour: Number(at[1]), minute: Number(at[2]), logFile: join(stateDir, "schedule.log") };
  const files = scheduleFiles(spec, home, env);

  if (action === "print") {
    for (const f of files) out(`# ${f.path}\n${f.content}`);
    if (kind === "cron") out(`# crontab line\n${cronLine(spec)}`);
    return 0;
  }

  // install
  for (const f of files) {
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, f.content);
    out(`wrote     ${f.path}`);
  }
  mkdirSync(stateDir, { recursive: true });
  if (p.flags.has("--no-enable")) {
    if (kind === "cron") out(`add this line with \`crontab -e\`:\n${cronLine(spec)}`);
    else out("not enabled (--no-enable)");
    return 0;
  }
  let r = { code: 0, out: "", err: "" };
  if (kind === "systemd") {
    r = sh("systemctl", ["--user", "daemon-reload"]);
    if (r.code === 0) r = sh("systemctl", ["--user", "enable", "--now", `${NAME}.timer`]);
  } else if (kind === "launchd") {
    sh("launchctl", ["bootout", `gui/${userInfo().uid}/${LABEL}`]);
    r = sh("launchctl", ["bootstrap", `gui/${userInfo().uid}`, files[0]!.path]);
  } else {
    const cur = sh("crontab", ["-l"]);
    const lines = (cur.code === 0 ? cur.out : "").split("\n").filter((l) => l.length > 0 && !l.includes(CRON_MARK));
    r = sh("crontab", ["-"], [...lines, cronLine(spec)].join("\n") + "\n");
  }
  if (r.code !== 0) {
    process.stderr.write(`could not enable the schedule: ${r.err.trim() || `exit ${r.code}`}\n`);
    return 1;
  }
  out(`enabled   daily at ${two(spec.hour)}:${two(spec.minute)} (${kind}); runs: ${spec.command.map(shQuote).join(" ")}`);
  if (kind === "systemd") out("note      a user timer runs while you are logged in; for a server: loginctl enable-linger $USER");
  return 0;
}
