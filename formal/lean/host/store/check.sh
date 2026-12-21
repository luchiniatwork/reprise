#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
source formal/lean/host/store/build.sh
volume=$(cd "${REPRISE_TEST_DIR:-$store_src}" && pwd)
out=$(mktemp -d "$volume/store-test.XXXXXXXX")
trap 'rm -rf -- "$out"' EXIT
build_store "$out/build"
(cd "$store_src" && lean -DwarningAsError=true -c "$out/Test.c" ./Test.lean)
leanc -o "$out/test" "$out/Test.c" "${store_link[@]}"
"$out/test" seed "$out/actors.db"
"$out/test" reopen "$out/actors.db"
