import Reprise.Core.Turn

open Lean
namespace Reprise.Core

/-- Rebuild indexes only for this call. This checks compatibility of trusted
    checkpoints, not authenticity, reachability or settlement. -/
def compatible? (definition : Definition) (previous : Snapshot) : Option Draft := do
  guard (definition.profile == profile && previous.profile == profile &&
    previous.fingerprint == definition.fingerprint)
  let start ← (Tree.resume definition previous).toOption
  for actor in previous.actors do
    let chart ← start.charts.get? actor.incarnation
    let d := chart.definition
    guard (d.profile == profile && d.fingerprint == actor.fingerprint &&
      d.model.validContext d.contextSchema actor.context)
  return start

def project (start : Draft) (snapshot : Snapshot) : Except Failure Projection := do
  let some root := start.charts.get? 0 | throw .type
  let some actor := snapshot.actor? 0 | throw .type
  root.project actor snapshot.revision

/-- A refusal or failure retains only the trace from the attempt. The original
    checkpoint supplies the projection; initialization has neither. -/
def rollback (start : Draft) (previous : Option Snapshot) (outcome : Outcome) (trace : Array Trace) : Decision :=
  { outcome, snapshot := previous, projection := previous.bind fun s => (project start s).toOption
    trace }

def revisionFor (previous : Option Snapshot) : Nat :=
  match previous with
  | none => 0
  | some s => s.revision + 1

/-- The only path to publication of a new snapshot or intents. The revision
    check follows settlement, including every timer firing in an advance. -/
def publish (start : Draft) (previous : Option Snapshot) : EStateM.Result Failure Draft Outcome → Decision
  | .error reason draft => rollback start previous (.failed reason) draft.trace
  | .ok .accepted draft =>
    let revision := revisionFor previous
    if revision > maxSafe then rollback start previous (.failed .overflow) draft.trace
    else
      let snapshot := { draft.snapshot with revision }
      match project start snapshot with
      | .error reason => rollback start previous (.failed reason) draft.trace
      | .ok projection =>
        { outcome := .accepted, snapshot := some snapshot, projection := some projection
          intents := draft.intents, trace := draft.trace }
  | .ok refusal draft => rollback start previous refusal draft.trace

def «initialize» (definition : Definition) (input : Json) : Decision := Id.run do
  if definition.profile != profile then return { outcome := .invalid }
  let some fields := readInput input definition.input | return { outcome := .invalid }
  let start := Tree.initial definition fields
  return publish start none (Tree.attempt start Turn.start)

def step (definition : Definition) (previous : Snapshot) (recorded : Json) : Decision :=
  match compatible? definition previous with
  | none => { outcome := .invalid, snapshot := some previous }
  | some start =>
    match Turn.ingress start recorded with
    | .error refusal => rollback start (some previous) refusal #[]
    | .ok command => publish start (some previous) (Tree.attempt start (Turn.execute command))

/-- Capture the same speculative execution before unwinding. No second
    evaluation, including when settlement, projection or revision fails. -/
def observeTurn (start : Draft) (previous : Option Snapshot) (op : TreeM Outcome) :
    Decision × Array RequestRead :=
  let raw := op.observe start
  (publish start previous (Tree.unwind start raw.1), raw.2)

def observeInitialize (d : Definition) (input : Json) : Decision × Array RequestRead := Id.run do
  if d.profile != profile then return ({ outcome := .invalid }, #[])
  let some fields := readInput input d.input | return ({ outcome := .invalid }, #[])
  return observeTurn (Tree.initial d fields) none Turn.start

def observeStep (d : Definition) (previous : Snapshot) (recorded : Json) :
    Decision × Array RequestRead :=
  match compatible? d previous with
  | none => ({ outcome := .invalid, snapshot := some previous }, #[])
  | some start =>
    match Turn.ingress start recorded with
    | .error refusal => (rollback start (some previous) refusal #[], #[])
    | .ok command => observeTurn start (some previous) (Turn.execute command)

end Reprise.Core
