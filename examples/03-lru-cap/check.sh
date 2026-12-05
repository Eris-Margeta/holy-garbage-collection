#!/usr/bin/env bash
# A cache of six 100 kB entries, cap 350 kB.
set -u
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
c="$work/cache"; mkdir -p "$c/aa" "$c/bb"
mk() { head -c 102400 /dev/zero | tr '\0' 'x' > "$1"; python3 -c 'import os,sys,time
t=time.time()-float(sys.argv[2])*86400; os.utime(sys.argv[1],(t,t))' "$1" "$2"; }
mk "$c/aa/e1" 9; mk "$c/aa/e2" 7; mk "$c/bb/e3" 5; mk "$c/bb/e4" 3; mk "$c/bb/e5" 0; mk "$c/aa/e6" 0
fail=0
expect() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got $2, wanted $3)"; fail=1; fi; }
left() { (cd "$c" && find . -type f | sort | tr '\n' ' '); }

python3 "$here/lru_cap.py" "$c" 350000 > /dev/null
expect "the default is a dry run" "$(left | wc -w | tr -d ' ')" 6
out=$(python3 "$here/lru_cap.py" "$c" 350000 --apply)
expect "over the cap: the three least recently used entries go" "$(left)" "./aa/e6 ./bb/e4 ./bb/e5 "
case "$out" in "OK size="*" removed=3 "*) echo "PASS one line reports the result: $out" ;; *) echo "FAIL report: $out"; fail=1 ;; esac
out=$(python3 "$here/lru_cap.py" "$c" 150000 --apply)
expect "entries used today are never taken, even when still over the cap" "$(left)" "./aa/e6 ./bb/e5 "
case "$out" in OVER*) echo "PASS and the tool says it is still over: $out" ;; *) echo "FAIL expected OVER: $out"; fail=1 ;; esac
exit $fail
