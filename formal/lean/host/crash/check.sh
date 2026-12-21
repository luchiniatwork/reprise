#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
export LEAN_NUM_THREADS=2
umask 077
source formal/lean/host/build.sh
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
build_host "$scratch/lib"
link_host "$host_src/crash/Driver.lean" "$scratch/crash"
python3 -B "$host_src/crash/check.py" "$scratch/crash"
