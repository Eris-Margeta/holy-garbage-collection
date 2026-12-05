// The NEVER rules that do not depend on a plugin: places and names no
// candidate may ever be, whatever a plugin or a configuration says.
// This file is the hard-coded deny list. Every rule here has a test.
import { existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { globToRegExp, isInside, isInsideOrSame } from "./util.js";

/** System locations: nothing at or under them is ever a candidate or a root. */
const SYSTEM = [
  "/bin", "/sbin", "/usr", "/etc", "/boot", "/lib", "/lib32", "/lib64", "/libx32", "/proc", "/sys", "/dev", "/run", "/snap", "/nix",
  "/var/lib", "/var/db", "/var/backups", "/var/mail", "/var/spool", "/var/log",
  "/System", "/Library", "/Applications", "/private/etc", "/private/var/db", "/private/var/root", "/opt/homebrew", "/cores",
];

/** Under the home directory: personal files. */
const PERSONAL = ["Desktop", "Documents", "Downloads", "Pictures", "Movies", "Music", "Public", "Videos", "Library"];

/** Under the home directory: credentials and keys. */
const SECRETS = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config", ".password-store", ".secrets", ".netrc", ".gcloud",
  ".local/share", ".mozilla", ".thunderbird",
];

/** Under the home directory: toolchains. Recreatable, but never by accident. */
const TOOLCHAINS = [
  ".rustup", ".nvm", ".cargo/bin", ".bun/bin", ".pyenv", ".rbenv", ".sdkman", ".volta", ".asdf", ".local/bin", "go/bin", "Android/Sdk", ".deno/bin",
];

/** The only places under ~/Library a candidate may be. */
export const LIBRARY_ALLOWED = [
  "Library/Developer/Xcode/DerivedData",
  "Library/Developer/Xcode/iOS DeviceSupport",
  "Library/Developer/CoreSimulator/Caches",
  "Library/Caches",
];

const CONTAINER_STORAGE = /\/(docker|containerd|containers|podman|lxc|lxd|libvirt)\/(overlay2?|volumes|image|images|containers|storage|btrfs|zfs|aufs|devicemapper|io\.containerd[^/]*)(\/|$)/;

/** Is this path inside the storage of a container engine or hypervisor, wherever its data root was moved to? */
export function isContainerStorage(path: string): boolean {
  return CONTAINER_STORAGE.test(path);
}

const BACKUP_NAME = /(^|[^a-z])(backups?|archives?|bak)([^a-z]|$)/i;

/** Does this file or directory name say "backup"? */
export function isBackupName(name: string): boolean {
  return BACKUP_NAME.test(name) || /\.(bak|bck|backup|old|orig)$/i.test(name);
}

/**
 * Why `real` (an absolute, symlink-free path) may never be deleted because of
 * where it is, or null. `root` is the root the plugin was given: names above
 * it were the user's choice, names from it down are checked for "backup".
 */
export function neverPath(real: string, home: string, root?: string): string | null {
  const depth = real.split(sep).filter(Boolean).length;
  if (depth < 2) return "a top-level directory";
  for (const s of SYSTEM) if (isInsideOrSame(real, s)) return `a system location (${s})`;
  if (isContainerStorage(real)) return "container or virtual-machine storage";
  if (real === home) return "the home directory";
  if (isInsideOrSame(home, real)) return "contains the home directory";
  if (isInside(real, home)) {
    const rel = real.slice(home.length + 1);
    const first = rel.split(sep)[0]!;
    if (PERSONAL.includes(first)) {
      const allowed = first === "Library" && LIBRARY_ALLOWED.some((a) => isInside(real, join(home, a)));
      if (!allowed) return `personal files (~/${first})`;
    }
    for (const s of SECRETS) if (isInsideOrSame(real, join(home, s))) return `credentials and application data (~/${s})`;
    for (const t of TOOLCHAINS) if (isInsideOrSame(real, join(home, t))) return `a toolchain (~/${t})`;
  }
  const below = root && isInside(real, root) ? real.slice(root.length + 1).split(sep) : [real.split(sep).pop()!];
  for (const name of below) if (isBackupName(name)) return `a backup or archive by name (${name})`;
  return null;
}

/** May a directory be used as a root at all? Returns the reason it may not. */
export function badRoot(real: string, home: string): string | null {
  if (real === sep) return "the filesystem root";
  for (const s of SYSTEM) if (isInsideOrSame(real, s)) return `a system location (${s})`;
  if (isInside(home, real)) return "contains the home directory";
  if (isInside(real, home)) {
    const rel = real.slice(home.length + 1);
    const first = rel.split(sep)[0]!;
    if (PERSONAL.includes(first) && !(first === "Library" && LIBRARY_ALLOWED.some((a) => isInsideOrSame(real, join(home, a))))) return `personal files (~/${first})`;
    for (const s of SECRETS) if (isInsideOrSame(real, join(home, s))) return `credentials and application data (~/${s})`;
    for (const t of TOOLCHAINS) if (isInsideOrSame(real, join(home, t))) return `a toolchain (~/${t})`;
  }
  return null;
}

const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist|defaults?)$/i;
const SECRET_FILE = [
  /^\.env(\..+)?$/i, /\.pem$/i, /\.key$/i, /\.p8$/i, /\.p12$/i, /\.pfx$/i, /\.jks$/i, /\.keystore$/i, /\.kdbx$/i, /\.asc$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/, /^\.netrc$/, /^\.npmrc$/, /^\.pypirc$/, /^credentials(\.json)?$/i, /^secrets?(\.|$)/i,
  /^service[-_]?account.*\.json$/i, /\.mobileprovision$/i,
];
const SECRET_DIR = /^(\.ssh|\.gnupg|\.aws|\.kube|\.secrets)$/;
const DATA_FILE = [/\.db$/i, /\.db3$/i, /\.sqlite3?$/i, /\.mdb$/i, /\.sql$/i, /\.dump$/i, /\.rdb$/i, /\.tfstate(\.backup)?$/i];
/** Files that mark the data directory of a database server. */
const DATA_DIR_MARKER = /^(PG_VERSION|ibdata1|postmaster\.pid|mongod\.lock|WiredTiger)$/;

const OTHER_VCS = /^(\.hg|\.svn|\.jj|\.bzr|_darcs|\.pijul|\.fslckout|CVS)$/;

export type Profile = "strict" | "recreatable";

/**
 * The name scan run on every entry inside a candidate.
 * `strict`: secrets, database files, state files and backups are all protected.
 * `recreatable` (only for output a tool rebuilds, proven by an identity
 * marker): database-server data directories and state files only, because
 * caches and dependency trees legitimately hold `*.db` and test `*.pem` files.
 */
export function protectedName(profile: Profile): (name: string, isDir: boolean) => string | null {
  return (name, isDir) => {
    if (DATA_DIR_MARKER.test(name)) return "database data directory";
    if (isDir && OTHER_VCS.test(name)) return "a repository of a version-control system this tool cannot check";
    if (/\.tfstate(\.backup)?$/i.test(name)) return "infrastructure state file";
    if (profile === "recreatable") return null;
    if (isDir) {
      if (SECRET_DIR.test(name)) return "credentials directory";
      if (isBackupName(name)) return "backup or archive by name";
      return null;
    }
    if (!ENV_TEMPLATE.test(name)) for (const re of SECRET_FILE) if (re.test(name)) return "secret or key by name";
    for (const re of DATA_FILE) if (re.test(name)) return "database or data file";
    if (isBackupName(name)) return "backup or archive by name";
    return null;
  };
}

/** The marker file that pins a directory: `.hgc-keep`. */
export const KEEP_MARKER = ".hgc-keep";

/** Is the path pinned by a config glob, or by a `.hgc-keep` file in it or in a directory above it (up to the root)? */
export function pinnedBy(path: string, root: string, pins: string[]): string | null {
  for (const pin of pins) {
    if (globToRegExp(pin).test(path) || isInsideOrSame(path, pin)) return `pin "${pin}"`;
  }
  let dir = path;
  for (;;) {
    if (existsSync(join(dir, KEEP_MARKER))) return `${KEEP_MARKER} in ${dir}`;
    if (dir === root) return null;
    const up = dirname(dir);
    if (up === dir || !isInsideOrSame(up, root)) return null;
    dir = up;
  }
}

/** Every keep reason the engine can give. The code is the first word of a KEEP line. */
export const KEEP_CODES = [
  "OUTSIDE-ROOT", "SYMLINK", "NEVER-PATH", "PIN", "IN-USE", "IN-USE-UNKNOWN", "MOUNT", "YOUNG", "PROTECTED",
  "GIT-DIRTY", "GIT-UNPUSHED", "GIT-BARE", "GIT-OPERATION", "GIT-STASH", "GIT-WORKTREES", "GIT-TRACKED", "GIT-VISIBLE", "GIT-LOCKED",
  "UNKNOWN", "ERROR", "BUDGET", "CHANGED", "ACTIVE-PROJECT", "NOT-PROVEN", "NEWEST",
] as const;
export type KeepCode = (typeof KEEP_CODES)[number];
