# Security

## Reporting

Please report security problems privately to **eris.margeta@gmail.com**, or
through GitHub's "Report a vulnerability" on this repository. Do not open a
public issue for them. You will get an answer as soon as we can give one; we
do not promise a response time.

A way to make this tool delete something outside its keep rules (a path
outside the roots, a path through a symbolic link, a file in use, work in a
git repository) is a security problem, and is treated as one.

## What the CLI does on your machine

So you can judge the exposure yourself:

- **`scan`, `clean` (without `--apply`), `du`, `explain`, `status`,
  `doctor`** read directory listings and file metadata under the roots and
  the known cache locations, read the list of running processes and their
  open files (`/proc` on Linux; `lsof` and `ps` on macOS), and run read-only
  `git` commands (`status`, `ls-files`, `rev-list`, `worktree list`) in
  repositories they find. They delete nothing and write nothing.
  `GIT_OPTIONAL_LOCKS=0` is set so that even `git status` writes nothing.
- **`clean --apply`** deletes the planned files and directories in-process
  (no shell), runs `git worktree remove` (never `--force`) for planned
  worktrees, and, when the docker and xcode plugins have something to do,
  runs `docker builder prune`, `docker image prune` and
  `xcrun simctl delete unavailable`. It writes an action log, a run ledger
  and a lock file to its state directory
  (`~/.local/state/holy-garbage-collection`).
- **The contents of your files are not read**, with these exceptions: the
  configuration file, the small session marker files the hooks wrote, a log
  file while it is being compressed, and whatever the read-only git commands
  read. Names of files appear in the report and the action log; the log may
  therefore contain path names you consider private.
- **`alarm.command`** runs the program you configured, without a shell,
  with your privileges.
- **`schedule install`** writes a systemd user unit and timer, a launchd
  agent, or one crontab line, for the current user. It never asks for
  root.
- **`init` / `hooks install`** write `.hgc.json`, `SKILL.md`, a marked
  section in `AGENTS.md`, a line in `.gitignore`, one script under
  `.claude/hooks/` and three entries in `.claude/settings.json`, in the
  directory you name.
- **The hooks** read the command an agent is about to run and may refuse
  it. They create `.hgc/scratch/<session>` and remove it only when it is
  empty. They run nothing and send nothing.
- **No network access**, no telemetry, no runtime dependencies. Nothing is
  pushed to or fetched from a git remote.

Do not run it as root unless you mean to: the keep rules are the same, but
the roots you configure are then the only thing between it and every user's
files.

## The examples

The example scripts are meant to be read before they are run. They create
temporary directories, start one short-lived process, and delete only inside
directories they created themselves.

## Supported versions

The latest released version.
