#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/build.sh"

work=$(mktemp -d "${REPRISE_TEST_DIR:-${TMPDIR:-/tmp}}/reprise-sqlite.XXXXXXXX")
work=$(cd "$work" && pwd)
trap 'rm -rf -- "$work"' EXIT

"$REPRISE_CC" --version | head -n 1
lean --version
build_sqlite "$work"
(cd "$sqlite_src" && lean -DwarningAsError=true -c "$work/Probe.c" Probe.lean)
probe=$work/probe
leanc -O2 -o "$probe" "$work/Probe.c" "${sqlite_link[@]}"

if [[ $(uname -s) == Linux ]]; then
  test "$(patchelf --print-interpreter "$probe")" = "${REPRISE_LOADER:?}"
  echo "loader: $REPRISE_LOADER"
  "$REPRISE_LOADER" --list "$probe" | grep -F "$REPRISE_SQLITE_LIB/libsqlite3.so"
  # Even another copy of the same release must fail the loaded-file check.
  cp "$REPRISE_SQLITE_LIB/libsqlite3.so" "$work/other.so"
  if timeout 15 env -i LD_PRELOAD="$work/other.so" "$probe" create "$work/wrong" >"$work/log" 2>&1; then
    echo 'accepted foreign SQLite' >&2
    exit 1
  fi
  grep -Fq 'SQLite runtime mismatch' "$work/log"
  echo 'foreign SQLite rejected: passed'
  test ! -e "$work/wrong"
fi

db=$work/test.db
timeout 30 env -i LEAN_NUM_THREADS=1 "$probe" create "$db"
test -s "$db"
test ! -e "$db-wal"
test ! -e "$db-shm"
timeout 30 env -i LEAN_NUM_THREADS=1 "$probe" reopen "$db"
