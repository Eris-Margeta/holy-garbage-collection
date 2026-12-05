#!/usr/bin/env bash
# Six old directories. Five of them must stay, each for a different reason.
set -u
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d); trap 'kill $sleeper 2>/dev/null; rm -rf "$work"' EXIT
s="$work/scratch"; mkdir -p "$s"
g() { git -c user.name=demo -c user.email=demo@example.invalid -c init.defaultBranch=main "$@"; }
git init -q --bare "$work/remote.git"

mkdir -p "$s/plain/build" && echo out > "$s/plain/build/a.o"
mkdir -p "$s/busy/run"
mkdir -p "$s/secret/app" && echo "TOKEN=1" > "$s/secret/app/.env"
for name in pushed dirty unpushed; do
  g init -q "$s/$name/clone" && echo hi > "$s/$name/clone/README" && g -C "$s/$name/clone" add . && g -C "$s/$name/clone" commit -qm first
  g -C "$s/$name/clone" remote add origin "$work/remote.git" && g -C "$s/$name/clone" push -q origin HEAD:refs/heads/$name && g -C "$s/$name/clone" fetch -q origin
done
echo "work in progress" > "$s/dirty/clone/notes.txt"
echo more > "$s/unpushed/clone/more" && g -C "$s/unpushed/clone" add . && g -C "$s/unpushed/clone" commit -qm "local only"
# Everything is three days old ...
python3 - "$s" <<'PY'
import os, sys, time
t = time.time() - 3 * 86400
for root, dirs, files in os.walk(sys.argv[1], topdown=False):
    for n in files + dirs:
        os.utime(os.path.join(root, n), (t, t), follow_symlinks=False)
    os.utime(root, (t, t))
PY
# ... except one directory that was written to just now, and one a process is sitting in.
mkdir -p "$s/young" && echo new > "$s/young/f"
(cd "$s/busy/run" && exec sleep 30) & sleeper=$!
sleep 0.3

out=$("$here/keep.sh" "$s")
fail=0
expect() { if echo "$out" | grep -q "^$2 *$1\$"; then echo "PASS $1: $2"; else echo "FAIL $1: wanted $2"; echo "$out" | sed 's/^/     /'; fail=1; fi; }
expect plain    WOULD
expect pushed   WOULD
expect young    KEEP-YOUNG
expect busy     KEEP-IN-USE
expect secret   KEEP-SECRET
expect dirty    KEEP-GIT-DIRTY
expect unpushed KEEP-UNPUSHED
exit $fail
