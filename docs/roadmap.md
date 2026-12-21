# Implementation roadmap

Milestones 1–2 run locally. Follow the [inspector walkthrough](../README.md#open-the-local-inspector) or run `bun examples/local.mjs`. The [framework](../specs/framework.md) and [protocol](../specs/protocol.md) describe broader goals. Milestones 3–5 are not implemented.

## Build order and exit tests

1. **Definition + pure interpreter.** The [compiler and interpreter](../src/README.md) use [one format](../specs/core.md#format-versioning): `statechart/1`. Adding features such as [owned trees](../specs/extended.md) does not require a new format version. The 31 portable cases include 112 turns, parallel conflicts, history, child lifetimes, delays and bounded settlement.
2. **Local journal + minimal inspector.** The [runtime](../specs/runtime.md) verifies genesis and checkpoint replay and forks pending work without dispatch. The inspector shows the real graph, journal and simulated inputs. Bounded shortest-path exploration is an API, not a UI or exhaustive proof: coverage depends on supplied payloads, time, delivery orders and limits.
3. **One durable shared host.** Prove two clients can find a cold actor, watch it, race `CONFIRM` at one revision and receive one accepted decision. Crash before and after every commit/dispatch/receipt boundary. Recover missed updates, overdue timers and ambiguous work without double booking.
4. **Live recovery.** Demonstrate release → correction → new draft; then inject mail failure, stale approval, delayed inventory success and an admission barrier. Require a durable, truthful outcome in each case. Make this pass before enabling any production rewind controls.
5. **Cross-language release.** Run the same protocol fixtures from TypeScript, Swift and Kotlin. Test offline resume, schema upgrades, access revocation, tenant isolation and a live inspector session. Add clustering only after measuring a single host; require fenced ownership and failover tests first.

**Future hosted vertical slice:** one machine, one database, two clients, one inspector. The demo is complete when a disconnected phone sees the corrected booking at revision 8, while the operator can still replay revision 4 without sending another email. Defer offline multi-writer merges, arbitrary user code in definitions, global rewind and a drag-and-drop authoring studio.

## Lean verification track

Build a server-first Lean 4 kernel alongside the unchanged TypeScript implementation. Start with [booking through confirmation](lean.md#first-deliverable-one-booking-through-confirmation), then target parity with the local contracts. Browser and mobile execution are secondary. These are proposed proof goals for the model, not claims about the runtime. Keep the exit tests above.

| Milestone | Verification goal |
| --- | --- |
| 1. Interpreter | Show that the decision rules yield a unique result and that budget exhaustion publishes no partial work. |
| 2. Journal | Prove checkpoint replay agrees with replay from genesis, including pending work and receipt evidence. Check that replay and forks cannot dispatch production effects. |
| 3. Host | Prove at most one racing command advances a given head. Check stale deliveries, retries and subscriber resume under crashes. |
| 4. Recovery | Prove admission blocks rewind to draft and correction requires a confirmed release. Check partial failure and stale plans. |
| 5. Release | Compare the runtime and SDKs with versioned reference traces, using only public projections for clients. |

The [Lean plan](lean.md) defines the model boundaries, assumptions and evidence required for each claim.

## Discovery acceptance scenario

Use [Order](../examples/order.machine.json) for the second host scenario. Here v1 and v2 refer to Order definitions, both in `statechart/1`. Start with a sleeping v1 order tagged `open`, a v2 order awaiting payment and a completed v2 order. The unfiltered Order collection contains all three; an open-tag watch contains two; a v2 open-state watch contains one. Migrating the v1 order into v2's open state updates one watch and adds it to the other. Shipping removes it from both watches without changing its identity. Verify the same results after restart and exclude orders outside the caller's permissions.
