# Source from Bash in the Nix shell. Pass an owned build directory, not the source.
sqlite_src=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

build_sqlite() {
  local out lib feature
  mkdir -p "$1"
  out=$(cd "$1" && pwd)
  case $(uname -s) in
    Linux) feature=-D_GNU_SOURCE; lib=${REPRISE_SQLITE_LIB:?}/libsqlite3.so ;;
    Darwin) feature=-D_DARWIN_C_SOURCE; lib=${REPRISE_SQLITE_LIB:?}/libsqlite3.dylib ;;
    *) echo 'Unsupported SQLite host' >&2; return 1 ;;
  esac
  "${REPRISE_CC:?}" -std=c11 "$feature" -O2 -fPIC -Wall -Wextra -Werror \
    -isystem "$(lean --print-prefix)/include" -I"${REPRISE_SQLITE_INCLUDE:?}" \
    "-DREPRISE_SQLITE_FILE=\"$lib\"" -c "$sqlite_src/sqlite.c" -o "$out/binding.o"
  (cd "$sqlite_src" && lean -DwarningAsError=true -o "$out/Sqlite.olean" -c "$out/Sqlite.c" Sqlite.lean)
  leanc -O2 -c "$out/Sqlite.c" -o "$out/Sqlite.o"
  export LEAN_PATH="$out${LEAN_PATH:+:$LEAN_PATH}"
  sqlite_link=("$out/Sqlite.o" "$out/binding.o" "$lib" "-Wl,-rpath,$REPRISE_SQLITE_LIB")
}
