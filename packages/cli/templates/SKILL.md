---
name: holy-garbage-collection
description: Free disk space safely on a development or CI machine, and stop leaving garbage behind. Use when a disk is full or nearly full, when a build or test fails with "No space left on device", when you are about to delete files, caches, node_modules, target directories, worktrees, docker images or logs to make room, when you finish a task that created temporary files or clones, or when the user asks to clean up, prune, or set up scheduled cleanup. Teaches measure first, delete only what is provably garbage, verify every delete, bound what grows.
---

# Holy Garbage Collection

Disks do not fill up with work. They fill up with what the work left behind:
scratch directories, worktrees of merged branches, dependency trees of
projects nobody opened for a month, caches that only grow. None of it fails.
It only costs space, so it stays, until the disk is full and everything fails
at once.

The dangerous moment is the cleanup. A full disk under time pressure is when
`rm -rf` gets pointed at the wrong directory. So the method is four things:
**measure first, delete only what is provably garbage, verify every delete,
bound what grows.**

## When this is not a good fit

Say so and stop if:

- the disk is full of data (databases, media, backups, VM images): that is a
  capacity or retention decision for a person, not garbage collection;
- the machine is not yours to clean (shared server, another user's files);
- one known file is the problem (a 40 GB core dump): name it and ask.

## The order of work

1. **Measure.** Where is the space, before deleting anything.
2. **Plan.** A dry run: what would go, and why everything else stays.
3. **Apply.** Only the plan. Every delete verified.
4. **Bound.** A cap or a schedule for whatever filled the disk, so it does not come back.

### 1. Measure

```sh
npx holy-garbage-collection status       # free space, last runs
npx holy-garbage-collection du <dir>     # largest children first, in parallel
```

Do not run `du -sh /` or `find /`: on a large disk they take longer than the
problem. `du <dir>` on one directory at a time, top down.

### 2. Plan

```sh
npx holy-garbage-collection scan            # never deletes
npx holy-garbage-collection scan --keeps    # plus one line per kept item, with the rule
npx holy-garbage-collection explain <path>  # every rule against one path
```

Read the plan. `WOULD` lines are what would go. A `KEEP` line names the rule
that protects a path:

| KEEP | Means | What to do |
|---|---|---|
| `YOUNG` | something under it changed recently | wait; it may be in use by a job you cannot see |
| `IN-USE` | a process has it open, runs from it, or names it | never delete; find the process |
| `GIT-DIRTY`, `GIT-UNPUSHED`, `GIT-STASH`, `GIT-BARE`, `GIT-VISIBLE` | work that exists only here | commit and push it, or tell the user; never delete |
| `PROTECTED` | a secret, database or state file by name | tell the user; never delete |
| `NEVER-PATH`, `OUTSIDE-ROOT`, `PIN` | not a place this tool deletes in | leave it |
| `ACTIVE-PROJECT` | the project around a build directory changed lately | leave it |
| `BUDGET` | the plan is suspiciously large | show the plan to the user before raising the limit |

A kept path is not a problem to work around. If the user wants it gone, they
decide; you do not delete it by hand to get past a rule.

### 3. Apply

```sh
npx holy-garbage-collection clean --apply
```

One line per action, then one summary line:
`OK hgc freed=1.84GB deleted=12 kept=40 errors=0 free=63.1GB`. Report that
line. `NOT OK`, or a non-zero exit, means a delete failed or could not be
verified: report it, do not retry blindly.

### 4. Bound

```sh
npx holy-garbage-collection init               # .hgc.json, this skill, hooks
npx holy-garbage-collection schedule install   # daily, at idle priority
npx holy-garbage-collection doctor             # exit 1 when collection is not set up
```

## Rules for your own behaviour as an agent

- **Use the session scratch directory.** In a repository with the hooks, each
  session gets `.hgc/scratch/<session>` (`$HGC_SCRATCH`). Temporary files,
  clones, downloads and throwaway builds go there, not into the repository
  root, the home directory or `/tmp`.
- **Clean up what you created, by its full name.** Before you finish, remove
  what you made outside the scratch directory, or list it in your result.
- **Never delete what you did not create** to make room. Not with `rm -rf`,
  not with a glob, not "it looks like a cache".
- **Never** `git clean -fdx` (it deletes `.env` files and local databases),
  `docker system prune --volumes`, `docker volume rm` (volumes are data),
  `rm -rf "$VAR/"` with a variable that may be empty. The hooks refuse these.
- **A dry run first, always.** Show the plan before applying it when a person
  is waiting for the result.
- **A full disk is not an emergency that suspends the rules.** It is exactly
  when they matter.
- **Report the number**: `freed=<size>` from the summary line, and free space
  before and after. Do not estimate.

## What is never deleted

By this tool, whatever the configuration says: anything outside the
configured roots; symbolic links' targets; paths in use by a process; files
newer than the minimum age (floor: one hour); git trees with uncommitted,
untracked or unpushed work; secrets and keys; database files and data
directories; backups and archives; docker volumes and containers; anything on
another filesystem; anything on a remote (no push, no remote branch delete).

## Reference

- Safety rules: https://github.com/Eris-Margeta/holy-garbage-collection/blob/main/docs/safety.md
- CLI: `npx holy-garbage-collection --help`
