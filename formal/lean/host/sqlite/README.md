# Lean SQLite feasibility gate

This is a native storage primitive for the [single-process host](../../../../specs/protocol.md#one-process-first), not the actor store. No JS, external database process, Lake dependency, CLI change or application schema. `Probe.lean` uses disposable test tables only.

## Reproduce

From the repository root, on a local filesystem with Nix flakes enabled:

```sh
nix flake check --no-update-lock-file -L
nix flake check --no-update-lock-file --all-systems --no-build
nix develop --no-update-lock-file --ignore-environment --command bash -ec \
  'REPRISE_TEST_DIR=$PWD/formal/lean/host/sqlite bash formal/lean/host/sqlite/check.sh'
```

The last command forces a fresh build and places an isolated temporary directory on the checkout volume rather than assuming `/tmp` is persistent. The script removes that directory on exit. Omit `REPRISE_TEST_DIR` for `$TMPDIR` (the flake check). The probe itself runs with `env -i LEAN_NUM_THREADS=1`, without a library search path. The negative loader test deliberately preloads a copy of the **same patched library**.

**Results:** x86_64-linux, ext4, GCC 16.2.0, glibc 2.44-57, Lean 4.37.1 and SQLite 3.54.0 passed. The Linux interpreter matched `REPRISE_LOADER`; its `--list` output included `$REPRISE_SQLITE_LIB/libsqlite3.so`. A different inode failed before open. Both the writer and a separate read-only connection checked WAL and synchronous FULL. Tests exercised binary and NUL-containing text round trips, integer extremes, NULL, statement errors, callback failure, deferred constraint failure at commit, automatic rollback, stale epoch/revision/position/fingerprint, queue saturation, reader snapshots across commit, read-only rejection, drain and close. A second process reopened the database and checked the exact committed rows. The other flake platforms (aarch64-linux, aarch64-darwin) were evaluated only. Darwin uses the platform dyld and a Nix dylib, not an ELF loader; the ELF checks and preload test are Linux-only. Do not infer platform support from evaluation alone.

## Pins and linkage

- The existing [lock](../../../../flake.lock) pins nixpkgs `76157f8d405e0f945221a6de0e2ee9609e888be1`. Its [SQLite derivation](https://github.com/NixOS/nixpkgs/blob/76157f8d405e0f945221a6de0e2ee9609e888be1/pkgs/development/libraries/sqlite/default.nix) builds 3.54.0 from `sqlite-src-3540000.zip` (`sha256-iEdlmCHgxRFr0UqUZEyCupMrLZoFrIGvLjSvgUqtfFg=`). SQLite is [public domain](https://sqlite.org/copyright.html), `blessing` in nixpkgs. This release includes the [WAL reset fix](https://sqlite.org/wal.html#walresetbug) present since 3.51.3. No code from [leansqlite](https://github.com/leanprover/leansqlite/tree/fe21fb8a3baa933605fbf827719237b7ab8191dc) (Apache-2.0) or its pre-fix 3.51.1 amalgamation is imported, compiled or linked.
- [flake.nix](../../../../flake.nix) verifies the official Lean 4.37.1 tarballs by per-platform SHA-256. Lean is Apache-2.0; see its `LICENSES` for bundled dependencies. The Linux system compiler and binutils are GPL-3.0-or-later; glibc is LGPL (nixpkgs `lgpl2Plus`). This is not a relocatable distribution. Keep the loader and the Nix store library closure available.
- The C shim uses Nix's `stdenv.cc` and SQLite headers; generated Lean C and final linking use `leanc`. The shared library path and rpath are explicit. Before each open, `dladdr` and `stat` check the actual version function's library identity against that path. The binding checks the runtime version number, full source ID against headers and thread safety. Keep the flake and C version checks in sync when reviewing upgrades. This is a linkage check, not protection against a hostile loader or process.

## Use from the existing project

In `nix develop --no-update-lock-file`, from the repository root, this builds a separate native executable with both modules. It does not add a target to the private CLI. `build_sqlite` exports `LEAN_PATH` and sets the Bash array `sqlite_link` in the current shell. Use a dedicated output directory. The native externs require linking; `lean --run` alone does not load them.

```sh
set -euo pipefail
cd formal/lean
export LEAN_NUM_THREADS=2
bun cedar/prepare.mjs
lake build Reprise:static CedarRuntime:static --wfail
source host/sqlite/build.sh
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
build_sqlite "$out"
export LEAN_PATH="$PWD/.lake/build/lib/lean:$LEAN_PATH"
lib=$PWD/.lake/build/lib/libreprise_Reprise.a
cedar=$PWD/.lake/build/lib/libreprise_CedarRuntime.a
cd "$out"
printf '%s\n' 'import Reprise.Data' 'import Sqlite' \
  'def main : IO Unit := do IO.println Reprise.profile; IO.println (← Reprise.Sqlite.runtime)' >Smoke.lean
lean -DwarningAsError=true -c Smoke.c Smoke.lean
leanc -o smoke Smoke.c "$lib" "$cedar" "${sqlite_link[@]}"
env -i ./smoke
```

The smoke test printed `reprise-core/1` and the pinned version/path. For the host, replace `Smoke` with the host modules and include their generated objects. Example transaction shape (`open Reprise.Sqlite`):

```lean
def lookup (reader : Worker) (key : String) : IO (Task (Except IO.Error Rows)) :=
  reader.submit fun db => db.query "SELECT ?" #[.text key]
```

- At startup call `Worker.start path` **once** for the writer, then `Worker.start path (reader := true)` for each independent reader. Each owns a dedicated task and connection. Default queue capacity is 64 jobs, configurable at startup. `submit` never waits on SQLite. Full/closed queues throw before admission. Await the returned task off the network loop, or attach a continuation. An accepted job runs even if its client disconnects. At shutdown call `stop` on each worker; it drains, joins and checks `sqlite3_close`.
- One callback is one transaction (`BEGIN IMMEDIATE` on the writer, `BEGIN` on a reader). The reader cut starts at the first read. Do not escape the connection, run nested jobs, await network I/O or dispatch effects inside a callback. Use trusted, bounded, single SQL statements with anonymous `?` parameters. Results are materialized arrays of `Value.integer Int64`, `.text String`, `.blob ByteArray` and `.null`; REAL is unsupported. For byte-exact evidence use BLOB. SQLite text functions can treat NUL specially. Check bounds **before** converting protocol counters to `Int64`.
- Use `UPDATE … WHERE … RETURNING …` to check every expected head field. An empty result is not an exception: **throw** on a lost condition to roll back prior writes, then redo receipt and head checks. Never publish a candidate before successful task resolution. Errors include numeric SQLite codes but not SQL or payloads. No automatic retry or busy wait. An uncertain outcome requires durable receipt/head reconciliation; do not classify all errors as known non-commits.

## Optional editor setup

Lake does not build this module by default. For Lean LSP and clangd on Linux, run the following in a fresh `nix develop` from the repository root and reload the editor. The generated files are local; refresh them after changing toolchains. The probe does not depend on them.

```sh
cd formal/lean/host/sqlite
mkdir -p ../../.lake/build/lib/lean
lean -o ../../.lake/build/lib/lean/Sqlite.olean Sqlite.lean
printf '%s\n' -std=c11 -D_GNU_SOURCE "-I$(lean --print-prefix)/include" \
  "-I$REPRISE_SQLITE_INCLUDE" "-DREPRISE_SQLITE_FILE=\"$REPRISE_SQLITE_LIB/libsqlite3.so\"" > compile_flags.txt
"$REPRISE_CC" -E -v -x c /dev/null 2>&1 | awk '/^ \/nix\/store\/.*-glibc-.*-dev\/include$/ { print "-I" $1 }' >> compile_flags.txt
```

## Scope

This tests graceful persistence and task isolation with simulated work, not power loss, abrupt process death, real sockets, bounded result sizes, latency, authorization, exactly-once delivery or the host's crash/recovery protocol. Use local storage with working locks and sync semantics, not a network filesystem.
