# Reactive actor protocol · design sketch

The [machine proposal](framework.md) owns business semantics. This document specifies what a client should be able to rely on. Examples use the [booking chart](../examples/booking.machine.json). They are illustrative contracts, not available endpoints. The [local runtime](runtime.md) has no transport or tenant checks. Its private journal and [developer inspector](../README.md#open-the-local-inspector) are not wire formats or authorization boundaries.

## Identity and durability

- An authenticated connection binds a tenant and environment. `booking/b42` is a stable opaque reference **within** that scope, not a URL to a worker or an access token. Never recycle IDs. A unique business key can resolve to a reference. `connect` never implicitly creates. `create` and permissioned `getOrCreate` are explicit, transactional and idempotent.
- Keep **machine version** (logic), **revision** (monotonic root history), **epoch** (current live generation), **incarnation** (child lifetime), **command ID** (one user intent), and **cursor** (stream progress) distinct. An actor can sleep without changing its identity. A ref to an old child must not address its replacement.
- An owned tree has one mailbox order and one writer. An independent root gets a separate history. Use causal IDs to traverse the two histories, not timestamps as a global ordering guarantee. A cross-root send is an outbox record with a durable recipient receipt, not a distributed transaction.

### One process first

A reasonable first host is a single process with SQLite on persistent storage, transactions, WAL and full synchronous commits. Use a bounded cache of active trees. Reads and writes must still work after the cache is emptied. Maintain schema versions, backups and a restore drill. The single database writer limits throughput: measure before moving to a shared database and partitioning by root.

```text
SDK or inspector ──commands──▶ authorization + schema checks ──▶ root mailbox
                                                                    │
                                                       pure step + transaction
                                                                    │
client ◀──snapshot + resume cursor── committed changes ◀── durable tables ──▶ workers
                                                                  ▲             │
                                                                  └── receipts ─┘
```

1. Authenticate, authorize and validate the public event and size. Resolve the server-side principal, not client-supplied claims. Never expose child completions, timer firings, adapter results or runtime controls as public commands.
2. In serialized processing, deduplicate by scope, actor, caller and command ID **before** checking the expected revision. Require the same canonical request for a retry. Recheck permission to disclose a saved result. A different payload with that ID is an error. If a new command is stale, return a conflict; do not silently reinterpret it on a newer state. Transport timeout means unknown: retry the identical ID. State the supported retry window and reject expired IDs rather than treating them as new.
3. Check epoch, revision, recovery fence and domain guards against the authoritative head. Compute the pure decision. In one transaction conditionally advance the head and persist the journal row, current snapshot, command receipt, intent/outbox records, timer changes, directory projection and change feed. Mark any triggering durable inbox item consumed in that transaction. A rejection returns a typed receipt without a business transition. Acknowledge and broadcast **only after commit**. On conflict discard the speculative decision. Rebuild stale cache entries from disk.
4. Wake workers from the committed outbox. A worker claims the effect, calls a versioned adapter outside the transaction, then records its receipt and queues a correlated result durably. Deduplicate callbacks by effect and provider event ID. A scheduler does the same for deadlines; canceled occurrences cannot fire new timers. Check incarnation and epoch before ordinary delivery. Route stale successes to reconciliation, not to the new invocation.
5. Restart by loading due timers, unconsumed inputs, pending work, expired claims and unresolved recovery runs. Rehydrate actors on demand. A lost broadcast is recovered from the change feed. If workers can run on several servers later, use a database-checked owner generation on writes and job claims. A lease alone cannot fence an old worker at an external provider.

**Delivery:** committed command decisions are deduplicated within the documented window. Transport and job delivery may repeat. An external operation that succeeds before its receipt is saved requires replay with the same provider key **if still safe**, provider status lookup, or manual reconciliation. Reserve a durable effect ID before dispatch. An uncooperative provider cannot be given an exactly-once guarantee by adding a database transaction. Never turn `unknown` into `onError` and blindly submit a second charge.

## Wire contract

Use HTTPS JSON for commands and reads; multiplex resumable subscriptions over an authenticated WebSocket. The same command envelope can travel over either transport. Define OpenAPI plus JSON Schema for requests, public snapshots, replies, errors and stream frames. Negotiate protocol major and supported view versions at connection. Encode counters as decimal strings, IDs as opaque strings and timestamps as UTC instants. Readers tolerate new fields and preserve unknown enum values; the host validates writes strictly.

**From a phone connected at revision 2:**

```json
{"v":1,"op":"send","ref":"booking/b42","epoch":"1","expectedRevision":"2","commandId":"phone-c17","event":{"type":"CONFIRM"}}
```

```json
{"v":1,"op":"receipt","commandId":"phone-c17","outcome":"committed","revision":"3","epoch":"1"}
```

This says *notifying*, not *notified*. The mail provider supplies the next input. The web client and phone both see:

```json
{"v":1,"op":"snapshot","sub":"b","ref":"booking/b42","revision":"4","epoch":"1","machine":"booking@1","status":"active","value":"confirmed","tags":["awaiting-entry"],"view":{"showId":"S9","seatId":"A1"},"cursor":"b:4"}
```

A second caller racing at 2 gets `conflict` with the permitted current revision, not a second invocation. Other outcomes include `invalid`, `denied`, `unhandled`, `recovering` and `upgradeRequired`. A typed request/reply uses a separate `correlationId` and deadline. Losing an `ask` response or timing out while waiting does not cancel a committed command. No optimistic SDK state can trigger real effects.

### Machine-scoped queries

`client.actors.of(Order)` binds the machine ID `Order` for discovery and connection. The SDK generates filter names and result types from the machine's public contract. It uses the same `find` and `watch` protocol as the general directory. The server enforces machine scope and access on every request, including a connection from a result.

- **Collection:** one row per authorized hosted instance at its latest committed revision. No version filter means all retained definition versions, including sleeping and completed orders. No historical duplicates, sandbox forks or internal child actors. Page in stable reference order. `find` returns a page and a continuation cursor; `watch` maintains a live window.
- **Filters:** combine supplied fields with AND. `version` matches an exact definition version, not the wire protocol `v`, instance revision or client version. `state` matches an active path or its descendants by whole path segments, including in parallel regions. `state: "open"` matches `open.readyToShip`, never `opened`. A matching instance appears once even when multiple regions match.
- **Business categories:** `tag` matches tags on any active node, including ancestors. Each definition version declares what counts as `open`; this is not inferred from runtime status or the absence of a terminal state. A version without that tag contributes no matches. Use the exact state path for a version-specific queue and a shared tag for a cross-version business query.
- **Index:** key the directory by tenant, environment, machine ID and instance ID. Index version, active state paths (including ancestors), active tags and declared public fields such as `customerId` on [Order](../examples/order.machine.json). Update them atomically with the head on transitions, migrations and recovery. No actor has to wake up to answer a query.

All sales orders: `{"v":1,"op":"find","filter":{"machine":"Order"}}`. To narrow that collection to open v2 orders for customer C7:

```json
{"v":1,"op":"find","filter":{"machine":"Order","version":"2","state":"open","customerId":"C7"},"limit":50}
```

To follow all open orders across definition versions:

```json
{"v":1,"op":"watch","sub":"open-orders","filter":{"machine":"Order","tag":"open"},"limit":50}
```

A v1 `pending` order tagged `open` and a v2 `open.readyToShip` order both belong to that live window. Migrating the first to v2 `open.awaitingPayment` produces an `update` there and an `enter` in a v2-only watch if the other filters match. Shipping produces a `leave` in both. The same reference still resolves to the shipped order.

### Discover and attach

```json
{"v":1,"op":"watch","sub":"queue","filter":{"machine":"booking","showId":"S9","tag":"awaiting-entry"},"limit":50}
```

```json
{"v":1,"op":"ready","sub":"queue","items":[{"ref":"booking/b42","revision":"4","value":"confirmed"}],"cursor":"q:910"}
```

```json
{"v":1,"op":"subscribe","sub":"b","ref":"booking/b42","after":"b:4"}
```

- `get` by ref; `resolve` by registered business key; `find` for a stable, cursor-paginated page; `watch` for a live result set; `subscribe` for one actor. Index machine/version, lifecycle, state paths, tags, update time, parent and only declared public dimensions. Filter before pagination. Never accept raw context predicates or a tenant ID from the filter. Do not scan running workers. Cold actors are first-class search results.
- Create the initial view and high-water cursor from one consistent database cut, then stream durable changes strictly after that cut. A single-actor stream starts with the full permitted snapshot and sends full replacements initially. For filtered queries compare authorized before/after membership: `enter`, `update`, `leave`. In the booking example, the queue loses `b42` when recovery begins; the direct subscription continues. Refill limited windows or send a fresh window on reorder. Pagination position and feed progress are different tokens.
- Cursors shown here are explanatory. Real cursors are opaque and scoped to caller, tenant, filter, view and policy version. Resume after the **last applied** cursor, not the last socket read. Duplicates are safe. On gap, slow consumer, expired cursor, policy change or unsupported schema, `reset` and replace from a new authorized snapshot. Clear revoked data locally. Use bounded buffers, heartbeats, backoff and cancellation. Cache while offline with a visible stale flag; don't silently merge offline mutations.

**Recovery:** `planRewind` takes scoped ref, expected head and target. It returns a short-lived authorized plan ID, exact work and evidence, human-readable residuals, blockers, permitted landing points and required approvals. `applyRewind` accepts that ID and a fresh idempotent command ID, not client-authored remedy instructions. Watch the returned recovery ref. Distinguish `restored`, `remedied`, `blocked` and `needsReview`; the original actor publishes its new revision/epoch only as the recovery progresses. A stale plan cannot be refreshed by changing its revision field.

## SDK and access design

Generate event unions, projection types, errors, command/reply codecs and contract fixtures from the same manifest. Handwrite idiomatic transports: TypeScript `subscribe`/async iterable, Swift `AsyncSequence`, Kotlin `Flow`. SDKs share `connect`, `watch`, `send`, `ask`, `select`, `disconnect` and resumable cursor behavior. Simple `matches` and `hasTag` work on public data. A server-side `check` can explain guards against private state without exposing it; check again on send. No interpreter or downloaded JavaScript required on mobile. An offline simulator is a separate optional target, not another writer.

Separate `discover`, `observe`, `send:<event>`, `inspectHistory`, `fork`, `planRecovery`, `approveRecovery` and `executeRecovery`. An usher may `ADMIT`; a customer cannot. Recheck rights on reconnect, reads of historical data, plan execution and live changes. Enforce field-level redaction on event payloads, traces, queries, exports and logs. Protect receipts separately; use opaque references for sensitive payloads. Audit actor, principal, cause, reason and outcome. No bearer secrets in links or machine files. Use the same checks for developer tools attached to a hosted environment.
