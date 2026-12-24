# Reactive actor protocol · v1

**V1 contract and [local implementation](../formal/lean/host/README.md).** One Lean-native process owns HTTP, WebSocket, decisions and SQLite transactions. No JS gateway. The [private CLI](../formal/lean/README.md#private-server-integration) is for conformance, not network ingress. The [local runtime](runtime.md) and inspector are unchanged. This contract adds neither a machine format nor a new interpreter.

Use the [TypeScript client](../src/remote/README.md) for commands, reads and resumable feeds. The [remote inspector](../src/remote/README.md#browser-reads) supports same-origin HTTPS reads only. These clients are separate from offline inspection.

The v1 surface is closed: [OpenAPI](protocol/v1/openapi.json) describes HTTP and the upgrade; [JSON Schema](protocol/v1/wire.schema.json) defines `Request`, `Response`, `ClientFrame` and `ServerFrame`. Use the indicated definition for each direction. Apply the byte, authorization and semantic checks below too. [Examples](protocol/v1/positive.json) and [invalid messages](protocol/v1/negative.json) are named test vectors grouped by direction, not credentials or usable cursors. Send negative `Raw` strings as literal UTF-8 bodies, not JSON-encoded strings. Run `bun test tests/protocol.test.mjs` to check fixture shapes and example projections; this does not test a server or strict byte parser.

## Wire contract

- `POST /v1/actors` with `Content-Type: application/json` (optional UTF-8 charset), one request and one JSON response. Use `Cache-Control: no-store`. Reads also use POST. No query parameters. `v:1` selects protocol and public view contract 1, independent of machine `version`.
- `GET /v1/feed` upgrades to WebSocket 13. Require the client to offer and the server to select `Sec-WebSocket-Protocol: reprise.v1.view1` (major 1, view 1) or reject before upgrade. Only feed controls here, one JSON object per text message. No compression. No credentials in URLs, subprotocols or messages.
- Cap headers at 16 KiB, inbound body or reassembled message at 16 KiB, JSON nesting at 8 containers, outbound JSON at 128 KiB per message. Enforce while receiving, including fragmented frames; bound pending connections, timeouts and queues. Reject ambiguous HTTP framing and content encodings. Never trust a declared length alone.
- **Before lossy parsing**, check strict UTF-8 without BOM, JSON grammar and end of input, no duplicate decoded keys at any depth (including escapes), no unpaired surrogates or replacement decoding. Only unsigned canonical decimal integer tokens through 9007199254740991, no signs, fractions, exponents or rounding. Only `v` and `limit` are JSON numbers. Enforce exact keys, types, bounds and enums without coercion. No definition, checkpoint, raw history, time, worker outcome, migration or other trusted control is client input.
- Root `revision`, `expectedRevision` and `epoch` are canonical decimal **strings** through 9007199254740991, no leading zeros; epoch starts at `"1"`. IDs in input, view and event payloads are 1–128 Unicode scalars. Compare strings exactly, no normalization. `ref` is `booking/`, `order/` or `proof/` plus an opaque ID; the prefixes select `booking`, `Order` and `Proof` respectively. Ref suffixes, command IDs and subscription names use 1–64 ASCII letters, digits, `_` or `-`. Never reuse a root ref in a scope.

### Authority and privacy

For **both** HTTP and upgrade require `Authorization: Bearer <token>`. Resolve stable principal, tenant, environment, policy generation and permissions from server authentication only. No cookie auth. Reject any present Origin unless exactly allowlisted (including scheme and port; reject `null` and multiple origins). Missing Origin is allowed for authenticated native clients. Require HTTPS/WSS to a trusted TLS endpoint; only isolated loopback tests or a private, trusted hop from that endpoint may use plaintext. Do not trust arbitrary forwarding headers. Direct browser WebSocket authentication is deferred.

| Action | Required grants in the authenticated scope |
| --- | --- |
| `create` | `create` for that machine/version, proposed ref and input, including ownership checks, and `observe` on the result |
| `get`, `subscribe` | `observe` for this root and entire public view |
| `find`, `watch` | `discover` for that machine and filter fields; include only rows with `observe` |
| `send` | `observe` and `send:<event>` for that root and payload; `ADMIT` needs its own grant |

Recheck before commit, disclosure (including saved receipts), resume, each delivery and on heartbeat. Bind policy generation to all relevant visibility changes. On revocation or expiry stop delivery, drop queued data and close affected sockets (1008); clients purge revoked data and cursors. Redact credentials, cursor contents, payloads and private state from logs and errors. Keep audit facts (principal, scope, action, ref, cause and outcome) and provider evidence access-controlled. No public traces, context, pending work, child data, request captures or provider receipts. A ref or cursor never conveys authority.

### Reads and commands

Every envelope has `v` and `op`. Additional fields below are required unless marked `?`.

| Request op | Fields | HTTP 200 op and fields |
| --- | --- | --- |
| `create` | `ref, version, commandId, input` | `receipt`: `commandId, outcome:"committed", epoch, revision` (initially `"0"`) |
| `send` | `ref, epoch, expectedRevision, commandId, event` | `receipt` as above, or `outcome:"rejected"` with unchanged head and `reason` = `unhandled`, `denied` or `failed` |
| `get` | `ref` | `actor`: `item` |
| `find` | `filter, limit?, page?` | `page`: `items, next` (page token or null at end) |

Only `create` installs an absent root, using the server-pinned definition and bindings. No implicit create, upsert or wake required for discovery. Use the exact public inputs and events of [booking@1](../examples/booking.machine.json), [Proof@1](../examples/proof.machine.json), [Order@2](../examples/order.machine.json) and [Order@1](../examples/protocol/v1/order.machine.json) (no v1 Order events). Validate the event against the pinned current version after the head check. Only the host wraps events for the interpreter.

An `item` is `ref, epoch` plus the [root projection](core.md#decisions): `machine, version, revision, status, value, paths, tags, view`. `value` is an **array** of ordered active leaf paths, `paths` includes ancestors in entry order, `tags` is the sorted union. Include only the declared view: booking `showId, seatId` (nullable seat), Order `customerId`, Proof `issue`. Omit the entire row if not authorized.

```json
{"v":1,"op":"send","ref":"booking/b42","epoch":"1","expectedRevision":"2","commandId":"phone-c17","event":{"type":"CONFIRM"}}
```

```json
{"v":1,"op":"receipt","commandId":"phone-c17","outcome":"committed","revision":"3","epoch":"1"}
```

```json
{"v":1,"op":"actor","item":{"ref":"booking/b42","epoch":"1","machine":"booking","version":"1","revision":"3","status":"active","value":["notifying"],"paths":["notifying"],"tags":["busy"],"view":{"showId":"S9","seatId":"A1"}}}
```

This acknowledges a request for mail, not delivery.

### Errors and retries

HTTP errors use `{"v":1,"op":"error","code":"invalid"}` with only the indicated code, except `conflict` also includes the permitted current `epoch, revision`. A transport may close on malformed framing. Never reflect untrusted data.

| Status | Code |
| --- | --- |
| 400 | `invalid` (including undeclared input/event), `upgradeRequired` (unsupported v or subprotocol), `invalidPage` (restart pagination) |
| 401 | `unauthenticated` (include `WWW-Authenticate: Bearer`) |
| 403 | `forbidden` (Origin or action) |
| 404 | `notFound` (absent or hidden root, including hidden create collisions) |
| 409 | `exists` (visible create collision), `idReused` (different request), `conflict` (stale epoch or revision) |
| 413 / 415 | `tooLarge` / `unsupportedMedia` |
| 503 | `unavailable` (known no command commit) or `unknownCommit` (cannot determine) |

1. Authenticate, validate the envelope and authorize. Serialize per root. Reauthorize retries, even after restart. Key both commands by `(tenant, environment, ref, principal, commandId)` across operations and epochs. Compare [canonical JSON](core.md#compilation) of the **whole request**. Look up this key **before** checking existence for create or checking the expected head. Same request returns the original status and result, even after later revisions. Different valid bytes after canonicalization give `idReused`; never replace that record.
2. For a new key check absence or the authoritative epoch and revision, then decide. Save committed and rejected receipts and `conflict`/`exists` results durably. Authentication, validation, missing/hidden root and known pre-commit failures don't reserve IDs. A rejected decision is not an authorization denial. After a definitive rejection or conflict, refresh; a changed intent requires a new ID.
3. **No expiry in milestone 3.** Retain those records for the database lifetime; no pruning or ID recycling. Bound admission rather than forgetting keys under pressure. A timeout, disconnect or ambiguous commit is not rejection: discard speculative state, reload the durable head and look up the key. Retry only the identical request with the same principal and ID. Never infer failure from an old revision or a missed broadcast.

### Machine-scoped queries

```json
{"v":1,"op":"find","filter":{"machine":"booking","showId":"S9"}}
```

```json
{"v":1,"op":"watch","sub":"open-orders","filter":{"machine":"Order","tag":"open"},"limit":50}
```

```json
{"v":1,"op":"watch","sub":"v2","filter":{"machine":"Order","version":"2","state":"open"}}
```

`filter` requires `machine`. AND optional exact `version`, `state`, `tag` and declared indexes (`showId` for booking, `customerId` for Order, none for Proof). No raw predicates. State tests membership in `paths`: `open` includes `open.readyToShip`, not `opened`. Tag tests membership in `tags`, independent of state spelling or status. Absent version spans the family. A valid path or tag absent in one version contributes no matches there.

One latest row per authorized hosted root, including sleeping and completed actors, not forks or children. Index scope, machine, ref, version, paths, tags and declared dimensions transactionally. Filter before limiting. Sort by ascending ASCII ref. `limit` defaults to 50, range 1–50. `find` continues the same consistent cut with `page` set to `next`; if that cut cannot be served, return `invalidPage`, never silently page across cuts.

### Discover and attach

```json
{"v":1,"op":"subscribe","sub":"b","ref":"booking/b42"}
```

```json
{"v":1,"op":"ready","sub":"b","items":[{"ref":"booking/b42","epoch":"1","machine":"booking","version":"1","revision":"2","status":"active","value":["reserved"],"paths":["reserved"],"tags":[],"view":{"showId":"S9","seatId":"A1"}}],"cursor":"f_example2"}
```

```json
{"v":1,"op":"subscribe","sub":"b","ref":"booking/b42","after":"f_example2"}
```

- Multiplex up to 16 active `sub` names per socket. `subscribe` takes `sub, ref, after?`; `watch` takes `sub, filter, limit?, after?` and optionally `sync:true` with `after`. `cancel` takes `sub`; reply `cancelled` with `sub` after the last delivery. Duplicate active name, unknown cancellation, invalid control or exceeding the limit closes with 1008. Binary: 1003; invalid UTF-8: 1007; too large: 1009. A well-formed but unauthorized open ends only that sub with `error` carrying `sub, code` (`forbidden` or `notFound`).
- Without `after`, send `ready` with `sub, items, cursor` from **one consistent database cut**: one full item for a root or the first limited window. Stream durable changes strictly after that high-water mark, including commits during setup. With valid `after`, send `resumed` with `sub, cursor` echoing it, then catch up strictly after it before live delivery. Never depend solely on in-memory broadcasts.
- A resumed watch with `sync:true` requests exactly one `synced` acknowledgment unless cancelled, reset or disconnected first. Capture a private high-water mark in the same transaction that validates the cursor and reconstructs the initial window. Replay every visible edit through that mark in order, **then** send `synced` with `sub, prev, cursor` before any later edits. Always acknowledge, even with no edits. Issue a fresh opaque handle for that cut with the same audience binding, never a sequence, count or row. Persist it atomically with the unchanged applied window. Until then all resumed data is stale: equal windows do not prove catch-up. This is not a no-lag guarantee. Ordinary watches and direct subscriptions receive no such frame. Upgrade the host before opting in; older hosts reject unknown controls.
- Every change has `sub, prev, cursor`. Direct `snapshot` carries the replacement `item` for each accepted revision. For watches compare the authorized sorted windows before and after each commit. `enter`/`update` carry the full `item`, `leave` only `ref`. For displacement or refill needing multiple edits send `window` with all replacement `items` atomically. No message for an unchanged window. No ordering across subs.
- `prev` is the preceding cursor **on this sub**. Apply data and persist its cursor together. Ignore a duplicate at the current cursor; on any other chain mismatch discard and reopen without `after`. Resume from the **last applied**, not last read, cursor. Page (`p_`) and feed (`f_`) tokens are disjoint opaque handles, not revisions. Protect against guessing/tampering and bind to principal, tenant, environment, policy generation, view, operation, ref or canonical filter and effective limit, not socket or sub name. Persist feed progress across restart. Retain at least the last 100 committed changes for resume; older cuts may expire.
- Unknown, wrong-scope or expired feed handle, missing suffix or queue overflow: terminal `reset` with `sub` and no data, then reopen without `after` for a fresh replacement. Never leak which scope owns a token. Bound queued output to 1 MiB per socket; if reset cannot be sent, close 1013. Ping every 30 s, close on missing pong by the next interval. Back off on reconnect; treat cached data as stale until synchronized.

## One process first

One root and its owned tree share a serialization order. Pin compiled artifacts by profile and fingerprint. Cache only bounded settled trees, keyed by scope and ref; verify fingerprint, epoch, revision and journal position before reuse. Restore cold heads from disk. SQLite on persistent storage, WAL and full synchronous commits; no particular transport or SQLite library is required.

1. Keep a candidate private. In **one conditional transaction**, enforce receipt key uniqueness and check the authoritative head (epoch, revision, fingerprint and journal position, or absence), persist the decision and receipt, settled checkpoint, intent/outbox and timer changes, consumed inbox marker, directory row and durable change feed as applicable. On a lost condition discard the candidate and repeat the key/head checks. Only after commit update caches, acknowledge, publish or dispatch. Restart scans durable pending inputs, claims, effects and deadlines.
2. Journal position starts at 0 for initialization, increases once per recorded attempt, including refused, failed, stale and unknown decisions. Keep complete cause, decision, trace and evidence as in the [journal](runtime.md). Accepted initialization is r0; each accepted step advances once. No head advance, work or feed on refusal. Protocol conflicts, duplicates and preflight failures are not interpreter turns. Replay compares complete entries by position, never dispatches; forks have sandbox capabilities only.
3. Reserve a stable effect ID (scope, root, epoch, originating revision, actor incarnation, intent ordinal) before dispatch. Claim durably, call outside the transaction. Preserve adapter version, immutable request, attempts, result/error and receipt. Deduplicate provider events by effect and provider event ID; save evidence and enqueue a correlated input atomically. Match scope, root, epoch, timeline, incarnation, invocation ID, generation, source and request against current pending work. Never apply stale success to a replacement; retain it for reconciliation. Stops are not proof of reversal. `unknown` keeps work pending; `error` requires confirmed no change. After ambiguous dispatch or expired claim use provider lookup, retry the same key **only if safe**, or pause for review. No exactly-once provider guarantee.
4. Persist timer occurrences and the mapping from trusted clock to logical ticks. Before processing fresh inputs at a due tick, commit a separate trusted `advance` first, then check the command head. Drain by `(deadline, occurrence)` including new due work, honoring cancellation and settling each reaction [as specified](extended.md#ingress-checkpoint-and-budgets). Recheck on wake/restart. After a failed live advance, return authorized saved results first. Block fresh commands (`unavailable`, no reservation), automatic wakes and inbox consumption on that root, even across restart or clock rollback. Only a successful explicit trusted advance clears the fence. Reject a backwards recovery tick before recording a turn; another budget failure records a failure and keeps the fence. Do not append polling ticks or an advance per request. In matched histories use only the supplied recorded advances, once each, including explicit equal ticks. No-timer Booking stays at r2 until `CONFIRM`.

### Booking recovery progress

The private [simulated Booking fence](recovery.md#native-acceptance-local-simulation-only) adds **observations only**, not a wire operation. At a recovery boundary use a host label in both `value` and `paths` (one element), `status:"active"`, the original declared view only and the tags below. These are not business chart nodes. Never include `awaiting-entry`, private evidence, operator identity, remedy inputs, provider IDs or review reasons. Discovery and feed edits use the previous **public** item, not the frozen business projection. Fresh commands during a fence return `unavailable` without reserving IDs; authorized saved replies still work.

| Durable phase | Public label | Tags | Example epoch/revision |
| --- | --- | --- | --- |
| fenced | recovering | fenced | 1/5 |
| released | recovering | released | 1/6 |
| corrected | recovering | corrected | 1/7 |
| needsReview | needsReview | last confirmed progress tag, or none | stays fenced in epoch 1 |
| resumed | draft (ordinary chart projection) | ordinary chart tags | 2/8 |

Acceptance installs only the fence. The [simulated worker](recovery.md#remedy-execution-and-resume) publishes later success boundaries only for validated receipts, in order. A reserved-only recovery skips correction. Resume is the **only** epoch transition: the next contiguous revision, incremented epoch and verified idle draft with cleared seat. See [the example](../examples/booking.rewind.json). Do not infer a release or correction from a request or an elapsed timeout.

#### Applying recovery edits

These rules apply both live and during catch-up. The host authorizes each observation as usual. Neither an epoch nor a progress tag grants access, proves a provider action or authorizes replay.

- For a direct `snapshot` or watch `update`, require the current sub, cursor chain, same ref and **exactly** the next revision. Preserve the epoch except for the single transition below. A `window` can displace or refill rows, not change a retained row. `ready` and newly entering rows are authorized baselines, not evidence of earlier transitions.
- For `booking@1` in epoch `"1"`, `reserved` or `confirmed` can become `recovering/fenced`, then `recovering/released`. Preserve the show and non-null seat throughout recovery. Only the confirmed path continues to `recovering/corrected`. `needsReview` is terminal; report the last confirmed tag (possibly a success recorded at the review boundary itself) or none. Never advance from review to draft.
- Accept epoch `"1"` → `"2"` only from `recovering/corrected` or from `recovering/released` **on the reserved-only path**, to the same active Booking, `value` and `paths` both `["draft"]`, no tags, same show and null seat. Do not hard-code revisions: earlier attempts can vary. The client retains the observed public source (`reserved` or `confirmed`) with that row and cursor through fence and release, not in wire items. If attached mid-run and the released → draft shortcut cannot be distinguished, discard the pair and request a fresh authorized `ready` rather than assuming no mail was required.
- On an invalid transition or gap do not publish or persist the incoming row. Clear that pair, fence queued frames and reopen without `after`. Revocation still purges the session. Persist valid rows with their cursor **before** notification. After `resumed`, keep data stale until the direct stream matches a fresh authorized `get` (the read never moves the cursor), or the watch receives its ordered `synced`. Neither an epoch change nor a matching watch window completes synchronization.

[Public frames](protocol/v1/positive.json) continue `confirmed` through `fenced`, `released`, `corrected` and `draft`. The private operator can separately verify the original r4 prefix on the stopped disposable pair without workers. No history or replay request is available to clients.

### Order migration fixture

Only a trusted host operation may migrate the [v1 fixture](../examples/protocol/v1/order.machine.json) to [v2](../examples/order.machine.json). Require the pinned v1 fingerprint, epoch 1, r0 `pending` at tick 0, one idle root without pending work, children, timers or messages. Check the exact head. Initialize pinned v2 with unchanged `customerId`; require idle `open.awaitingPayment` at time 0 with no intents. Use that settled tree and projection with revision **1**, preserving ref, scope and epoch. No client event or second creation.

Record one conditional host journal boundary `order-1-to-2` with old/new fingerprints, retained definitions, input and complete before/after checkpoints and projections. Atomically replace head, directory and feed as for a turn. Verify replay under v1 up to the boundary, recompute and compare the mapping, then step under v2. Never reinterpret earlier entries or encode migration as a `reprise-local/1` turn. Reject a second migration or any other source. No general migration mechanism.

## Local implementation limits

- [Transport](../formal/lean/host/transport/README.md): HTTP/1.1 with Content-Length for POST, one request per connection, eight concurrent connections, 5 s HTTP/upgrade deadline. Loopback only; no TLS termination in the executable.
- [Policy](../formal/lean/host/public/README.md#private-policy-file): sessions expire and the library supports in-memory revocation. The executable loads policy at startup, not on file changes. [Stop, replace and reopen](../formal/lean/host/README.md#stop-rotate-and-reopen) to revoke or rotate. Change generation on access changes. No recall of bytes already handed to a socket or offline revocation detection.
- [Storage and feeds](../formal/lean/host/public/README.md#semantics-limits-and-handoff): lifetime command results and retained history require disk budgeting. Page and feed handles share a hard limit of 100,000 per actor database, with no pruning. Exhaustion refuses new cursors (503 or terminal reset); reconnecting does not free capacity. Directory scans fail closed on budget exhaustion. On open, compare each unpruned feed with independent accepted journal counts (including migrations). If rows are missing, quarantine that tenant/environment: reset fresh and resumed feeds, invalidate pages, refuse new page handles and fresh turns (`unavailable`) rather than reuse a position. Current reads without continuation and authorized saved replies remain available. Stop and restore a known-good pair; no online repair.
- [Workers](../formal/lean/host/workers/README.md): the paired provider ledger simulates idempotent effects. Do not mix backups. No real provider, exactly-once delivery, production rewind or multi-host failover.

## Exit tests for the host

- Create `booking/b42` for S9/C7, `RESERVE` A1, trusted R7, evict. Two real clients discover the cold actor by `showId`, watch and attach at r2. Race distinct `CONFIRM` IDs at epoch 1/r2. Exactly one r3 `notifying`, one 409 `conflict` at r3, one `notice` effect. Lose the winning reply, restart, retry unchanged: original r3 receipt, no new turn. Resume from r2. Only matching mail success M8 produces r4 `confirmed` in this trace. Recheck the r3 retry at r4.
- On a fresh paired simulator, stop after r4, approve privately and reopen. Observe progress through epoch 2/r8 on both the desk's attached streams and the phone's durable r4 cursors. Compare the read-only inspector with public items. Replay r4 privately with unchanged provider evidence. Also check reserved-only recovery, fenced review, stale commands and a wrong-audience cursor.
- Seed authorized sleeping v1 pending, v2 awaiting payment and completed v2 orders plus an inaccessible order. Counts all / tag `open` / version `2` state `open` = **3 / 2 / 1**. Migration: `update` / `enter` in the two open watches. `PAYMENT_RECEIVED` then `DISPATCHED`: `leave` in both on shipment, same ref still readable. Verify after restart, across pages and limited-window refill.
- Exercise malformed bytes, forged controls, isolation, revocation, changed-ID payloads, rejected attempts, missed broadcasts, duplicates, gaps and reset. Crash around commit, dispatch and receipt. Compare Booking, Booking retry, Order and Proof to the [private reference histories](../docs/lean.md#experiment-long-running-lean-execution-service), including overdue timers, stale child success and receipt-only evidence changes. Run the [native checks](../README.md#milestone-3-checks) for these scenarios, not just the Bun fixtures. See the [crash matrix](../formal/lean/host/crash/README.md), [parity checks](../formal/lean/host/bench/README.md) and [single-root proof limits](../formal/lean/HostProofs.md).

## Future proposals outside v1

Business-key resolution, `getOrCreate`, WebSocket commands, `ask`, generated SDKs, remote private timeline inspection, cross-root delivery, clustering and [live recovery](framework.md#live-rewind-is-itself-a-state-machine) are not endpoints here. Future `planRewind` would bind a short-lived plan to the authorized head and evidence; `applyRewind` would require fresh approval and an idempotent ID, never client-authored remedies. Admission blocks a return to draft; release must precede email correction.
