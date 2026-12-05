# Plugins

A plugin answers one question: *what here might be garbage?* It proposes
candidates. Whether a candidate is deleted is decided by the engine and the
[keep rules](safety.md), the same for every plugin.

`--only <name>` runs some of them. `"enabled": false` in the configuration
switches one off.

## agent-scratch

**Takes:** every direct child of a scratch directory, as one unit.

- `<root>/.hgc/scratch` for every root: where the session-start hook puts
  each agent session's directory;
- the directories in `plugins.agent-scratch.dirs`: wherever your agents
  really write (`/tmp/agent-work`, a CI workspace directory).

**When:** nothing under the unit changed for `minAge` (24 h). A unit whose
session the session-end hook marked as ended: `endedMinAge` (1 h).

**Profile:** strict. A unit with a dirty or unpushed clone, a `.env`, a
`.sqlite` file or a backup inside stays, whole, with the reason. A clean,
fully pushed clone is collected.

A scratch directory may not be the home directory or a protected location.
Inside a repository, `.hgc/` must be git-ignored (`init` adds it); otherwise
the unit is untracked work to git, and kept.

## worktrees

**Takes:** linked git worktrees of every repository found under the roots
(to `depth` 4).

**When:** clean (no modified or untracked file), not locked, no operation in
progress, idle for `minAge` (24 h), and its `HEAD` is on a remote-tracking
ref **or** contained in the main worktree's `HEAD` (merged).

**How:** `git worktree remove <path>`, never `--force`. The branch is left
alone: deleting branches is not disk cleanup. A worktree outside every root
is not ours (`OUTSIDE-ROOT`).

Ignored files in a worktree (its own `node_modules`) do not keep it; an
ignored `.env` does (`PROTECTED`).

Entries whose directory is already gone are reported as a note
(`git worktree prune` is yours to run).

## build

**Takes:** directories that a project's own tools recreate.

| Name | Proven by a sibling |
|---|---|
| `node_modules`, `.next`, `.nuxt`, `.turbo`, `.svelte-kit`, `.parcel-cache`, `.angular`, `.vite` | `package.json` |
| `target` | `Cargo.toml` or `pom.xml` |
| `.gradle` | `build.gradle(.kts)`, `settings.gradle(.kts)` |
| `.pytest_cache`, `.mypy_cache`, `.ruff_cache` | (the name) |
| `.tox` | `tox.ini`, `pyproject.toml`, `setup.py` |
| `DerivedData` | `*.xcodeproj`, `*.xcworkspace`, `Package.swift` |
| `.build` | `Package.swift` |
| `.dart_tool` | `pubspec.yaml` |
| `zig-cache`, `.zig-cache` | `build.zig` |
| *weak:* `dist`, `out`, `build`, `coverage` | `package.json` |
| *weak:* `build` | a Gradle file |
| *weak:* `Pods`, `_build`, `zig-out` | `Podfile`, `mix.exs`, `build.zig` |

A directory merely *named* `node_modules`, with no `package.json` next to
it, is not selected. Outside a git repository, `target` needs a second
proof inside it (`CACHEDIR.TAG`, `debug/`, `release/`, `classes/`): a folder
that only shares the name stays. **Weak** names are common words: they are only taken
inside a git repository, where "git ignores it and tracks nothing in it" is
the proof. Outside git they are kept as `NOT-PROVEN`.

**When:** the project has been idle for `idle` (14 days): no change in its
own files (a bounded look, three levels deep, artefacts excluded), no git
activity (commit, checkout, fetch), and nothing new in the artefact itself.
A project you touched this week keeps its `node_modules`.

**Profile:** recreatable. Not selected by default: `.venv` (not always
reproducible), `vendor`, `.terraform` (may hold local state).

`exclude` lists names never to take, e.g. `["dist"]`.

## caches

**Takes:** entries of package-manager and compiler caches that are over
their size cap.

| Cache | Where | Entry |
|---|---|---|
| `npm` | `~/.npm/_cacache` | file |
| `yarn-berry` | `~/.yarn/berry/cache` | file |
| `bun` | `~/.bun/install/cache` | directory (one package version) |
| `cargo-registry` | `~/.cargo/registry/cache` | file (`.crate`) |
| `cargo-src` | `~/.cargo/registry/src` | directory (one unpacked crate) |
| `go-build` | `~/.cache/go-build`, `~/Library/Caches/go-build` | file |
| `sccache` | `~/.cache/sccache`, `~/Library/Caches/Mozilla.sccache` | file |
| `ccache` | `~/.cache/ccache`, `~/.ccache` | file |
| `gradle-build-cache` | `~/.gradle/caches/build-cache-1` | file |
| `homebrew` | `~/Library/Caches/Homebrew`, `~/.cache/Homebrew` | file |
| `playwright` | `~/.cache/ms-playwright`, `~/Library/Caches/ms-playwright` | directory (one browser build) |

**When:** the cache's files add up to more than its cap (`cap`, 5 GB; per
cache in `caps`). Then the least recently used entries go, oldest first,
until it fits. "Used" is the later of access and modification time. An entry
used within `minAge` (24 h) never goes, cap or not: a build that is running
now keeps what it reads. A file a process holds open is skipped.

Playwright: the newest build of every browser is never trimmed. An older
build that goes must be reinstalled (`npx playwright install`) by a project
pinned to it.

A cache is built in only when its tool treats a missing entry as a miss and
fetches or rebuilds it. **Not built in:** the pnpm store (hard-linked into
projects: deleting frees nothing and `pnpm store prune` knows better), uv and
pip (entries are not independent). Use those tools' own prune commands.

**Your own caches:**

```json
"caches": { "custom": [
  { "name": "my-tool", "path": "~/.cache/my-tool", "granularity": "dir", "depth": 1, "cap": "2GB" }
] }
```

`granularity: "file"` promises that any single file can be removed without
breaking the rest. If you are not sure, use `"dir"`. A file-granular "cache"
that turns out to hold a git repository or a database server's data
directory is not trimmed at all.

## docker

**Takes:** build cache unused for `builderUntil` (72 h), and dangling images
(untagged, used by no container) older than `imagesUntil` (7 days).

`"images": "unused"` also takes tagged images no container uses. That
includes images you built locally and never pushed, which is why it is not
the default. `"images": "off"` leaves images alone.

**How:** `docker builder prune --force --filter until=…` and
`docker image prune --force --filter until=…`. A dry run only calls
`docker system df`. The freed size is what docker reports.

**Never:** volumes, containers, networks, `docker system prune`. Volumes are
data.

No docker, or no reachable daemon: `SKIP`, not an error.

## logs

**Takes:** nothing, until you list directories in `plugins.logs.dirs`.

**When:** files matching `patterns` (`*.log`, `*.log.*`, `*.out`, `*.err`)
are grouped into series: names that differ only in digits (`job-41.log`,
`job-42.log`; `app.log.1`, `app.log.2`; dated names). In every series the
newest `keepNewest` (3) are never touched. Of the rest: older than
`gzipAfter` (30 days) is compressed; older than `deleteAfter` (90 days) is
deleted.

**Compression is verified:** the `.gz` is written next to the file,
decompressed again and compared by hash and length; only then is the
original removed. The `.gz` keeps the original's times, so it is deleted on
schedule later. A file a process still has open stays (`IN-USE`).

System logs (`/var/log`) are refused: they are logrotate's.

## xcode (macOS)

**Takes:**

- `~/Library/Developer/Xcode/DerivedData/*` unchanged for `derivedDataIdle`
  (14 days);
- `~/Library/Developer/Xcode/iOS DeviceSupport/*` except the newest
  `deviceSupportKeep` (2) versions;
- `~/Library/Developer/CoreSimulator/Caches/*`, same idle rule;
- simulator devices whose runtime is no longer installed:
  `xcrun simctl delete unavailable`, then a second `simctl list` to verify
  none remain.

**Never:** `Archives` (your shipped builds), installed runtimes, available
simulators, Xcode itself. On Linux the plugin is skipped.

## Writing a plugin

A plugin is one file in `packages/cli/src/plugins/`:

```ts
export const mine: Plugin = {
  name: "mine",
  summary: "what it takes, in one line",
  fields: { minAge: { type: "duration", def: "24h", doc: "…" } },
  async plan(ctx) {
    const plan = emptyPlan();
    plan.candidates.push({ path, kind: "tree", reason: "why it qualifies", profile: "strict", minAgeSec, root });
    return plan;
  },
};
```

It may not delete, and it does not need to check anything the keep rules
check. It needs a test with a fake tree: what it takes, and what it leaves.
