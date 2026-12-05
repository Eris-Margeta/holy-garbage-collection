<p align="center">
  <img src="assets/hero.svg" alt="Holy Garbage Collection: disk cleanup for AI-agent and CI machines. Measure first, delete only what is provably garbage, verify every delete, bound what grows." width="100%">
</p>

<p align="center">
  <a href="https://github.com/Eris-Margeta/holy-garbage-collection/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/Eris-Margeta/holy-garbage-collection?style=social"></a>
  <a href="https://www.npmjs.com/package/holy-garbage-collection"><img alt="npm version" src="https://img.shields.io/npm/v/holy-garbage-collection"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/Eris-Margeta/holy-garbage-collection"></a>
  <a href="https://github.com/Eris-Margeta/holy-garbage-collection/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Eris-Margeta/holy-garbage-collection/actions/workflows/ci.yml/badge.svg"></a>
</p>

# Holy Garbage Collection

**Disks do not fill up with your work. They fill up with what the work left behind.**

An agent clones a repository into a temp directory and never comes back. A
branch is merged and its worktree stays, with its own `node_modules` and its
own `target/`. Fifty projects each keep a dependency tree nobody has built in
a month. The docker build cache is twelve gigabytes of layers for images that
no longer exist. A cache that was meant to save time only ever grows.

None of this fails. It only costs space, so it stays, until the disk is full
and everything fails at once. And that is the dangerous moment: a full disk,
a blocked team, and someone typing `rm -rf` in a hurry.

Holy Garbage Collection is a cleaner built around the second problem as much
as the first. It deletes only what it can **prove** is garbage, it says why it
keeps everything else, and it checks every delete afterwards.

```sh
npx holy-garbage-collection scan
```

`scan` deletes nothing. It prints the plan.

We make no promises about what you will free. That depends on what your
machines leave behind. Numbers appear here only where we measured them, and
each one says how.

## Contents

- [Four rules](#four-rules)
- [Install: npm or bun](#install-npm-or-bun)
- [Quick start](#quick-start)
- [The CLI](#the-cli)
- [What it collects](#what-it-collects)
- [What is never deleted](#what-is-never-deleted)
- [Configuration](#configuration)
- [Scheduling and reporting](#scheduling-and-reporting)
- [For AI agents](#for-ai-agents)
- [Examples](#examples)
- [What we measured](#what-we-measured)
- [When this is not a good fit](#when-this-is-not-a-good-fit)
- [The family](#the-family)
- [Contributing](#contributing)

## Four rules

Everything in this repository follows from four rules.

| | The failure | The rule |
|---|---|---|
| **Measure first** | `du -sh /` runs for twenty minutes while the disk is full; the cleanup starts with a guess | one directory at a time, in parallel, bounded; a plan before any delete |
| **Delete only what is provably garbage** | "it looks like a cache" removes a database; a glob built from an empty variable removes everything | a candidate must pass every keep rule; a rule that cannot be checked means keep |
| **Verify every delete** | a cleanup script exits 0 and freed nothing; or freed something else | re-check right before the delete, confirm the path is gone, count the bytes, one log line, non-zero exit on any failure |
| **Bound what grows** | every cache is "temporary" and none has a limit | a size cap with least-recently-used trimming, a retention time, a schedule, an alarm |

And the default that makes the other four safe to try: **a dry run, always.**
Nothing is deleted without `--apply`.

## Install: npm or bun

The same package runs on Node 18+ and on Bun 1.1+; pick the tool you already use.

| | npm (Node 18+) | bun (1.1+) |
|---|---|---|
| run once | `npx holy-garbage-collection scan` | `bunx holy-garbage-collection scan` |
| run on the Bun runtime | | `bunx --bun holy-garbage-collection scan` |
| add to a project | `npm install -D holy-garbage-collection` | `bun add -d holy-garbage-collection` |
| install globally | `npm install -g holy-garbage-collection` | `bun add -g holy-garbage-collection` |

Short names after installing: `hgc` and `holy-gc`. No dependencies. No
network access, ever. Linux and macOS.

## Quick start

See where the space is. Read-only, one directory at a time:

```sh
npx holy-garbage-collection du ~/code
```

Get the plan for a directory that holds projects. This deletes nothing:

```sh
npx holy-garbage-collection scan --root ~/code
```

```
WOULD      1.21 GB  build         ~/code/old-shop/node_modules  (node_modules of a project idle 41d; recreated by its build)
WOULD       412 MB  worktrees     ~/code/api-wt/fix-login  (worktree of api (branch fix-login): clean, pushed or merged, idle over 24h)
WOULD      8.01 GB  caches        ~/.cache/go-build  (go-build cache: 12.9 GB, cap 5.00 GB; 4257 least recently used files)
SKIP                docker        the docker daemon is not reachable

Nothing was deleted. To delete these 3 item(s): holy-garbage-collection clean --apply
14 item(s) are kept by a rule; --keeps shows each with its reason.
DRY hgc would-free=9.63GB candidates=3 kept=14 errors=0 free=66.1GB
```

Ask why something stays:

```sh
npx holy-garbage-collection scan --root ~/code --keeps
npx holy-garbage-collection explain ~/code/experiment
```

```
~/code/experiment  2.31 GB, 18420 files
  ok    not a symbolic link
  ok    inside the root ~/code
  ok    not a protected location
  ok    not pinned
  ok    no process uses it
  ok    one filesystem, fully readable
  ok    nothing newer than 24h (newest change 63d ago)
  KEEP  GIT-UNPUSHED: commit 4c1f09ab2 is on no remote-tracking ref (~/code/experiment)
```

Carry the plan out. Every item is checked again, removed, and verified gone:

```sh
npx holy-garbage-collection clean --root ~/code --apply
```

```
DELETED    1.21 GB  build         ~/code/old-shop/node_modules  (node_modules of a project idle 41d; recreated by its build)
...
OK hgc freed=9.63GB deleted=3 kept=14 errors=0 free=75.7GB
```

Keep it collected, and teach your coding agent not to leave garbage behind:

```sh
npx holy-garbage-collection init                # .hgc.json + agent skill + AGENTS.md section + hooks
npm install -g holy-garbage-collection          # a scheduled job needs a copy that stays
holy-garbage-collection schedule install        # once a day, at idle priority
holy-garbage-collection doctor                  # exit 1 when collection is not really set up
```

The output above shows the format; the figures are illustrative.

## The CLI

| Command | What it does |
|---|---|
| `scan` | The plan: one `WOULD` line per item, with its size and the reason it qualifies. Has no `--apply`; it cannot delete. |
| `clean` | The same plan. With `--apply`: re-check, delete, verify, one line per action, one summary line. |
| `du [path]` | Size on disk of every child of a directory, largest first. Parallel, bounded, never crosses a filesystem, counts hard links once. |
| `explain <path>` | Every keep rule against one path: which ones it passes, which one keeps it. |
| `status` | Free space against the alarm threshold, the schedule, the last runs from the ledger. |
| `schedule install\|print\|uninstall\|status` | A daily run from a systemd user timer, a launchd agent, or cron. `print` shows the files without installing. |
| `init` | Writes `.hgc.json` with the defaults spelled out, the agent skill, a section in `AGENTS.md`, and the agent hooks. |
| `hooks install\|uninstall\|status` | The agent hooks alone: a scratch directory per session, and a guard against destructive "cleanup" commands. |
| `doctor` | Exits 1 when collection is not really set up: configuration refused, hooks missing or not blocking, no schedule, disk under the alarm threshold, errors in the last run. |

Exit codes: `0` done · `1` an action failed or could not be verified ·
`2` configuration refused (nothing deleted) · `3` free space under the alarm
threshold · `4` a plan over the delete budget was refused · `5` another run
holds the lock · `125` usage.

Full reference: [packages/cli/README.md](packages/cli/README.md).

## What it collects

Seven plugins. A plugin only **proposes** candidates; one engine applies the
same keep rules to all of them. → [docs/plugins.md](docs/plugins.md)

| Plugin | Takes | Only when |
|---|---|---|
| `agent-scratch` | what agents leave in scratch directories: `.hgc/scratch/<session>` and the directories you list | nothing in the unit changed for 24 h (1 h once the session-end hook marked it ended); no work, secret or data inside |
| `worktrees` | linked git worktrees | clean, HEAD on a remote or merged into the main worktree, not locked, idle 24 h. Removed with `git worktree remove`, never forced; the branch stays |
| `build` | `node_modules`, `target`, `.next`, `.gradle`, `.turbo`, `dist`, `build`, `DerivedData`, `.dart_tool` and more | an identity marker proves what it is (`node_modules` next to `package.json`); the project has been idle 14 days; inside git it is ignored and holds no tracked file; `dist`/`build`/`out` only when git-ignored |
| `caches` | npm, Yarn, Bun, cargo registry, go-build, sccache, ccache, Gradle build cache, Homebrew, Playwright, and caches you add | over its size cap (5 GB each by default); least recently used first; nothing used in the last 24 h; Playwright keeps the newest build of every browser |
| `docker` | build cache unused for 72 h, dangling images older than 7 days | docker is installed and reachable. Unused tagged images are opt-in. Never volumes, never containers |
| `logs` | log files in the directories you list | gzip after 30 days (the copy is verified before the original goes), delete after 90; the newest 3 of every series always stay |
| `xcode` | macOS: idle `DerivedData`, old iOS DeviceSupport, simulator caches, simulators whose runtime is gone | unchanged 14 days; the newest 2 device-support versions stay; `xcrun simctl delete unavailable` |

Not built in, on purpose: the pnpm store, uv and pip caches (hard links and
paired files: use the tool's own `prune`), and anything on a remote machine.

## What is never deleted

The keep rules are the product. They are hard-coded, they cannot be switched
off in the configuration, and each one has a test that builds a fake tree and
proves the tree survives an applying run. → [docs/safety.md](docs/safety.md)

| Never | The rule (`KEEP <code>`) |
|---|---|
| anything outside the configured roots | `OUTSIDE-ROOT`: the real path, symbolic links resolved, must be strictly inside a root the plugin was given |
| a symbolic link's target | `SYMLINK`: links are never followed and never selected |
| system directories, the home directory itself, `~/Desktop` `~/Documents` `~/Downloads`, `~/.ssh` `~/.gnupg` `~/.aws` `~/.config`, toolchains, `/var/lib` (docker volumes, database servers), container and VM storage wherever it lives | `NEVER-PATH` |
| backups and archives | `NEVER-PATH`: by name. Not "the old ones": none |
| what you pinned | `PIN`: a glob in the configuration, or a `.hgc-keep` file in the directory |
| paths in use | `IN-USE`: a process has its working directory there, holds a file open there, runs a binary from there, or names the path on its command line. If the probe cannot run: `IN-USE-UNKNOWN`, and nothing is deleted |
| another filesystem | `MOUNT`: a mount point inside a candidate keeps the candidate |
| anything recent | `YOUNG`: one file newer than the minimum age keeps the whole unit. The floor is one hour; a configuration below it is refused |
| secrets | `PROTECTED`: `.env`, keys, certificates, keystores, credential files, by name |
| databases | `PROTECTED`: `*.db` `*.sqlite` `*.sql` `*.dump`, and the data directory of a database server (`PG_VERSION`, `ibdata1`) even inside build output |
| uncommitted or unpushed git work | `GIT-DIRTY` `GIT-UNPUSHED` `GIT-STASH` `GIT-OPERATION` `GIT-WORKTREES` `GIT-BARE`: modified or untracked files, commits on no remote-tracking ref, a stash, a rebase in progress, a bare repository. Checkouts of other version-control systems stay too: they cannot be checked |
| tracked files and untracked work inside a repository | `GIT-TRACKED` `GIT-VISIBLE`: only output that git ignores may go |
| what could not be checked | `UNKNOWN` `ERROR`: unreadable, too large, or a check failed. Fail closed |
| a suspiciously large plan | `BUDGET`: a plugin whose plan exceeds `maxDeletePerRun` is refused whole. A sudden huge candidate set is more likely a rule bug than garbage |
| remote state | no push, no fetch, no remote branch delete. There is no code path for it, and a test that says so |

Two things we will not claim. Processes of other users are invisible without
root, so on a shared machine run it as the user who owns the files. And
"least recently used" is read from access times; a filesystem mounted
`noatime` makes it "least recently written".

## Configuration

One JSON file, `.hgc.json`. `init` writes it with every default spelled out.
→ [docs/configuration.md](docs/configuration.md)

```json
{
  "roots": ["~/code", "~/work"],
  "minAge": "24h",
  "maxDeletePerRun": "100GB",
  "pins": ["~/code/keep-this/**"],
  "alarm": { "minFree": "20GB" },
  "plugins": {
    "build": { "idle": "14d" },
    "caches": { "cap": "5GB", "caps": { "npm": "2GB" } },
    "docker": { "images": "dangling" },
    "logs": { "dirs": ["~/work/logs"], "gzipAfter": "30d", "deleteAfter": "90d" }
  }
}
```

A key the tool does not know, a duration under the floor, a cap of zero, a
root that is `/` or `~/Documents`: each is an error with exit code 2, and
nothing runs. A typo in a cleanup rule must not quietly become a different
rule.

## Scheduling and reporting

```sh
holy-garbage-collection schedule install     # systemd user timer, launchd agent, or cron
holy-garbage-collection status
```

The scheduled run is `clean --apply` once a day at the lowest CPU and I/O
priority, and only for a configuration file that exists: a job that deletes
with nobody watching does not run on defaults. Each run leaves:

- one line: `OK hgc freed=1.84GB deleted=12 kept=40 errors=0 free=63.1GB`;
- `ALARM hgc free=8.2GB < 20GB (/)` and exit code 3 when the disk is still
  under the threshold afterwards, plus your `alarm.command` if you set one;
- one line per action in `actions.log`, one row per run in `runs.tsv`, the
  full last report as JSON. All three bound themselves.

→ [docs/scheduling.md](docs/scheduling.md)

## For AI agents

Agents make garbage in ways people do not: a fresh clone for every question,
a build directory per attempt, temp files in whatever directory they happen
to be in. And when a disk fills up they reach for the fastest command, not the
safest. `init` installs three things.

```sh
npx holy-garbage-collection init                  # config + SKILL.md + AGENTS.md section + hooks
npx holy-garbage-collection init --print-prompt   # a prompt for any other agent
```

**A place to put garbage.** A session-start hook creates
`.hgc/scratch/<session>`, exports it as `$HGC_SCRATCH`, and tells the agent to
keep temporary files there. A session-end hook marks it ended. The engine
collects it an hour later, with every keep rule: a scratch directory that
holds unpushed commits or a `.env` stays.

**A guard.** A pre-tool-use hook refuses the "cleanup" commands that destroy
work, and names the safe alternative:

```
[holy-garbage-collection] Blocked: git clean with -x/-X deletes ignored files: .env files, local configuration, databases, every cache. Use `git clean -fd` for untracked files, and `npx holy-garbage-collection scan` for build output.
```

Refused: recursive `rm` on `/`, `~`, `..`, `.git`, a top-level directory, or a
bare `"$VAR/"` that becomes `/` when the variable is empty; `git clean -x`;
`docker system prune --volumes`; `docker volume rm|prune`; `find / -delete`.
Ordinary deletes pass.

**The method**, as a skill and a short `AGENTS.md` section: measure before
deleting, dry run first, a `KEEP` line is a decision and not an obstacle,
report the summary line. It also tells the agent when this is **not** garbage
collection, so it stops and asks. → [skill/](skill), [docs/agents.md](docs/agents.md)

The hooks are for Claude Code. `hook <event>` runs one event from stdin for
any agent that can call a command.

## Examples

Four small, dependency-free examples in shell and Python. Each shows one rule
without the CLI, and has a `check.sh` that asserts what it claims.

```
$ examples/run-all.sh
OK     01-dry-run-first checks=4 wall=0s
OK     02-keep-rules checks=7 wall=3s
OK     03-lru-cap checks=5 wall=0s
OK     04-verify-after-delete checks=4 wall=0s
4/4 examples OK in 3s
```

| Example | Shows |
|---|---|
| [01-dry-run-first](examples/01-dry-run-first) | a cleaner whose default prints the plan, and the same plan applied |
| [02-keep-rules](examples/02-keep-rules) | young, in use, dirty git, unpushed git, secret: five reasons to keep, in 60 lines of shell |
| [03-lru-cap](examples/03-lru-cap) | a size cap with least-recently-used trimming that never takes what was used today |
| [04-verify-after-delete](examples/04-verify-after-delete) | a delete that "succeeds" and frees nothing, and the check that catches it |

## What we measured

One small fleet (a Linux orchestrator, two CI runners, one Mac, many parallel
agents), one inventory on one evening. This is what made us write the tool:

| Garbage | Measured |
|---|---|
| agent scratch directories on the orchestrator | 1,371 directories, 59 GB, on the day its disk reached 99% |
| the same directory a few hours after a first cleanup | 1,029 entries, 20 GB; 193 of them older than 24 h |
| shared cargo target directories | 52 GB in three directories |
| docker build cache on a CI runner with a 64 GB disk | 11.8 GB in 204 entries, 11.7 GB of it reclaimable |
| simulator data on the Mac | 39 GB |
| `du -x /` to depth 3 on the orchestrator | did not finish in 20 minutes |

What this tool freed on that fleet: **not measured yet**. A first dry run on
the orchestrator, with defaults and the home caches only, planned 8.0 GB (one
compiler cache at 12.9 GB against a 5 GB cap) and took 12 seconds on a busy
machine. More in [docs/field-notes.md](docs/field-notes.md), with what is
measured kept apart from what is not.

This is one fleet and one day. It tells you what to look for, not what you
will find.

## When this is not a good fit

- The disk is full of **data**: databases, media, backups, VM images. That is
  a capacity or retention decision for a person. This tool will keep all of it
  and tell you so.
- The machine is shared and the files are not yours.
- You want it to be aggressive. It is built to leave something behind rather
  than take something it should not. If a rule keeps a path you know is
  garbage, delete that path yourself, by name.
- Remote machines, VMs, cloud volumes: out of scope. It works on the machine
  it runs on.

## The family

Three tools, one idea: the costs that never fail are the ones that stay.

| | Guards | Against |
|---|---|---|
| [holy-trinity-testing](https://github.com/Eris-Margeta/holy-trinity-testing) | **proof** | a design that passes its tests and is still wrong |
| [holy-time-is-money](https://github.com/Eris-Margeta/holy-time-is-money) | **time** | waiting, and work done twice |
| **holy-garbage-collection** | **space** | what the work left behind |

They fit together. This tool's scheduled run is niced to idle so it never
competes for the wall time the second one protects, and it reports in one
line. Its keep rules are written the way the first one asks: every "never" is
a claim with a test that would fail if it stopped being true.

## Contributing

Corrections, counter-examples, new cache formats and field reports (with
numbers, in either direction) are welcome. A case where the tool wanted to
delete something it should have kept is the most valuable report there is.
See [CONTRIBUTING.md](CONTRIBUTING.md). Security: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Eris Margeta Kurdali
