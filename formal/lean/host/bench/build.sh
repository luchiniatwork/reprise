#!/usr/bin/env bash
# Source *after* host/build.sh and build_host; keep the same shell for link_host.
link_bench() {
  local src="$host_src/bench" module
  for module in Parity Measure; do
    (cd "$src" && lean -DwarningAsError=true -o "$host_out/$module.olean" \
      -c "$host_out/$module.c" "./$module.lean")
    leanc -O2 -c "$host_out/$module.c" -o "$host_out/$module.o"
  done
  link_host "$src/Driver.lean" "$1" "$host_out/Parity.o" "$host_out/Measure.o"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  set -euo pipefail
  if [[ $# != 1 ]]; then echo "Usage: bash build.sh OUTPUT-DIR" >&2; exit 2; fi
  source "$(dirname "$0")/../build.sh"
  mkdir -p "$1"
  target=$(cd "$1" && pwd)
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  build_host "$scratch"
  link_host "$host_src/Main.lean" "$target/server"
  link_bench "$target/driver"
  (cd "$host_src/.." && lake build --wfail reprise repriseBench)
fi
