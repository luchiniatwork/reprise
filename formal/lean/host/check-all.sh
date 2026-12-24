#!/usr/bin/env bash
# Linux, from the pinned Nix shell. Optional: Chromium command after bun run build.
set -euo pipefail
cd "$(dirname "$0")/../../.."
umask 077
export LEAN_NUM_THREADS=2 PYTHONDONTWRITEBYTECODE=1
unset PYTHONOPTIMIZE
source formal/lean/host/build.sh
work=$(mktemp -d "${REPRISE_TEST_DIR:-/tmp}/reprise-host.XXXXXXXX")
work=$(cd "$work" && pwd)
trap 'rm -rf -- "$work"' EXIT
export REPRISE_TEST_DIR="$work"

# Keep the isolated loader and transport probes independent of the application.
bash "$host_src/transport/check.sh"
bash "$host_src/sqlite/check.sh"

# All remaining drivers share one assembly. link_host reuses entry.c and entry.o.
build_host "$work/lib"
link_host "$host_src/Main.lean" "$work/server"
for suite in store commit workers; do
  mkdir "$work/$suite"
  link_host "$host_src/$suite/Test.lean" "$work/$suite/test"
  db="$work/$suite/actors.db"
  if [[ $suite == workers ]]; then db="$work/$suite"; fi
  timeout 60 "$work/$suite/test" seed "$db"
  timeout 60 "$work/$suite/test" reopen "$db"
done

source "$host_src/fence/check.sh"
check_fence "$work/fence"
source "$host_src/execution/check.sh"
check_execution "$work/execution"

mkdir "$work/public"
(cd "$public_src" && lean -DwarningAsError=true -o "$host_out/Vectors.olean" \
  -c "$host_out/Vectors.c" ./Vectors.lean)
leanc -O2 -c "$host_out/Vectors.c" -o "$host_out/Vectors.o"
link_host "$public_src/Test.lean" "$work/public/test" "$host_out/Vectors.o"
python3 "$public_src/check.py" "$work/public"

link_host "$host_src/vertical/Driver.lean" "$work/vertical"
python3 "$host_src/vertical/check.py" "$work/server" "$work/vertical"
bun "$host_src/client/check.mjs" "$work/server"
link_host "$host_src/client/Driver.lean" "$work/client"
bun "$host_src/client/recovery.mjs" "$work/client" "$work/execution"
if (($#)); then python3 "$host_src/client/browser.py" "$work/server" --recovery "$work/execution" "$@"; fi
link_host "$host_src/crash/Driver.lean" "$work/crash"
python3 "$host_src/crash/check.py" "$work/crash"

source "$host_src/bench/build.sh"
link_bench "$work/parity"
(cd formal/lean && lake build --wfail reprise repriseBench)
python3 "$host_src/bench/run.py" --check "$work/parity" "$work/server"
