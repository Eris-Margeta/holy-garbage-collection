#!/usr/bin/env bash
# sweep.sh [--apply] <dir> <days>
# Remove the direct children of <dir> that nothing has changed in for <days> days.
# Without --apply it prints the plan and touches nothing: the dry run is the default,
# so the dangerous form is the one you have to type on purpose.
set -u
apply=0
if [ "${1:-}" = "--apply" ]; then apply=1; shift; fi
dir=${1:?usage: sweep.sh [--apply] <dir> <days>}
days=${2:?usage: sweep.sh [--apply] <dir> <days>}
case "$days" in ''|*[!0-9]*) echo "sweep: days must be a whole number" >&2; exit 2 ;; esac
# A bound on the input: "0 days" would mean "everything".
if [ "$days" -lt 1 ]; then echo "sweep: refusing an age under 1 day" >&2; exit 2; fi
[ -d "$dir" ] || { echo "sweep: no such directory: $dir" >&2; exit 2; }

count=0; failed=0
for path in "$dir"/*; do
  [ -e "$path" ] || continue
  [ -L "$path" ] && continue                      # never follow or select a link
  # Anything newer than the limit inside it keeps the whole entry.
  if [ -n "$(find "$path" -mtime "-$days" -print -quit 2>/dev/null)" ]; then continue; fi
  count=$((count + 1))
  if [ $apply -eq 0 ]; then
    echo "WOULD   $path"
  else
    rm -rf -- "$path"
    if [ -e "$path" ]; then echo "ERROR   $path still exists"; failed=$((failed + 1)); else echo "DELETED $path"; fi
  fi
done
if [ $apply -eq 0 ]; then echo "DRY candidates=$count (nothing deleted; add --apply)"; else echo "DONE deleted=$((count - failed)) errors=$failed"; fi
exit $((failed > 0))
