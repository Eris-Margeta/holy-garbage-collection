// The one place that deletes. No shell, no glob, no symbolic link followed,
// no other filesystem entered; and after it, a check that the path is gone.
import { chmodSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export class RemoveError extends Error {}

/** Remove a tree that lives entirely on device `dev`. Throws before entering a directory on another one. */
export function removeInner(path: string, dev: number): void {
  const st = lstatSync(path);
  if (st.isDirectory()) {
    if (st.dev !== dev) throw new RemoveError(`${path} is on another filesystem: not entered, not removed`);
    let names: string[];
    try {
      names = readdirSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EACCES") throw e;
      chmodSync(path, 0o700);
      names = readdirSync(path);
    }
    if (names.length > 0 && (st.mode & 0o300) !== 0o300) chmodSync(path, st.mode | 0o700);
    for (const name of names) removeInner(join(path, name), dev);
    rmdirSync(path);
  } else {
    // A file, a symbolic link (the link itself), a socket, a fifo.
    unlinkSync(path);
  }
}

/** Is there still something at this path? (lstat: a dangling link counts as present.) */
export function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

/**
 * Remove a file or a whole tree, then verify. `dev` and `ino` are the identity
 * the plan saw: if something else is at the path now, nothing is removed.
 */
export function removeVerified(path: string, identity: { dev: number; ino: number }): void {
  const st = lstatSync(path);
  if (st.dev !== identity.dev || st.ino !== identity.ino) throw new RemoveError(`${path} is not what was planned (it was replaced): not removed`);
  removeInner(path, identity.dev);
  if (present(path)) throw new RemoveError(`${path} still exists after removal`);
}
