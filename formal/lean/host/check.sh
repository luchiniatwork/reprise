#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
source formal/lean/host/build.sh
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
build_host "$scratch/lib"
link_host "$host_src/Main.lean" "$scratch/server"
link_host "$host_src/vertical/Driver.lean" "$scratch/driver"
python3 "$host_src/vertical/check.py" "$scratch/server" "$scratch/driver"
