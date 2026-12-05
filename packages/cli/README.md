# holy-garbage-collection

Disk garbage collection for development machines, CI runners and AI-agent
hosts. It deletes only what it can prove is garbage, says why it keeps
everything else, and verifies every delete. A dry run is the default.

```sh
npx holy-garbage-collection scan            # the plan; never deletes
npx holy-garbage-collection clean --apply   # carry it out, verified
```

Node 18+ or Bun 1.1+ (`bunx holy-garbage-collection scan`). Linux and macOS.
No dependencies, no network access. Short names once installed: `hgc`,
`holy-gc`.

The method, the safety rules and the field notes are in the repository:
<https://github.com/Eris-Margeta/holy-garbage-collection>

## What it collects

| Plugin | Takes | Only when |
|---|---|---|
| `agent-scratch` | leftovers in agent scratch directories | idle 24 h (1 h for an ended session); no work, secret or data inside |
| `worktrees` | linked git worktrees | clean, pushed or merged, not locked, idle 24 h; `git worktree remove`, never forced |
| `build` | `node_modules`, `target`, `.next`, `.gradle`, `dist`, … | proven by a marker (`package.json`, `Cargo.toml`); project idle 14 days; git-ignored |
| `caches` | npm, Yarn, Bun, cargo, go-build, sccache, ccache, Gradle, Homebrew, Playwright, custom | over its cap (5 GB); least recently used first; nothing used in 24 h |
| `docker` | build cache, dangling images | never volumes, never containers |
| `logs` | logs in directories you list | gzip after 30 days (verified), delete after 90; newest 3 per series stay |
| `xcode` | DerivedData, old DeviceSupport, simulator caches, unavailable simulators | macOS; idle 14 days |

## What it never deletes

Anything outside the configured roots · a symbolic link's target · system
directories, the home directory, `~/Documents`, `~/.ssh`, `~/.config`,
toolchains · backups and archives · pinned paths (`pins`, `.hgc-keep`) ·
paths in use by a process · anything on another filesystem · anything newer
than the minimum age (floor: one hour) · secrets and keys · databases and
their data directories · git trees with uncommitted, untracked, unpushed or
stashed work · tracked files · what it could not check · anything on a
remote. Each rule has a test with a fake tree.

## Commands

### `scan`

```
holy-garbage-collection scan [--config f] [--root dir]... [--only plugins] [--keeps] [--quiet] [--json]
```

Plans and prints. One `WOULD` line per item; with `--keeps`, one `KEEP
<CODE>` line per kept item with the rule. Has no `--apply`. Ends with

```
DRY hgc would-free=9.63GB candidates=3 kept=14 errors=0 free=66.1GB
```

### `clean`

```
holy-garbage-collection clean [--apply] [same options as scan]
```

Without `--apply`: `scan`. With it: every item is checked again (same
inode, not modified, not in use), removed in-process, verified gone. Lines:
`DELETED`, `GZIPPED`, `TRIMMED`, `RAN`, `ERROR`, `REFUSED`. Ends with

```
OK hgc freed=1.84GB deleted=12 kept=40 errors=0 free=63.1GB
```

or `NOT OK hgc …`. An alarm adds `ALARM hgc free=8.2GB < 20GB (/)`.

### `du`

```
holy-garbage-collection du [path] [--top n] [--json]
```

Size on disk of every child of a directory, largest first: measured in
parallel, bounded, one filesystem, hard links once. Read-only.

### `explain`

```
holy-garbage-collection explain <path> [--min-age dur] [--recreatable] [--config f]
```

Runs every keep rule against one path and prints the ones it passed and the
one that keeps it. Deletes nothing.

### `status`

```
holy-garbage-collection status [--runs n] [--json]
```

Free space against the alarm threshold, the installed schedule, the last
runs from the ledger, the total freed. Exit 3 on alarm.

### `schedule`

```
holy-garbage-collection schedule install|print|uninstall|status [--kind systemd|launchd|cron] [--at HH:MM] [--config f] [--no-enable]
```

Runs `clean --apply --config <file>` once a day at idle priority: a systemd
user timer on Linux, a launchd agent on macOS, a crontab line with `--kind
cron`. Requires a configuration file that exists and an installed copy of
the package (not an `npx` cache).

### `init`

```
holy-garbage-collection init [path] [--no-hooks] [--no-agents] [--no-config] [--print-prompt]
```

Writes `.hgc.json` (defaults spelled out; an existing file is kept), the
agent skill, a marked section in `AGENTS.md`, the agent hooks, and `.hgc/`
in `.gitignore`. Deletes and schedules nothing. Idempotent.

### `hooks`, `hook`

```
holy-garbage-collection hooks install|uninstall|status [path] [--local|--user]
holy-garbage-collection hook session-start|pre-tool-use|session-end   < event.json
```

Claude Code hooks: a scratch directory per session (`.hgc/scratch/<id>`,
`$HGC_SCRATCH`); a guard that refuses `rm -r` on `/`, `~`, `..`, `.git` or a
bare `"$VAR/"`, `git clean -x`, docker volume removal and `find / -delete`;
a session-end mark. One self-contained script, merged into
`.claude/settings.json` next to the hooks you already have.

### `doctor`

```
holy-garbage-collection doctor [path] [--no-schedule] [--no-hooks] [--config f]
```

Exits 1 when collection is not really set up: configuration refused, hooks
missing, stale or not blocking, the in-use probe not working, no schedule,
free space under the alarm threshold, errors in the last applying run.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | done |
| 1 | an action failed or could not be verified; a check failed |
| 2 | configuration refused; nothing deleted |
| 3 | free space under the alarm threshold |
| 4 | a plugin's plan was over `maxDeletePerRun` and was refused |
| 5 | another applying run holds the lock |
| 125 | usage error |

## Configuration

`.hgc.json`, found via `--config`, `$HGC_CONFIG`, the current directory, or
`~/.config/holy-garbage-collection/config.json`.

```json
{
  "roots": ["~/code"],
  "minAge": "24h",
  "maxDeletePerRun": "100GB",
  "pins": ["~/code/keep-this/**"],
  "alarm": { "minFree": "20GB", "command": ["notify-send", "disk low"] },
  "plugins": {
    "agent-scratch": { "dirs": ["/tmp/agent-work"] },
    "build": { "idle": "14d", "exclude": ["dist"] },
    "caches": { "cap": "5GB", "caps": { "npm": "2GB" }, "disable": ["playwright"] },
    "docker": { "images": "dangling" },
    "logs": { "dirs": ["~/work/logs"] },
    "xcode": { "enabled": false }
  }
}
```

Unknown keys and out-of-bounds values are errors, not defaults. Every
setting: <https://github.com/Eris-Margeta/holy-garbage-collection/blob/main/docs/configuration.md>

## State

`~/.local/state/holy-garbage-collection` (`--state-dir`, `$HGC_STATE_DIR`):
`actions.log` (one line per action), `runs.tsv` (one row per applying run),
`last-run.json`, `lock`. Written by applying runs only. The logs bound
themselves at 5 MB.

## Limits

- Processes of other users are invisible without root: run it as the user
  who owns the files.
- "Least recently used" comes from access times; on a `noatime` filesystem
  it is "least recently written".
- The secret and database rules are name scans. They err toward keeping.

## License

MIT © 2026 Eris Margeta Kurdali
