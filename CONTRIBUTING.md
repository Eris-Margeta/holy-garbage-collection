# Contributing

Thank you for considering it. This repository is a cleaner whose main
feature is what it refuses to delete, a set of small examples, and the
method written down. Contributions to all three are welcome.

## What is most useful

- **Wrong deletes.** A path the tool planned to delete, or deleted, that it
  should have kept. This is the most valuable report there is, and it is
  fixed first. Use the "Wrong delete" issue template.
- **Field reports.** You ran it on real machines and measured: what filled
  the disk, what was freed, what was kept that you expected to go. Numbers
  in either direction. Use the "Field report" template.
- **Caches and artefacts.** A cache or a build directory the tool does not
  know. For a cache, say how its tool behaves when an entry is missing;
  that decides whether it can be built in at all.
- **Keep rules that keep too much**, with the tree that shows it.
- **Corrections.** Anything stated here that is wrong or overstated.

## Ground rules

1. **A new way to delete needs a new way to refuse.** Every plugin and every
   rule change comes with fake-tree tests for both directions: what is
   taken, and what must survive an applying run. A pull request that widens
   what is deleted without a test of what is kept will not be merged.
2. **Fail closed.** If a check can fail (a command, a read), failing means
   keep. Never the other way.
3. **Plugins propose, the engine decides.** No plugin deletes, and no plugin
   re-implements a keep rule.
4. **No shell, no network, no dependencies.** Deletes are in-process. The
   only programs run are `git` (read-only, plus `worktree remove`), `docker`
   and `xcrun` with fixed arguments, and the user's own `alarm.command`.
5. **Numbers only where measured.** Say how: what was measured, on what. If
   you did not measure it, write "not measured". No "frees up to N GB".
6. **Plain language.** Short sentences. Each rule as: what goes wrong, the
   rule, how it is checked.
7. **Nothing private.** No company names, host names, internal paths, or
   people's names in examples, tests and reports. Anonymise before pasting.

## Working on the CLI

```sh
cd packages/cli
npm ci
npm test          # builds, then runs the test suite with node --test
```

(`npm test` in the repository root does the same.)

- TypeScript, Node 18+, no runtime dependencies. Please keep it that way.
- Tests build their trees in the system temporary directory, with a fake
  home directory and a fake state directory. No test may touch the real
  home directory, and none may depend on what is installed on the machine:
  docker and xcrun are small fake scripts.
- `test/never.test.ts` holds one test per keep rule. `test/plugins.test.ts`
  holds each plugin's "takes this, leaves that".
- Ages in tests are set with `utimes`, never with `sleep`.
- `skill/` is the source of truth for the agent files; `npm run build`
  copies them into `packages/cli/templates/`. Edit them in `skill/`.
- After changing the hook runtime, run `node dist/src/cli.js init ../..`:
  the copy under `.claude/hooks/` in this repository is checked in CI.

## Working on the examples

```sh
examples/run-all.sh        # one line per example
examples/run-all.sh -v     # full output
```

Every `examples/NN-name/` has a `check.sh` that exits non-zero when the
behaviour it claims does not hold. No dependencies beyond bash, Python 3 and
git. Examples delete only inside directories they created.

## Pull requests

- One topic per pull request.
- Say what you ran and what it printed.
- New claims in the docs come with their measurement, or with "not measured".

By contributing you agree that your contribution is licensed under the MIT
license of this repository.
