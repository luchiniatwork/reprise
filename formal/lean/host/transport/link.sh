#!/usr/bin/env bash
# Arguments: build.sh output directory, target path, application objects/libs.
set -euo pipefail
out=$1
target=$2
shift 2
root=$(lean --print-prefix)
# Linux: resolve _Unwind_* from libgcc_s before libleanshared's bundled
# unwinder. Reversing this order aborts on caught C++ exceptions.
unwind=()
if [[ $OSTYPE == linux* ]]; then
  unwind=("-Wl,--no-as-needed" -lgcc_s "-Wl,--as-needed")
fi
c++ "$@" "$out/Transport.o" "$out/beast.o" -pthread "${unwind[@]}" \
  -L"$root/lib/lean" -Wl,-rpath,"$root/lib/lean" -lleanshared -o "$target"
