# Safety: the keep rules

A cleaner is judged by what it does on its worst day: a full disk, a wrong
path in a config file, a build running in the directory it wants to remove.
This chapter is the complete list of what holy-garbage-collection will not
do, how each rule is decided, and how each is tested.

## The shape

```
plugin ──proposes──▶ candidate ──every keep rule──▶ delete │ KEEP <code>
                                                        │
                              --apply:  re-check ─▶ remove ─▶ verify ─▶ log
```

A plugin never deletes. It returns candidates: a path, why it qualifies, the
root it must be inside, a minimum age, and a profile. One engine runs every
candidate through the same rules, in the order below. The first rule that
objects keeps the candidate and names itself. **A rule that cannot be
evaluated, because a call failed or a directory could not be read, keeps the
candidate.** There is no configuration that turns a rule off.

## Dry run is the default

`scan` cannot delete: it has no `--apply`. `clean` deletes only with
`--apply`. `schedule install` writes a job that passes `--apply`, and refuses
to do so without a configuration file that exists.

## The rules, in order

### 1. `SYMLINK`
A candidate that is a symbolic link is kept. Links are never followed: not
when measuring, not when deleting. A link *inside* a tree that is deleted is
removed as a link; its target is not touched.

### 2. `OUTSIDE-ROOT`
The candidate's path is resolved (every directory above it, through any
symbolic link) and must be strictly inside the root its plugin was given.
The root itself is never a candidate. `..` and links that lead out of the
root do not get around this, because the check is on the resolved path.

### 3. `NEVER-PATH`
Places nothing is ever deleted from, whatever the roots say:

- top-level directories, and system locations: `/usr`, `/etc`, `/boot`,
  `/var/lib` (docker volumes, PostgreSQL, MySQL), `/var/log`, `/System`,
  `/Library`, `/Applications` and the rest of that list;
- the home directory itself; `~/Desktop`, `~/Documents`, `~/Downloads`,
  `~/Pictures`, `~/Movies`, `~/Music`; `~/Library` except
  `Developer/Xcode/DerivedData`, `Developer/Xcode/iOS DeviceSupport`,
  `Developer/CoreSimulator/Caches` and `Caches`;
- credentials and application data: `~/.ssh`, `~/.gnupg`, `~/.aws`,
  `~/.kube`, `~/.docker`, `~/.config`, `~/.local/share`, and more;
- toolchains: `~/.rustup`, `~/.nvm`, `~/.cargo/bin`, `~/.bun/bin`, `~/.pyenv`
  and more. Recreatable, but never by accident;
- container and virtual-machine storage, wherever its data root was moved
  to: `…/docker/overlay2`, `…/docker/volumes`, `…/containerd/…`,
  `…/containers/storage`, `…/libvirt/images`. A `node_modules` inside an
  image layer is part of an image;
- **backups and archives, by name**: any path component from the root down
  that says `backup`, `archive` or `bak`, or ends in `.bak`, `.orig`, `.old`.
  The rule is not "keep the newest backup". It is "a backup is not garbage".

The same list refuses a *root*: `/`, a system directory, `~/Documents` as a
root is a configuration error.

### 4. `PROTECTED` (the candidate's own name)
See rule 9; it is applied to the candidate's name first.

### 5. `PIN`
A glob in `pins`, or a file named `.hgc-keep` in the candidate or in any
directory between it and the root.

### 6. `IN-USE` and `IN-USE-UNKNOWN`
Before planning, and again right before deleting, the engine takes a
snapshot of every process it can see: working directory, open files, the
running binary, the command line. On Linux from `/proc`; on macOS from
`lsof` and `ps`. A candidate is kept when any of them is at or under its
path. The tool's own command line, and its callers', do not count.

If the snapshot cannot be taken (`lsof` missing, `/proc` not mounted),
nothing can be proven unused: every candidate is kept as `IN-USE-UNKNOWN`,
and `doctor` fails.

Limit: without root, processes of other users are not visible. Run the tool
as the user who owns the files.

### 7. `MOUNT`
The walk stays on the candidate's filesystem. A directory on another device
is not entered, and its presence keeps the whole candidate. The remover
checks the device again for every directory it enters.

### 8. `UNKNOWN`
The walk has a bound (one million entries). A tree that exceeds it, or holds
a directory that cannot be read, or an entry that vanished mid-walk, is
kept: its age and contents are not known. The same code covers a repository
git itself cannot read (a damaged clone, a worktree whose main repository is
gone): what it holds cannot be checked, so it stays. Any other check that
fails is `ERROR`: also kept, and the run exits 1.

### 9. `YOUNG`
The newest modification time of anything under the candidate, directories
included, must be older than the rule's minimum age. One fresh file anywhere
keeps everything. No age rule can be configured below **one hour**
(`build` and `logs`: one day); a lower value is a refused configuration, not
a clamped one.

### 10. Git inside the candidate: `GIT-BARE`, `GIT-DIRTY`, `GIT-UNPUSHED`, `GIT-STASH`, `GIT-OPERATION`, `GIT-WORKTREES`
A **bare** repository inside a candidate keeps it (`GIT-BARE`): it has no
working tree to be clean and, cloned bare, no remote-tracking refs, so
whether its commits exist anywhere else cannot be told from here.


Every git repository found inside a candidate must hold nothing that exists
only there:

- no modified, staged or untracked (not ignored) file;
- no commit on a local branch, tag or `HEAD` that is on no remote-tracking
  ref. A repository with no remote keeps everything it has;
- no stash;
- no rebase, merge, cherry-pick, revert or bisect in progress;
- no other worktrees hanging off it.

All of it is read locally (`GIT_OPTIONAL_LOCKS=0`, so not even the index is
rewritten). Nothing is fetched: "on a remote" means "on a remote-tracking ref
in this clone".

### 11. `PROTECTED`
A scan of every name inside the candidate, with one of two profiles.

**strict** (scratch, worktrees, logs: anything not provably recreatable):

- secrets: `.env`, `.env.*` (not `.env.example`), `*.pem`, `*.key`, `*.p8`,
  `*.p12`, `*.jks`, `*.keystore`, `id_rsa*`, `id_ed25519*`, `.netrc`,
  `.npmrc`, `credentials*`, `secrets.*`, directories `.ssh` `.gnupg` `.aws`;
- data: `*.db`, `*.sqlite*`, `*.sql`, `*.dump`, `*.rdb`, `*.tfstate`, and the
  markers of a database server's data directory (`PG_VERSION`, `ibdata1`);
- backups by name.

In both profiles: a `.hg`, `.svn`, `.jj`, `.bzr` or `CVS` directory. This
tool can prove a git tree clean and pushed; for other version-control
systems it cannot, so their checkouts stay.

A hit on a file that git **tracks** in a clean, pushed clone inside the
candidate does not count: that file exists on the remote.

**recreatable** (only for candidates with an identity marker, see
[plugins](plugins.md)): database data-directory markers and state files only.
Dependency trees and caches legitimately contain `index.db` and test `*.pem`
files; under the strict scan no `node_modules` could ever be collected.

This is a name scan. It errs toward keeping: a scratch directory with a
`test.sqlite` fixture stays until you remove it by hand.

### 12. Git around the candidate: `GIT-TRACKED`, `GIT-VISIBLE`
A candidate inside a working tree must be output that git ignores: no tracked
file in it (`GIT-TRACKED`: a committed `dist/` is source), and nothing
`git status` would show (`GIT-VISIBLE`: untracked and not ignored may be
work). For a worktree candidate the rule is rule 10 applied to the worktree,
with "merged into the main worktree's HEAD" accepted in place of "pushed".

### 13. `BUDGET`
After the rules, the sum of one plugin's plan is compared with
`maxDeletePerRun` (100 GB by default). Over it, the plugin's whole plan is
refused (exit code 4) and nothing of it is deleted. A sudden huge candidate
set is more likely a rule bug or a wrong root than garbage; a person looks
first, then raises the limit.

## Applying

1. **Lock.** One applying run at a time.
2. **Re-check.** The process snapshot is taken again. For each item: is it
   still the same inode, not modified since the plan (`CHANGED`), not in use?
3. **Remove.** In-process: `lstat`, `unlink`, `rmdir`. No shell, no glob, no
   `rm`. Worktrees: `git worktree remove` without `--force`, so git's own
   refusal of a dirty worktree is a second lock.
4. **Verify.** The path must be gone. If it is not, that is an `ERROR` line
   and exit code 1.
5. **Count.** Bytes freed are allocated blocks. A hard-linked file counts
   once, and only when every one of its links is inside what was removed: a
   file that also lives elsewhere frees nothing.
6. **Log.** One line per action in `actions.log`. File-granular cache trims
   log one line per cache with `entries= verified= skipped= failed=`, and one
   `ERROR` line per file that failed.

## What is never touched at all

- **Remote state.** There is no push, fetch, pull, remote branch delete or
  forced operation anywhere in the code. A test reads the compiled sources
  and fails if one appears.
- **Branches.** A removed worktree's branch stays.
- **Docker volumes and containers.** The docker plugin can build exactly
  three command lines; a test enumerates them.

## How it is tested

`packages/cli/test/never.test.ts` builds a fake tree for each rule above,
runs the engine with `--apply`, and asserts the tree is still there, with the
expected `KEEP` code. `plugins.test.ts` does the same per plugin. Processes
for the in-use rule are real child processes. The mount rule is tested by
telling the walk the tree belongs on another device, because a test cannot
mount a filesystem.

If you find a path this tool wanted to delete and should not have: that is
the most valuable bug report this project can get. See
[CONTRIBUTING](../CONTRIBUTING.md).
