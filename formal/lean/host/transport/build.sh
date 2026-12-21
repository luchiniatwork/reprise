#!/usr/bin/env bash
# Outside Lake: build the reusable boundary and, by default, the probe driver.
set -euo pipefail
out=$(realpath "${1:?supply a scratch output directory}")
mkdir -p "$out"
cd "$(dirname "$0")"
export LEAN_PATH="$out${LEAN_PATH:+:$LEAN_PATH}"
root=$(lean --print-prefix)
lean --version | grep -F 'version 4.37.1,'
lean -DwarningAsError=true -o "$out/Transport.olean" -c "$out/Transport.c" Transport.lean
cc -I"$root/include" -c "$out/Transport.c" -o "$out/Transport.o"
c++ -std=c++20 -Wall -Wextra -Werror -pthread -I"$root/include" -c transport.cpp -o "$out/beast.o"
if [[ ${2:-} == library ]]; then exit 0; fi
lean -DwarningAsError=true -c "$out/Probe.c" Probe.lean
cc -I"$root/include" -c "$out/Probe.c" -o "$out/Probe.o"
bash link.sh "$out" "$out/probe" "$out/Probe.o"
