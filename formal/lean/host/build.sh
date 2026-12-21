#!/usr/bin/env bash
# Source in the pinned shell to link other native drivers against this assembly.
host_src=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source "$host_src/commit/build.sh"
source "$host_src/workers/build.sh"
source "$host_src/public/build.sh"

build_host() {
  export LEAN_NUM_THREADS=2
  mkdir -p "$1"
  host_out=$(cd "$1" && pwd)
  build_commit "$host_out/commit"
  build_workers "$host_out/workers"
  bash "$host_src/transport/build.sh" "$host_out" library
  export LEAN_PATH="$host_out:$LEAN_PATH"
  build_public "$host_out/public"
  (cd "$host_src" && lean -DwarningAsError=true -o "$host_out/Native.olean" \
    -c "$host_out/Native.c" ./Native.lean)
  leanc -O2 -c "$host_out/Native.c" -o "$host_out/Native.o"
  cc -O2 -Wall -Wextra -Werror -I"$(lean --print-prefix)/include" \
    -c "$host_src/owner.c" -o "$host_out/owner.o"
  host_link=("$host_out/Native.o" "$host_out/owner.o" "${public_link[@]}" \
    "${workers_link[@]}" "${commit_link[@]}")
}

# Usage: link_host path/to/Driver.lean output-executable [extra objects ...]
link_host() {
  local src=$1 target=$2
  shift 2
  (cd "$(dirname "$src")" && lean -DwarningAsError=true \
    -c "$host_out/entry.c" "./$(basename "$src")")
  leanc -O2 -c "$host_out/entry.c" -o "$host_out/entry.o"
  bash "$host_src/transport/link.sh" "$host_out" "$target" \
    "$host_out/entry.o" "$@" "${host_link[@]}"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  set -euo pipefail
  if [[ $# != 1 ]]; then echo "Usage: bash build.sh OUTPUT-EXECUTABLE" >&2; exit 2; fi
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  build_host "$scratch"
  link_host "$host_src/Main.lean" "$1"
fi
