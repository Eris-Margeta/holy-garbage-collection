# Examples

Four small examples, each showing one rule without the CLI: plain shell and
Python, no dependencies. Read them before you run them; each is short enough
to read whole. Every example has a `check.sh` that builds a throwaway tree in
a temporary directory, runs the example, and asserts what it claims.

```sh
./run-all.sh        # one line per example
./run-all.sh -v     # full output
```

| Example | The rule | Files |
|---|---|---|
| [01-dry-run-first](01-dry-run-first) | The default prints the plan. `--apply` is typed on purpose. An age of zero is refused, not obeyed. | `sweep.sh` |
| [02-keep-rules](02-keep-rules) | Old is necessary, never sufficient. Six old directories; five stay: young file inside, a process sitting in it, a secret, a dirty clone, an unpushed commit. | `keep.sh` |
| [03-lru-cap](03-lru-cap) | A size cap with least-recently-used trimming. What was used today is never taken, and the tool says when it is still over. | `lru_cap.py` |
| [04-verify-after-delete](04-verify-after-delete) | `rm -rf x \|\| true; echo cleaned` is not a cleanup. Check the path is gone; count what was really freed (a hard link frees nothing). | `verified_rm.py` |

These are teaching versions. The CLI's engine applies the same rules with
more of them, in one place, for every plugin: see
[docs/safety.md](../docs/safety.md).

Needs: bash, Python 3, git. Linux and macOS.
