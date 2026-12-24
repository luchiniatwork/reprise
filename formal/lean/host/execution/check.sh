#!/usr/bin/env bash
# Source after build_host and build_fixture, or run standalone.
execution_src=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

check_execution() {
  link_host "$execution_src/Driver.lean" "$1" "$host_out/Fixture.o"
  python3 -B "$execution_src/check.py" "$1"
  python3 -B "$execution_src/crash.py" "$1"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  set -euo pipefail
  umask 077
  unset PYTHONOPTIMIZE
  cd "$execution_src/../../../.."
  source formal/lean/host/build.sh
  source formal/lean/host/fence/check.sh
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  build_host "$scratch/lib"
  build_fixture
  check_execution "$scratch/driver"
fi
