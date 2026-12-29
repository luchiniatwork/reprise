# Source from Bash inside nix develop; use an owned output directory.
store_src=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source "$store_src/../sqlite/build.sh"

build_store() {
  local out project module
  export LEAN_NUM_THREADS=2
  mkdir -p "$1"
  out=$(cd "$1" && pwd)
  project=$(cd "$store_src/../.." && pwd)
  (cd "$project" && bun cedar/prepare.mjs && lake build Reprise:static CedarRuntime:static --wfail)
  build_sqlite "$out/sqlite"
  export LEAN_PATH="$out:$project/.lake/build/lib/lean:$LEAN_PATH"
  store_link=()
  for module in StoreBase StoreFeed StoreWork StoreRemedy StoreRecovery Store; do
    (cd "$store_src" && lean -DwarningAsError=true -o "$out/$module.olean" \
      -c "$out/$module.c" "./$module.lean")
    leanc -O2 -c "$out/$module.c" -o "$out/$module.o"
    store_link+=("$out/$module.o")
  done
  store_link+=("$project/.lake/build/lib/libreprise_Reprise.a" "$project/.lake/build/lib/libreprise_CedarRuntime.a" "${sqlite_link[@]}")
}
