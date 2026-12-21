import Lean.Data.Json.Elab
import Reprise.Runtime.Archive
import Reprise.Proofs.Host

open Lean (Json toJson)
open Reprise Reprise.Runtime Reprise.Proofs.Host

private def check (ok : Bool) (why : String) : Action Unit :=
  unless ok do throw (.invalid why)

private def read (path : String) : Action Json := do
  let .ok j := Json.parse (← IO.FS.readFile path) | throw (.invalid path)
  return j

private def booking : Scope := ⟨"tenant", "test", "booking/b42"⟩
private def r (rev : Nat) : Head := ⟨1, rev⟩

private def command (scope : Scope) (id : String) (expected : Option Head) (value : Json) :
    Action Command := do
  let body := match expected with
    | none => json% {v: 1, op: "create", ref: $(scope.ref), commandId: $(id), version: "1", input: $(value)}
    | some h => json% {v: 1, op: "send", ref: $(scope.ref), commandId: $(id), event: $(value),
        epoch: $(toString h.epoch), expectedRevision: $(toString h.revision)}
  return ⟨⟨scope, "C7", id⟩, ← checked (canonical body), expected⟩

private def first (s : DB) (eventId : String) (outcome : Json) (ordinal := 0) : Action Fact := do
  let some capture := s.work[0]? | throw (.invalid "missing work")
  let id : EffectId := ⟨s.scope, s.head.epoch, s.head.revision, capture.actor, ordinal⟩
  return ⟨⟨id, eventId⟩, capture, outcome, json% {adapter: "test@1", attempt: 1}⟩

private def verify (s : DB) : Action Unit := do
  let replay ← checked s.journal.replay
  check (toJson replay.entries == toJson s.journal.entries &&
    replay.checkpoint.map (·.decision) == some s.last && s.journal.head? == some s.last &&
    s.feed.length == s.head.revision + 1) "replay or feed disagreed with durable head"

private def stream (start finish : DB) : Action Unit := do
  let some cut := Stream.ready start.feed | throw (.invalid "missing snapshot")
  let some changes := Stream.resume true finish.feed cut.offset | throw (.invalid "reset valid cut")
  let some done := Stream.catchUp cut changes | throw (.invalid "catch-up failed")
  check (cut.item.revision == 2 && changes.map (·.revision) == [3, 4] &&
    some done.item == finish.last.projection && done.offset == finish.feed.length) "gap across setup"
  let some next := Stream.send? finish.feed cut.offset | throw (.invalid "missing r3")
  let some last := Stream.send? finish.feed next.offset | throw (.invalid "missing r4")
  let some at3 := Stream.deliver cut next | throw (.invalid "r3 delivery")
  check ((Stream.deliver at3 next).map (·.item) == some at3.item &&
    (Stream.deliver cut last).isNone && (Stream.deliver done next).isNone &&
    (Stream.resume true finish.feed at3.offset).map (·.length) == some 1 &&
    (Stream.resume true finish.feed done.offset).isSome &&
    (Stream.resume false finish.feed cut.offset).isNone &&
    (Stream.resume true finish.feed (done.offset + 1)).isNone) "duplicate, gap or reset"

private def race (start : DB) (a b : Command) : Action Unit := do
  let confirm := json% {type: "CONFIRM"}
  -- Drop the first response, then submit the other candidate at the same expected head.
  let win := (start.submit true a confirm).1
  let (lost, conflict) := win.submit true b confirm
  check (decide (conflict = .conflict (r 3)) && lost.stamp.position == 3 &&
    lost.last.projection.map (·.value) == some #["notifying"] &&
    lost.outbox.map (·.1) == [1, 3] && lost.work.map (·.work.id) == #["notice"] &&
    !current start.stamp lost.stamp) "Booking race"
  let (again, receipt) := lost.submit true a confirm
  check (decide (receipt = .committed (r 3)) && again.outbox == lost.outbox &&
    toJson again.journal == toJson lost.journal) "lost reply retry"
  let m8 ← first again "mail" (json% {kind: "done", result: {}, receipt: {messageId: "M8"}})
  let inbox := again.receive m8
  let durable := (inbox.receive m8).drain 0
  let four := durable.drain 0
  check (four.inbox.length == 2 && four.consumed.length == 2 && four.stamp.position == 4 &&
    four.last.projection.map (·.value) == some #["confirmed"]) "duplicate mail after restart"
  let (after, retry) := four.submit true a confirm
  check (decide (retry = .committed (r 3)) && decide ((after.submit true b confirm).2 = .conflict (r 3)) &&
    decide ((after.submit false a confirm).2 = .forbidden) &&
    toJson after.journal == toJson four.journal && after.outbox == four.outbox) "later retry"
  let changed ← command booking a.key.commandId (some (r 4)) confirm
  let other := { a with key := { a.key with principal := "C8" } }
  let otherEvent := json% {type: "ADMIT"}
  let payload ← command booking a.key.commandId (some (r 2)) otherEvent
  let epoch ← command booking a.key.commandId (some ⟨2, 2⟩) confirm
  let input := json% {showId: "S9", customerId: "C7"}
  let crossOp ← command booking a.key.commandId none input
  check (decide ((after.submit true changed confirm).2 = .idReused) &&
    decide ((after.submit true payload otherEvent).2 = .idReused) &&
    decide ((after.submit true epoch confirm).2 = .idReused) &&
    decide ((after.submit true crossOp input).2 = .idReused) &&
    decide ((after.submit true other confirm).2 = .conflict (r 4))) "canonical request or principal"
  let m9 := { m8 with outcome := json% {kind: "done", result: {}, receipt: {messageId: "M9"}} }
  let alternate := (again.receive m9).drain 0
  check (alternate.last == after.last && toJson alternate.journal.entries != toJson after.journal.entries)
    "receipt-only evidence collapsed"
  verify after
  stream start after

private def testBooking : Action Unit := do
  let machine ← read "../../examples/booking.machine.json"
  let d ← compileSource machine (some (← read "../../examples/booking.bindings.json"))
  let input := json% {showId: "S9", customerId: "C7"}
  let create ← command booking "create" none input
  let some start := DB.install create d machine input booking.ref | throw (.invalid "install")
  let reserve := json% {type: "RESERVE", seatId: "A1"}
  let c ← command booking "reserve" (some (r 0)) reserve
  let pending := (start.submit true c reserve).1
  let fact ← first pending "inventory" (json% {kind: "done", result: {reservationId: "R7"},
    receipt: {reservationId: "R7"}})
  let two := (pending.receive fact).drain 0
  let confirm := json% {type: "CONFIRM"}
  let phone ← command booking "phone" (some (r 2)) confirm
  let laptop ← command booking "laptop" (some (r 2)) confirm
  check (decide (route true create none none = .create) &&
    decide ((two.submit true create input).2 = .committed (r 0)) &&
    decide ((two.submit true (← command booking "collision" none input) input).2 = .exists)) "create"
  race two phone laptop
  race two laptop phone
  let rejected ← command booking "too-soon" (some (r 0)) confirm
  let (refused, answer) := start.submit true rejected confirm
  check (decide (answer = .rejected (r 0) "unhandled") && refused.stamp.position == 1 &&
    refused.feed == start.feed && refused.outbox.isEmpty && !current start.stamp refused.stamp &&
    !current start.stamp { start.stamp with profile := "wrong" } &&
    !current start.stamp { start.stamp with fingerprint := "wrong" } &&
    (refused.submit true rejected confirm).1.stamp.position == 1) "refusal must invalidate stamp"
  verify refused

private def testChild : Action Unit := do
  let fixture ← read "../../tests/cases/tree-workers.case.json"
  let machine := field (field fixture "machine") "inline"
  let d ← compileSource machine (some (field (field fixture "bindings") "inline"))
  let root : Scope := ⟨"tenant", "test", "fixture"⟩
  let init ← command root "start" none (json% {})
  let some start := DB.install init d machine (json% {}) "tree" | throw (.invalid "tree install")
  let old ← first start "late" (json% {kind: "done", result: {}, receipt: {ref: "X"}})
  let reset := json% {type: "RESET"}
  let c ← command root "reset" (some (r 0)) reset
  let replaced := (start.submit true c reset).1
  let late := (replaced.receive old).drain 0
  check (late.last == replaced.last && late.work.map (·.actor) == #[2] &&
    late.journal.entries.back?.map (·.decision.outcome) == some .stale &&
    late.inbox.map (·.outcome) == [old.outcome] && late.feed == replaced.feed) "late success"
  let good ← first late "done" (json% {kind: "done", result: {}, receipt: {ref: "Y"}}) 1
  let foreign := { good with id := { good.id with effect := { good.id.effect with epoch := 2 } } }
  let kept := (late.receive foreign).drain 0
  check (kept.last == late.last && kept.inbox.length == 2 && kept.stamp.position == 2 &&
    !correlated kept.scope kept.head.epoch kept.work foreign &&
    !correlated kept.scope kept.head.epoch kept.work old &&
    correlated kept.scope kept.head.epoch kept.work good) "epoch or incarnation"
  for capture in [
      { good.capture with timeline := "fork" },
      { good.capture with work := { good.capture.work with id := "other" } },
      { good.capture with work := { good.capture.work with generation := 1 } },
      { good.capture with work := { good.capture.work with src := "other@1" } },
      { good.capture with work := { good.capture.work with request := {} } }] do
    let wrong := { good with capture }
    check (!correlated kept.scope kept.head.epoch kept.work wrong &&
      ((kept.receive wrong).drain 0).last == kept.last) "wrong correlation"
  let unknown := { good with
    id := { good.id with providerEvent := "unknown" }
    outcome := json% {kind: "unknown"} }
  let waiting := (kept.receive unknown).drain 0
  let done := (waiting.receive good).drain 0
  check (waiting.last == kept.last && waiting.stamp.position == 3 &&
    done.last.projection.map (·.status) == some .done && done.stamp.position == 4 &&
    done.head.revision == 2 && done.inbox.length == 4) "matching replacement success"
  verify done

def main : IO Unit := do
  if let .error e ← (testBooking *> testChild).run then throw (IO.userError (toString e))
  IO.println "Host proof scenarios passed: Booking race, retries, durable replay, stream, stale child"
