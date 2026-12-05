#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { CLEAN_HELP, cleanCommand, DU_HELP, duCommand, EXPLAIN_HELP, explainCommand, SCAN_HELP, scanCommand, STATUS_HELP, statusCommand } from "./commands.js";
import { LockError } from "./engine.js";
import { DOCTOR_HELP, doctorCommand, HOOK_HELP, hookCommand, HOOKS_HELP, hooksCommand } from "./hooks.js";
import { INIT_HELP, initCommand } from "./init.js";
import { SCHEDULE_HELP, scheduleCommand } from "./schedule.js";
import { ConfigError, UsageError } from "./util.js";

// The parallel walk waits on file-system calls, not on CPU: give libuv more than
// its four default threads. Read once, at the pool's first use.
process.env["UV_THREADPOOL_SIZE"] ??= "16";

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

const HELP = `holy-garbage-collection: delete only what is provably garbage, and prove it is gone

Usage: holy-garbage-collection <command> [options]      (short names: hgc, holy-gc)

Measure
  scan                      the plan: what would be deleted and why. Never deletes
  du [path]                 where the space is: largest children first, in parallel
  explain <path>            every keep rule against one path
  status                    free space, schedule, the last runs

Collect
  clean                     the same plan as scan (a dry run)
  clean --apply             carry it out: re-check, delete, verify, one line each

Keep it collected
  schedule install          once a day at idle priority (systemd timer, launchd, cron)
  schedule print|uninstall|status
  doctor [path]             exit 1 when collection is not really set up

Set up
  init [path]               .hgc.json, the agent skill, the AGENTS.md section, the hooks
  hooks install|uninstall|status [path]
                            agent hooks: a scratch directory per session, and a guard
                            against the cleanup commands that destroy work
  hook <event>              run one hook event (stdin JSON), for manual wiring

Plugins: agent-scratch, worktrees, build, caches, docker, logs, xcode

Options
  -h, --help                help (also: <command> --help)
  -v, --version             version

Docs: https://github.com/Eris-Margeta/holy-garbage-collection`;

const COMMANDS: Record<string, { help: string; run: (argv: string[]) => number | Promise<number> }> = {
  scan: { help: SCAN_HELP, run: scanCommand },
  clean: { help: CLEAN_HELP, run: cleanCommand },
  du: { help: DU_HELP, run: duCommand },
  explain: { help: EXPLAIN_HELP, run: explainCommand },
  status: { help: STATUS_HELP, run: statusCommand },
  schedule: { help: SCHEDULE_HELP, run: scheduleCommand },
  doctor: { help: DOCTOR_HELP, run: doctorCommand },
  init: { help: INIT_HELP, run: initCommand },
  hooks: { help: HOOKS_HELP, run: hooksCommand },
  hook: { help: HOOK_HELP, run: hookCommand },
};

async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || name === "-h" || name === "--help" || name === "help") {
    process.stdout.write(HELP + "\n");
    return 0;
  }
  if (name === "-v" || name === "--version") {
    process.stdout.write(version() + "\n");
    return 0;
  }
  const command = COMMANDS[name];
  if (!command) {
    process.stderr.write(`holy-garbage-collection: unknown command "${name}"\n\n${HELP}\n`);
    return 125;
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(command.help + "\n");
    return 0;
  }
  try {
    return await command.run(rest);
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`holy-garbage-collection ${name}: ${e.message}\nTry: holy-garbage-collection ${name} --help\n`);
      return 125;
    }
    if (e instanceof ConfigError) {
      process.stderr.write(`holy-garbage-collection ${name}: configuration refused, nothing deleted: ${e.message}\n`);
      return 2;
    }
    if (e instanceof LockError) {
      process.stderr.write(`holy-garbage-collection ${name}: ${e.message}\n`);
      return 5;
    }
    throw e;
  }
}

// `holy-garbage-collection ... | head` closes the pipe early: that is not an error.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(process.exitCode ?? 0);
  throw e;
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`holy-garbage-collection: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  },
);
