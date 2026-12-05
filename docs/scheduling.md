# Scheduling and reporting

Garbage that is collected "when someone remembers" is collected when the
disk is full. A schedule turns a cleanup into a bound.

## Install

```sh
npm install -g holy-garbage-collection      # the job needs a copy that stays
holy-garbage-collection schedule install    # in the directory with .hgc.json, or with --config
```

| Platform | What is installed |
|---|---|
| Linux with systemd | a user timer: `~/.config/systemd/user/holy-garbage-collection.{service,timer}` |
| macOS | a launchd agent: `~/Library/LaunchAgents/io.github.eris-margeta.holy-garbage-collection.plist` |
| anything with cron | one marked line in your crontab (`--kind cron`) |

`schedule print` shows exactly what would be written, without writing it.
`--at 03:15` picks the time (default 04:30). `--no-enable` writes the files
and starts nothing.

Three decisions are built in:

- **A written configuration is required.** The job runs
  `clean --apply --config <absolute path>`. A job that deletes with nobody
  watching does not run on defaults or on whatever directory it starts in.
- **Idle priority.** systemd: `Nice=19`, `IOSchedulingClass=idle`. launchd:
  `ProcessType Background`, `LowPriorityIO`. A cleanup must never compete
  with the work the machine is for.
- **Missed runs happen later.** `Persistent=true`: a laptop that was asleep
  at 04:30 runs the job after waking.

A copy started with `npx` lives in a temporary cache that will be gone
tomorrow; `schedule install` refuses to point a job at it.

On a server, a user timer only runs while that user has a session, unless
lingering is on: `loginctl enable-linger $USER`.

Remove it: `holy-garbage-collection schedule uninstall`.

## What a run leaves

On stdout, one line per action and one summary line:

```
OK hgc freed=1.84GB deleted=12 kept=40 errors=0 free=63.1GB
```

| Starts with | Means |
|---|---|
| `OK hgc` | applied; every delete verified |
| `NOT OK hgc` | an action failed or could not be verified, or a plan was over the budget; exit code 1 or 4 |
| `DRY hgc` | a dry run: `would-free=` and `candidates=` |
| `ALARM hgc free=8.2GB < 20GB (/)` | free space is still under the threshold; exit code 3 |

In the state directory (`~/.local/state/holy-garbage-collection`):

| File | Holds |
|---|---|
| `actions.log` | one line per action of applying runs: time, `DELETED`/`GZIPPED`/`TRIMMED`/`RAN`/`ERROR`/`REFUSED`, bytes, plugin, path, reason |
| `runs.tsv` | one row per applying run: time, freed bytes, deleted, kept, errors, free before and after, seconds, exit code |
| `last-run.json` | the full report of the last applying run |
| `schedule.log` | stdout of scheduled runs (launchd and cron; systemd keeps it in the journal) |

The tool bounds its own files: a log over 5 MB moves to `<name>.1`,
replacing the previous one.

`holy-garbage-collection status` reads all of it back: free space against
the threshold, the schedule, the last runs, the total freed.

## The alarm

Collection is not capacity. When the disk is under `alarm.minFree` *after* a
run, garbage was not the problem, or not all of it, and a person needs to
know:

- the `ALARM` line and exit code 3 (the systemd unit shows as failed:
  `systemctl --user --failed`);
- `alarm.command`, if set: any program, started without a shell, with
  `HGC_ALARM` (the lines) and `HGC_FREE_BYTES` in its environment. Send it
  to whatever already wakes you.

```json
"alarm": { "minFree": "20GB", "command": ["/usr/local/bin/notify-send-team", "disk low"] }
```

## In CI

```yaml
- run: npx holy-garbage-collection doctor --no-schedule   # hooks and config are in order
```

and on self-hosted runners, as a step after the job or as the daily timer:

```sh
holy-garbage-collection clean --apply --quiet --config /etc/hgc.json
```

`--quiet` prints the summary line only, plus errors; `--json` prints the
whole report for a dashboard.
