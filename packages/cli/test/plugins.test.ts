// Every plugin against a fake tree: what it takes, and what it leaves.
import assert from "node:assert/strict";
import { chmodSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { ConfigError } from "../src/util.js";
import type { RunReport } from "../src/engine.js";
import { ARTEFACTS, identify } from "../src/plugins/build.js";
import { knownCaches } from "../src/plugins/caches.js";
import { dockerCommands, dockerSize } from "../src/plugins/docker.js";
import { seriesKey } from "../src/plugins/logs.js";
import type { Box } from "./helpers.js";
import { age, box, DAY, dir, engine, exists, git, put, repo } from "./helpers.js";

const kept = (r: RunReport, path: string): string => r.plugins.flatMap((p) => p.kept).find((k) => k.path === path)?.code ?? "";
const acted = (r: RunReport): string[] => r.plugins.flatMap((p) => p.actions).filter((a) => a.verdict !== "error").map((a) => a.path).sort();

// ---------------------------------------------------------------- agent-scratch

test("agent-scratch: idle units go, young ones stay; an ended session goes after one hour, an open one does not", async () => {
  const b = box();
  const s = dir(b.root, ".hgc/scratch");
  const old = dir(s, "session-old");
  put(old, "clone/file.txt");
  age(old, 3);
  const young = dir(s, "session-young");
  put(young, "work.txt");
  const ended = dir(s, "session-ended");
  put(ended, "out.txt");
  put(ended, ".hgc-session.json", JSON.stringify({ session: "e", started: "x", ended: "y" }));
  age(ended, 2 / 24);
  const open = dir(s, "session-open");
  put(open, "out.txt");
  put(open, ".hgc-session.json", JSON.stringify({ session: "o", started: "x" }));
  age(open, 2 / 24);
  const stray = put(s, "stray-download.bin", "x".repeat(100));
  age(stray, 5);
  put(s, ".gitkeep", "");
  const r = await engine(b, { only: ["agent-scratch"], apply: true });
  assert.deepEqual(acted(r), [old, ended, stray].sort());
  assert.equal(kept(r, young), "YOUNG");
  assert.equal(kept(r, open), "YOUNG");
  assert.ok(!exists(old) && !exists(ended) && !exists(stray));
  assert.ok(exists(young) && exists(open) && exists(join(s, ".gitkeep")));
  assert.equal(r.exitCode, 0);
});

test("agent-scratch: configured directories; work, secrets and data inside a unit keep it; the home directory is never a scratch directory", async () => {
  const b = box();
  const extra = dir(b.base, "agent-tmp");
  const plain = dir(extra, "job-1");
  put(plain, "a.txt");
  const withEnv = dir(extra, "job-2");
  put(withEnv, "app/.env", "KEY=1");
  const withDb = dir(extra, "job-3");
  put(withDb, "state.sqlite");
  const withWork = dir(extra, "job-4");
  repo(join(withWork, "repo"));
  put(withWork, "repo/unsaved.txt", "work");
  for (const p of [plain, withEnv, withDb, withWork]) age(p, 9);
  dir(b.home, "projects");
  age(join(b.home, "projects"), 9);
  const raw = { plugins: { "agent-scratch": { dirs: [extra, b.home, join(b.base, "missing")] } } };
  const r = await engine(b, { only: ["agent-scratch"], apply: true, raw });
  assert.deepEqual(acted(r), [plain]);
  assert.equal(kept(r, withEnv), "PROTECTED");
  assert.equal(kept(r, withDb), "PROTECTED");
  assert.equal(kept(r, withWork), "GIT-DIRTY");
  assert.equal(kept(r, b.home), "NEVER-PATH");
  assert.ok(exists(join(b.home, "projects")));
});

test("agent-scratch inside a repository: collected when .hgc/ is ignored, kept when git would show it as untracked work", async () => {
  const b = box();
  repo(b.root, { files: { ".gitignore": ".hgc/\n" } });
  const unit = dir(b.root, ".hgc/scratch/s1");
  put(unit, "tmp.txt");
  age(unit, 3);
  assert.deepEqual(acted(await engine(b, { only: ["agent-scratch"] })), [unit]);
  writeFileSync(join(b.root, ".gitignore"), "");
  const r = await engine(b, { only: ["agent-scratch"], apply: true });
  assert.equal(kept(r, unit), "GIT-VISIBLE");
  assert.ok(exists(unit));
});

// ---------------------------------------------------------------- worktrees

function withWorktrees(): { b: Box; main: string; remote: string; wt: (name: string, change?: (path: string) => void) => string } {
  const b = box();
  const remote = join(b.base, "remote.git");
  const main = repo(join(b.root, "proj"), { remote, files: { ".gitignore": ".env\nnode_modules/\n" } });
  const wt = (name: string, change?: (path: string) => void): string => {
    const path = join(b.root, "wt", name);
    git(main, "worktree", "add", "-q", "-b", name, path);
    change?.(path);
    return path;
  };
  return { b, main, remote, wt };
}

const commit = (path: string, file: string): void => {
  put(path, file);
  git(path, "add", "-A");
  git(path, "commit", "-q", "-m", file);
};

test("worktrees: merged or pushed, clean and idle ones are removed with git; the branch and the remote are untouched", async () => {
  const { b, main, remote, wt } = withWorktrees();
  const merged = wt("merged", (p) => commit(p, "m.txt"));
  git(main, "merge", "-q", "--no-edit", "merged");
  const pushed = wt("pushed", (p) => {
    commit(p, "p.txt");
    git(p, "push", "-q", "origin", "pushed");
  });
  const untouched = wt("untouched");
  const withBuild = wt("with-build", (p) => put(p, "node_modules/x/index.js"));
  age(b.root, 5);
  const refsBefore = git(remote, "for-each-ref");
  const r = await engine(b, { only: ["worktrees"], apply: true });
  assert.deepEqual(acted(r), [merged, pushed, untouched, withBuild].sort());
  for (const p of [merged, pushed, untouched, withBuild]) assert.ok(!exists(p), p);
  assert.equal(r.errors, 0);
  assert.equal(git(remote, "for-each-ref"), refsBefore, "nothing on the remote changed");
  const branches = git(main, "branch", "--format=%(refname:short)").split("\n").filter(Boolean).sort();
  assert.deepEqual(branches, ["main", "merged", "pushed", "untouched", "with-build"], "branches are left alone");
  assert.equal(git(main, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1, "git no longer lists them");
  assert.ok(exists(join(main, "README.md")));
});

test("worktrees: uncommitted, untracked, unpushed, locked, young, in-progress or secret-holding ones stay", async () => {
  const { b, wt } = withWorktrees();
  const dirty = wt("dirty", (p) => put(p, "README.md", "edited"));
  const untracked = wt("untracked", (p) => put(p, "new-file.txt"));
  const unpushed = wt("unpushed", (p) => commit(p, "local.txt"));
  const locked = wt("locked");
  git(locked, "worktree", "lock", locked);
  const secret = wt("secret", (p) => put(p, ".env", "TOKEN=1"));
  age(b.root, 5);
  const young = wt("young");
  const r = await engine(b, { only: ["worktrees"], apply: true });
  assert.deepEqual(acted(r), []);
  assert.equal(kept(r, dirty), "GIT-DIRTY");
  assert.equal(kept(r, untracked), "GIT-DIRTY");
  assert.equal(kept(r, unpushed), "GIT-UNPUSHED");
  assert.equal(kept(r, locked), "GIT-LOCKED");
  assert.equal(kept(r, secret), "PROTECTED");
  assert.equal(kept(r, young), "YOUNG");
  for (const p of [dirty, untracked, unpushed, locked, secret, young]) assert.ok(exists(p), p);
});

test("worktrees: one outside every root is not ours; a detached one with unreachable commits stays", async () => {
  const { b, main } = withWorktrees();
  const outside = join(b.base, "outside-wt");
  git(main, "worktree", "add", "-q", "-b", "outside", outside);
  const detached = join(b.root, "wt", "detached");
  git(main, "worktree", "add", "-q", "--detach", detached);
  commit(detached, "only-here.txt");
  age(b.base, 5);
  const r = await engine(b, { only: ["worktrees"], apply: true });
  assert.equal(kept(r, outside), "OUTSIDE-ROOT");
  assert.equal(kept(r, detached), "GIT-UNPUSHED");
  assert.ok(exists(outside) && exists(detached));
});

// ---------------------------------------------------------------- build

test("build: identity markers decide what a directory is", () => {
  assert.equal(identify("node_modules", ["package.json", "src"])?.name, "node_modules");
  assert.equal(identify("node_modules", ["src"]), null, "no package.json next to it: not proven");
  assert.equal(identify("target", ["Cargo.toml"])?.weak, undefined);
  assert.equal(identify("target", ["notes.txt"]), null);
  assert.equal(identify("build", ["package.json"])?.weak, true);
  assert.equal(identify("build", ["build.gradle.kts"])?.weak, true);
  assert.equal(identify("DerivedData", ["App.xcodeproj"])?.name, "DerivedData");
  assert.equal(identify("src", ["package.json"]), null);
  assert.ok(ARTEFACTS.length > 20);
});

test("build: output of idle projects goes; active projects, unproven names and tracked output stay", async () => {
  const b = box();
  // Idle Node project in git: node_modules and ignored dist go, tracked docs-dist stays.
  const idle = repo(join(b.root, "idle-app"), { files: { "package.json": "{}", ".gitignore": "node_modules/\ndist/\n.next/\n", "src/index.js": "", "build/site.html": "committed" } });
  put(idle, "node_modules/dep/index.js", "x".repeat(3000));
  put(idle, "node_modules/dep/node_modules/nested/index.js");
  put(idle, "dist/bundle.js");
  put(idle, ".next/cache/x");
  // Active project: same shape, edited an hour ago.
  const active = repo(join(b.root, "active-app"), { files: { "package.json": "{}", ".gitignore": "node_modules/\n", "src/index.js": "" } });
  put(active, "node_modules/dep/index.js");
  // Rust project, not in git: target next to Cargo.toml is proof enough.
  const rust = dir(b.root, "tools/rusty");
  put(rust, "Cargo.toml", "[package]");
  put(rust, "target/debug/app", "bin");
  put(rust, "target/CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55");
  // Not in git, a directory named target next to a Cargo.toml, with nothing a build tool writes inside.
  const odd = dir(b.root, "tools/odd");
  put(odd, "Cargo.toml", "[package]");
  put(odd, "target/quarterly-goals.txt", "not build output");
  // Not in git: "dist" and "out" are common words, not proof.
  const plain = dir(b.root, "plain");
  put(plain, "package.json", "{}");
  put(plain, "dist/report-final.html");
  put(plain, "node_modules/dep/index.js");
  // A directory merely named node_modules.
  put(b.root, "notes/node_modules/readme.txt");
  age(b.root, 40);
  put(active, "src/index.js", "edited");

  const r = await engine(b, { only: ["build"], apply: true });
  assert.deepEqual(acted(r), [join(idle, ".next"), join(idle, "dist"), join(idle, "node_modules"), join(plain, "node_modules"), join(rust, "target")].sort());
  assert.equal(kept(r, join(active, "node_modules")), "ACTIVE-PROJECT");
  assert.equal(kept(r, join(plain, "dist")), "NOT-PROVEN");
  assert.equal(kept(r, join(odd, "target")), "NOT-PROVEN");
  assert.ok(exists(join(odd, "target/quarterly-goals.txt")));
  assert.equal(kept(r, join(idle, "build")), "GIT-TRACKED");
  assert.ok(exists(join(idle, "build/site.html")) && exists(join(plain, "dist/report-final.html")) && exists(join(active, "node_modules/dep/index.js")));
  assert.ok(exists(join(b.root, "notes/node_modules/readme.txt")), "a name alone is not proof");
  assert.ok(exists(join(idle, "src/index.js")) && exists(join(rust, "Cargo.toml")));
  assert.ok(r.freed > 0 && r.exitCode === 0);
});

test("build: a recent commit, a recent build, an exclude, and a database inside all keep the output", async () => {
  const b = box();
  const committed = repo(join(b.root, "committed"), { files: { "package.json": "{}", ".gitignore": "node_modules/\n" } });
  put(committed, "node_modules/a/i.js");
  const rebuilt = dir(b.root, "rebuilt");
  put(rebuilt, "Cargo.toml", "");
  put(rebuilt, "target/debug/app");
  const pg = dir(b.root, "with-pg");
  put(pg, "package.json", "{}");
  put(pg, "node_modules/.cache/pgdata/PG_VERSION", "16");
  const ex = dir(b.root, "excluded");
  put(ex, "package.json", "{}");
  put(ex, "node_modules/a/i.js");
  put(ex, "coverage/lcov.info");
  age(b.root, 40);
  age(join(committed, ".git", "HEAD"), 1); // a commit or checkout yesterday
  put(rebuilt, "target/debug/app", "rebuilt now");
  const r = await engine(b, { only: ["build"], apply: true, raw: { plugins: { build: { exclude: ["node_modules"] } } } });
  assert.deepEqual(acted(r), [join(rebuilt, "target")].filter(() => false));
  assert.equal(kept(r, join(rebuilt, "target")), "YOUNG");
  assert.ok(exists(join(ex, "node_modules")) && exists(join(committed, "node_modules")));
  const r2 = await engine(b, { only: ["build"], apply: true });
  assert.equal(kept(r2, join(committed, "node_modules")), "ACTIVE-PROJECT");
  assert.equal(kept(r2, join(pg, "node_modules")), "PROTECTED");
  assert.deepEqual(acted(r2), [join(ex, "node_modules")]);
  assert.equal(kept(r2, join(ex, "coverage")), "NOT-PROVEN");
});

// ---------------------------------------------------------------- caches

const MB = 1024 * 1024;
const blob = (n: number): Buffer => Buffer.alloc(n, 3);

test("caches: over the cap, the least recently used files go until it fits; nothing used in the last day goes; under the cap nothing does", async () => {
  const b = box();
  const npm = dir(b.home, ".npm/_cacache");
  const files = [10, 8, 6, 4].map((days, i) => {
    const f = put(npm, `content-v2/sha512/a${i}/blob`, blob(MB / 2));
    age(f, days);
    return f;
  });
  const fresh = put(npm, "content-v2/sha512/ff/blob", blob(MB / 2)); // used just now
  const cargo = dir(b.home, ".cargo/registry/cache/index");
  age(put(cargo, "small-1.0.crate", blob(1000)), 90);
  const raw = { plugins: { caches: { cap: "1MB" } } };
  const dry = await engine(b, { only: ["caches"], raw });
  assert.equal(dry.plugins[0]!.actions[0]?.verdict, "would-trim");
  assert.equal(dry.plugins[0]!.actions[0]?.entries, 3, "2.5 MB down to 1 MB: the three oldest half-megabytes");
  assert.match(dry.plugins[0]!.info.join("\n"), /^cargo-registry: \S+ \S+ of its 1\.00 MB cap/m, "under its cap: reported, not touched");
  assert.ok(files.every(exists));

  const r = await engine(b, { only: ["caches"], apply: true, raw });
  assert.deepEqual(files.map(exists), [false, false, false, true]);
  assert.ok(exists(fresh));
  assert.ok(r.freed >= 1.4 * MB && r.freed <= 1.6 * MB, String(r.freed));
  assert.equal(r.errors, 0);
  assert.match(readFileSync(join(b.state, "actions.log"), "utf8"), / TRIMMED \d+ caches .*_cacache entries=3 verified=3 skipped=0 failed=0/);
  const again = await engine(b, { only: ["caches"], apply: true, raw });
  assert.equal(again.deleted, 0, "at the cap: nothing more goes");
});

test("caches: over the cap but everything recent: nothing goes. A file opened or used after the plan is skipped", async () => {
  const b = box();
  const go = dir(b.home, ".cache/go-build");
  for (let i = 0; i < 4; i++) put(go, `a${i}/x-d`, blob(MB / 2));
  const r = await engine(b, { only: ["caches"], apply: true, raw: { plugins: { caches: { cap: "1MB" } } } });
  assert.equal(kept(r, go), "YOUNG");
  assert.equal(readdirSync(go).length, 4);

  const b2 = box();
  const sc = dir(b2.home, ".cache/sccache");
  const olds = [9, 8, 7, 6].map((d, i) => {
    const f = put(sc, `${i}/obj`, blob(MB / 2));
    age(f, d);
    return f;
  });
  let calls = 0;
  const openLater = () => ({ cwds: [], files: ++calls > 1 ? [olds[0]!] : [], cmdlines: [], complete: true, source: "t" });
  const r2 = await engine(b2, { only: ["caches"], apply: true, raw: { plugins: { caches: { cap: "1MB" } } }, inUse: openLater });
  assert.ok(exists(olds[0]!), "open in a process at apply time: skipped");
  assert.deepEqual(olds.map(exists), [true, false, true, true], "the next least recently used file went; the open one was not replaced by a newer one");
  assert.equal(r2.errors, 0);
});

test("caches: directory entries go whole, least recently used first; Playwright keeps the newest build of every browser", async () => {
  const b = box();
  const bun = dir(b.home, ".bun/install/cache");
  const pk = [30, 20, 10].map((d, i) => {
    const p = dir(bun, `pkg-${i}@1.0.0`);
    put(p, "index.js", blob(0.4 * MB));
    put(p, "fixtures/test.pem", "test key");
    age(p, d);
    return p;
  });
  const pw = dir(b.home, ".cache/ms-playwright");
  const builds = ["chromium-1100", "chromium-1200", "ffmpeg-1009", "webkit-2000", "webkit-1900"].map((n) => {
    const p = dir(pw, n);
    put(p, "browser.bin", blob(MB / 2));
    return p;
  });
  age(pw, 60);
  age(builds[1]!, 90); // the newest chromium is the least recently used of all
  const r = await engine(b, { only: ["caches"], apply: true, raw: { plugins: { caches: { cap: "1MB" } } } });
  assert.deepEqual(pk.map(exists), [false, true, true], "bun: 1.2 MB down to 1 MB, oldest entry whole");
  assert.deepEqual(builds.map(exists), [false, true, true, true, false], "old chromium and old webkit go; every newest build stays");
  assert.equal(kept(r, builds[1]!), "NEWEST");
  assert.equal(r.errors, 0);
});

test("caches: per-cache caps, disabling, a custom cache; a symlinked cache is not entered; bad names are refused", async () => {
  const b = box();
  const npm = dir(b.home, ".npm/_cacache");
  for (let i = 0; i < 4; i++) age(put(npm, `c/${i}`, blob(MB / 2)), 10 + i);
  const mine = dir(b.base, "my-tool-cache");
  for (let i = 0; i < 4; i++) {
    put(mine, `k${i}/data`, blob(MB / 2));
    age(join(mine, `k${i}`), 10 + i);
  }
  const elsewhere = dir(b.base, "elsewhere");
  age(put(elsewhere, "big", blob(3 * MB)), 50);
  dir(b.home, ".cache");
  symlinkSync(elsewhere, join(b.home, ".cache", "ccache"));
  const custom = [{ name: "my-tool", path: mine, granularity: "dir", cap: "1MB" }];
  const r = await engine(b, { only: ["caches"], apply: true, raw: { plugins: { caches: { caps: { npm: "10MB" }, custom } } } });
  assert.match(r.plugins[0]!.info.join("\n"), /^npm: 2\.00 MB of its 10\.0 MB cap/m);
  assert.equal(readdirSync(mine).length, 2, "the custom cache is trimmed to its own cap");
  assert.equal(kept(r, join(b.home, ".cache", "ccache")), "SYMLINK");
  assert.ok(exists(join(elsewhere, "big")));
  // A "cache" that holds a repository or a database server's data is not trimmed file by file.
  const wrong = dir(b.base, "not-a-cache");
  for (let i = 0; i < 4; i++) age(put(wrong, `clone/.git/objects/pack/p${i}.pack`, blob(MB / 2)), 30);
  const wrong2 = dir(b.base, "not-a-cache-2");
  for (let i = 0; i < 4; i++) age(put(wrong2, `pg/base/${i}`, blob(MB / 2)), 30);
  age(put(wrong2, "pg/PG_VERSION", "16"), 30);
  const asCache = [{ name: "wrong", path: wrong, granularity: "file", cap: "1MB" }, { name: "wrong2", path: wrong2, granularity: "file", cap: "1MB" }];
  const w = await engine(b, { only: ["caches"], apply: true, raw: { plugins: { caches: { cap: "100MB", custom: asCache } } } });
  assert.equal(kept(w, wrong), "GIT-BARE");
  assert.equal(kept(w, wrong2), "PROTECTED");
  assert.equal(w.deleted, 0);
  assert.ok(exists(join(wrong, "clone/.git/objects/pack/p0.pack")) && exists(join(wrong2, "pg/base/0")));
  const off = await engine(b, { only: ["caches"], apply: true, raw: { plugins: { caches: { cap: "1MB", disable: ["npm"] } } } });
  assert.equal(off.deleted, 0);
  assert.equal(readdirSync(join(npm, "c")).length, 4);
  await assert.rejects(engine(b, { only: ["caches"], raw: { plugins: { caches: { disable: ["nmp"] } } } }), ConfigError);
  await assert.rejects(engine(b, { only: ["caches"], raw: { plugins: { caches: { custom: [{ name: "x", path: mine, granularity: "files" }] } } } }), ConfigError);
  await assert.rejects(engine(b, { only: ["caches"], raw: { plugins: { caches: { custom: [{ name: "x", path: mine, granularity: "dir", cap: "1" }] } } } }), ConfigError);
  assert.ok(knownCaches("/h", "darwin").some((c) => c.paths[0] === "/h/Library/Caches/go-build"));
});

// ---------------------------------------------------------------- docker

function fakeDocker(b: Box, opts: { dfFails?: boolean } = {}): { bin: string; calls: () => string[] } {
  const log = join(b.base, "docker-calls.log");
  const bin = put(b.base, "bin/docker", `#!/bin/sh
echo "$*" >> '${log}'
if [ "$1 $2" = "system df" ]; then
  ${opts.dfFails ? 'echo "Cannot connect to the Docker daemon" >&2; exit 1' : ""}
  echo '{"Active":"0","Reclaimable":"812MB (40%)","Size":"2.5GB","TotalCount":"5","Type":"Images"}'
  echo '{"Active":"2","Reclaimable":"0B (0%)","Size":"10MB","TotalCount":"2","Type":"Containers"}'
  echo '{"Active":"1","Reclaimable":"0B","Size":"9GB","TotalCount":"1","Type":"Local Volumes"}'
  echo '{"Active":"0","Reclaimable":"11.7GB","Size":"11.8GB","TotalCount":"204","Type":"Build Cache"}'
  exit 0
fi
echo "Deleted build cache objects:"; echo "abc"; echo "Total reclaimed space: 1.5GB"
`);
  chmodSync(bin, 0o755);
  return { bin, calls: () => (exists(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

test("docker: a dry run only asks docker for sizes; --apply prunes build cache and dangling images and counts what docker reports", async () => {
  const b = box();
  const d = fakeDocker(b);
  const raw = { plugins: { docker: { bin: d.bin } } };
  const dry = await engine(b, { only: ["docker"], raw });
  assert.deepEqual(d.calls(), ["system df --format {{json .}}"], "a dry run changes nothing");
  assert.deepEqual(dry.plugins[0]!.actions.map((a) => a.verdict), ["would-run", "would-run"]);
  assert.equal(dry.plugins[0]!.actions[0]!.bytes, 11_700_000_000);
  const r = await engine(b, { only: ["docker"], apply: true, raw });
  assert.deepEqual(d.calls().slice(1), ["system df --format {{json .}}", "builder prune --force --filter until=72h", "image prune --force --filter until=168h"]);
  assert.equal(r.freed, 3_000_000_000);
  assert.equal(r.errors, 0);
  assert.equal(dockerSize("204MB"), 204_000_000);
  assert.equal(dockerSize("0B"), 0);
});

test("docker NEVER: no configuration produces a command that names a volume, a container or system prune", async () => {
  for (const images of ["dangling", "unused", "off"]) {
    for (const cmd of dockerCommands("docker", { builderUntil: 72 * 3600, imagesUntil: 168 * 3600, images }, { buildCache: 1, images: 1 })) {
      const line = cmd.argv.join(" ");
      assert.doesNotMatch(line, /volume|container|system|--volumes|\brm\b|rmi|kill|stop|network/, line);
      assert.match(line, /^docker (builder|image) prune /);
      assert.match(line, /--filter until=\d+h/, "always bounded by age");
    }
  }
  assert.equal(dockerCommands("docker", { builderUntil: 3600, imagesUntil: 3600, images: "off" }, { buildCache: null, images: null }).length, 1);
  assert.ok(dockerCommands("docker", { builderUntil: 3600, imagesUntil: 3600, images: "unused" }, { buildCache: null, images: null })[1]!.argv.includes("--all"));
});

test("docker: no daemon or no docker is a SKIP, not an error; a failing prune is an error", async () => {
  const b = box();
  const down = fakeDocker(b, { dfFails: true });
  const r = await engine(b, { only: ["docker"], apply: true, raw: { plugins: { docker: { bin: down.bin } } } });
  assert.match(r.plugins[0]!.skipped ?? "", /not reachable/);
  assert.equal(r.exitCode, 0);
  const none = await engine(b, { only: ["docker"], env: { PATH: join(b.base, "empty") } });
  assert.match(none.plugins[0]!.skipped ?? "", /not found/);
  const b2 = box();
  const bad = put(b2.base, "bin/docker", '#!/bin/sh\nif [ "$1" = system ]; then echo "{}"; exit 0; fi\necho "permission denied" >&2; exit 1\n');
  chmodSync(bad, 0o755);
  const failed = await engine(b2, { only: ["docker"], apply: true, raw: { plugins: { docker: { bin: bad } } } });
  assert.equal(failed.errors, 2);
  assert.equal(failed.exitCode, 1);
});

// ---------------------------------------------------------------- logs

test("logs: nothing without configured directories", async () => {
  const b = box();
  age(put(b.root, "logs/app.log"), 400);
  const r = await engine(b, { only: ["logs"], apply: true });
  assert.match(r.plugins[0]!.skipped ?? "", /no log directories/);
  assert.ok(exists(join(b.root, "logs/app.log")));
});

test("logs: old ones are compressed (verified), very old ones deleted, the newest of every series always stay", async () => {
  const b = box();
  const logs = dir(b.root, "var/logs");
  const text = "line of log text\n".repeat(4000);
  const mk = (name: string, days: number): string => {
    const f = put(logs, name, text + name);
    age(f, days);
    return f;
  };
  // Series "job-#.log": 6 files. Newest 3 stay whatever their age.
  const jobs = [200, 150, 120, 100, 45, 40].map((d, i) => mk(`job-${i}.log`, d));
  // Series "app.log.#": rotation.
  const app = [1, 35, 60, 95].map((d, i) => mk(`app.log.${i}`, d));
  const gz = mk("old-1.log.gz", 50);
  const single = mk("single.log", 500); // the only one of its series: newest, stays
  const notLog = mk("report.csv", 500);
  const nested = mk("svc/deep/x-1.out", 500);
  mk("svc/deep/x-2.out", 1);
  mk("svc/deep/x-3.out", 1);
  mk("svc/deep/x-4.out", 1);
  const before = statSync(jobs[2]!).mtimeMs;
  const raw = { plugins: { logs: { dirs: [logs] } } };
  const dry = await engine(b, { only: ["logs"], raw });
  assert.equal(dry.plugins[0]!.actions.filter((a) => a.verdict === "would-compress").length, 0);
  assert.equal(dry.plugins[0]!.actions.filter((a) => a.verdict === "would-delete").length, 5);

  const r = await engine(b, { only: ["logs"], apply: true, raw });
  assert.equal(r.errors, 0);
  // jobs sorted newest first: 40d, 45d, 100d stay (newest 3); 120d, 150d, 200d are over 90d: deleted.
  assert.deepEqual(jobs.map(exists), [false, false, false, true, true, true]);
  // app: 1d, 35d, 60d are the newest three; 95d is deleted.
  assert.deepEqual(app.map(exists), [true, true, true, false]);
  assert.ok(exists(gz) && exists(single) && exists(notLog));
  assert.ok(!exists(nested));
  assert.equal(kept(r, single), "NEWEST");
  assert.ok(r.freed > 0);

  // Compression: a series where the 4th newest is between 30 and 90 days old.
  const b2 = box();
  const l2 = dir(b2.root, "logs");
  const c = [1, 2, 3, 50].map((d, i) => {
    const f = put(l2, `run-${i}.log`, text + i);
    age(f, d);
    return f;
  });
  const mtime = statSync(c[3]!).mtimeMs;
  const r2 = await engine(b2, { only: ["logs"], apply: true, raw: { plugins: { logs: { dirs: [l2] } } } });
  assert.equal(r2.plugins[0]!.actions[0]?.verdict, "compressed");
  assert.ok(!exists(c[3]!), "the original is gone");
  assert.equal(gunzipSync(readFileSync(c[3]! + ".gz")).toString(), text + 3, "the copy holds the same bytes");
  assert.equal(statSync(c[3]! + ".gz").mtimeMs, mtime, "and keeps the age, so it is deleted on time later");
  assert.ok(r2.freed > 0 && r2.freed < text.length + 8192);
  const r3 = await engine(b2, { only: ["logs"], apply: true, raw: { plugins: { logs: { dirs: [l2] } } } });
  assert.equal(r3.deleted, 0, "a compressed log is not compressed again");
  assert.ok(before > 0);
  assert.equal(seriesKey("/l", "app-2026-12-01.log.gz"), seriesKey("/l", "app-2025-01-31.log"));
});

test("logs: a log a process still writes to stays; a log named like a secret or a backup stays", async () => {
  const b = box();
  const logs = dir(b.root, "logs");
  const files = ["a-1.log", "a-2.log", "a-3.log", "a-4.log", "a-5.log"].map((n, i) => {
    const f = put(logs, n);
    age(f, 100 + i);
    return f;
  });
  const busy = () => ({ cwds: [], files: [files[3]!], cmdlines: [], complete: true, source: "t" });
  const r = await engine(b, { only: ["logs"], apply: true, raw: { plugins: { logs: { dirs: [logs], keepNewest: 1 } } }, inUse: busy });
  assert.equal(kept(r, files[3]!), "IN-USE");
  assert.deepEqual(files.map(exists), [true, false, false, true, false]);
  const b2 = box();
  const l2 = dir(b2.root, "logs");
  const odd = ["db-backup-1.log", "db-backup-2.log", "db-backup-3.log"].map((n, i) => {
    const f = put(l2, n);
    age(f, 200 + i);
    return f;
  });
  const r2 = await engine(b2, { only: ["logs"], apply: true, raw: { plugins: { logs: { dirs: [l2], keepNewest: 1 } } } });
  assert.equal(kept(r2, odd[1]!), "NEVER-PATH");
  assert.ok(odd.every(exists));
});

// ---------------------------------------------------------------- xcode

function fakeXcrun(b: Box): string {
  const state = join(b.base, "sims-deleted");
  const bin = put(b.base, "bin/xcrun", `#!/bin/sh
if [ "$1 $2 $3 $4" = "simctl list devices unavailable" ]; then
  if [ -e '${state}' ]; then echo '{"devices":{}}'; else echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-15-0":[{"udid":"A"},{"udid":"B"}],"com.apple.CoreSimulator.SimRuntime.iOS-16-0":[{"udid":"C"}]}}'; fi
  exit 0
fi
if [ "$1 $2 $3" = "simctl delete unavailable" ]; then touch '${state}'; exit 0; fi
exit 1
`);
  chmodSync(bin, 0o755);
  return bin;
}

test("xcode: macOS only", async () => {
  const b = box();
  const dd = dir(b.home, "Library/Developer/Xcode/DerivedData/App-abc");
  age(dd, 100);
  const r = await engine(b, { only: ["xcode"], apply: true, platform: "linux" });
  assert.equal(r.plugins[0]!.skipped, "macOS only");
  assert.ok(exists(dd));
});

test("xcode: idle DerivedData, old device support and simulator caches go; recent builds and the newest device support stay; unavailable simulators are deleted through simctl and verified", async () => {
  const b = box();
  const dev = join(b.home, "Library/Developer");
  const oldDd = dir(dev, "Xcode/DerivedData/OldApp-aaaa");
  put(oldDd, "Build/Products/app.o", blob(10000));
  put(oldDd, "Index.noindex/DataStore/index.db", "an index, rebuilt by Xcode");
  const newDd = dir(dev, "Xcode/DerivedData/NewApp-bbbb");
  put(newDd, "Build/x.o");
  const support = ["15.7 (19H12)", "16.4 (20E247)", "17.2 (21C62)", "17.5 (21F79)"].map((v) => {
    const p = dir(dev, `Xcode/iOS DeviceSupport/${v}`);
    put(p, "Symbols/dyld", blob(5000));
    return p;
  });
  const simCache = dir(dev, "CoreSimulator/Caches/dyld");
  put(simCache, "x");
  const archive = dir(dev, "Xcode/Archives/2026-01-01/App.xcarchive");
  put(archive, "Info.plist");
  age(join(b.home, "Library"), 60);
  put(newDd, "Build/x.o", "built today");
  const raw = { plugins: { xcode: { bin: fakeXcrun(b) } } };
  const dry = await engine(b, { only: ["xcode"], platform: "darwin", raw });
  assert.equal(dry.plugins[0]!.actions.filter((a) => a.verdict === "would-run").length, 1);
  assert.match(dry.plugins[0]!.actions.find((a) => a.verdict === "would-run")!.reason, /3 simulator devices/);
  const r = await engine(b, { only: ["xcode"], apply: true, platform: "darwin", raw });
  assert.equal(r.errors, 0);
  assert.ok(!exists(oldDd) && exists(newDd));
  assert.equal(kept(r, newDd), "YOUNG");
  assert.deepEqual(support.map(exists), [false, false, true, true]);
  assert.equal(kept(r, support[3]!), "NEWEST");
  assert.ok(!exists(simCache));
  assert.ok(exists(join(archive, "Info.plist")), "archives are never looked at");
  assert.ok(r.plugins[0]!.actions.some((a) => a.verdict === "ran" && a.path.endsWith("simctl delete unavailable")));
  const again = await engine(b, { only: ["xcode"], apply: true, platform: "darwin", raw });
  assert.equal(again.plugins[0]!.actions.filter((a) => a.verdict === "ran").length, 0, "no unavailable devices left: nothing to run");
});

test("every plugin is listed, has a summary and documented settings", async () => {
  const { PLUGINS } = await import("../src/plugins/index.js");
  assert.deepEqual(PLUGINS.map((p) => p.name), ["agent-scratch", "worktrees", "build", "caches", "docker", "logs", "xcode"]);
  for (const p of PLUGINS) {
    assert.ok(p.summary.length > 20, p.name);
    for (const [k, f] of Object.entries(p.fields)) assert.ok(f.doc.length > 10, `${p.name}.${k}`);
  }
  assert.ok(DAY === 86400);
});
