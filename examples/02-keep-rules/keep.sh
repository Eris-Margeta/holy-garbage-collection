#!/usr/bin/env bash
# keep.sh <scratch-dir>
# For every direct child of a scratch directory, print WOULD (it may go) or
# KEEP-<WHY>. Old is necessary, never sufficient: an old directory that is in
# use, or holds work or a secret, stays. A check that fails counts as KEEP.
set -u
dir=${1:?usage: keep.sh <scratch-dir>}
days=${KEEP_DAYS:-1}

# Working directories of every process we can see.
cwds() {
  if [ -d /proc/self ]; then
    for p in /proc/[0-9]*; do readlink "$p/cwd" 2>/dev/null; done
  else
    lsof -a -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'
  fi
}
in_use=$(cwds | sort -u)

for path in "$dir"/*; do
  [ -e "$path" ] || continue
  name=$(basename "$path")
  real=$(cd "$path" 2>/dev/null && pwd -P) || { echo "KEEP-UNKNOWN  $name"; continue; }
  if [ -L "$path" ]; then echo "KEEP-SYMLINK  $name"; continue; fi
  if [ -n "$(find "$path" -mtime "-$days" -print -quit 2>/dev/null)" ]; then echo "KEEP-YOUNG    $name"; continue; fi
  if printf '%s\n' "$in_use" | grep -q -e "^$real\$" -e "^$real/"; then echo "KEEP-IN-USE   $name"; continue; fi
  if [ -n "$(find "$path" \( -name '.env' -o -name '*.pem' -o -name 'id_rsa*' -o -name '*.sqlite' \) -print -quit 2>/dev/null)" ]; then
    echo "KEEP-SECRET   $name"; continue
  fi
  verdict=WOULD
  # Every git repository inside must be clean and fully pushed.
  while IFS= read -r gitdir; do
    repo=$(dirname "$gitdir")
    if [ -n "$(git -C "$repo" status --porcelain 2>/dev/null || echo error)" ]; then verdict=KEEP-GIT-DIRTY; break; fi
    if [ -n "$(git -C "$repo" rev-list -n 1 --branches HEAD --not --remotes 2>/dev/null || echo error)" ]; then verdict=KEEP-UNPUSHED; break; fi
  done < <(find "$path" -name .git -prune -print 2>/dev/null)
  printf '%-13s %s\n' "$verdict" "$name"
done
