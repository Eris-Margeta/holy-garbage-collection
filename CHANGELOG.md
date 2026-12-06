# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-05

First release. Third of the family, after
[holy-trinity-testing](https://github.com/Eris-Margeta/holy-trinity-testing)
(proof) and
[holy-time-is-money](https://github.com/Eris-Margeta/holy-time-is-money)
(time): this one is about space.

### Fixed

- **Tests no longer depend on the host's docker.** Three CLI tests
  (`scan never deletes ...`, `--json: the whole report ...`, `status: ...`)
  expected one candidate but saw three on any machine with a reachable docker
  daemon (GitHub's ubuntu runners, Docker Desktop on a Mac): the default
  `docker` plugin correctly proposed `builder prune` and `image prune` next to
  the fixture's `node_modules`. The engine was right; the fixtures leaked host
  state. They now run with a PATH that hides `docker` and `podman`
  (`hermeticPath` in `test/helpers.ts`), with a regression test. No keep rule
  and no deletion behaviour changed.

### Added

- **The engine.** Plugins propose candidates; one engine runs every
  candidate through the same keep rules, fail closed, and only then deletes:
  re-check right before, in-process removal (no shell, no link followed, no
  other filesystem entered), verification that the path is gone, bytes
  counted, one log line per action, non-zero exit on any failure. One
  applying run at a time.
- **Keep rules**, hard-coded: `OUTSIDE-ROOT`, `SYMLINK`, `NEVER-PATH`
  (system directories, the home directory, personal files, credentials,
  toolchains, `/var/lib`, container and VM storage, backups and archives by
  name), `PIN`, `IN-USE` /
  `IN-USE-UNKNOWN`, `MOUNT`, `UNKNOWN`, `YOUNG` (floor: one hour),
  `PROTECTED` (secrets, databases, state files, checkouts of other
  version-control systems; two profiles), `GIT-BARE`, `GIT-DIRTY`,
  `GIT-UNPUSHED`, `GIT-STASH`, `GIT-OPERATION`, `GIT-WORKTREES`,
  `GIT-TRACKED`, `GIT-VISIBLE`, `GIT-LOCKED`, `CHANGED`, `BUDGET`.
- **Seven plugins:** `agent-scratch`, `worktrees`, `build`, `caches` (npm,
  Yarn, Bun, cargo registry and sources, go-build, sccache, ccache, Gradle
  build cache, Homebrew, Playwright, custom), `docker` (build cache and
  dangling images; never volumes or containers), `logs` (verified gzip, then
  delete; newest of every series kept), `xcode` (macOS).
- **Commands:** `scan` (never deletes), `clean [--apply]`, `du` (parallel,
  bounded), `explain <path>`, `status`, `schedule
  install|print|uninstall|status` (systemd user timer, launchd agent, cron;
  idle priority; requires a written configuration), `init`, `hooks
  install|uninstall|status`, `hook <event>`, `doctor`.
- **Configuration:** `.hgc.json`. Unknown keys and out-of-bounds values are
  refused (exit 2), never corrected.
- **Reporting:** one summary line per run (`OK hgc freed=… deleted=… kept=…
  errors=… free=…`), `--json`, an action log and a run ledger that bound
  themselves, a free-space alarm with exit code 3 and an optional command.
- **Agent integration:** a skill, an `AGENTS.md` section, a paste-in prompt,
  and Claude Code hooks: a scratch directory per session
  (`.hgc/scratch/<session>`, `$HGC_SCRATCH`), a session-end mark, and a
  guard that refuses the cleanup commands that destroy work (`rm -r` on `/`,
  `~`, `..`, `.git` or a bare variable; `git clean -x`; docker volume
  removal; `find / -delete`).
- **One package for npm and Bun** (`npx` and `bunx`), Node 18+, Bun 1.1+,
  Linux and macOS, no dependencies, no network.
- **Tests:** 79, with fake trees for every keep rule and every plugin.
  `npm run smoke`: the packed tarball under `npx`, `bunx` and `bunx --bun`.
- **Docs:** safety, plugins, configuration, scheduling, agents, the rules on
  one page, field notes, glossary. Four self-checking examples.
