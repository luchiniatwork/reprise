#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
export LEAN_NUM_THREADS=2
source formal/lean/host/commit/build.sh
source formal/lean/host/public/build.sh
volume=$(cd "${REPRISE_TEST_DIR:-$public_src}" && pwd)
out=$(mktemp -d "$volume/public-test.XXXXXXXX")
trap 'rm -rf -- "$out"' EXIT
build_commit "$out/commit"
bash formal/lean/host/transport/build.sh "$out" library
export LEAN_PATH="$out:$LEAN_PATH"
build_public "$out/public"
for module in Vectors Test; do
  (cd "$public_src" && lean -DwarningAsError=true -o "$out/$module.olean" \
    -c "$out/$module.c" "./$module.lean")
  leanc -O2 -c "$out/$module.c" -o "$out/$module.o"
done
bash formal/lean/host/transport/link.sh "$out" "$out/test" "$out/Test.o" "$out/Vectors.o" \
  "${public_link[@]}" "${commit_link[@]}"
python3 "$public_src/check.py" "$out"
