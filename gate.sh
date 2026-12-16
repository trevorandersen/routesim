#!/bin/bash
# The green gate: both type-checks, the whole suite, the build.
#
#   ./gate.sh               before a commit
#   ./gate.sh --candidate   on a clean checkout of the commit to be released:
#                           also fails if the build changes a tracked file, i.e.
#                           if the checked-in rs-web.html or a stamped doc was
#                           not built from this commit
#
# The verdict is the EXIT STATUS. Every step's own status decides it and every
# step runs, so one failure does not hide another. Do not pipe this script into
# a filter and act on the filter's status (a red commit was pushed that way in
# December 2026); the full output of each step is kept in .gate/ for reading.
# It never commits or pushes.
set -uo pipefail
cd "$(dirname "$0")"
candidate=0
case "${1:-}" in
  "") ;;
  --candidate) candidate=1 ;;
  *) echo "usage: ./gate.sh [--candidate]" >&2; exit 2 ;;
esac
mkdir -p .gate
failed=()

step() {   # step <name> <command…>
  local name=$1; shift
  if "$@" > ".gate/$name.log" 2>&1; then
    echo "ok    $name"
  else
    local status=$?
    echo "FAIL  $name (exit $status) — .gate/$name.log"
    grep -E "error TS|^\(fail\)|error:" ".gate/$name.log" | head -20
    failed+=("$name")
  fi
}
clean() { local changed; changed=$(git status --porcelain) || return 1; [ -z "$changed" ] || { echo "error: not clean:"; echo "$changed"; return 1; }; }

[ $candidate = 1 ] && step clean-before clean
step typecheck-src   bunx tsc --noEmit
step typecheck-tests bunx tsc --noEmit -p tsconfig.tests.json
step tests           bun test
step build           bash build.sh
[ $candidate = 1 ] && step built-from-this-commit clean

grep -E "^ *[0-9]+ (pass|fail)$" .gate/tests.log | tr -s ' \n' ' '; echo
if [ ${#failed[@]} -eq 0 ]; then echo "GATE GREEN"; exit 0; fi
echo "GATE RED: ${failed[*]}"; exit 1
