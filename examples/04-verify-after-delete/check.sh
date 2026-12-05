#!/usr/bin/env bash
# A delete that "succeeds" and is not one, and the check that catches it.
set -u
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d); trap 'chmod -R u+w "$work" 2>/dev/null; rm -rf "$work"' EXIT
fail=0
expect() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got $2, wanted $3)"; fail=1; fi; }

# 1. A directory whose parent is read-only cannot be removed.
mkdir -p "$work/locked/victim" && echo x > "$work/locked/victim/f" && chmod 555 "$work/locked/victim" "$work/locked"
naive() { rm -rf "$1" 2>/dev/null || true; echo "cleaned"; }
if [ "$(id -u)" = 0 ]; then
  echo "PASS (root: permission checks do not apply; skipped the read-only case)"; echo "PASS (skipped)"
else
  expect "the naive cleaner says 'cleaned' although the directory is still there" "$(naive "$work/locked/victim"); $(ls "$work/locked")" "cleaned; victim"
  python3 "$here/verified_rm.py" "$work/locked/victim" > "$work/out" 2>&1
  expect "the verified one exits 1 and says NOT OK" "$?; $(tail -1 "$work/out")" "1; NOT OK errors=1"
fi

# 2. An ordinary tree: gone, and the freed bytes are counted.
mkdir -p "$work/tree/a" && head -c 65536 /dev/zero | tr '\0' 'x' > "$work/tree/a/blob"
out=$(python3 "$here/verified_rm.py" "$work/tree")
freed=$(echo "$out" | sed -n 's/.*freed=\([0-9]*\).*/\1/p')
expect "an ordinary tree is gone and its bytes are counted" "$([ ! -e "$work/tree" ] && [ "$freed" -ge 65536 ] && echo yes)" yes

# 3. A file with a second hard link elsewhere frees nothing when it is deleted.
head -c 65536 /dev/zero | tr '\0' 'x' > "$work/kept-elsewhere" && mkdir "$work/cachedir" && ln "$work/kept-elsewhere" "$work/cachedir/entry"
out=$(python3 "$here/verified_rm.py" "$work/cachedir/entry")
expect "deleting one of two hard links reports freed=0, and the data is still there" "$(echo "$out" | sed -n 's/.*freed=\([0-9]*\).*/\1/p'); $(wc -c < "$work/kept-elsewhere" | tr -d ' ')" "0; 65536"
exit $fail
