# Field notes

What we measured, on what, and what we did not. Estimates are kept apart
from measurements. Nothing here is a promise about your machines.

## The fleet

One small fleet: a Linux orchestrator that runs many coding agents in
parallel, two CI runners (a VM and a container), one Mac for mobile builds.
One inventory, taken on one evening with `df`, `du -xs` and each tool's own
listing commands, read-only.

## What filled the disks (measured)

| Where | What | Size |
|---|---|---|
| orchestrator | agent scratch directories on the day the disk reached 99% | 1,371 directories, 59 GB |
| orchestrator | the same directory some hours after a first manual cleanup | 1,029 entries, 20 GB; 193 older than 24 h |
| orchestrator | three shared cargo target directories | 25 + 14 + 13 = 52 GB |
| orchestrator | Go build cache | 13 GB |
| orchestrator | compiler cache (sccache) | 7 GB |
| CI runner (64 GB disk) | docker build cache | 204 entries, 11.8 GB, 11.7 GB reclaimable |
| CI runner (64 GB disk) | docker images | 6 images, 0.8 GB, none in use |
| second CI runner | docker images | 5 images, 2.5 GB, none in use |
| Mac | simulator data | 39 GB |
| Mac | per-job build directories of finished jobs | about 12 GB |

On the CI runner, the docker build cache was the whole difference between
what `du` saw and what `df` reported: 13 GB that no directory listing showed.

## What measuring cost (measured)

- `du -x /` to depth 3 on the orchestrator: did not finish in 20 minutes.
- `du` of the worktree directory alone: did not finish in 15 minutes.

This is why `holy-garbage-collection du` measures one directory's children,
in parallel, with a bound, and why the scheduled run is at idle priority.

## What the first cleanups looked like (observed, not measured)

Before this tool that fleet had several separate cleaners: a scratch reaper,
a worktree reaper, a cache cap on one runner, a simulator cleanup on the
Mac, a filesystem trim. Each had its own idea of "old" and "in use". Three
observations shaped the design:

- **One of them had silently stopped.** A timer had expired four days
  earlier and nothing said so. → `doctor` fails when no schedule is
  installed, and when the last run had errors.
- **One only ran when the disk was already 75% full**, so on a disk at 67%
  it never ran, and the garbage aged in place. → collection runs on a
  schedule, not on a threshold; the threshold is for the alarm.
- **"In use" was decided separately in each**, from the names of running
  services in one, from working directories in another. → one engine, one
  in-use snapshot, the same rules for every plugin.

## This tool on that fleet

| | |
|---|---|
| first dry run on the orchestrator, defaults, home caches only | planned 8.0 GB: one compiler cache at 12.9 GB against its 5 GB cap. A second cache was over its cap too (6.0 GB) and was kept: everything in it had been used in the last 24 hours |
| wall time of that dry run | 12 seconds, on a machine with a load average of 18; the walk read about 30,000 to 40,000 files per second |
| dry run of `agent-scratch` over the orchestrator's real scratch directory, a few hours after the manual cleanup | 1,047 entries judged in 60 seconds (same busy machine). 166 would go. 881 kept: 832 young, 14 with uncommitted git work, 9 with unpushed commits, 4 holding a bare repository, 8 in use by a process, 4 with a protected name, 5 named like a backup, 5 that could not be checked |
| what those 166 were worth | 33 MB. The large old directories were already gone; what a daily run finds after a cleanup is small. The 59 GB were the result of never running one |
| space freed by applying runs | **not measured yet** |
| estimate made from the inventory, before the tool existed | about 40 GB on the orchestrator, 12.5 GB on one runner, 17 GB on the Mac. An estimate from directory sizes, not a result |

When applying runs have a few weeks of ledger behind them, the measured
numbers go here, next to the estimate, whichever way they turn out.

## Things that surprised us

- **A cache can be over its cap and correctly untouched.** "Over the cap" and
  "has entries nobody used today" are different conditions. A cap is a
  target the trim approaches from the old end; it never takes what a running
  build reads.
- **Dependency trees fail a strict secret scan.** Packages ship test
  certificates, test keys and index databases. One name scan for everything
  would mean no `node_modules` is ever collected. Hence two profiles, and
  the stricter one for anything whose identity is not proven.
- **A "merged" worktree is not always pushed, and need not be.** The commits
  of a merged branch live in the main worktree. What must not be lost is a
  commit that is reachable only from the worktree: a detached HEAD.
- **Creating directories under `/proc` never returns in Node.** A recursive
  `mkdir` there spins instead of failing. Found by a test; the hooks are
  never pointed there, and an agent host gives every hook a timeout.

## Reporting your own

Numbers from other machines, in either direction, are the most useful
contribution. Use the "Field report" issue template. Remove names, host
names and paths.
