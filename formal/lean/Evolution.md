# Replay, forks and timer refinement

Import `Reprise.Proofs.Journal`, `Reprise.Proofs.Fork` and `Reprise.Proofs.Advance`.
Names below are relative to `Reprise.Proofs`. Run from the repository root:

```sh
nix develop --no-update-lock-file --command bash formal/lean/check.sh
```

## Replay at any retained position

[Journal proofs](Reprise/Proofs/Journal.lean) apply to the [pure local journal](Runtime.md),
not a host or a particular machine. The [recording contract](../../specs/runtime.md)
counts attempts, not just revisions. If an accepted position `p` is followed by two
refusals, `from` that checkpoint includes both. `to` its revision includes neither.

- `Journal.History j n head` describes a recording of the first `n` attempts. Each
  `RecordedAt` requires an entry stored at the index, its original issuer, the result
  of `Runtime.decide` from the last accepted decision and that cause, a safe index,
  an object cause and canonicalizable evidence. `Next` moves to a local point on
  acceptance only. It never requires replay to succeed. `History.start` and
  `History.append` establish/preserve this invariant for successful operations with
  representable evidence and snapshots on acceptance. Append also needs a safe next
  position, an object cause, issuer = current writer there and agreement between the
  head index and the previous accepted decision. No theorem here establishes all
  index/lineage invariants or that archive import always produces such a recording.
- `RecordedAt.verify` recovers cause and position from the actual entry encoder,
  re-runs the decision and proves the complete comparison succeeds. `History.genesis`
  inducts over attempts. `replayN_continue` and `replayN_prepend` induct on the
  executable fold; already emitted entries cannot affect the result or failure.
  `replayFrom_resume` needs just success through the accepted cut and a non-reversed
  stop. It also covers a divergent suffix: both invocations fail identically.
- `History.resumeN` uses an explicit cursor even after a refusal. For user-facing
  checkpoints `History.boundary` derives the accepted prefix from successful
  `checkBoundary`. `History.checked_suffix` gives genesis and resumed results through
  **any** retained exclusive stop after the accepted position, with the same final
  checkpoint. The arrays are exactly `entries[0:stop]` and `entries[p+1:stop]`.
  `History.entry_at` indexes that equality; it includes causes (even receipts),
  issuer, revision and complete decisions, not just state. `History.replay_to_end`
  covers `Journal.replay` with valid options, checked `from` and no `to`.

### What the round trip means

`checkBoundary_ok`, `checkpoint_ok` and `point_ok` show that a successful check
returns the indexed **local** accepted decision, including its full tree, with
pending references generated for this writer. `compareEvidence_iff` proves the
supplied and local encodings both canonicalize to the same string. No equality
of arbitrary JSON values is inferred from that fact.

`checkpoint_roundtrip` proves `j.checkBoundary (toJson cp) = .ok cp` when
`j.checkpoint cp.revision = .ok cp`, revision is safe, the position exists and
`toJson cp` is canonicalizable. `checkpoint_revision` and `safeNat_encode` prove
lookup through the real encoder/number reader. Pending work, timers and counters
are preserved because the entire typed point is returned. This does **not** prove
that parsing serialized text preserves fields, that canonicalization is injective,
or that a checksum authenticates history. No arbitrary imported decision is decoded
as a trusted checkpoint.

## Fork boundary

[Branch proofs](Reprise/Proofs/Fork.lean) use `Fork.fork_ok` to expose the selected
point and fresh name. `branch_entry` and `branch_end` retain precisely the available
prefix and exclude the future. `branch_checkpoint` uses the source position/index
and point witnesses and returns the same decision with regenerated references;
`pending_iff` characterizes those by actor and invocation. `fork_rejects_source`
requires a source writer, pending reference and parsed ingress carrying its timeline.
Even for inherited work the step is stale, with prior state and projection and no
trace or intents. `append_foreign` gives the corresponding recorded entry with
unchanged positions for a settled accepted head and valid wrapper. Source data is
immutable; the pure operations have no dispatch capability. This is not a proof of
IO isolation, external ID allocation, worker wrapper parsing or archive restoration.

## Replacing a primitive

The [decision proof](KernelProofs.md) treated `Turn.advance` as a primitive.
[Advance](Reprise/Proofs/Advance.lean) refines that premise under the
[clock and shared budget rules](../../specs/extended.md#ingress-checkpoint-and-budgets).
`Advance.fire_exact` separates a quiet head, an exhausted due head and a funded
firing. `fire_due` removes the head, sets time to its deadline, spends one unit and
appends exactly one fire record before reaction. `Tick` specifies guard tracing and
requires reaction, settlement and mailbox drain on a pass. `Rounds` then checks the
new head. `advance_exact` proves the rule equivalent to the executable bounded loop
by induction over inspections, including errors, final clock update and overflow.
Private loop/body names in the proof are checked against the executable by
definitional equality. `execute_advance` plugs this refinement into `Execute`.

`step_quiet` proves the exact public decision on an equal or later safe tick with
no due head, compatible tree, revision room and successful projection.
`step_backwards` proves rejection of an earlier safe tick. The header test assumes
firing order when interpreted as a test of *all* timers. Sorting, scheduling,
guard correctness and the internals of reaction, settlement and mailbox drain
remain outside this refinement.

**Change size:** no shared spec, executable module or existing proof changed.
The timer extension added 241 lines (10 public theorems); journal and fork proofs
added 512 lines (39 public theorems). Only test registration and audit imports/scope
changed in existing files. [KernelAxioms](tests/KernelAxioms.lean) checks transitive
axioms including private helpers and the compiler policy-order module. Counts of
generated declarations are not counts of independent claims.

[Focused test](tests/Evolution.lean): a child invocation and tied timers with a
failed guard; all accepted cuts and retained stops, parsed checkpoints, backwards
time, trailing stale receipt, corrupt pending and trace evidence and fork isolation.
[Runtime differential tests](tests/runtime.mjs) include Booking receipts, archive
edits and trailing budget failure. [Turn tests](tests/Turn.lean) cover re-entry,
mail before a tied timer and overflow. These are tests, not a TypeScript refinement
or a parser proof.
