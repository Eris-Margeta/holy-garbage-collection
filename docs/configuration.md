# Configuration

One JSON file. The first of these that exists is used:

1. `--config <file>`
2. `$HGC_CONFIG`
3. `./.hgc.json`
4. `~/.config/holy-garbage-collection/config.json`
5. no file: built-in defaults, with the current directory as the only root.

`holy-garbage-collection init` writes `.hgc.json` with every default spelled
out. Relative paths in the file resolve against the file's directory; `~` is
the home directory.

## Refused, not corrected

A configuration that is wrong is an error with exit code 2. Nothing runs.

- an unknown key, at any level (`"minage"`, `"plugins": {"cache": …}`);
- a duration under its floor, a size under 1 MB, a count under its minimum;
- a root that does not exist, is `/`, a system directory, or personal files;
- a file that is not valid JSON.

Values are never clamped to the nearest allowed one. A cleanup rule that
means something other than what you wrote is worse than no run.

## Top level

| Key | Default | Meaning |
|---|---|---|
| `roots` | `["."]` | Directories the root-based plugins (`agent-scratch`, `worktrees`, `build`) search. Nothing outside them is a candidate of those plugins. `--root` on the command line replaces them. |
| `minAge` | `"24h"` | The age rule `explain` uses. Floor: `1h`. Each plugin has its own age setting. |
| `maxDeletePerRun` | `"100GB"` | Budget per plugin and run. A larger plan is refused whole, exit code 4. |
| `pins` | `[]` | Paths or globs (`*`, `?`, `**`) never deleted. A pinned directory pins what is in it. |
| `alarm.minFree` | `"5%"` | Free space under which a run ends with an `ALARM` line and exit code 3. A size (`"20GB"`) or a percentage. `null` switches it off. |
| `alarm.paths` | the roots | Where free space is measured (one line per filesystem). |
| `alarm.command` | none | A program and its arguments, as a list, run when there is an alarm. No shell. Gets `HGC_ALARM` and `HGC_FREE_BYTES` in its environment. |
| `stateDir` | `~/.local/state/holy-garbage-collection` | Action log, run ledger, lock. Also `--state-dir`, `$HGC_STATE_DIR`. |
| `hooks.guard`, `hooks.scratch` | `true` | Switch parts of the agent hooks off for this repository. |

Durations: `90s`, `15m`, `24h`, `14d`, `2w`. Sizes: `500MB`, `5GB`, `1.5G`
(binary units).

Another way to pin: an empty file named `.hgc-keep` in a directory keeps it
and everything under it.

## Plugins

Every plugin takes `"enabled": true|false`.

### agent-scratch

| Key | Default | |
|---|---|---|
| `dirs` | `[]` | More scratch directories; each direct child is one unit. `<root>/.hgc/scratch` is always included. |
| `minAge` | `"24h"` | Nothing changed under the unit for this long. |
| `endedMinAge` | `"1h"` | The same, for a session the session-end hook marked ended. |

### worktrees

| Key | Default | |
|---|---|---|
| `minAge` | `"24h"` | Nothing changed in the worktree for this long. |
| `depth` | `4` | How deep under each root to look for repositories. |

### build

| Key | Default | |
|---|---|---|
| `idle` | `"14d"` | The project and the artefact unchanged for this long. Floor: `1d`. |
| `depth` | `6` | How deep under each root to look. |
| `exclude` | `[]` | Artefact names never to take, e.g. `["dist"]`. |

### caches

| Key | Default | |
|---|---|---|
| `cap` | `"5GB"` | Size cap for every cache without its own. |
| `caps` | `{}` | Cap per built-in cache: `{"npm": "2GB", "go-build": "10GB"}`. |
| `minAge` | `"24h"` | Entries used more recently never go, cap or not. |
| `disable` | `[]` | Built-in caches to leave alone, by name. |
| `custom` | `[]` | `{name, path, granularity: "file"\|"dir", depth: 1-4, cap}`. |

### docker

| Key | Default | |
|---|---|---|
| `builderUntil` | `"72h"` | Build cache unused for this long. |
| `images` | `"dangling"` | `dangling`, `unused` (every image no container uses), or `off`. |
| `imagesUntil` | `"168h"` | Images created longer ago than this. |
| `bin` | `docker` on `PATH` | Path of the docker program. |

### logs

| Key | Default | |
|---|---|---|
| `dirs` | `[]` | Log directories. Empty: the plugin does nothing. |
| `patterns` | `["*.log", "*.log.*", "*.out", "*.err"]` | File names that are logs. |
| `gzipAfter` | `"30d"` | Compress logs older than this. Floor: `1d`. |
| `deleteAfter` | `"90d"` | Delete logs older than this. Floor: `1d`. |
| `keepNewest` | `3` | Newest files of every series that are never touched. |
| `depth` | `3` | How deep under each directory to look. |

### xcode

| Key | Default | |
|---|---|---|
| `derivedDataIdle` | `"14d"` | DerivedData and caches unchanged for this long. |
| `deviceSupportKeep` | `2` | Newest iOS DeviceSupport versions that always stay. |
| `simulators` | `true` | Run `xcrun simctl delete unavailable`. |
| `bin` | `xcrun` on `PATH` | Path of xcrun. |

## Examples

A developer laptop:

```json
{
  "roots": ["~/code"],
  "alarm": { "minFree": "20GB" },
  "plugins": { "caches": { "cap": "3GB" } }
}
```

A CI runner or agent host:

```json
{
  "roots": ["/data/ci/work", "/data/agents"],
  "maxDeletePerRun": "200GB",
  "alarm": { "minFree": "15%", "command": ["/usr/local/bin/notify", "disk"] },
  "plugins": {
    "agent-scratch": { "dirs": ["/data/agents/tmp"], "minAge": "24h" },
    "build": { "idle": "7d" },
    "docker": { "images": "unused", "imagesUntil": "168h" },
    "logs": { "dirs": ["/data/ci/logs"], "gzipAfter": "7d", "deleteAfter": "30d" }
  }
}
```

One repository (what `init` writes): `"roots": ["."]`.
