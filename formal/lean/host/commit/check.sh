#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
export LEAN_NUM_THREADS=2
source formal/lean/host/commit/build.sh
volume=$(cd "${REPRISE_TEST_DIR:-$commit_src}" && pwd)
out=$(mktemp -d "$volume/commit-test.XXXXXXXX")
trap 'rm -rf -- "$out"' EXIT
build_commit "$out/build"
(cd "$commit_src" && lean -DwarningAsError=true -c "$out/Test.c" ./Test.lean)
leanc -o "$out/test" "$out/Test.c" "${commit_link[@]}"
"$out/test" seed "$out/actors.db"
"$out/test" reopen "$out/actors.db"
