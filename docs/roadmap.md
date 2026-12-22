# Implementation roadmap

Milestones 1–3 run locally. Start with the [offline inspector](../README.md#open-the-local-inspector) or `bun examples/local.mjs`. For shared state, try the [native host](../README.md#run-the-native-host). The [framework](../specs/framework.md) also describes future work: milestones 4–5 are not implemented.

## Build order and exit tests

1. **Definition + pure interpreter.** The [compiler and interpreter](../src/README.md) use [one format](../specs/core.md#format-versioning): `statechart/1`. Adding features such as [owned trees](../specs/extended.md) does not require a new format version. The 31 portable cases include 112 turns, parallel conflicts, history, child lifetimes, delays and bounded settlement.
2. **Local journal + minimal inspector.** The [runtime](../specs/runtime.md) verifies genesis and checkpoint replay and forks pending work without dispatch. The inspector shows the real graph, journal and simulated inputs. Bounded shortest-path exploration is an API, not a UI or exhaustive proof: coverage depends on supplied payloads, time, delivery orders and limits.
3. **One durable shared host.** A [resident Lean service](lean.md#experiment-long-running-lean-execution-service) implements [protocol v1](../specs/protocol.md). Two clients can discover a cold booking, watch it, race `CONFIRM` at r2 and resume after a lost reply and restart. The [crash matrix](../formal/lean/host/crash/README.md) checks recovery around commit, dispatch, receipt and timer boundaries using a separate simulated provider ledger. The [TypeScript client](../src/remote/README.md) supports commands, queries and resumable feeds; browser inspection is read-only. No real providers or production deployment.
4. **Live recovery.** Demonstrate release → correction → new draft; then inject mail failure, stale approval, delayed inventory success and an admission barrier. Require a durable, truthful outcome in each case. Make this pass before enabling any production rewind controls.
5. **Cross-language release.** Run the same protocol fixtures from TypeScript, Swift and Kotlin. Test offline resume, schema upgrades, access revocation, tenant isolation and a live inspector session. Add clustering only after measuring a single host; require fenced ownership and failover tests first.

**Future live recovery scenario:** one booking, two clients, one inspector. The demo is complete when a disconnected phone sees the corrected booking at revision 8, while the operator can still replay revision 4 without sending another email. Defer offline multi-writer merges, arbitrary user code in definitions, global rewind and a drag-and-drop authoring studio.

## Lean verification track

The [Lean 4 kernel](../formal/lean/README.md) runs alongside the unchanged TypeScript implementation. The [verification plan](lean.md) distinguishes checked theorems from differential tests and open goals. The private CLI is a conformance tool. The host calls Lean directly. Browser and mobile kernel execution are secondary.

| Milestone | Verification goal |
| --- | --- |
| 1. Interpreter | Show that the decision rules yield a unique result and that budget exhaustion publishes no partial work. |
| 2. Journal | Prove checkpoint replay agrees with replay from genesis, including pending work and receipt evidence. Check that replay and forks cannot dispatch production effects. |
| 3. Host | [Single-root proofs](../formal/lean/HostProofs.md) assume atomic storage. [Native checks](../README.md#milestone-3-checks) exercise real SQLite, socket delivery and process death separately. |
| 4. Recovery | Prove admission blocks rewind to draft and correction requires a confirmed release. Check partial failure and stale plans. |
| 5. Release | Compare the runtime and SDKs with versioned reference traces, using only public projections for clients. |

See the [decision proofs](../formal/lean/KernelProofs.md) and [replay, fork and timer proofs](../formal/lean/Evolution.md) for the current assumptions and limits.

## Machine verification for authors

All five [machine verification phases](verification/README.md#implementation-and-limits) have local implementations, independent of the host milestones. [Start with Bun](verification/README.md#find-an-unpaid-shipment) to replay an unpaid shipment. Require [Lean proofs](verification/README.md#require-proofs) for eligible Order rules and Booking ID reads. A [separate isolated proof](../formal/lean/Custom.md) checks that the notice carries the right ID on the pinned Booking chart. See the [acceptance checklist](verification/README.md#acceptance-checklist). These checks neither authorize live recovery nor establish external effects.

## Discovery acceptance scenario

The [public tests](../formal/lean/host/public/README.md#semantics-limits-and-handoff) exercise [Order](../examples/order.machine.json) as the second host scenario with a private migration fixture, not a client migration API. Here v1 and v2 refer to Order definitions, both in `statechart/1`. Start with a sleeping v1 order tagged `open`, a v2 order awaiting payment and a completed v2 order. The unfiltered Order collection contains all three; an open-tag watch contains two; a v2 open-state watch contains one. Migrating the v1 order into v2's open state updates one watch and adds it to the other. Shipping removes it from both watches without changing its identity. Verify the same results after restart and exclude orders outside the caller's permissions.
