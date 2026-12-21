#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
export LEAN_NUM_THREADS=2
source formal/lean/host/commit/build.sh
source formal/lean/host/workers/build.sh
volume=$(cd "${REPRISE_TEST_DIR:-$workers_src}" && pwd)
out=$(mktemp -d "$volume/workers-test.XXXXXXXX")
trap 'rm -rf -- "$out"' EXIT
build_commit "$out/build"
build_workers "$out/workers"
(cd "$workers_src" && lean -DwarningAsError=true -c "$out/Test.c" ./Test.lean)
leanc -o "$out/test" "$out/Test.c" "${workers_link[@]}" "${commit_link[@]}"
timeout 60 "$out/test" seed "$out"
timeout 60 "$out/test" reopen "$out"
