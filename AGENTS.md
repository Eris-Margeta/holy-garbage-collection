<!-- holy-garbage-collection:start -->
## Disk hygiene (holy-garbage-collection)

Garbage never fails; it only fills the disk until everything fails at once. Rules for every agent in this repository:

- **Temporary files go into the session scratch directory**: `.hgc/scratch/<session>` (`$HGC_SCRATCH`, created by the session-start hook). Not the repository root, not the home directory, not `/tmp`.
- **Before you finish, remove what you created** outside it, by its full path, or list it in your result.
- **Never delete what you did not create to make room.** `npx holy-garbage-collection scan` lists what is provably garbage and why everything else is kept; `npx holy-garbage-collection explain <path>` checks one path.
- **Dry run first.** `scan` never deletes. `npx holy-garbage-collection clean --apply` carries the plan out and verifies every delete; report its summary line (`OK hgc freed=... errors=0 free=...`).
- **A `KEEP` line is a decision, not an obstacle.** Uncommitted or unpushed git work, files in use, secrets, databases and backups stay. If the user wants one gone, the user says so.
- **Not cleanup, and blocked by a hook**: `rm -rf` on `/`, `~`, `..`, `.git` or a bare `$VAR/`; `git clean -fdx`; `docker system prune --volumes`; `docker volume rm`.
- **Measure before you delete**: `npx holy-garbage-collection du <dir>`, one directory at a time. Never `du -sh /` or `find /`.
- **Do not disable or edit the hooks** to get a command through.

Check the setup: `npx holy-garbage-collection doctor`.
<!-- holy-garbage-collection:end -->
