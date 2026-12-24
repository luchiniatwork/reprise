#!/usr/bin/env bash
# Standalone or sourced by check-all.sh after build_host.
fence_src=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

build_fixture() {
  (cd "$fence_src" && lean -DwarningAsError=true -o "$host_out/Fixture.olean" \
    -c "$host_out/Fixture.c" ./Fixture.lean)
  leanc -O2 -c "$host_out/Fixture.c" -o "$host_out/Fixture.o"
}

check_fence() {
  local work=$1
  mkdir -p "$work"
  build_fixture
  link_host "$fence_src/Test.lean" "$work/test" "$host_out/Fixture.o"
  timeout 60 "$work/test" seed "$work"
  timeout 60 "$work/test" reopen "$work"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  set -euo pipefail
  umask 077
  cd "$fence_src/../../../.."
  source formal/lean/host/build.sh
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  build_host "$scratch/lib"
  check_fence "$scratch/fence"
fi
