import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { upsertSection } from "../src/init.js";
import { cronLine, scheduleFiles } from "../src/schedule.js";
import { fmtAge, fmtBytes, globToRegExp, parseDuration, parseSize, UsageError } from "../src/util.js";
import type { Box } from "./helpers.js";
import { age, box, cli, dir, exists, hermeticPath, put, repo } from "./helpers.js";

const COMMANDS = ["scan", "clean", "du", "explain", "status", "schedule", "doctor", "init", "hooks", "hook"];

function idleProject(b: Box): string {
  const app = dir(b.root, "app");
  put(app, "package.json", "{}");
  put(app, "node_modules/dep/index.js", "x".repeat(20000));
  age(app, 40);
  return join(app, "node_modules");
}

test("--help, --version, unknown command", () => {
  const b = box();
  const help = cli(b, ["--help"]);
  assert.equal(help.code, 0);
  for (const word of COMMANDS) assert.match(help.stdout, new RegExp(`\\b${word}\\b`));
  assert.equal(cli(b, []).stdout, help.stdout, "no arguments prints help");
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string; bin: Record<string, string> };
  assert.equal(cli(b, ["--version"]).stdout.trim(), pkg.version);
  assert.deepEqual(Object.keys(pkg.bin).sort(), ["hgc", "holy-garbage-collection", "holy-gc"]);
  const bad = cli(b, ["frobnicate"]);
  assert.equal(bad.code, 125);
  assert.match(bad.stderr, /unknown command/);
});

test("every command has its own --help", () => {
  const b = box();
  for (const c of COMMANDS) {
    const r = cli(b, [c, "--help"]);
    assert.equal(r.code, 0, c);
    assert.match(r.stdout, new RegExp(`Usage: holy-garbage-collection ${c}`));
  }
});

test("fixtures do not see the host's docker: a reachable daemon would add prune candidates to every default run", () => {
  assert.ok(!readdirSync(hermeticPath()).includes("docker"));
  const b = box();
  idleProject(b);
  assert.match(cli(b, ["scan"]).stdout.trim().split("\n").pop()!, /candidates=1 /);
});

test("units", () => {
  assert.equal(parseDuration("90"), 90);
  assert.equal(parseDuration("15m"), 900);
  assert.equal(parseDuration("24h"), 86400);
  assert.equal(parseDuration("14d"), 14 * 86400);
  assert.throws(() => parseDuration("soon"), UsageError);
  assert.equal(parseSize("5GB"), 5 * 1024 ** 3);
  assert.equal(parseSize("500 MB"), 500 * 1024 ** 2);
  assert.equal(parseSize("1.5g"), 1.5 * 1024 ** 3);
  assert.equal(parseSize("4096"), 4096);
  assert.throws(() => parseSize("big"), UsageError);
  assert.equal(fmtBytes(0), "0 B");
  assert.equal(fmtBytes(1536), "1.50 KB");
  assert.equal(fmtBytes(41.3 * 1024 ** 2), "41.3 MB");
  assert.equal(fmtBytes(1.84 * 1024 ** 3), "1.84 GB");
  assert.equal(fmtAge(45), "45s");
  assert.equal(fmtAge(3 * 3600), "3.0h");
  assert.equal(fmtAge(41 * 86400), "41d");
  assert.ok(globToRegExp("/a/*/c").test("/a/b/c") && !globToRegExp("/a/*/c").test("/a/b/x/c") && globToRegExp("/a/**").test("/a/b/x/c"));
});

test("scan never deletes and has no --apply; clean is a dry run until --apply", () => {
  const b = box();
  const nm = idleProject(b);
  const scan = cli(b, ["scan"]);
  assert.equal(scan.code, 0);
  assert.match(scan.stdout, /^WOULD .* build .*node_modules/m);
  assert.match(scan.stdout, /Nothing was deleted/);
  assert.match(scan.stdout.trim().split("\n").pop()!, /^DRY hgc would-free=\S+ candidates=1 kept=0 errors=0 free=\S+$/);
  assert.ok(exists(nm));
  const refused = cli(b, ["scan", "--apply"]);
  assert.equal(refused.code, 125);
  assert.ok(exists(nm), "scan --apply is a usage error, not a delete");
  assert.equal(cli(b, ["clean"]).code, 0);
  assert.ok(exists(nm), "clean without --apply deletes nothing");
  assert.ok(!exists(b.state), "dry runs leave no state behind");

  const done = cli(b, ["clean", "--apply"]);
  assert.equal(done.code, 0);
  assert.match(done.stdout, /^DELETED .* build .*node_modules/m);
  assert.match(done.stdout.trim().split("\n").pop()!, /^OK hgc freed=\S+ deleted=1 kept=0 errors=0 free=\S+$/);
  assert.ok(!exists(nm));
  assert.ok(exists(join(b.root, "app/package.json")));
  const again = cli(b, ["clean", "--apply", "--quiet"]);
  assert.equal(again.stdout.trim().split("\n").length, 1, "--quiet: one line");
  assert.match(again.stdout, /^OK hgc freed=0B deleted=0/);
});

test("--json: the whole report, machine-readable; --only and --keeps", () => {
  const b = box();
  const nm = idleProject(b);
  put(b.root, "active/package.json", "{}");
  put(b.root, "active/node_modules/x/i.js");
  const r = cli(b, ["scan", "--json"]);
  const rep = JSON.parse(r.stdout) as { version: number; mode: string; candidates: number; wouldFree: number; plugins: { name: string; actions: { path: string }[]; kept: { code: string }[]; skipped?: string }[]; summary: string };
  assert.equal(rep.version, 1);
  assert.equal(rep.mode, "dry-run");
  assert.equal(rep.candidates, 1);
  assert.equal(rep.plugins.length, 7);
  const build = rep.plugins.find((p) => p.name === "build")!;
  assert.equal(build.actions[0]!.path, nm);
  assert.equal(build.kept[0]!.code, "ACTIVE-PROJECT");
  assert.match(rep.summary, /^DRY hgc/);
  const only = JSON.parse(cli(b, ["scan", "--json", "--only", "logs,xcode"]).stdout) as { plugins: { name: string }[] };
  assert.deepEqual(only.plugins.map((p) => p.name), ["logs", "xcode"]);
  assert.equal(cli(b, ["scan", "--only", "nope"]).code, 125);
  const keeps = cli(b, ["scan", "--keeps"]);
  assert.match(keeps.stdout, /^KEEP +ACTIVE-PROJECT +build .*active\/node_modules/m);
  assert.match(cli(b, ["scan"]).stdout, /1 item\(s\) are kept by a rule; --keeps shows each/);
});

test("a refused configuration exits 2 and deletes nothing", () => {
  const b = box();
  const nm = idleProject(b);
  const cases: Record<string, unknown>[] = [{ minAge: "5m" }, { rootz: ["."] }, { plugins: { build: { idle: "1h" } } }, { roots: ["/"] }, { roots: ["./missing"] }, { maxDeletePerRun: "-1" }];
  for (const raw of cases) {
    writeFileSync(join(b.root, ".hgc.json"), JSON.stringify(raw));
    const r = cli(b, ["clean", "--apply"]);
    assert.equal(r.code, 2, JSON.stringify(raw));
    assert.match(r.stderr, /configuration refused, nothing deleted/);
    assert.ok(exists(nm));
  }
  writeFileSync(join(b.root, ".hgc.json"), "{ nope");
  assert.equal(cli(b, ["scan"]).code, 2);
  assert.equal(cli(b, ["scan", "--config", "missing.json"]).code, 125);
  assert.equal(cli(b, ["scan", "--root", "/etc"]).code, 2);
});

test("the configuration file: relative roots resolve against it; --root replaces them", () => {
  const b = box();
  const nm = idleProject(b);
  const other = dir(b.base, "other");
  put(other, "p/package.json", "{}");
  put(other, "p/node_modules/x/i.js");
  age(other, 40);
  put(b.base, "conf/.hgc.json", JSON.stringify({ roots: ["../root"], plugins: { build: { idle: "30d" } } }));
  const r = cli(b, ["scan", "--config", join(b.base, "conf/.hgc.json")], { cwd: b.base });
  assert.match(r.stdout, new RegExp(`WOULD .*${nm}`));
  const o = cli(b, ["scan", "--config", join(b.base, "conf/.hgc.json"), "--root", other], { cwd: b.base });
  assert.match(o.stdout, /other\/p\/node_modules/);
  assert.doesNotMatch(o.stdout, /root\/app/);
});

test("init: config, skill, AGENTS.md section, hooks, .gitignore; idempotent; an existing config is kept", () => {
  const b = box();
  put(b.root, "AGENTS.md", "# Agents\n\nExisting rules.\n");
  put(b.root, ".gitignore", "node_modules/\n");
  const first = cli(b, ["init", b.root]);
  assert.equal(first.code, 0);
  for (const f of [".hgc.json", ".claude/skills/holy-garbage-collection/SKILL.md", ".claude/hooks/holy-garbage-collection.mjs", ".claude/settings.json"]) assert.ok(exists(join(b.root, f)), f);
  const agents = readFileSync(join(b.root, "AGENTS.md"), "utf8");
  assert.match(agents, /^# Agents\n\nExisting rules\.\n\n<!-- holy-garbage-collection:start -->/);
  assert.match(agents, /Disk hygiene/);
  assert.equal(readFileSync(join(b.root, ".gitignore"), "utf8"), "node_modules/\n.hgc/\n");
  assert.match(first.stdout, /Nothing was deleted/);
  const second = cli(b, ["init", b.root]);
  assert.doesNotMatch(second.stdout, /^wrote/m);
  assert.equal(readFileSync(join(b.root, "AGENTS.md"), "utf8"), agents);
  writeFileSync(join(b.root, ".hgc.json"), '{"roots": ["."], "minAge": "48h"}');
  cli(b, ["init", b.root]);
  assert.match(readFileSync(join(b.root, ".hgc.json"), "utf8"), /48h/);
  // The starter configuration is valid and is what scan uses.
  writeFileSync(join(b.root, ".hgc.json"), readFileSync(new URL("../src/init.js", import.meta.url), "utf8").match(/STARTER_CONFIG = `([^`]+)`/)![1]!);
  assert.equal(cli(b, ["scan", "--only", "build"]).code, 0);
  assert.match(cli(b, ["init", "--print-prompt"]).stdout, /dry run/);
  assert.equal(upsertSection("", "x"), "<!-- holy-garbage-collection:start -->\nx\n<!-- holy-garbage-collection:end -->\n");
  assert.equal(upsertSection(upsertSection("a\n", "x"), "y"), "a\n\n<!-- holy-garbage-collection:start -->\ny\n<!-- holy-garbage-collection:end -->\n");
});

test("doctor: fails when hooks or schedule are missing, passes after init (schedule not required in CI)", () => {
  const b = box();
  const bare = cli(b, ["doctor", b.root, "--no-schedule"]);
  assert.equal(bare.code, 1);
  assert.match(bare.stdout, /FAIL {2}hooks: .*is missing\n {6}fix: holy-garbage-collection hooks install/);
  cli(b, ["init", b.root]);
  const ok = cli(b, ["doctor", b.root, "--no-schedule"]);
  assert.equal(ok.code, 0, ok.stdout);
  assert.match(ok.stdout, /ok {4}the guard blocks `rm -rf ~\/`/);
  assert.match(ok.stdout, /ok {4}in-use probe works/);
  assert.match(ok.stdout, /doctor: OK/);
  const strict = cli(b, ["doctor", b.root]);
  assert.equal(strict.code, 1);
  assert.match(strict.stdout, /FAIL {2}no schedule installed/);
  writeFileSync(join(b.root, ".hgc.json"), JSON.stringify({ hooks: { guard: false } }));
  assert.match(cli(b, ["doctor", b.root, "--no-schedule"]).stdout, /FAIL {2}the guard does not block/);
  writeFileSync(join(b.root, ".hgc.json"), JSON.stringify({ minAge: "1m" }));
  assert.match(cli(b, ["doctor", b.root, "--no-schedule"]).stdout, /FAIL {2}configuration: minAge/);
});

test("schedule: needs a written configuration; print shows the units; install --no-enable writes them; uninstall removes them", () => {
  const b = box();
  const none = cli(b, ["schedule", "print", "--kind", "systemd"]);
  assert.equal(none.code, 125);
  assert.match(none.stderr, /needs one/);
  put(b.root, ".hgc.json", JSON.stringify({ roots: ["."] }));
  const printed = cli(b, ["schedule", "print", "--kind", "systemd", "--at", "03:15"]);
  assert.equal(printed.code, 0);
  assert.match(printed.stdout, /OnCalendar=\*-\*-\* 03:15:00/);
  assert.match(printed.stdout, /Persistent=true/);
  assert.match(printed.stdout, /Nice=19\nIOSchedulingClass=idle/);
  assert.match(printed.stdout, new RegExp(`ExecStart=\\S+ \\S+cli\\.js clean --apply --config ${join(b.root, ".hgc.json")}`));
  assert.ok(!exists(join(b.home, ".config")), "print installs nothing");
  assert.match(cli(b, ["schedule", "print", "--kind", "launchd"]).stdout, /<key>StartCalendarInterval<\/key>\s*<dict><key>Hour<\/key><integer>4<\/integer><key>Minute<\/key><integer>30<\/integer>/);
  assert.match(cli(b, ["schedule", "print", "--kind", "cron"]).stdout, /^30 4 \* \* \* \S+ \S+cli\.js clean --apply --config \S+ >> \S+schedule\.log 2>&1 # holy-garbage-collection$/m);
  assert.equal(cli(b, ["schedule", "print", "--at", "25:00"]).code, 125);

  const inst = cli(b, ["schedule", "install", "--kind", "systemd", "--no-enable"]);
  assert.equal(inst.code, 0, inst.stderr);
  const timer = join(b.home, ".config/systemd/user/holy-garbage-collection.timer");
  assert.ok(exists(timer) && exists(timer.replace(".timer", ".service")));
  if (process.platform === "linux") {
    assert.match(cli(b, ["schedule", "status"]).stdout, /^installed: systemd user timer/);
    assert.equal(cli(b, ["doctor", b.root, "--no-hooks"]).code, 0);
  }
  cli(b, ["schedule", "uninstall", "--kind", "systemd"]);
  assert.ok(!exists(timer));
});

test("schedule files: arguments with spaces and specials are quoted for each scheduler", () => {
  const spec = { kind: "systemd" as const, command: ["/usr/bin/node", "/opt/my tools/cli.js", "clean", "--apply", "--config", "/home/u/50% $HOME/.hgc.json"], hour: 4, minute: 5, logFile: "/home/u/state dir/schedule.log" };
  const unit = scheduleFiles(spec, "/home/u", {})[0]!.content;
  assert.match(unit, /ExecStart=\/usr\/bin\/node "\/opt\/my tools\/cli\.js" clean --apply --config "\/home\/u\/50%% \$\$HOME\/\.hgc\.json"/);
  const plist = scheduleFiles({ ...spec, kind: "launchd", command: ["/n", "a<b>&c"] }, "/Users/u", {})[0]!;
  assert.equal(plist.path, "/Users/u/Library/LaunchAgents/io.github.eris-margeta.holy-garbage-collection.plist");
  assert.match(plist.content, /<string>a&lt;b&gt;&amp;c<\/string>/);
  assert.match(cronLine(spec), /^5 4 \* \* \* \/usr\/bin\/node '\/opt\/my tools\/cli\.js' clean --apply --config '\/home\/u\/50% \$HOME\/\.hgc\.json' >> '\/home\/u\/state dir\/schedule\.log' 2>&1 # holy-garbage-collection$/);
});

test("status: free space, schedule, runs from the ledger; exit 3 on alarm", () => {
  const b = box();
  idleProject(b);
  assert.match(cli(b, ["status"]).stdout, /runs {6}none recorded yet/);
  cli(b, ["clean", "--apply"]);
  const s = cli(b, ["status"]);
  assert.equal(s.code, 0);
  assert.match(s.stdout, /^free {6}\S+ \S+ of \S+ \S+ on .* \(alarm under 5%\)$/m);
  assert.match(s.stdout, /^run {7}\S+ {2}freed=\S+ \S+ deleted=1 kept=0 errors=0/m);
  assert.match(s.stdout, /^total {5}\S+ \S+ freed in 1 recorded run/m);
  const j = JSON.parse(cli(b, ["status", "--json"]).stdout) as { runs: unknown[]; totalFreed: number };
  assert.equal(j.runs.length, 1);
  assert.ok(j.totalFreed > 0);
  put(b.root, ".hgc.json", JSON.stringify({ alarm: { minFree: "99.99%" } }));
  const low = cli(b, ["status"]);
  assert.equal(low.code, 3);
  assert.match(low.stdout, /^ALARM/m);
  const scan = cli(b, ["scan"]);
  assert.equal(scan.code, 3);
  assert.match(scan.stdout, /^ALARM hgc free=\S+ < 99\.99% /m);
});

test("du: largest first, a total, read-only", () => {
  const b = box();
  put(b.root, "big/blob", Buffer.alloc(300 * 1024, 1));
  put(b.root, "small/blob", Buffer.alloc(10 * 1024, 1));
  put(b.root, "file.txt", "x");
  const r = cli(b, ["du", b.root]);
  assert.equal(r.code, 0);
  const lines = r.stdout.trim().split("\n");
  assert.match(lines[0]!, /KB {2}.*\/big$/);
  assert.match(lines[1]!, /\/small$/);
  assert.match(lines[lines.length - 1]!, /total of 3 entries in .*; .* free of .*; [\d.]+s$/);
  const j = JSON.parse(cli(b, ["du", b.root, "--json", "--top", "1"]).stdout) as { entries: { path: string }[]; total: number };
  assert.equal(j.entries.length, 1);
  assert.ok(j.total >= 310 * 1024);
  assert.equal(cli(b, ["du", join(b.root, "file.txt")]).code, 125);
});

test("explain: the rule that keeps a path, or the rules it passed", () => {
  const b = box();
  const r = repo(join(b.root, "clone"));
  put(r, "wip.txt", "unsaved");
  age(r, 30);
  const kept = cli(b, ["explain", r]);
  assert.equal(kept.code, 0);
  assert.match(kept.stdout, /ok {4}no process uses it/);
  assert.match(kept.stdout, /KEEP {2}GIT-DIRTY: 1 modified or untracked file/);
  const old = dir(b.root, "old-stuff");
  put(old, "a.txt");
  age(old, 30);
  const free = cli(b, ["explain", old]);
  assert.match(free.stdout, /ok {4}nothing newer than 24h/);
  assert.match(free.stdout, /=> {4}no rule keeps it/);
  assert.ok(exists(old), "explain deletes nothing");
  assert.match(cli(b, ["explain", join(b.root, "nope")]).stdout, /KEEP {2}CHANGED: no longer there/);
  put(old, "new.txt");
  assert.match(cli(b, ["explain", old, "--min-age", "1h"]).stdout, /KEEP {2}YOUNG/);
});
