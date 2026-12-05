You are going to free disk space on this machine without losing anything, and
then keep it from filling up again. Work in this order and do not skip the
dry run.

1. Measure. Run `npx holy-garbage-collection status`, then
   `npx holy-garbage-collection du <directory>` on the largest directory, top
   down, until you know where the space is. Do not run `du -sh /` or
   `find /`.

2. Plan. Run `npx holy-garbage-collection scan --keeps` in the repository (or
   with `--root <dir>` for each directory that holds projects). It deletes
   nothing. Tell me, in a short list: what would be deleted and how much it
   frees, and the three largest things that are kept and the rule that keeps
   each (`YOUNG`, `IN-USE`, `GIT-UNPUSHED`, `PROTECTED`, ...). If most of the
   space is data (databases, media, backups, VM images), say that this is not
   garbage and stop: that is my decision.

3. After I agree, run `npx holy-garbage-collection clean --apply`. Give me
   its summary line and the free space before and after. If it prints
   `NOT OK` or exits non-zero, show me the ERROR lines and stop.

4. Bound what filled the disk: `npx holy-garbage-collection init` writes
   `.hgc.json`, the agent skill and the hooks; set a cache cap or add a log
   directory there if that is what grew; then
   `npx holy-garbage-collection schedule install` and
   `npx holy-garbage-collection doctor`.

Rules while you work: never delete a path you did not create in this session
by hand; a KEEP line is a decision, not something to work around; never run
`git clean -fdx`, `docker system prune --volumes`, `docker volume rm`, or
`rm -rf` on a path built from a variable that may be empty; uncommitted or
unpushed git work, files in use, secrets, databases and backups stay unless I
name them; report measured numbers only.
