#!/usr/bin/env bash
# The default prints a plan and deletes nothing; --apply deletes exactly the plan.
set -u
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/old-a/sub" "$work/old-b" "$work/mixed" "$work/new"
touch "$work/old-a/sub/f" "$work/old-b/f" "$work/mixed/old" "$work/new/f"
old() { python3 -c 'import os,sys,time
t=time.time()-10*86400
for p in sys.argv[1:]: os.utime(p,(t,t))' "$@"; }
old "$work/old-a/sub/f" "$work/old-a/sub" "$work/old-a" "$work/old-b/f" "$work/old-b" "$work/mixed/old" "$work/mixed"
touch "$work/mixed/fresh"     # one fresh file inside an old directory

fail=0
expect() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got $2, wanted $3)"; fail=1; fi; }

plan=$("$here/sweep.sh" "$work" 7)
expect "the default is a dry run: nothing is deleted" "$(ls "$work" | wc -l | tr -d ' ')" 4
expect "the plan names the two old directories" "$(echo "$plan" | grep -c '^WOULD')" 2
"$here/sweep.sh" --apply "$work" 7 > /dev/null
expect "--apply removes exactly the plan; the directory with one fresh file stays" "$(ls "$work" | tr '\n' ' ')" "mixed new "
"$here/sweep.sh" --apply "$work" 0 > /dev/null 2>&1
expect "an age of 0 days is refused, not obeyed" "$?" 2
exit $fail
