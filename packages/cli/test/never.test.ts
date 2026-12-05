// The NEVER rules: one fake tree per rule, and for each the proof that the
// tree is still there after an applying run.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigError } from "../src/util.js";
import { appendBounded, lock, LockError } from "../src/engine.js";
import { mentions, snapshotInUse, usedBy } from "../src/inuse.js";
import { removeInner, removeVerified } from "../src/remove.js";
import { badRoot, isBackupName, neverPath, protectedName } from "../src/safety.js";
import { measure } from "../src/walk.js";
import { age, box, cli, config, dir, engine, exists, git, isRoot, NOT_IN_USE, proposing, put, repo, verdict } from "./helpers.js";

test("dry run is the default: a candidate that qualifies is reported and not touched; --apply removes and verifies it", async () => {
  const b = box();
  const old = dir(b.root, "old");
  put(old, "a/b.txt", "x".repeat(5000));
  age(old, 3);
  const lines: string[] = [];
  const dry = await engine(b, { plugins: [proposing([{ path: old }], b)], lines });
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.candidates, 1);
  assert.ok(dry.wouldFree >= 4096);
  assert.ok(exists(old), "a dry run deletes nothing");
  assert.match(lines.join("\n"), /^WOULD .* test .*\/old/m);
  assert.match(dry.summary, /^DRY hgc would-free=\S+ candidates=1 kept=0 errors=0/);
  assert.ok(!exists(b.state), "a dry run writes no state");

  const done = await engine(b, { plugins: [proposing([{ path: old }], b)], apply: true, lines });
  assert.equal(done.deleted, 1);
  assert.equal(done.errors, 0);
  assert.equal(done.exitCode, 0);
  assert.ok(done.freed >= 4096, "bytes freed are counted");
  assert.ok(!exists(old), "the path is gone");
  assert.match(done.summary, /^OK hgc freed=\S+ deleted=1 kept=0 errors=0/);
  const log = readFileSync(join(b.state, "actions.log"), "utf8").trim().split("\n");
  assert.equal(log.length, 1, "one log line per action");
  assert.match(log[0]!, /^\S+ DELETED \d+ test .*\/old test$/);
  assert.match(readFileSync(join(b.state, "runs.tsv"), "utf8"), /\tapply\t\d+\t1\t0\t0\t/);
});

test("OUTSIDE-ROOT: nothing outside the root a plugin was given, however it is reached", async () => {
  const b = box();
  const outside = dir(b.base, "elsewhere/data");
  age(outside, 9);
  assert.equal(await verdict(b, { path: outside }, { apply: true }), "OUTSIDE-ROOT");
  // The root itself is not "inside the root".
  age(b.root, 9);
  assert.equal(await verdict(b, { path: b.root }, { apply: true }), "OUTSIDE-ROOT");
  // A path that climbs out with "..".
  assert.equal(await verdict(b, { path: join(b.root, "..", "elsewhere", "data") }, { apply: true }), "OUTSIDE-ROOT");
  // A directory inside the root that is reached through a symbolic link to the outside.
  symlinkSync(join(b.base, "elsewhere"), join(b.root, "link"));
  assert.equal(await verdict(b, { path: join(b.root, "link", "data") }, { apply: true }), "OUTSIDE-ROOT");
  assert.ok(exists(outside));
});

test("SYMLINK: a link is never selected, and a link inside a deleted tree is removed without touching its target", async () => {
  const b = box();
  const target = dir(b.base, "precious");
  put(target, "keep.txt");
  age(target, 9);
  symlinkSync(target, join(b.root, "link"));
  assert.equal(await verdict(b, { path: join(b.root, "link") }, { apply: true }), "SYMLINK");
  const tree = dir(b.root, "tree");
  symlinkSync(target, join(tree, "to-precious"));
  symlinkSync(tree, join(tree, "loop"));
  age(tree, 9);
  assert.equal(await verdict(b, { path: tree }, { apply: true }), "");
  assert.ok(!exists(tree));
  assert.ok(exists(join(target, "keep.txt")), "the link's target is untouched");
});

test("NEVER-PATH: system locations, the home directory, personal files, credentials, toolchains, backups", () => {
  const home = "/home/u";
  for (const p of ["/etc/x", "/usr/local/lib/x", "/var/lib/docker/volumes/v", "/var/lib/postgresql/16/main", "/boot/x", "/System/Library/x", "/Library/x"]) {
    assert.match(neverPath(p, home) ?? "", /system location/, p);
  }
  assert.match(neverPath("/data", home) ?? "", /top-level/);
  assert.match(neverPath(home, home) ?? "", /home directory/);
  assert.match(neverPath("/home", home) ?? "", /top-level|home/);
  for (const p of ["Desktop/x", "Documents/x", "Downloads/x", "Pictures/x", "Library/Application Support/x", "Library/Keychains/x"]) {
    assert.match(neverPath(join(home, p), home) ?? "", /personal files/, p);
  }
  for (const p of [".ssh/id_ed25519", ".gnupg/x", ".aws/credentials", ".config/gh/hosts.yml", ".kube/config", ".docker/config.json", ".local/share/keyrings/x"]) {
    assert.match(neverPath(join(home, p), home) ?? "", /credentials/, p);
  }
  for (const p of [".rustup/toolchains/stable", ".nvm/versions/node", ".cargo/bin/cargo", ".bun/bin/bun", ".local/bin/tool"]) {
    assert.match(neverPath(join(home, p), home) ?? "", /toolchain/, p);
  }
  // The only places under ~/Library a candidate may be.
  assert.equal(neverPath(join(home, "Library/Developer/Xcode/DerivedData/App-abc"), home), null);
  assert.equal(neverPath(join(home, "Library/Caches/Homebrew/x"), home), null);
  assert.match(neverPath(join(home, "Library/Developer/Xcode/Archives/x"), home) ?? "", /personal files/);
  // Backups and archives by name, anywhere from the root down.
  for (const name of ["backup", "Backups", "db-backup-2026", "archive", "old.bak", "site_backup.tar", "x.orig"]) assert.ok(isBackupName(name), name);
  for (const name of ["backend", "barkeeper", "search", "node_modules", "__snapshots__"]) assert.ok(!isBackupName(name), name);
  assert.match(neverPath("/work/tmp/nightly-backup/x", home, "/work/tmp") ?? "", /backup/);
  assert.equal(neverPath("/work/backup/tmp/x", home, "/work/backup/tmp"), null, "a name above the chosen root is the user's choice");
  assert.equal(neverPath("/work/code/app/node_modules", home, "/work/code"), null);
  // Roots.
  assert.match(badRoot("/", home) ?? "", /filesystem root/);
  assert.match(badRoot("/etc", home) ?? "", /system/);
  assert.match(badRoot("/home", home) ?? "", /contains the home/);
  assert.match(badRoot(join(home, "Documents"), home) ?? "", /personal/);
  assert.match(badRoot(join(home, ".ssh"), home) ?? "", /credentials/);
  assert.equal(badRoot(join(home, "code"), home), null);
  assert.equal(badRoot(home, home), null, "the home directory may be searched; nothing directly in it is a candidate");
});

test("NEVER-PATH in the engine: a backup by name survives, and so does everything under the fake home's personal directories", async () => {
  const b = box();
  const bak = dir(b.root, "db-backup-2026-01");
  put(bak, "dump.tar");
  age(bak, 400);
  assert.equal(await verdict(b, { path: bak }, { apply: true }), "NEVER-PATH");
  const docs = dir(b.home, "Documents/old-project");
  age(docs, 400);
  assert.equal(await verdict(b, { path: docs, root: b.home }, { apply: true }), "NEVER-PATH");
  const ssh = dir(b.home, ".ssh/old");
  age(ssh, 400);
  assert.equal(await verdict(b, { path: ssh, root: b.home }, { apply: true }), "NEVER-PATH");
  assert.ok(exists(bak) && exists(docs) && exists(ssh));
});

test("a root that is /, a system directory, personal files, or missing is a refused configuration", () => {
  const b = box();
  for (const root of ["/", "/etc", "/usr/share", join(b.home, "Documents"), join(b.base, "does-not-exist")]) {
    if (root.endsWith("Documents")) mkdirSync(root);
    assert.throws(() => config(b, { roots: [root] }), ConfigError, root);
  }
});

test("PIN: a config glob or a .hgc-keep file keeps a path", async () => {
  const b = box();
  const a = dir(b.root, "scratch/a");
  const c = dir(b.root, "scratch/c");
  const k = dir(b.root, "kept-by-marker/inner");
  put(b.root, "kept-by-marker/.hgc-keep", "");
  for (const p of [a, c, join(b.root, "kept-by-marker")]) age(p, 9);
  assert.equal(await verdict(b, { path: a }, { apply: true, raw: { pins: [join(b.root, "scratch", "a*")] } }), "PIN");
  assert.equal(await verdict(b, { path: a }, { apply: true, raw: { pins: [join(b.root, "scratch")] } }), "PIN", "a pinned directory pins what is in it");
  assert.equal(await verdict(b, { path: k }, { apply: true }), "PIN", ".hgc-keep in a directory above");
  assert.equal(await verdict(b, { path: join(b.root, "kept-by-marker") }, { apply: true }), "PIN", ".hgc-keep in the directory itself");
  assert.ok(exists(a) && exists(k));
  assert.equal(await verdict(b, { path: c }, { apply: true, raw: { pins: [join(b.root, "scratch", "a*")] } }), "");
});

test("IN-USE: a process whose working directory is inside, or that holds a file open inside, keeps the tree", async () => {
  const b = box();
  const cwdTree = dir(b.root, "has-cwd");
  const fdTree = dir(b.root, "has-open-file");
  const idle = dir(b.root, "idle");
  put(fdTree, "deep/out.log", "log");
  dir(cwdTree, "deep");
  for (const p of [cwdTree, fdTree, idle]) age(p, 9);
  const wait = "process.stdout.write('ready\\n'); setTimeout(() => {}, 60000)";
  const a = spawn(process.execPath, ["-e", wait], { cwd: join(cwdTree, "deep"), stdio: ["ignore", "pipe", "ignore"] });
  const f = spawn(process.execPath, ["-e", `require('fs').openSync(${JSON.stringify(join(fdTree, "deep/out.log"))}, 'r'); ${wait}`], { cwd: b.base, stdio: ["ignore", "pipe", "ignore"] });
  try {
    await Promise.all([a, f].map((p) => new Promise((ok) => p.stdout!.once("data", ok))));
    const real = { inUse: () => snapshotInUse(), apply: true };
    assert.equal(await verdict(b, { path: cwdTree }, real), "IN-USE");
    assert.equal(await verdict(b, { path: fdTree }, real), "IN-USE");
    assert.ok(exists(join(fdTree, "deep/out.log")) && exists(cwdTree));
    assert.equal(await verdict(b, { path: idle }, real), "", "an unused tree next to them is collected");
  } finally {
    a.kill();
    f.kill();
  }
});

test("IN-USE: a path named on a running command line is in use; a longer name that only starts the same is not", () => {
  const s = { cwds: [], files: ["/w/tmp/job-1/bin/tool"], cmdlines: ["cargo build --target-dir /w/tmp/job-7/target"], complete: true, source: "t" };
  assert.match(usedBy(s, "/w/tmp/job-7") ?? "", /command line/);
  assert.match(usedBy(s, "/w/tmp/job-7/target") ?? "", /command line/);
  assert.equal(usedBy(s, "/w/tmp/job-70"), null);
  assert.equal(usedBy(s, "/w/tmp/job"), null);
  assert.match(usedBy(s, "/w/tmp/job-1") ?? "", /open in a running process/, "a running binary inside counts");
  assert.ok(mentions("--out=/a/b", "/a/b") && mentions("x '/a/b' y", "/a/b") && !mentions("/a/bc", "/a/b"));
});

test("IN-USE-UNKNOWN: when the probe cannot run, nothing is proven unused and nothing is deleted", async () => {
  const b = box();
  const old = dir(b.root, "old");
  age(old, 9);
  const blind = () => ({ cwds: [], files: [], cmdlines: [], complete: false, source: "lsof failed or missing" });
  assert.equal(await verdict(b, { path: old }, { apply: true, inUse: blind }), "IN-USE-UNKNOWN");
  assert.ok(exists(old));
});

test("IN-USE at apply time: what became busy between the plan and the delete stays", async () => {
  const b = box();
  const old = dir(b.root, "old");
  age(old, 9);
  let calls = 0;
  const later = () => (++calls === 1 ? NOT_IN_USE() : { ...NOT_IN_USE(), cwds: [old] });
  const r = await engine(b, { plugins: [proposing([{ path: old }], b)], apply: true, inUse: later });
  assert.equal(r.plugins[0]!.kept[0]?.code, "IN-USE");
  assert.equal(r.deleted, 0);
  assert.ok(exists(old));
});

test("CHANGED: a tree modified between the plan and the delete stays", async () => {
  const b = box();
  const old = dir(b.root, "old");
  age(old, 9);
  let calls = 0;
  const touching = () => {
    if (++calls === 2) writeFileSync(join(old, "new-work.txt"), "just written");
    return NOT_IN_USE();
  };
  const r = await engine(b, { plugins: [proposing([{ path: old }], b)], apply: true, inUse: touching });
  assert.equal(r.plugins[0]!.kept[0]?.code, "CHANGED");
  assert.ok(exists(join(old, "new-work.txt")));
});

test("MOUNT: a directory on another filesystem is not entered, not counted, and keeps the tree; the remover refuses it too", async () => {
  const b = box();
  const tree = dir(b.root, "tree");
  put(tree, "sub/file.txt", "data");
  age(tree, 9);
  const here = (await measure(tree)).dev;
  // Device ids cannot be faked on disk without root: tell the walk the tree belongs on another device.
  const m = await measure(tree, { dev: here + 1 });
  assert.equal(m.crossedMount, join(tree, "sub"));
  assert.equal(m.files, 0, "nothing under the foreign directory was counted");
  assert.equal(await verdict(b, { path: tree, measured: m }, { apply: true }), "MOUNT");
  assert.throws(() => removeInner(tree, here + 1), /another filesystem/);
  assert.ok(exists(join(tree, "sub/file.txt")));
});

test("YOUNG: one recent file deep inside an old tree keeps all of it", async () => {
  const b = box();
  const tree = dir(b.root, "tree");
  put(tree, "a/b/c/old.txt");
  age(tree, 30);
  assert.equal(await verdict(b, { path: tree }), "", "all old: qualifies");
  put(tree, "a/b/c/fresh.txt");
  assert.equal(await verdict(b, { path: tree }, { apply: true }), "YOUNG");
  assert.ok(exists(join(tree, "a/b/c/old.txt")));
  // 23 hours old against a 24-hour rule.
  const almost = dir(b.root, "almost");
  age(almost, 23 / 24);
  assert.equal(await verdict(b, { path: almost }, { apply: true }), "YOUNG");
});

test("the age floor: a min age under one hour, a zero cap, an unknown key or plugin are refused configurations", () => {
  const b = box();
  for (const raw of [
    { minAge: "10m" },
    { minAge: "0" },
    { plugins: { "agent-scratch": { minAge: "59m" } } },
    { plugins: { build: { idle: "2h" } } },
    { plugins: { caches: { cap: "0" } } },
    { plugins: { caches: { cap: "10KB" } } },
    { maxDeletePerRun: "0GB" },
    { minage: "24h" },
    { plugins: { cache: {} } },
    { plugins: { build: { idel: "14d" } } },
    { plugins: { logs: { keepNewest: 0 } } },
    { alarm: { minFree: "150%" } },
    { roots: [] },
  ]) {
    assert.throws(() => config(b, raw), ConfigError, JSON.stringify(raw));
  }
  assert.equal(config(b, { minAge: "1h" }).minAgeSec, 3600);
});

test("PROTECTED (strict): a secret, a database, a state file or a backup anywhere inside keeps the whole unit", async () => {
  for (const name of [".env", ".env.production", "id_rsa", "id_ed25519.pub", "server.pem", "tls.key", "AuthKey_ABC.p8", "release.keystore", "credentials.json", ".npmrc", "secrets.yaml",
    "app.db", "data.sqlite", "cache.sqlite3", "dump.sql", "pg.dump", "terraform.tfstate", "PG_VERSION", "ibdata1", "notes.bak", "site-backup.tgz"]) {
    const b = box();
    const unit = dir(b.root, "unit");
    put(unit, join("deep", "er", name));
    put(unit, "other.txt");
    age(unit, 30);
    assert.equal(await verdict(b, { path: unit }, { apply: true }), "PROTECTED", name);
    assert.ok(exists(join(unit, "other.txt")), name);
  }
  const b = box();
  const fine = dir(b.root, "fine");
  put(fine, ".env.example");
  put(fine, "keyboard.txt");
  put(fine, "environment.md");
  age(fine, 30);
  assert.equal(await verdict(b, { path: fine }), "", "templates and look-alikes are not secrets");
  const self = put(b.root, "export.sql");
  age(self, 30);
  assert.equal(await verdict(b, { path: self, kind: "file" }, { apply: true }), "PROTECTED", "the candidate's own name counts");
  const names = protectedName("strict");
  assert.equal(names(".ssh", true), "credentials directory");
});

test("PROTECTED (recreatable): test keys and index databases inside proven build output do not count; a database server's data directory does", async () => {
  const b = box();
  const nm = dir(b.root, "node_modules");
  put(nm, "pkg/test/fixtures/key.pem");
  put(nm, "pkg/index.db");
  age(nm, 30);
  assert.equal(await verdict(b, { path: nm, profile: "recreatable" }), "");
  assert.equal(await verdict(b, { path: nm, profile: "strict" }), "PROTECTED");
  put(nm, "pgdata/PG_VERSION", "16");
  age(nm, 30);
  assert.equal(await verdict(b, { path: nm, profile: "recreatable" }, { apply: true }), "PROTECTED");
  assert.ok(exists(join(nm, "pgdata/PG_VERSION")));
});

test("GIT: a clone with uncommitted, untracked, unpushed or stashed work is never deleted; a clean pushed one is", async () => {
  const cases: [string, (r: string) => void, string][] = [
    ["modified file", (r) => put(r, "README.md", "changed"), "GIT-DIRTY"],
    ["untracked file", (r) => put(r, "notes.txt", "new"), "GIT-DIRTY"],
    ["staged file", (r) => { put(r, "new.txt"); git(r, "add", "new.txt"); }, "GIT-DIRTY"],
    ["unpushed commit", (r) => { put(r, "more.txt"); git(r, "add", "-A"); git(r, "commit", "-q", "-m", "local only"); }, "GIT-UNPUSHED"],
    ["unpushed commit on another branch", (r) => { git(r, "checkout", "-q", "-b", "side"); put(r, "s.txt"); git(r, "add", "-A"); git(r, "commit", "-q", "-m", "side"); git(r, "checkout", "-q", "main"); }, "GIT-UNPUSHED"],
    ["stash", (r) => { put(r, "README.md", "wip"); git(r, "stash", "-q"); }, "GIT-STASH"],
    ["merge in progress", (r) => put(r, ".git/MERGE_HEAD", "0".repeat(40) + "\n"), "GIT-OPERATION"],
    ["clean and pushed", () => undefined, ""],
  ];
  for (const [name, change, want] of cases) {
    const b = box();
    const unit = dir(b.root, "unit");
    const r = repo(join(unit, "clone"), { remote: join(b.base, "remote.git") });
    change(r);
    age(unit, 30);
    assert.equal(await verdict(b, { path: unit }, { apply: true }), want, name);
    assert.equal(exists(r), want !== "", name);
  }
  // No remote at all: every commit exists only here.
  const b = box();
  const unit = dir(b.root, "unit");
  repo(join(unit, "local-only"));
  age(unit, 30);
  assert.equal(await verdict(b, { path: unit }, { apply: true }), "GIT-UNPUSHED");
  // The candidate itself is the clone.
  const c = repo(join(b.root, "clone"));
  age(c, 30);
  assert.equal(await verdict(b, { path: c }, { apply: true }), "GIT-UNPUSHED");
  assert.ok(exists(c));
});

test("GIT: a repository that other worktrees hang off is kept; protected names that git tracks in a clean pushed clone do not count", async () => {
  const b = box();
  const unit = dir(b.root, "unit");
  const r = repo(join(unit, "clone"), { remote: join(b.base, "remote.git"), files: { "db/schema.sql": "create table t();", "test/fixtures/key.pem": "test key", ".gitignore": ".env\n" } });
  age(unit, 30);
  assert.equal(await verdict(b, { path: unit }), "", "tracked .sql and .pem exist on the remote");
  put(r, ".env", "TOKEN=1");
  age(unit, 30);
  assert.equal(await verdict(b, { path: unit }, { apply: true }), "PROTECTED", "an ignored .env exists only here");
  const b2 = box();
  const unit2 = dir(b2.root, "unit");
  const r2 = repo(join(unit2, "clone"), { remote: join(b2.base, "remote.git") });
  git(r2, "worktree", "add", "-q", "-b", "wt", join(b2.base, "wt"));
  age(unit2, 30);
  assert.equal(await verdict(b2, { path: unit2 }, { apply: true }), "GIT-WORKTREES");
});

test("GIT-BARE and other version control: a bare repository, a Mercurial or Subversion checkout inside a unit keeps it", async () => {
  const b = box();
  const unit = dir(b.root, "unit");
  const r = repo(join(unit, "src"), { remote: join(unit, "mirror.git") });
  age(unit, 30);
  assert.equal(await verdict(b, { path: unit }, { apply: true }), "GIT-BARE", "the bare repository may be the only copy");
  assert.ok(exists(r) && exists(join(unit, "mirror.git", "HEAD")));
  for (const vcs of [".hg", ".svn", ".jj"]) {
    const b2 = box();
    const u = dir(b2.root, "unit");
    put(u, `checkout/${vcs}/store`, "x");
    put(u, "checkout/work.txt");
    age(u, 30);
    assert.equal(await verdict(b2, { path: u }, { apply: true }), "PROTECTED", vcs);
    assert.equal(await verdict(b2, { path: u, profile: "recreatable" }, { apply: true }), "PROTECTED", vcs);
    assert.ok(exists(join(u, "checkout/work.txt")));
  }
});

test("NEVER-PATH: container and VM storage, wherever its data root was moved to", async () => {
  const home = "/home/u";
  for (const p of ["/data/docker/overlay2/abc/diff/app/node_modules", "/data/docker/volumes/pg/_data", "/mnt/big/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/1", "/home/u/.local/share/containers/storage/overlay/x", "/vm/libvirt/images/vm.qcow2"]) {
    assert.match(neverPath(p, home, "/data") ?? "", /container or virtual-machine storage/, p);
  }
  assert.equal(neverPath("/data/projects/docker/compose/app", home, "/data"), null);
  // The build plugin does not even look inside: a layer's node_modules is part of an image.
  const b = box();
  const layer = dir(b.root, "docker/overlay2/abc/diff/app");
  put(layer, "package.json", "{}");
  put(layer, "node_modules/x/index.js");
  age(b.root, 90);
  const r = await engine(b, { only: ["build"], apply: true });
  assert.equal(r.deleted, 0);
  assert.ok(exists(join(layer, "node_modules/x/index.js")));
});

test("GIT: inside a working tree only ignored output with no tracked file may go", async () => {
  const b = box();
  const r = repo(join(b.root, "proj"), { files: { ".gitignore": "ignored-out/\n", "tracked-out/bundle.js": "committed build" } });
  put(r, "ignored-out/a.js");
  put(r, "untracked-out/a.js");
  age(r, 30);
  assert.equal(await verdict(b, { path: join(r, "tracked-out"), profile: "recreatable" }, { apply: true }), "GIT-TRACKED");
  assert.equal(await verdict(b, { path: join(r, "untracked-out"), profile: "recreatable" }, { apply: true }), "GIT-VISIBLE");
  assert.ok(exists(join(r, "tracked-out/bundle.js")) && exists(join(r, "untracked-out/a.js")));
  assert.equal(await verdict(b, { path: join(r, "ignored-out"), profile: "recreatable" }, { apply: true }), "");
  assert.ok(!exists(join(r, "ignored-out")));
});

test("the tool never talks to a remote: no push, fetch, pull or forced removal in any git call it can make", () => {
  const src = new URL("../src/", import.meta.url);
  const files = [...readdirSync(src), ...readdirSync(new URL("plugins/", src)).map((f) => `plugins/${f}`)].filter((f) => f.endsWith(".js"));
  assert.ok(files.length > 15);
  for (const f of files) {
    if (f === "hookRuntime.js") continue; // it only reads command lines, it runs none
    const text = readFileSync(new URL(f, src), "utf8");
    for (const word of ['"push"', '"fetch"', '"pull"', '"--mirror"', '"remote"']) assert.ok(!text.includes(word), `${f} contains ${word}`);
  }
  // The files that run git: nothing forced, nothing that rewrites or discards.
  for (const f of ["git.js", "engine.js", "plugins/worktrees.js", "plugins/build.js"]) {
    const text = readFileSync(new URL(f, src), "utf8");
    for (const word of ['"--force"', '"-f"', '"reset"', '"clean"', '"gc"', '"checkout"', '"branch"', '"stash"']) assert.ok(!text.includes(word), `${f} contains ${word}`);
  }
});

test("UNKNOWN: a tree that cannot be read completely, or is too large to check, is kept", { skip: isRoot() }, async () => {
  const b = box();
  const tree = dir(b.root, "tree");
  const locked = dir(tree, "locked");
  put(locked, "x");
  age(tree, 30);
  chmodSync(locked, 0o000);
  try {
    assert.equal(await verdict(b, { path: tree }, { apply: true }), "UNKNOWN");
  } finally {
    chmodSync(locked, 0o700);
  }
  const big = dir(b.root, "big");
  for (let i = 0; i < 30; i++) put(big, `f${i}`);
  age(big, 30);
  const m = await measure(big, { maxEntries: 10 });
  assert.ok(m.truncated);
  assert.equal(await verdict(b, { path: big, measured: m }, { apply: true }), "UNKNOWN");
  assert.equal(readdirSync(big).length, 30);
});

test("BUDGET: a plugin whose plan is over maxDeletePerRun is refused whole, exit code 4", async () => {
  const b = box();
  const a = dir(b.root, "a");
  const c = dir(b.root, "c");
  put(a, "blob", Buffer.alloc(800 * 1024, 1));
  put(c, "blob", Buffer.alloc(800 * 1024, 1));
  age(a, 30);
  age(c, 30);
  const lines: string[] = [];
  const r = await engine(b, { plugins: [proposing([{ path: a }, { path: c }], b)], apply: true, raw: { maxDeletePerRun: "1MB" }, lines });
  assert.equal(r.exitCode, 4);
  assert.equal(r.deleted, 0);
  assert.deepEqual(r.plugins[0]!.kept.map((k) => k.code), ["BUDGET", "BUDGET"]);
  assert.ok(exists(a) && exists(c));
  assert.match(lines.join("\n"), /^REFUSED/m);
  assert.match(r.summary, /^NOT OK .* budget=refused/);
  const ok = await engine(b, { plugins: [proposing([{ path: a }], b)], apply: true, raw: { maxDeletePerRun: "1MB" } });
  assert.equal(ok.exitCode, 0);
  assert.ok(!exists(a));
});

test("a delete that fails is an ERROR line and a non-zero exit, never a silent success", { skip: isRoot() }, async () => {
  const b = box();
  const parent = dir(b.root, "parent");
  const victim = dir(parent, "victim");
  put(victim, "f");
  age(parent, 30);
  chmodSync(parent, 0o500); // entries of `parent` cannot be removed
  const lines: string[] = [];
  try {
    const r = await engine(b, { plugins: [proposing([{ path: victim }], b)], apply: true, lines });
    assert.equal(r.errors, 1);
    assert.equal(r.exitCode, 1);
    assert.equal(r.deleted, 0);
    assert.match(r.summary, /^NOT OK hgc freed=0B deleted=0 kept=0 errors=1/);
    assert.match(lines.join("\n"), /^ERROR .*victim/m);
    assert.match(readFileSync(join(b.state, "actions.log"), "utf8"), / ERROR test .*victim/);
  } finally {
    chmodSync(parent, 0o700);
  }
});

test("the remover deletes only the thing that was planned", () => {
  const b = box();
  const a = dir(b.root, "a");
  put(a, "f");
  assert.throws(() => removeVerified(a, { dev: 1, ino: 1 }), /not what was planned/);
  assert.ok(exists(join(a, "f")));
});

test("a repository git cannot read keeps the unit, quietly; any other failing check keeps it and fails the run", async () => {
  const b = box();
  const unit = dir(b.root, "unit");
  put(unit, "broken/.git/HEAD", "not a repository");
  put(unit, "orphan-worktree/.git", "gitdir: /nowhere/.git/worktrees/gone\n");
  age(unit, 30);
  const r = await engine(b, { plugins: [proposing([{ path: unit }], b)], apply: true });
  assert.equal(r.plugins[0]!.kept[0]?.code, "UNKNOWN");
  assert.match(r.plugins[0]!.kept[0]!.detail, /git could not check it, kept/);
  assert.equal(r.exitCode, 0, "a damaged clone must not turn every nightly run red");
  assert.ok(exists(unit));
  const old = dir(b.root, "old");
  age(old, 30);
  const bad = await engine(b, { plugins: [proposing([{ path: old, root: join(b.base, "no-such-root") }], b)], apply: true });
  assert.equal(bad.plugins[0]!.kept[0]?.code, "ERROR");
  assert.equal(bad.exitCode, 1);
  assert.ok(exists(old));
});

test("a plugin that throws while planning deletes nothing, and the other plugins still run", async () => {
  const b = box();
  const old = dir(b.root, "old");
  age(old, 9);
  const broken = { name: "broken", summary: "", fields: {}, plan: async () => { throw new Error("boom"); } };
  const r = await engine(b, { plugins: [broken, proposing([{ path: old }], b)], apply: true });
  assert.equal(r.errors, 1);
  assert.equal(r.exitCode, 1);
  assert.equal(r.deleted, 1);
});

test("one applying run at a time; a stale lock is taken over", () => {
  const b = box();
  const release = lock(b.state);
  assert.throws(() => lock(b.state), LockError);
  release();
  writeFileSync(join(b.state, "lock"), "999999999");
  lock(b.state)();
  assert.ok(!exists(join(b.state, "lock")));
  const r = cli(b, ["clean", "--apply"], { env: {} });
  assert.equal(r.code, 0);
  writeFileSync(join(b.state, "lock"), String(process.pid));
  const busy = cli(b, ["clean", "--apply"]);
  assert.equal(busy.code, 5);
  assert.match(busy.stderr, /another run is in progress/);
});

test("sizes: allocated blocks, a hard-linked file once, a link loop does not hang", async () => {
  const b = box();
  const tree = dir(b.root, "tree");
  const f = put(tree, "one", Buffer.alloc(64 * 1024, 7));
  const single = (await measure(tree)).bytes;
  linkSync(f, join(tree, "two"));
  linkSync(f, join(tree, "three"));
  symlinkSync(tree, join(tree, "loop"));
  const m = await measure(tree);
  assert.equal(m.files, 3);
  assert.equal(m.symlinks, 1);
  assert.ok(m.bytes >= 64 * 1024 && m.bytes < single + 16 * 1024, `${m.bytes} vs ${single}`);
  // A file that also lives outside the tree frees nothing when the tree goes.
  const store = put(b.base, "store/blob", Buffer.alloc(64 * 1024, 7));
  const linked = dir(b.root, "linked");
  linkSync(store, join(linked, "blob"));
  assert.ok((await measure(linked)).bytes < 16 * 1024, "only the directory itself");
  assert.equal((await measure(join(linked, "blob"))).bytes, 0);
});

test("the tool bounds its own log: past 5 MB the old part moves aside", () => {
  const b = box();
  mkdirSync(b.state);
  const log = join(b.state, "actions.log");
  writeFileSync(log, Buffer.alloc(5 * 1024 * 1024 + 1, 97));
  appendBounded(log, "new line\n");
  assert.equal(readFileSync(log, "utf8"), "new line\n");
  assert.ok(exists(log + ".1"));
});

test("alarm: free space under the threshold after the run is an ALARM line, exit code 3, and the alarm command runs", async () => {
  const b = box();
  const flag = join(b.base, "alarm-ran");
  const raw = { alarm: { minFree: "99.999%", command: [process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(flag)}, process.env.HGC_ALARM)`] } };
  const r = await engine(b, { plugins: [], raw });
  assert.equal(r.exitCode, 3);
  assert.equal(r.alarms.length, 1);
  assert.match(r.alarms[0]!, /^ALARM hgc free=\S+ < 99\.999% \(/);
  assert.match(readFileSync(flag, "utf8"), /^ALARM hgc/);
  const quiet = await engine(b, { plugins: [], raw: { alarm: { minFree: "1MB" } } });
  assert.equal(quiet.exitCode, 0);
});
