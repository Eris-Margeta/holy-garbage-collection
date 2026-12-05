#!/usr/bin/env python3
"""verified_rm.py <path>...

Delete, then check. A cleanup that exits 0 is not a cleanup that worked:

  * `rm -rf x || true` hides a failed delete;
  * a file with another hard link elsewhere is "deleted" and frees nothing;
  * a link is removed, its target is not.

For each path: bytes that will really be freed are counted first (allocated
blocks; a file with other links counts 0), the path is removed without
following links, and it must be gone afterwards. One line per path, exit 1
when any path is still there.
"""
import os
import shutil
import sys


def freeable(path):
    """Bytes a removal of `path` gives back to the filesystem."""
    total = 0
    stack = [path]
    while stack:
        p = stack.pop()
        st = os.lstat(p)
        if os.path.isdir(p) and not os.path.islink(p):
            total += st.st_blocks * 512
            stack.extend(os.path.join(p, n) for n in os.listdir(p))
            continue
        if st.st_nlink > 1:
            # Freed only if every link is inside the tree: not known here, so count 0.
            continue
        total += st.st_blocks * 512
    return total


def main(paths):
    failed = 0
    for path in paths:
        try:
            size = freeable(path)
            if os.path.isdir(path) and not os.path.islink(path):
                shutil.rmtree(path)  # does not follow links
            else:
                os.unlink(path)
        except OSError as e:
            print(f"ERROR   {path}: {e.strerror}")
            failed += 1
            continue
        if os.path.lexists(path):
            print(f"ERROR   {path}: still exists")
            failed += 1
        else:
            print(f"DELETED {path} freed={size}")
    print(("NOT OK" if failed else "OK") + f" errors={failed}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
