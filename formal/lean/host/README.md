# Local native host

From the repository root, on a trusted machine with local storage:

```sh
LEAN_NUM_THREADS=2 nix develop --no-update-lock-file
export LEAN_NUM_THREADS=2
bin=$(mktemp -d)
bash formal/lean/host/build.sh "$bin/server"
state=$(python3 formal/lean/host/init.py)
"$bin/server" "$state"
```

The executable prints `port N` **after** binding `127.0.0.1`. Use that port
until shutdown. The command is `server /absolute/state [port [https://origin]]`;
port 0 (default) asks the OS. Run from the trusted repository root: [Commit](commit/README.md)
loads the pinned definitions from `examples/`. Keep the Nix runtime closure.
[Main.lean](Main.lean) is the only entry point needed. [Native.lean](Native.lean)
opens one authority and one actor service for both [public requests and feeds](public/README.md)
and [simulated workers](workers/README.md). It uses Unix milliseconds, initially
1000 ms per logical tick, not a tick per request. No gateway, CLI subprocess,
provider credentials, fault controls or trusted operation endpoints.

## Private setup and clients

[init.py](init.py) creates a **new** disposable mode-0700 directory under `/tmp`.
It prints only its path. Keep that path for restart. Its mode-0600 `policy.json`
contains three random one-hour credentials for `booking/b42` (S9, C7, A1):
`phone` and `desk` may create, reserve and confirm; `inspector` can only read.
No ADMIT. See the [Bun client](../../../src/remote/README.md) and
[read-only browser walkthrough](../../../src/remote/README.md#browser-reads).
A trusted local test client can select its record by `principal`
from this JSON array. Give an actual client only its own token through a
protected channel, never the policy file. Do not print tokens or put them
in arguments, URLs, logs, the checkout, browser storage or static assets.

- Follow the [v1 protocol](../../../specs/protocol.md). Send `Authorization: Bearer <token>`
  on both `POST /v1/actors` (JSON, Content-Length) and the `/v1/feed` upgrade
  (text, `reprise.v1.view1`, no compression). Native clients may omit Origin.
  To seed this demo, create `booking/b42` version `"1"` with input
  `{"showId":"S9","customerId":"C7"}`, then send `RESERVE` with `seatId: "A1"`
  at epoch `"1"`, revision `"0"`. Wait for `reserved` at `"2"` before `CONFIRM`.
  Use a distinct command ID per intent. Retry only the identical request after
  a lost response. Resume each subscription from its last **applied** cursor.
- Plaintext loopback is only for isolated local tests or a trusted private hop.
  Otherwise require a trusted HTTPS/WSS endpoint. No TLS termination here.
  Default: reject any present Origin. To permit browser reads, configure one
  exact HTTPS origin (scheme, host and non-default port, no trailing slash),
  serve the inspector there and route same-origin `/v1/actors` to this listener.
  Use an in-memory short-lived read bearer supplied at runtime. No cookies,
  forwarding-header identity, browser WS authentication or CORS workaround.
- Eight connections total, 5 s HTTP deadline, 16 KiB headers and input,
  128 KiB output, 16 subs/socket, 30 s heartbeat. See [transport](transport/README.md)
  and [application limits](public/README.md#semantics-limits-and-handoff).
  No pruning: budget disk for all evidence and receipts. 100,000 persistent
  cursor handles per actor database. This is not a production deployment.

## Stop, rotate and reopen

Send SIGINT (Ctrl-C) or SIGTERM after readiness and wait for exit. The listener
stops accepting, closes feeds and drains admitted jobs. Workers join in-flight
calls, then Commit drains and closes SQLite before releasing ownership.
Pending work need not be empty. Restart with the same state directory to scan
it. For revocation or rotation **stop first**, atomically replace `policy.json`
while stopped, then restart. Editing the file alone does not revoke a live
session. Follow the [policy rules](public/README.md#private-policy-file),
including stable identities and a new generation for changed access.

Use a trusted absolute directory (no trailing slash), trusted ancestors, no
symlinks, concurrent edits, hard links or other writers. [owner.c](owner.c)
checks owner and modes, sets a private umask and takes a nonblocking advisory
`flock` on the directory, not on SQLite files. Requires working directory
locks, WAL and sync. Protect **both** `actors.sqlite` and `provider.sqlite`,
WAL, sidecars, policy, audit and backups. Back up and restore the entire pair
only together after shutdown. Both databases must exist or both must be new.
A failure during first initialization may leave a partial pair: do not delete
one database to force startup. Use a fresh disposable directory or restore a
known good pair. This does not detect swapping valid files or inconsistent
backups. The [ledger](workers/README.md#durability-review-and-crash-handoff)
simulates idempotent provider truth, not exactly-once external delivery.
Delete only your own disposable directories after stopping and finishing tests.

## Native checks and driver integration

For the [complete verification sequence](../../../README.md#milestone-3-checks)
use a clean checkout on Linux with trusted local disk, including `/tmp`,
working locks, WAL and sync. Run the [host suite](check-all.sh) from the
repository root inside the pinned shell:

```sh
bash formal/lean/host/check-all.sh
```

The suite runs serially. After isolated [transport](transport/check.sh)
and [SQLite](sqlite/check.sh) probes, it shares one host build across
[store](store/README.md), [commit](commit/README.md), [workers](workers/README.md),
[public API](public/README.md), Booking, [private simulated rewind](execution/README.md),
[Bun client](client/check.mjs), [two-client recovery](client/recovery.mjs),
[crash and restore](crash/README.md) and [parity](bench/README.md#checks-before-samples)
drivers. Parity runs `--check` only. The host uses the
[pinned SQLite 3.54.0 with the WAL reset fix](sqlite/README.md#pins-and-linkage).
Tests use disposable state, generated credentials and loopback sockets.
No real providers. The crash harness kills only its own test processes at
private barriers.

For optional [browser checks](../../../src/remote/README.md#checks), run
`bun run build` first and pass a trusted Chromium path to `check-all.sh`.
The harness uses a disposable profile, private DevTools pipes and a temporary
loopback TLS relay. This does not test a production TLS endpoint.

For just the Booking vertical slice:

```sh
# From the repository root, outside the shell:
LEAN_NUM_THREADS=2 nix develop --no-update-lock-file --command bash formal/lean/host/check.sh
```

[check.sh](check.sh) builds both executables once in a private temporary
directory. [The Booking test](vertical/check.py) uses actual loopback clients
and a separate [driver](vertical/Driver.lean) for private barriers. This is
clean restart and lost HTTP reply coverage, **not** abrupt crash or power loss.
The default Bun suite does not build Lean.

For another driver, inside the same Nix shell, from the repository root:

```sh
set -euo pipefail
source formal/lean/host/build.sh
work=$(mktemp -d)
build_host "$work/lib"
link_host "$host_src/Main.lean" "$work/server"
link_host "$host_src/vertical/Driver.lean" "$work/driver"
python3 "$host_src/vertical/check.py" "$work/server" "$work/driver"
```

[build.sh](build.sh) exports `LEAN_PATH`, `host_src`, `host_out` and sets
`host_link` for the current shell. Compile extra modules there with
`lean -DwarningAsError=true`; pass extra objects **after** the target to
`link_host`. Call it serially: it reuses `entry.c` and `entry.o`. It calls
[transport/link.sh](transport/link.sh) with all dependencies exactly once.
The parent Lake project and editor do not provide these scratch imports,
Nix headers or test-only Python packages. Do not add them to the private CLI.

- Client: use the normal executable. No worker gate is needed; consume all
  durable changes even if the latest read is already at `confirmed`.
- [Booking recovery](../../../src/remote/README.md#simulated-booking-recovery): a separate
  test listener uses the same authority and manual simulated scans. The
  private fixture approves and replays only while that listener is stopped.
  Use fresh schema-2 stores and their paired simulators, never a user database.
  There is no upgrade or public recovery endpoint.
- Crash driver: `import Native`, `open Reprise.Host`, then
  `Native.withHost state run workers tests` with private `Workers.Settings`
  (including `nowMs`) and `Commit.TestHooks`. `run s a w` may serve with
  `Public.serve s a Native.listening`. Join any driver jobs before returning.
- Recorded parity: reuse the build, **not** the live workers or clock.
  Start one [Commit.Service](commit/README.md#integration) on a separate store
  with `.recorded` and submit the recorded causes only. Never run this live
  assembly on replay, archive or fork storage.
