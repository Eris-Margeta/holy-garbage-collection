# Agents: scratch, guard, method

Coding agents produce garbage differently from people. A person clones a
repository once and works in it for a month. An agent clones it into a temp
directory to answer one question, builds it, and its session ends. Twenty
agents do that in parallel, all day. Nothing fails. The disk fills.

And agents clean differently too. Told "the disk is full", an agent reaches
for the command that frees the most, fastest. That is how `git clean -fdx`
deletes a `.env`, and how `rm -rf "$DIR/"` with an empty `$DIR` deletes a
machine.

So the agent integration has three parts: a place to put garbage, a guard
on the dangerous commands, and the method in writing.

```sh
npx holy-garbage-collection init      # all three, plus .hgc.json
npx holy-garbage-collection doctor    # exit 1 when any of it is off
git add .claude AGENTS.md .hgc.json .gitignore && git commit -m "Disk hygiene for agents"
```

Commit `.claude/settings.json` and `.claude/hooks/`: then every session in
every clone starts with the hooks on.

## 1. A place to put garbage

**The problem.** Temp files land wherever the agent happens to be: the
repository root, `$HOME`, `/tmp`. Afterwards nobody can tell a leftover from
a file that matters, so nobody deletes anything.

**The fix.** The `SessionStart` hook creates `.hgc/scratch/<session id>` in
the project, writes a small marker file into it, and exports the path as
`HGC_SCRATCH` for the session's shell commands. The agent is told, at the
start of every session, resume and compaction:

```
## Disk hygiene (holy-garbage-collection)

- Scratch for this session: `/repo/.hgc/scratch/8f3a…` (also `$HGC_SCRATCH`). Temporary files, clones,
  downloads and throwaway builds go there, not into the repository, the home directory or /tmp.
- Before you finish: remove what you created outside the scratch directory, or name it in your result.
- Never free space by guessing. `npx holy-garbage-collection scan` lists what is provably garbage …
- Not cleanup: `rm -rf` on a path you did not create, `git clean -fdx`, `docker system prune --volumes` …
- Free space here: 63.1 GB (41%).
```

The `SessionEnd` hook marks the directory as ended. If it is empty it is
removed on the spot (the only thing a hook ever deletes: an empty directory
it created itself). Otherwise the `agent-scratch` plugin collects it one
hour later, on the next scheduled run, **with every keep rule**: a session
that left unpushed commits, a `.env`, or a database file in its scratch
directory keeps that directory, and `scan --keeps` says why.

There is one deletion path. The hook does not have a faster, less careful
one.

`.hgc/` belongs in `.gitignore` (`init` adds it). If it is not ignored, git
sees the scratch directory as untracked work, and so does the engine: it is
kept.

## 2. The guard

**The problem.** The commands that free the most space are the ones that
cannot tell garbage from work.

**The fix.** A `PreToolUse` hook on shell commands. It refuses:

| Command | Why |
|---|---|
| `rm -r` on `/`, `/*`, `~`, `$HOME`, `..`, a top-level or system directory | no explanation needed |
| `rm -r` on `~/Documents`, `~/.ssh`, `~/.config`, `~/Library` … | personal files, credentials, toolchains |
| `rm -r` on `.git` | the history |
| `rm -r "$VAR/"` or `"$VAR"/*` with a bare variable | empty variable, and the target is `/`. Write `"${VAR:?}/"*`: that form passes |
| `git clean` with `-x` or `-X` and `-f` | deletes ignored files: `.env`, local config, local databases |
| `docker system prune --volumes`, `docker volume prune`, `docker volume rm` | volumes are data |
| `find /` or `find ~` with `-delete` or `-exec rm` | walks everything |

The agent gets the reason and the alternative:

```
[holy-garbage-collection] Blocked: rm -r on a bare variable ($BUILD_DIR) that expands to "/" when it is empty; write ${BUILD_DIR:?} ($BUILD_DIR/*).
This is not a safe way to free space. What is safe:
  npx holy-garbage-collection scan            # what is provably garbage, and why the rest is kept
  npx holy-garbage-collection explain <path>  # every keep rule against one path
  npx holy-garbage-collection clean --apply   # delete it, verified
If you created the path yourself in this session, delete exactly that path by its full name.
```

Everything else passes: `rm -rf node_modules`, `rm -rf /tmp/job-123`,
`git clean -fd`, `docker builder prune`, `find . -name '*.pyc' -delete`.
The guard is a short list of commands that are never cleanup, not a sandbox.
It reads command lines; it does not run or rewrite them.

A hook that fails must not break a session: on any internal error the hooks
exit 0 and let the command through.

Switch a part off for one repository, in `.hgc.json`:

```json
{ "hooks": { "guard": false, "scratch": false } }
```

`doctor` reports a guard that is off as a failure.

## 3. The method

`init` writes the skill to `.claude/skills/holy-garbage-collection/SKILL.md`
and a short section into `AGENTS.md` (between markers, so running `init`
again updates it in place). In short:

- measure before deleting: `du <dir>`, one directory at a time;
- dry run first: `scan`, read the plan;
- a `KEEP` line is a decision, not an obstacle;
- `clean --apply`, and report its summary line;
- never delete what you did not create, to make room;
- a full disk does not suspend the rules.

And when this is **not** garbage collection (the disk is full of data, the
files are someone else's), the skill tells the agent to say so and stop.

For an agent without skills or hooks: `init --print-prompt` prints the same
method as a prompt to paste.

## Other agents

The hooks are written for Claude Code's hook events. The runtime is one
self-contained file, and the CLI can run any event from stdin:

```sh
echo '{"tool_name":"Bash","tool_input":{"command":"git clean -fdx"}}' | holy-garbage-collection hook pre-tool-use
# exit 2, reason on stderr
```

Wire `hook session-start`, `hook pre-tool-use` and `hook session-end` to
whatever your agent calls before a command and around a session.

## What the hooks cost

Each hook is one Node process that reads a small JSON object and, at most,
creates a directory. No scan, no walk, no network. The session-start text is
under 1,600 characters. Wall time per call: not measured on your machine;
on ours it is the start-up time of Node.
