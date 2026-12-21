# Source after build_commit and transport/build.sh (library). LEAN_PATH must
# contain both sets of prerequisites. No re-linking or implicit rebuilds.
public_src=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

build_public() {
  local out module
  mkdir -p "$1"
  out=$(cd "$1" && pwd)
  export LEAN_NUM_THREADS=2 LEAN_PATH="$out:${LEAN_PATH:?build Commit and Transport first}"
  public_link=()
  for module in Wire Authority Directory Feeds Public; do
    (cd "$public_src" && lean -DwarningAsError=true -o "$out/$module.olean" \
      -c "$out/$module.c" "./$module.lean")
    leanc -O2 -c "$out/$module.c" -o "$out/$module.o"
    public_link+=("$out/$module.o")
  done
  cc -O2 -Wall -Wextra -Werror -I"$(lean --print-prefix)/include" -c "$public_src/private.c" -o "$out/private.o"
  public_link+=("$out/private.o" -lcrypto)
}
