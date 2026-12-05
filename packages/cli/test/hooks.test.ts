import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { guard, HOOK_VERSION, runHook, shellSplit } from "../src/hookRuntime.js";
import { hookProblems, installHooks, uninstallHooks } from "../src/hooks.js";
import { box, cli, exists, put } from "./helpers.js";

test("guard: the cleanup commands that destroy work are refused", () => {
  const blocked = [
    "rm -rf /",
    "rm -rf /*",
    "sudo rm -rf --no-preserve-root /",
    "rm -rf ~",
    "rm -rf ~/",
    "rm -rf ~/*",
    'rm -rf "$HOME"',
    "rm -fr $HOME/*",
    "rm -rf ${HOME}/",
    "cd /tmp && rm -rf ..",
    "rm -rf ../..",
    "rm -rf .git",
    "rm -rf project/.git",
    "rm -r ~/Documents",
    "rm -rf ~/.ssh",
    "rm -rf $HOME/Library",
    "rm -rf /usr",
    "rm -rf /home",
    "rm -rf /var/lib/docker",
    'rm -rf "$BUILD_DIR/"',
    'rm -rf "$BUILD_DIR"/*',
    "rm -rf ${OUT}/*",
    "rm --recursive --force /etc",
    "echo start; rm -rf / ; echo done",
    "true && FOO=1 rm -Rf ~",
    "git clean -fdx",
    "git clean -xdf",
    "git clean -f -d -X",
    "git -C repo clean -ffdx",
    "docker system prune -a --volumes -f",
    "docker system prune -af --volumes",
    "docker volume prune -f",
    "docker volume rm pgdata",
    "podman volume rm data",
    "find / -name '*.log' -delete",
    "find ~ -type d -name node_modules -exec rm -rf {} +",
    "find $HOME -name '*.tmp' -delete",
  ];
  for (const c of blocked) assert.ok(guard(c), `should block: ${c}`);
});

test("guard: ordinary deletes and look-alikes pass", () => {
  const allowed = [
    "rm -rf node_modules",
    "rm -rf ./dist build/",
    "rm -rf /tmp/job-123/work",
    'rm -rf "$HGC_SCRATCH"/*',
    'rm -rf "$TMPDIR/"*',
    'rm -rf "${BUILD_DIR:?}/"*',
    'rm -rf "$BUILD_DIR/cache"',
    'rm -rf "$BUILD_DIR"',
    "rm file.txt",
    "rm -f ~/notes.txt",
    "rm -rf ~/code/old-experiment",
    "rm -rf ~/.cache/my-tool",
    "git clean -fd",
    "git clean -ndx",
    "git clean -fdx --dry-run",
    "git status && git clean -n",
    "docker system prune -f",
    "docker builder prune -f",
    "docker volume ls",
    "docker image prune -a",
    "find . -name '*.pyc' -delete",
    "find /tmp/job -delete",
    "find / -name foo",
    'echo "rm -rf /"',
    "grep -r 'git clean -fdx' docs/",
    "ls ~ && du -sh ~/*",
    "npm run clean",
    "",
  ];
  for (const c of allowed) assert.equal(guard(c), null, `should pass: ${c}`);
});

test("shellSplit: quotes, separators, variables", () => {
  assert.deepEqual(shellSplit("a b; c 'd e' && f \"g h\" | i"), [["a", "b"], ["c", "d e"], ["f", "g h"], ["i"]]);
  assert.deepEqual(shellSplit('rm -rf "${X:?}/"*'), [["rm", "-rf", "${X:?}/*"]]);
  assert.deepEqual(shellSplit("x=$(rm -rf /)"), [["x=$"], ["rm", "-rf", "/"]]);
  assert.deepEqual(shellSplit("echo a\\ b"), [["echo", "a b"]]);
});

test("pre-tool-use: exit 2 with the reason and the safe alternative; other tools and a disabled guard pass", () => {
  const b = box();
  const env = { CLAUDE_PROJECT_DIR: b.root };
  const bad = runHook("pre-tool-use", { tool_name: "Bash", tool_input: { command: "git clean -fdx" } }, env);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /Blocked: git clean/);
  assert.match(bad.stderr, /holy-garbage-collection scan/);
  assert.equal(runHook("pre-tool-use", { tool_name: "Bash", tool_input: { command: "ls" } }, env).code, 0);
  assert.equal(runHook("pre-tool-use", { tool_name: "Write", tool_input: { command: "rm -rf /" } }, env).code, 0);
  put(b.root, ".hgc.json", JSON.stringify({ hooks: { guard: false } }));
  assert.equal(runHook("pre-tool-use", { tool_name: "Bash", tool_input: { command: "git clean -fdx" } }, env).code, 0);
});

test("session-start: a scratch directory for the session, HGC_SCRATCH exported, the rules and free space as context", () => {
  const b = box();
  const envFile = join(b.base, "env.sh");
  writeFileSync(envFile, "");
  mkdirSync(join(b.root, ".hgc/scratch/earlier-session"), { recursive: true });
  const r = runHook("session-start", { session_id: "abc-123", cwd: b.root }, { CLAUDE_PROJECT_DIR: b.root, CLAUDE_ENV_FILE: envFile });
  assert.equal(r.code, 0);
  const mine = join(b.root, ".hgc/scratch/abc-123");
  assert.ok(exists(join(mine, ".hgc-session.json")));
  assert.equal(readFileSync(envFile, "utf8"), `export HGC_SCRATCH='${mine}'\n`);
  const out = JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
  const text = out.hookSpecificOutput.additionalContext;
  assert.ok(text.includes(mine));
  assert.match(text, /1 scratch directory of earlier sessions waits/);
  assert.match(text, /Free space here: [\d.]+ GB/);
  assert.match(text, /clean --apply/);
  assert.ok(text.length < 1600, "short enough to be read every session");
  // A hostile session id cannot leave the scratch directory.
  runHook("session-start", { session_id: "../../../escape", cwd: b.root }, { CLAUDE_PROJECT_DIR: b.root });
  assert.ok(!exists(join(b.base, "escape")) && !exists(join(b.root, "escape")));
  assert.ok(readdirSync(join(b.root, ".hgc/scratch")).includes("......escape"));
  // scratch off: rules only, nothing created.
  const b2 = box();
  put(b2.root, ".hgc.json", JSON.stringify({ hooks: { scratch: false } }));
  const off = runHook("session-start", { session_id: "s", cwd: b2.root }, { CLAUDE_PROJECT_DIR: b2.root });
  assert.ok(!exists(join(b2.root, ".hgc/scratch")));
  assert.match(off.stdout, /Before you finish/);
});

test("session-end: an empty scratch directory is removed, a used one is marked ended and left for the engine; resume clears the mark", () => {
  const b = box();
  const env = { CLAUDE_PROJECT_DIR: b.root };
  runHook("session-start", { session_id: "empty" }, env);
  runHook("session-start", { session_id: "used" }, env);
  const used = join(b.root, ".hgc/scratch/used");
  put(used, "clone/file.txt");
  runHook("session-end", { session_id: "empty" }, env);
  runHook("session-end", { session_id: "used" }, env);
  runHook("session-end", { session_id: "never-started" }, env);
  assert.ok(!exists(join(b.root, ".hgc/scratch/empty")));
  assert.ok(exists(join(used, "clone/file.txt")), "a hook never deletes content");
  assert.equal(typeof (JSON.parse(readFileSync(join(used, ".hgc-session.json"), "utf8")) as { ended?: string }).ended, "string");
  runHook("session-start", { session_id: "used" }, env);
  assert.equal((JSON.parse(readFileSync(join(used, ".hgc-session.json"), "utf8")) as { ended?: string }).ended, undefined);
});

test("a hook never breaks a session: unknown events, bad input and unwritable places end in exit 0", () => {
  assert.equal(runHook("no-such-event", {}).code, 0);
  const b = box();
  const notADir = put(b.base, "a-file", "");
  const broken = runHook("session-start", { session_id: "x" }, { CLAUDE_PROJECT_DIR: notADir });
  assert.equal(broken.code, 0);
  assert.match(broken.stderr, /hook error \(ignored\)/);
  const r = cli(b, ["hook", "pre-tool-use"], { input: "this is not json" });
  assert.equal(r.code, 0);
  assert.equal(cli(b, ["hook", "pre-tool-use"], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf ~" } }) }).code, 2);
  assert.equal(cli(b, ["hook", "frobnicate"]).code, 125);
});

test("hooks install: one script, three entries, other hooks kept, idempotent; uninstall removes only ours", () => {
  const b = box();
  const other = { matcher: "*", hooks: [{ type: "command", command: "echo other" }] };
  put(b.root, ".claude/settings.json", JSON.stringify({ model: "x", hooks: { PreToolUse: [other], Stop: [other] } }));
  const first = installHooks(b.root);
  assert.equal(first.written.length, 2);
  const s = JSON.parse(readFileSync(join(b.root, ".claude/settings.json"), "utf8")) as { model: string; hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
  assert.equal(s.model, "x");
  assert.deepEqual(Object.keys(s.hooks).sort(), ["PreToolUse", "SessionEnd", "SessionStart", "Stop"]);
  assert.equal(s.hooks["PreToolUse"]!.length, 2);
  assert.equal(s.hooks["PreToolUse"]![1]!.matcher, "Bash");
  assert.match(s.hooks["SessionStart"]![0]!.hooks[0]!.command, /^node "\$CLAUDE_PROJECT_DIR\/\.claude\/hooks\/holy-garbage-collection\.mjs" session-start$/);
  assert.deepEqual(installHooks(b.root).written, [], "the second install changes nothing");
  assert.deepEqual(hookProblems(b.root), []);

  // The installed script runs on its own, with no package around it.
  const script = join(b.root, ".claude/hooks/holy-garbage-collection.mjs");
  const run = (event: string, input: object) => spawnSync(process.execPath, [script, event], { input: JSON.stringify(input), encoding: "utf8", cwd: b.base, env: { PATH: process.env["PATH"], CLAUDE_PROJECT_DIR: b.root } });
  assert.equal(run("pre-tool-use", { tool_name: "Bash", tool_input: { command: "docker volume rm db" } }).status, 2);
  assert.equal(run("pre-tool-use", { tool_name: "Bash", tool_input: { command: "ls" } }).status, 0);
  assert.match(run("session-start", { session_id: "s1" }).stdout, /additionalContext/);
  assert.ok(exists(join(b.root, ".hgc/scratch/s1")));

  writeFileSync(script, "// edited by hand\n");
  assert.match(hookProblems(b.root).join("\n"), /not the hook script of this version/);
  uninstallHooks(b.root);
  const after = JSON.parse(readFileSync(join(b.root, ".claude/settings.json"), "utf8")) as { hooks: Record<string, unknown[]> };
  assert.deepEqual(after.hooks, { PreToolUse: [other], Stop: [other] });
  assert.ok(!exists(script));
  assert.equal(hookProblems(b.root).length, 4);
});

test("hooks install refuses to overwrite a settings file it cannot parse", () => {
  const b = box();
  put(b.root, ".claude/settings.json", "{ not json");
  const r = cli(b, ["hooks", "install", b.root]);
  assert.equal(r.code, 125);
  assert.equal(readFileSync(join(b.root, ".claude/settings.json"), "utf8"), "{ not json");
});

test("the hook runtime carries the package version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(HOOK_VERSION, pkg.version);
});
