#!/usr/bin/env bash
# Fast local test run: everything except the files that took longer than a threshold
# in the last full run (timings in .local/test-timings.json, written by `scripts/test-full.sh`).
# Usage: scripts/test-fast.sh [seconds=8] [extra bun test args...]
set -eu
cd "$(dirname "$0")/.."
limit="${1:-8}"; [ $# -gt 0 ] && shift
timings=.local/test-timings.json
[ -f "$timings" ] || { echo "no $timings: run scripts/test-full.sh once first" >&2; exit 2; }
mapfile -t slow < <(python3 -I -c "
import json,sys
d=json.load(open('$timings'))['files']
print('\n'.join(k for k,v in sorted(d.items()) if v>float('$limit')*1000))")
base=$(sed -n 's/^pathIgnorePatterns *= *\[\(.*\)\]/\1/p' bunfig.toml | tr -d '"' | tr ',' '\n' | sed 's/^ *//;s/ *$//' | grep .)
args=(); while read -r p; do args+=("--path-ignore-patterns=$p"); done <<< "$base"
for f in "${slow[@]}"; do args+=("--path-ignore-patterns=$f"); done
echo "skipping ${#slow[@]} files slower than ${limit}s"
exec bun test --timeout 60000 --parallel=4 "${args[@]}" "$@"
