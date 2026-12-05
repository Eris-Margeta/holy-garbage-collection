# Glossary

**Alarm.** Free space under `alarm.minFree` after a run. An `ALARM` line,
exit code 3, and `alarm.command`. Means: collection was not enough.

**Apply.** Carrying a plan out: `clean --apply`. Everything else is a dry
run.

**Batch.** A file-granular cache trim: many small files of one cache,
planned together, each verified, logged as one line.

**Budget.** `maxDeletePerRun`. A plugin whose plan is larger is refused
whole.

**Candidate.** A path a plugin proposes for deletion. Not yet a decision.

**Cap.** The size a cache is trimmed down to. A target, not a guarantee:
recently used entries stay even above it.

**Dry run.** A run that prints what it would do and does nothing. The
default.

**Fail closed.** When a check cannot be evaluated, the answer is "keep".

**Identity marker.** The file that proves what a directory is:
`package.json` next to `node_modules`, `Cargo.toml` next to `target`.

**In use.** A process has its working directory at or under the path, holds
a file open there, runs a binary from there, or names it on its command
line.

**Keep rule.** One of the checks every candidate must pass. Its code is the
first word of a `KEEP` line: `YOUNG`, `IN-USE`, `GIT-UNPUSHED`, …

**LRU.** Least recently used: the order in which a cache over its cap is
trimmed. Read from the later of access and modification time.

**Min age.** The time nothing under a candidate may have changed. Floor: one
hour.

**Pin.** A path the user declared never-garbage: a glob in `pins`, or a
`.hgc-keep` file.

**Plan.** The list of candidates that passed every keep rule. `scan` prints
it.

**Plugin.** The part that knows one kind of garbage and proposes candidates.
It does not decide and does not delete.

**Profile.** How strictly names inside a candidate are scanned. `strict` for
anything not proven recreatable; `recreatable` for output with an identity
marker.

**Recreatable.** Output that its own tool rebuilds from sources that are not
in it: a dependency tree, compiler output, a download cache.

**Root.** A directory you told the tool to work in. Nothing outside the
roots is a candidate of a root-based plugin.

**Scratch.** A directory for files that are meant to be thrown away. With
the hooks: one per agent session, `.hgc/scratch/<session>`.

**Series.** Log files that are one log over time: names that differ only in
digits. The newest of a series are never touched.

**Unit.** In `agent-scratch`: one direct child of a scratch directory, kept
or collected whole.

**Verify.** After a delete: the path is gone, and the bytes are counted.
After a compression: the copy decompresses to the same bytes.

**Weak name.** A directory name that is also an ordinary word (`dist`,
`build`, `out`). Only taken where git says it is ignored output.
