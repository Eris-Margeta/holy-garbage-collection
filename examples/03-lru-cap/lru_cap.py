#!/usr/bin/env python3
"""lru_cap.py <cache-dir> <cap-bytes> [--min-age-hours H] [--apply]

Bound a cache by size: when its files add up to more than the cap, remove the
least recently used ones until it fits. Two things a naive version gets wrong:

  * it never takes a file used in the last H hours, even when the cache is
    still over the cap afterwards (a running build is reading those);
  * it verifies each removal and reports what it really freed.

Dry run unless --apply. Prints one line: hits a cap, or says how far over it stays.
"""
import os
import sys
import time


def main(argv):
    args = [a for a in argv if not a.startswith("--")]
    apply = "--apply" in argv
    min_age_h = 24.0
    if "--min-age-hours" in argv:
        min_age_h = float(argv[argv.index("--min-age-hours") + 1])
        args.remove(argv[argv.index("--min-age-hours") + 1])
    cache, cap = args[0], int(args[1])
    if cap <= 0 or min_age_h < 1:
        print("lru_cap: refusing a cap of 0 or a min age under 1 hour", file=sys.stderr)
        return 2
    files = []
    for root, dirs, names in os.walk(cache):  # os.walk does not follow links
        for n in names:
            p = os.path.join(root, n)
            st = os.lstat(p)
            if os.path.islink(p):
                continue
            files.append((max(st.st_atime, st.st_mtime), st.st_blocks * 512, p))
    total = sum(f[1] for f in files)
    if total <= cap:
        print(f"OK under-cap size={total} cap={cap} removed=0")
        return 0
    files.sort()  # least recently used first
    cutoff = time.time() - min_age_h * 3600
    need, freed, removed, errors = total - cap, 0, 0, 0
    for used, size, p in files:
        if need <= 0 or used > cutoff:
            break
        if apply:
            os.unlink(p)
            if os.path.lexists(p):
                errors += 1
                continue
        freed += size
        need -= size
        removed += 1
    verb = "removed" if apply else "would-remove"
    state = "OK" if need <= 0 else "OVER"  # OVER: what is left was all used recently
    print(f"{state} size={total - freed} cap={cap} {verb}={removed} freed={freed} errors={errors}")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
