import Reprise.Host.Resident.Registry
import Reprise.Runtime.Decision

open Lean
namespace Reprise.Host.Resident

/-- Compare the whole stamp, not just the client-visible epoch and revision. -/
structure Stamp where
  pin : Pin
  epoch : Nat
  revision : Nat
  position : Nat
  deriving BEq

/-- The decision at the last *accepted* boundary, but the position of the
latest *attempt*. No predecessor pointer, journal or second checkpoint format. -/
structure Head where
  private mk ::
  root : Root
  timeline : String
  stamp : Stamp
  definition : Definition
  accepted : Decision

private def resolve (registry : Registry) (root : Root) (timeline : String) (pin : Pin) :
    Except String Definition := do
  unless root.machine? == some pin.machine && !timeline.isEmpty do throw "Invalid root or timeline"
  return (← registry.resolve pin).definition

/-- Restore only from one trusted store cut. Decode the accepted decision with
`fromJson?` (including safe counters), never from client data. These consistency
checks do not authenticate a database or prove reachability from genesis. -/
def Head.restore (registry : Registry) (root : Root) (timeline : String) (stamp : Stamp)
    (accepted : Decision) : Except String Head := do
  let definition ← resolve registry root timeline stamp.pin
  unless stamp.epoch > 0 && stamp.epoch ≤ maxSafe && stamp.revision ≤ stamp.position &&
      stamp.position ≤ maxSafe do throw "Invalid durable stamp"
  let some s := accepted.snapshot | throw "Missing durable checkpoint"
  unless accepted.outcome == .accepted && Runtime.settled accepted &&
      s.revision == stamp.revision do throw "Invalid accepted boundary"
  let some first := s.actors[0]? | throw "Missing root actor"
  unless first.incarnation == 0 && first.parent.isNone && first.slot.isNone && first.owner.isNone &&
      s.actors.size ≤ treeLimit do throw "Invalid root actor"
  let some start := Core.compatible? definition s | throw "Incompatible durable checkpoint"
  let .ok projection := Core.project start s | throw "Invalid durable projection"
  unless accepted.projection == some projection do throw "Mismatched durable projection"
  return ⟨root, timeline, stamp, definition, accepted⟩

/-- Private data for a conditional transaction. `none` as expected means
assert absence. Failed initialization has evidence but no installable head. -/
structure Candidate where
  expected : Option Stamp
  entry : Runtime.Entry
  next : Option Head

def create (registry : Registry) (root : Root) (timeline : String) (pin : Pin) (input : Json) :
    Except String Candidate := do
  let definition ← resolve registry root timeline pin
  let cause := Json.mkObj [("kind", "initialize"), ("input", input)]
  let entry ← (Runtime.decide definition none timeline 0 cause).mapError toString
  let next := if entry.decision.outcome == .accepted then
      some (Head.mk root timeline ⟨pin, 1, 0, 0⟩ definition entry.decision)
    else none
  return ⟨none, entry, next⟩

/-- Trusted journal ingress only. Host key, head, clock and authorization
checks precede this operation. Conflicts never become interpreter entries. -/
def Head.decide (head : Head) (cause : Json) : Except String Candidate := do
  let position := head.stamp.position + 1
  if position > maxSafe then throw "Journal position exhausted"
  let entry ← (Runtime.decide head.definition head.accepted head.timeline position cause).mapError toString
  let some revision := entry.revision | throw "Step lost its checkpoint"
  let accepted := if entry.decision.outcome == .accepted then entry.decision else head.accepted
  let next := { head with stamp := { head.stamp with position, revision }, accepted }
  return ⟨some head.stamp, entry, some next⟩

/-- Public payloads only, after wire validation. Check the pinned event schema
before deciding, including versions with no public events. -/
def Head.send (head : Head) (event : Json) : Except String Candidate := do
  let cause := Runtime.eventCause head.timeline event
  unless (Core.readRecorded (Runtime.field cause "recorded") head.definition #[]).isOk do
    throw "Undeclared event or invalid payload"
  head.decide cause

/-- Trusted scheduler only. No implicit tick on a command. -/
def Head.advance (head : Head) (tick : Nat) : Except String Candidate :=
  head.decide (Runtime.advanceCause head.timeline (toJson tick))

/-- Supply identity from the durable effect, not from the current head. Foreign
scope/epoch evidence stays with the provider inbox for reconciliation. Runtime
checks timeline and capture; core checks actor, invocation and generation. -/
def Head.worker (head : Head) (root : Root) (epoch : Nat) (effect : Runtime.Effect) (outcome : Json) :
    Except String Candidate := do
  unless head.root == root && head.stamp.epoch == epoch do throw "Foreign effect"
  head.decide (← (Runtime.workerCause (toJson effect) outcome).mapError toString)

end Reprise.Host.Resident
