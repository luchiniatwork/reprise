# Remote v1 client and read-only inspector

This client consumes the [public protocol](../../specs/protocol.md), not a kernel, worker or recovery interface. The [native host](../../formal/lean/host/README.md) remains the authority. No JavaScript server is required.

## Bun 1.4.4

Use [client.ts](client.ts) in a trusted native process. Obtain **one** short-lived token, its expiry in Unix milliseconds and stable scope metadata from trusted provisioning, never from URLs, command arguments, logs or bundled configuration. `origin` is an exact HTTPS origin without a trailing slash. Only isolated tests may set `isolatedLoopback: true` for `http://127.0.0.1:<port>`. Use a trusted endpoint that supports authenticated WSS upgrades and HTTPS POST without redirects, compression, cookies or header/body logging.

```ts
import { Database } from 'bun:sqlite';
import { client } from './src/remote/client.ts';
import { sqliteResume } from './src/remote/sqlite.ts';

// Dedicated exclusive DB under a private directory, outside the checkout.
const db = new Database(privateCachePath);
const c = client({ origin, token, expiresMs, resume: {
  store: sqliteResume(db), authority, tenant, environment, principal, generation,
} });
try {
  const ref = 'booking/b42';
  const created = await c.create({ ref, commandId: 'start', version: '1', input: { showId: 'S9', customerId: 'C7' } });
  const cancel = c.subscribe(ref, displaySnapshot);
  const stopWatching = c.watch({ machine: 'booking', showId: 'S9' }, displayCollection);
  const receipt = await c.send({ ref, commandId: 'seat', epoch: created.epoch,
    expectedRevision: created.revision, event: { type: 'RESERVE', seatId: 'A1' } });
  // A receipt is not worker completion. Keep the session open to receive snapshots.
  await showUntilDone(receipt);
  cancel(); stopWatching();
} finally { c.disconnect(); db.close(); }
```

- `get(ref)` returns one authorized item. `find(filter, limit = 50)` follows all pages at the same cut. `limit` is the page size. On `invalidPage` start again; no partial result is returned. Use `{machine:'Order',tag:'open'}` across versions vs `{machine:'Order',version:'2',state:'open'}` for a path. The demo policy covers Booking only.
- Supply a fresh command ID per intent. Retain the exact request for retry. No automatic command retries. `RemoteError.code === 'unknownCommit'` includes ambiguous transport loss; repeat the identical request with the same principal and ID. A changed request under a used key is refused. `conflict` includes `error.head`; a `rejected` receipt is a decision. Refresh before a new intent. Do not derive a receipt from a feed.
- One native socket per client, up to 16 distinct active targets. `subscribe` and `watch` return cancellation functions. Cancellation stops local delivery immediately. An opening target still counts toward 16 until its terminal reply: the client sends cancel only after ready/resumed, never after error/reset. A watch limit bounds the actual window. The observer receives `{status, stale, items}` with detached full rows after application, not cursors. The client retries transient disconnects with exponential backoff (250 ms to 15 s). It resets the delay only after all remaining targets are synchronized. Offline, connecting, reset and terminal states have no visible rows. `ready` identifies an authorized snapshot. `resumed` authenticates the cached cut but remains **stale**. Direct roots clear the flag when a `change` or `synced` matches a fresh HTTP get by monotone revision and content. HTTP never advances the cursor. Watches request `sync:true` on resume and keep every replayed edit stale until an ordered `synced` acknowledgment of the attach-time cut, even when the window returns to identical rows. This does not guarantee zero lag. **Upgrade the host first**: older hosts reject the flag (1008, cache purge). Ordinary callers omitting it get no new frames. Each `change` replaces the displayed rows. A reset or discontinuity discards that pair, fences the old socket and reattaches without `after` while peers resume.
- Without `resume`, progress is in memory only. With it, a single SQLite statement replaces each cursor **with** its applied rows before notification. The callback is not a durable application transaction. On storage error stop, repair or discard the cache before reuse. `disconnect()` ends this client and drops credentials; construct a new client to resume. Cancellation retains progress. `logout()` on the active session, expiry, 1008 or HTTP access denial purges the store. A feed access error removes just that target. No offline revocation detection or forensic erasure; protect disk, sidecars and backups. Erase any copies held by the application too.
- Use one exclusive cache per active client and one stable `authority` per host database (even if a loopback port changes). Switching any scope field clears prior data. Metadata is local partitioning, **never** authorization. No cached row is shown until the host accepts its bound cursor. The client retains command identities in memory for the session; the host owns durable retry records. Client-side WebSocket size checks apply after Bun reassembles the frame.

## Simulated Booking recovery

Run `bash formal/lean/host/check-all.sh` in the [pinned shell](../../README.md#milestone-3-checks). The [client scenario](../../formal/lean/host/client/recovery.mjs) creates fresh private `t/test` pairs and credentials. No existing database, manual credential handling or production service is needed.

1. The desk and phone subscribe to `booking/b42` and watch show S9. Each saves both cuts at confirmed epoch 1/r4. The read-only inspector can get the same public item.
2. The test stops the listener, then uses the [private operator fixture](../../formal/lean/host/execution/README.md) to preview, approve and fence. That driver is **not** a server. Never use it on an open pair or user data.
3. The [test listener](../../formal/lean/host/client/Driver.lean) reopens with the normal owner lock, authority and socket handlers. Only the harness can pace simulated scans over stdin. The desk resumes at r4, catches up to fenced r5 and observes released r6 → corrected r7 → epoch 2, draft r8. The inspector checks `get` and `find` after each step. The original seat stays visible while recovering; only draft clears it.
4. The phone reconnects after r8. Both streams apply each missed revision, not just the last row. Ignore stale views for current decisions. The test checks both durable cursor chains, a wrong-principal reset and an old-epoch command conflict.
5. The listener stops again. The test rechecks the saved operator approval and verifies the original r4 prefix without workers. The paired provider ledger stays identical. This is private local test access, **not** a public replay API or deployed operator authentication.

Two other disposable pairs show reserved r2 → fenced r3 → released r4 → draft r5 (no mail), and a refused correction → `needsReview` r7 with the release still recorded. Review is terminal here. There is no recovery button or resolution command.

[Client rules](../../specs/protocol.md#applying-recovery-edits): the only epoch change on a retained row is 1 → 2 at the next revision, from verified public progress to the same Booking in draft. Keep the whole applied value in a custom resume store, including optional `sources` while fenced or released. It contains only an already seen public state per ref, not an approval or receipt. If a client first sees a run mid-recovery, it cannot infer a reserved-only shortcut from `released` or a revision number. It requests a fresh authorized snapshot instead. Filtered watches can legitimately leave and re-enter; they do not supply hidden history.

## Browser reads

`bun run build` leaves the [local walkthrough](../../README.md#open-the-local-inspector) and its `connect-src 'none'` unchanged. Opt in by serving **only** `build/examples/inspector-remote.html` and `inspector-remote.js` from a dedicated trusted HTTPS origin. Do not serve the checkout or the private state directory. At the same TLS endpoint route only `/v1/actors` via the trusted private hop to Native. Use `Cache-Control: no-store`, `Content-Security-Policy: frame-ancestors 'none'`, no service workers, cookies, redirects or request logging. Pass exactly that HTTPS origin to Native at startup. No browser WebSocket or credential proxy.

Open the remote page directly. Check the displayed origin before entering a short-lived **read-only** bearer (demo principal `inspector`). Choose **Get one root** → `booking/b42` or **Bookings by show** → `S9`, then **Read**. The page only sends same-origin POST reads. Refresh rechecks authorization; revocation or server expiry can only be detected on a request. For Booking, read the epoch and revision together. Progress, review and draft summaries use only the returned public fields; a draft alone does not identify the previous history. Results expire locally after 30 seconds. Disconnect, network loss, failure, page hide and the two-minute session limit clear data and credentials. No browser persistence, simulation, commands or private evidence.

## Checks

From the repository root in `LEAN_NUM_THREADS=2 nix develop --no-update-lock-file`:

```sh
export LEAN_NUM_THREADS=2
bun test tests/remote.test.mjs
bun run build
work=$(mktemp -d)
bash formal/lean/host/build.sh "$work/server"
bun formal/lean/host/client/check.mjs "$work/server"
```

The last command also accepts the regular executable produced by `link_host "$host_src/Main.lean" "$work/server"` in the [shared build](../../formal/lean/host/README.md#native-checks-and-driver-integration). No driver or private command endpoint. Each run provisions fresh disposable state and reopens it after a clean stop, not a crash. It also rotates the disposable desk policy while stopped to grant three Order refs and verifies pagination, limited displacement and the 3/2/1 query counts.

For just the recovery integration, use a fresh scratch build inside the same shell:

```sh
(
  set -euo pipefail
  umask 077
  source formal/lean/host/build.sh
  source formal/lean/host/fence/check.sh
  tmp=$(mktemp -d)
  trap 'rm -rf -- "$tmp"' EXIT
  build_host "$tmp/lib"
  build_fixture
  link_host "$host_src/execution/Driver.lean" "$tmp/execution" "$host_out/Fixture.o"
  link_host "$host_src/client/Driver.lean" "$tmp/client"
  bun "$host_src/client/recovery.mjs" "$tmp/client" "$tmp/execution"
)
```

Optional local HTTPS and offline walkthroughs after `bun run build` (provide a trusted Chromium separately). The first command checks a new booking; the full host suite adds separate disposable draft r8 and review r7 scenarios:

```sh
python3 -B formal/lean/host/client/browser.py "$work/server" /absolute/path/to/chromium
bash formal/lean/host/check-all.sh /absolute/path/to/chromium
```

The check uses a disposable profile and certificate, pins that test key in Chromium, and supplies only the built remote HTML and script via a private DevTools pipe. Real browser POSTs use a loopback TLS byte relay to Native with the exact allowed Origin. No HTTP parsing by the relay, test routes, exposed debug port or external provider. This is a browser smoke test, not a production TLS configuration or a full accessibility audit.
