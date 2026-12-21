import Lean.Data.Json.Elab
import Reprise.Runtime.Archive
import Reprise.Proofs.Advance
import Reprise.Proofs.Fork

open Lean Reprise Reprise.Runtime

private def check (ok : Bool) (why : String) : Action Unit :=
  unless ok do throw (.invalid why)

private def roundtrip (v : Json) : Action Json := do
  let bytes ← checked (canonical v)
  let .ok parsed := Json.parse bytes | throw (.invalid "parse failed")
  return parsed

private def test : Action Unit := do
  let source ← IO.FS.readFile "../../tests/cases/tree-workers.case.json"
  let .ok fixture := Json.parse source | throw (.invalid "fixture parse failed")
  let inlineMachine := field (field fixture "machine") "inline"
  let states := field inlineMachine "states"
  let run := (field states "run").mergeObj (json% {after: [
    {delay: 3, guard: false, target: "done"}, {delay: 3, target: "run"}]})
  let machine := inlineMachine.mergeObj (json% {states: $(states.mergeObj (json% {run: $(run)}))})
  let bindings := field (field fixture "bindings") "inline"
  let root ← createJournal (json% {timeline: "src", machine: $(machine), bindings: $(bindings), input: {}})
  let start ← checked (root.checkpoint 0)
  let some ref := start.pending[0]? | throw (.invalid "missing child invocation")
  let reply ← checked (workerCause (toJson ref) (json% {kind: "done", result: {}, receipt: {ref: "A"}}))
  let mut j := root
  let ticks := #[2, 2, 1, 3, 2]
  for tick in ticks do
    let (_, next) ← checked (j.append (advanceCause j.writer (toJson tick)))
    j := next
  let (late, next) ← checked (j.append reply)
  j := next
  check (j.positions == #[0, 1, 2, 4] && late.decision.outcome == .stale) "revision vs position"
  let equal ← checked (j.checkpoint 2)
  check (equal.decision.trace.isEmpty && equal.decision.intents.isEmpty) "equal clock did work"
  let last ← checked (j.checkpoint 3)
  check (last.decision.trace.extract 0 3 == #[.fire 0 "run:after:0" 1 3,
    .guard 0 "run:after:0" false, .fire 0 "run:after:1" 2 3]) "tied timers and failed guard"
  let genesis ← checked (j.replay)
  check (toJson genesis.entries == toJson j.entries) "genesis evidence"
  for rev in [:j.positions.size] do
    let point ← checked (j.checkpoint rev)
    let wire ← roundtrip (toJson point)
    let localPoint ← checked (j.checkBoundary wire)
    check (toJson point == toJson localPoint) "checkpoint wire round trip"
    for stop in [point.position + 1:j.entries.size + 1] do
      let full ← checked (j.replayFrom none stop)
      let suffix ← checked (j.replayFrom point stop)
      check (toJson suffix.entries == toJson (full.entries.extract (point.position + 1)) &&
        toJson suffix.checkpoint == toJson full.checkpoint) "suffix entries or head changed"
    let all ← checked (j.replay (json% {"from": $(wire)}))
    check (toJson all.entries == toJson (genesis.entries.extract (point.position + 1))) "lost trailing refusal"
  let bad := { equal with pending := #[] }
  let .error (.divergence _) := j.checkBoundary (toJson bad) | throw (.invalid "accepted altered pending")
  let corrupt := { j with entries := j.entries.modify late.position fun e =>
    { e with decision := { e.decision with trace := #[.drop 0] } } }
  for fromPoint in [none, some equal, some last] do
    let .error (.divergence err) := corrupt.replayFrom fromPoint j.entries.size
      | throw (.invalid "ignored trailing evidence edit")
    check (err.position == late.position && err.cause == reply) "wrong divergence"
  let branch ← checked (j.fork (toJson 2) "branch")
  let old ← checked (branch.checkpoint 2)
  check (old.decision == equal.decision && old.pending.map (·.timeline) == #["branch"]) "fork namespace"
  let (foreign, updated) ← checked (branch.append reply)
  check (foreign.decision == { equal.decision with outcome := .stale, trace := #[], intents := #[] } &&
    updated.positions == branch.positions && toJson j.entries == toJson genesis.entries) "source isolation"
  let .error (.divergence _) := branch.checkBoundary (toJson equal) | throw (.invalid "accepted source point")

def main : IO Unit := do
  if let .error err ← test.run then throw (IO.userError (toString err))
  IO.println "Timer, replay boundary and fork checks passed"
