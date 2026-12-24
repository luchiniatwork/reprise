# Source after build_commit. Append only workers_link to the application objects.
workers_src=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

build_workers() {
  local out module
  : "${LEAN_PATH:?build Commit first}"
  mkdir -p "$1"
  out=$(cd "$1" && pwd)
  export LEAN_PATH="$out:$LEAN_PATH"
  workers_link=()
  for module in Simulated Dispatch Remedies Workers; do
    (cd "$workers_src" && lean -DwarningAsError=true -o "$out/$module.olean" \
      -c "$out/$module.c" "./$module.lean")
    leanc -O2 -c "$out/$module.c" -o "$out/$module.o"
    workers_link+=("$out/$module.o")
  done
}
