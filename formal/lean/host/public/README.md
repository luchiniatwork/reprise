# Native v1 ingress and feeds

[Protocol](../../../../specs/protocol.md) · [Commit service](../commit/README.md) ·
[Store](../store/README.md) · [Transport](../transport/README.md)

`import Public`; `open Reprise.Host`. This library supplies handlers, not an
independent server, actor registry or writer. Nothing here imports the private
CLI. No Bun, Node or Python process is needed on the serving path.

## Build and test

From the repository root:

```sh
LEAN_NUM_THREADS=2 nix develop --no-update-lock-file --command bash formal/lean/host/public/check.sh
LEAN_NUM_THREADS=2 nix develop --no-update-lock-file --command bash formal/lean/host/transport/check.sh
```

[check.sh](check.sh) builds with warnings as errors, on local disk under
`REPRISE_TEST_DIR` or this directory. Its temporary owner-only directory holds
the test binary, generated test tokens and disposable databases. Run in the
pinned shell: the parent Lake project does not supply these scratch oleans,
and editors outside Nix may lack the Boost, libcrypto and Python imports.

**Vertical assembly**, inside that shell with absolute `out` and a separate
application entry point (use the module's own directory for Lean):

```sh
set -euo pipefail
export LEAN_NUM_THREADS=2
source formal/lean/host/commit/build.sh
source formal/lean/host/public/build.sh
build_commit "$out/commit"
bash formal/lean/host/transport/build.sh "$out" library
export LEAN_PATH="$out:$LEAN_PATH"
build_public "$out/public"
# Build workers against this same Commit, preserving LEAN_PATH.
(cd "$main_src" && lean -DwarningAsError=true -c "$out/Main.c" ./Main.lean)
leanc -O2 -c "$out/Main.c" -o "$out/Main.o"
bash formal/lean/host/transport/link.sh "$out" "$out/server" "$out/Main.o" \
  "${public_link[@]}" "${worker_objects[@]}" "${commit_link[@]}"
```

`build_public` adds only the public modules, [primitive shim](private.c) and
`-lcrypto` to `public_link`. Do not duplicate Commit, Store, SQLite, Transport or
Reprise. The pinned [packages](../transport/packages.nix) include OpenSSL 3.5.9
(Apache-2.0): RAND_bytes, CRYPTO_memcmp and SHA256. Keep the Nix runtime closure.
Don't link Test or Vectors into the application.

```lean
import Public
open Reprise.Host

def run (path credentials : String) (settings : Commit.Settings)
    (listening : UInt16 → IO Unit) (origin : String) (port : UInt16) : IO Unit := do
  let a ← Public.Authority.load credentials
  let s ← Commit.Service.start path "examples" a.policy settings
  try
    -- Start internal producers here, with this same s.
    Public.serve s a listening origin port
    -- Stop and join producers in a nested finally before s.stop.
  finally s.stop
```

Keep `listening` fast; report the port, not credentials. Defaults: no allowed
present Origin, ephemeral port, 30 s ping. Bind is always 127.0.0.1. Plaintext
is for isolated tests or a trusted private hop **only**. Native clients use
Bearer in Authorization on POST and upgrade. A browser inspector may POST
reads from the exact allowed HTTPS origin behind a trusted same-origin TLS
endpoint, with a short-lived runtime bearer in memory only. No cookie, query
token, forwarded identity, browser WS workaround or arbitrary cross-origin read.

For custom lifecycle integration `let app ← Public.listener s a listening` and
`try Reprise.Transport.serve app.handler origin port finally app.drain`.
`Public.serve` already does this. Drain before closing root admission or
storage. Only one socket thread owns these callbacks. Share the same `a`
with Commit and listener throughout. Never accept a client-supplied Principal,
trusted operation, clock, adapter, artifact, migration, or test hook.

## Private policy file

Pass a **path**, never the token, on the command line. Provision outside the
repository under a protected directory. Use a regular file owned by the
effective user, mode 0600, no final symlink. The shim checks the opened fd,
size (1–65536 bytes) and permissions. Use atomic replacement and a single
trusted administrator. The UTF-8 JSON root is an array of at most 64 records;
an empty array grants nothing. Exactly these fields:

- `token`: distinct, uniformly random 32 bytes as 64 lowercase hex digits
  (e.g. `secrets.token_hex(32)` in an offline provisioner). The server checks
  syntax, not entropy. `expiresMs`: positive safe integer, Unix milliseconds.
- `tenant`, `environment`, `principal`, `generation`: strings of 1–128 scalars.
  Keep principal stable across token rotation and never recycle identities.
  Bump generation on policy or ownership changes, including re-grant.
- `refs`: array of up to 256 exact v1 root refs. `"*"` explicitly authorizes
  every ref in the scope, still subject to grants and restrictions. Prefer
  specific assignments. A ref in a request is never evidence of ownership.
- `grants`: array of exact strings. `discover:booking`, `discover:Order`,
  `discover:Proof` permit the family's declared filters, **not** observation.
  `observe:booking`, `observe:Order`, `observe:Proof` permit entire visible rows.
  Creation additionally requires `create:booking:1`, `create:Order:1`,
  `create:Order:2` or `create:Proof:1`. Sending additionally requires
  `send:RESERVE`, `send:CONFIRM`, `send:ADMIT`, `send:PAYMENT_RECEIVED`,
  `send:DISPATCHED`, `send:CANCEL` or `send:REVIEW`. No implied ADMIT.
- Optional exact strings (1–128 scalars): `customerId` constrains Order and
  booking creation, and Order filters and visibility; `showId` constrains
  booking creation, filters and visibility; `issue` constrains Proof creation
  and visibility; `seatId` restricts RESERVE payloads only. Omission grants
  all values for that dimension. **Existing booking ownership comes from
  assigned refs and show, not customerId** (private, not part of the view).
  Do not grant wildcard refs for per-customer booking access. Observation
  includes any seat. A REVIEW grant allows either boolean.

`a.revoke scope principal` immediately removes all matching entries in memory.
Persist the removal in trusted config too, before restart or reload.
`a.reload path` replaces the table and invalidates all current sessions, even on
failure (empty table and error). Run file IO off the socket loop. Credentials
have random internal session IDs. Cursor policy includes a digest of the
canonical record excluding token and expiry, so changed grants invalidate
old handles even with an unchanged generation; a token-only rotation can
resume. Receipt identity remains stable. Rights are immutable per session:
a live check verifies that exact session, principal, policy generation, scope
and expiry. Commit checks action, actual/proposed full row and payload inside
its transaction; each pending disclosure and heartbeat checks liveness again.
No claim of recalling bytes already handed to a socket. Protect the DB, WAL,
backups and private audit: public access records retain principal/scope,
action/ref, command ID, event name or family and result, not raw payloads,
bearers or cursors. The underlying commit journal and evidence remain private.
No identity is assigned to malformed transport or failed authentication.

## Semantics, limits and handoff

- [Wire](Wire.lean) checks raw UTF-8, lexical depth, number spelling and
  surrogate pairing before Lean 4.37's duplicate-key-rejecting JSON parser.
  Exact closed v1 validation precedes admission. The **whole** decoded command
  goes to `s.submit`. Family-valid Order events still need the existing pin:
  Commit checks that *after* dedupe and the authoritative head check.
- [Public](Public.lean) owns at most 16 dedicated application jobs (including
  abandoned waiters), one per connected peer at a time. Eight transport slots,
  5 s absolute HTTP deadline, 16 KiB headers and input. Deferred POST polling
  only consumes finished tasks. Deadlines/disconnects drop the response, never
  cancel admitted work. A lost response means retry the **identical** command.
  Each socket admits 32 waiting controls and 16 active subscriptions. Alternate
  controls with round-robin pulls; no second pull during a write. One encoded
  output at most (128 KiB, below the 1 MiB queue cap), not a broadcast queue.
  Overload before HTTP admission gives unavailable; if a feed cannot safely
  enqueue control or deliver, close 1013. Revocation stops delivery (1008).
- [Directory](Directory.lean) uses `s.db` only, not the resident cache.
  Latest reads use item/candidates and a high-water mark from one transaction;
  historical pages and windows use scanAt with filtering and authorization
  before limiting. At most 128 batches of 64 candidates per scan; exhaustion
  fails closed rather than truncating a result. SQL work can exceed the row
  budget; historical reconstruction can be expensive. On startup the Store
  compares scoped accepted journal counts (including migration) with feed
  counts and maxima. Under single-owner, append-only operation the check
  need not run again on polls or commits. A damaged scope gets reset on
  attach and invalidPage on continuation. No new handles or fresh turns
  until restored; current reads without continuation and saved replies still
  work. This detects missing rows, not arbitrary tampering or live edits.
  This is a small single-process host, not a latency or scalability claim.
- [Feeds](Feeds.lean) persists a random scope/principal/policy/view/operation/
  target/effective-limit bound handle before disclosure. No pruning. Hard
  **100,000 stored handles per database** across pages and feeds: exhaustion
  refuses new cursors (503 or terminal reset); provision accordingly. There
  is no fairness quota per principal, compaction, or wall-clock handle TTL.
  A live poll reads up to 32 contiguous changes, ignoring hints. Invisible
  changes advance the internal cut but not the last disclosed token. Window
  displacement/refill uses a single replacement. A watch with `after` and
  `sync:true` records the attach-time high-water mark privately. Pulls stop
  there to issue one chained `synced` handle before later edits, even for
  an empty or invisible suffix. This costs one handle per opted-in resume.
  Omit the flag for older clients. No ordering across subs.
- **Clients:** persist each frame with its cursor; ignore duplicates at the
  applied cursor. On mismatch/reset replace from a new snapshot. Resume from
  the last **applied** token, not the last one read. Purge on revocation.
  **Crash tests:** use the same DB and policy file across processes and the
  internal Commit hooks, not an HTTP fault endpoint. No durable guarantee for
  an access audit separate from the command transaction if the process dies.
- [Vectors](Vectors.lean), [Test](Test.lean) and [check.py](check.py) run raw
  and schema fixtures plus real HTTP/WS clients. They exercise auth, private
  mode rejection, hidden rows, disjoint grants, eviction, deferred disconnect,
  precommit revocation, Order 3/2/1, `s.trusted .migrateOrder`, multiple
  windows, policy reset, missed notifications, private batches across 101
  hidden changes, replay, token rotation and process reopen. The gap check
  damages only an **offline disposable copy**. Private test barriers use stdin.
  Transport checks separately cover TLS test termination, fragmentation,
  stalled receivers, ping/pong and shutdown. Not abrupt-crash, power-loss,
  cap-exhaustion, provider, production TLS, or exactly-once delivery tests.
