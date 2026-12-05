# The rules

The method on one page. Each rule links to the chapter that explains it.

## Eight rules

1. **Measure first.** Know where the space is before deleting anything: one
   directory at a time, largest first. Never `du -sh /`.
   → `holy-garbage-collection du`, [scheduling](scheduling.md)
2. **Dry run is the default.** A cleaner prints its plan unless told to
   apply it. A scheduled cleaner runs only on a written configuration.
   → [safety](safety.md#dry-run-is-the-default)
3. **Garbage is proven, not guessed.** An identity marker (`node_modules`
   next to `package.json`), git saying "ignored", a tool that treats a
   missing cache entry as a miss. A name alone proves nothing.
   → [plugins](plugins.md#build)
4. **Every keep rule, every candidate, fail closed.** A rule that cannot be
   evaluated means keep. → [safety](safety.md#the-rules-in-order)
5. **Never by age alone.** Old is necessary, never sufficient: old *and*
   unused *and* holding no work, no secret, no data.
   → [safety](safety.md#9-young)
6. **Verify every delete.** Re-check right before, confirm gone right
   after, count the bytes, one log line, non-zero exit on any failure.
   → [safety](safety.md#applying)
7. **Bound what grows.** Every cache has a cap, every log a retention,
   every scratch directory an owner and an age limit. Collection runs on a
   schedule. → [plugins](plugins.md#caches), [scheduling](scheduling.md)
8. **An alarm for what collection cannot fix.** A disk still under the
   threshold after a run is a capacity problem; a person hears about it.
   → [scheduling](scheduling.md#the-alarm)

And one for agents: **put temporary files where they can be recognised
later.** A scratch directory per session; clean up what you created, by its
full name. → [agents](agents.md)

## What is never deleted

| Never | Because |
|---|---|
| anything outside the configured roots | the tool works where you told it to, nowhere else |
| a link's target | a link says nothing about what it points to |
| a path in use | "old" and "unused" are different facts |
| uncommitted or unpushed git work | it exists nowhere else |
| secrets and keys | they cannot be rebuilt |
| databases and their data directories | data is not output |
| backups and archives | their whole purpose is to be old and untouched |
| anything on another filesystem, anything on a remote | not ours |
| what could not be checked | no proof, no delete |

## Checklist for a machine

```
[ ] `du` has been run top-down; the three largest directories are known
[ ] `scan` has been read: the WOULD lines, and the largest KEEP lines with their rule
[ ] there is a .hgc.json with roots, not "/" and not the whole home directory unless meant
[ ] every cache that matters has a cap (plugins.caches.cap / caps / custom)
[ ] log directories are listed (plugins.logs.dirs) or rotated by something else
[ ] agents: `init` has been run; .hgc/ is in .gitignore; hooks are committed
[ ] `schedule install` has been run from an installed copy, not from npx
[ ] alarm.minFree is set to a number that leaves time to react
[ ] `doctor` exits 0
[ ] someone reads the ALARM (alarm.command, or the failed unit)
```
