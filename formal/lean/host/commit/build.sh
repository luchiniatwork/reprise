# Source from Bash inside nix develop. Use a dedicated output directory.
commit_src=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source "$commit_src/../store/build.sh"

build_commit() {
  local out module
  mkdir -p "$1"
  out=$(cd "$1" && pwd)
  build_store "$out/store"
  export LEAN_PATH="$out:$LEAN_PATH"
  commit_link=()
  for module in CommitHead Commit; do
    (cd "$commit_src" && lean -DwarningAsError=true -o "$out/$module.olean" \
      -c "$out/$module.c" "./$module.lean")
    leanc -O2 -c "$out/$module.c" -o "$out/$module.o"
    commit_link+=("$out/$module.o")
  done
  commit_link+=("${store_link[@]}")
}
