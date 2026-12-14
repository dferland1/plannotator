#!/usr/bin/env bash
# Full local test run on 4 workers; refreshes .local/test-timings.json for test-fast.sh.
cd "$(dirname "$0")/.."
mkdir -p .local
[ -f .local/test-timings.json ] || echo '{"version":1,"files":{}}' > .local/test-timings.json
exec bun test --timeout 60000 --parallel=4 --timings .local/test-timings.json --update-timings "$@"
