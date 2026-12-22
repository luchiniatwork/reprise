import Lean.Data.Json.Elab
import Reprise.Compiler
import Reprise.Proofs.Verification

open Lean Reprise Reprise.Verification

private def check (ok : Bool) (why : String) : IO Unit :=
  unless ok do throw (IO.userError why)

private def readJson (file : String) : IO Json := do
  IO.ofExcept (Json.parse (← IO.FS.readFile ("../../" ++ file)))

private def compileChart (machine : Json) (bindings : Option Json := none) : IO Definition := do
  let .ok d ← Reprise.Compiler.compile machine bindings | throw (IO.userError "compile failed")
  return d

-- Change authored JSON in memory and compile it again; never patch a private checkpoint.
private def replace (obj : Json) (path : List String) (value : Json) : IO Json := do
  match path with
  | [] => return value
  | key :: rest =>
    let inner ← IO.ofExcept (obj.getObjVal? key)
    return obj.setObjVal! key (← replace inner rest value)

private def history (d : Definition) (input : Json) (xs : List Json) : IO (List Attempt) := do
  let some (h, _) := run d input xs | throw (IO.userError "expected accepted initialization")
  return h

/-- Reuse the portable cases verbatim so the same inputs can drive differential checks. -/
private def portable (d : Definition) (name : String) : IO (List Attempt) := do
  let data ← readJson s!"tests/cases/{name}.case.json"
  let turns ← IO.ofExcept (data.getObjValD "turns").getArr?
  let input :: xs := turns.toList.map (·.getObjValD "input") | throw (IO.userError "no turns")
  let h ← history d input xs
  check (h.length == turns.size) name
  for a in h.reverse, turn in turns do
    let expected := turn.getObjValD "expect"
    check (expected.getObjValD "/outcome" == .str a.decision.outcome.name) s!"{name}: outcome"
    if let some rev := J.field? expected "/snapshot/revision" then
      check (rev == toJson (a.decision.snapshot.map (·.revision))) s!"{name}: revision"
  return h

private def expect (d : Definition) (h : List Attempt) (rule : Rule) (want : Report) : IO Unit := do
  let (bits, report) := rule.scan d h
  check (report == want) s!"{rule.id}: expected {repr want}, got {repr report}"
  for f in rule.watch do
    check (bits.contains f == seen d h f) s!"{rule.id}: history mismatch for {repr f}"

private def order : IO Unit := do
  let machine ← readJson "examples/order.machine.json"
  let d ← compileChart machine
  let pay := json% {kind: "event", event: {type: "PAYMENT_RECEIVED"}}
  let dispatch := json% {kind: "event", event: {type: "DISPATCHED"}}
  let tick := json% {kind: "advance", to: 0}
  let input := json% {customerId: "C7"}
  check (run d (json% {}) [pay]).isNone "invalid input must not start a history"
  let ship ← portable d "order-ship"
  expect d ship paidBeforeShipping ⟨6, 3, 1, none⟩
  expect d ship noShippingAfterCancellation ⟨6, 3, 0, none⟩
  let ancestor : Rule := ⟨"ancestor", .stateIn "open", .and (.prior (.previouslyIn "open"))
    (.eq (.input "customerId") (.literal (.str "C7")))⟩
  expect d ship ancestor ⟨6, 3, 2, some (0, 0)⟩
  let cancel ← portable d "order-cancel"
  expect d cancel paidBeforeShipping ⟨2, 2, 0, none⟩
  expect d cancel noShippingAfterCancellation ⟨2, 2, 0, none⟩
  let cancelEvent := json% {kind: "event", event: {type: "CANCEL"}}
  let after ← history d input [cancelEvent, tick]
  expect d after noShippingAfterCancellation ⟨3, 3, 1, none⟩
  let reopen ← compileChart (← replace machine ["states", "cancelled"]
    (json% {on: {DISPATCHED: {target: "#shipped"}}}))
  expect reopen (← history reopen input [cancelEvent, dispatch])
    noShippingAfterCancellation ⟨3, 3, 1, some (2, 2)⟩

  let handlers := ["states", "open", "states", "awaitingPayment", "on"]
  let same ← compileChart (← replace machine (handlers ++ ["PAYMENT_RECEIVED", "target"]) "#shipped")
  let together ← history same input [pay, tick]
  expect same together paidBeforeShipping ⟨3, 3, 2, some (1, 1)⟩
  check ((paidBeforeShipping.scan same together).1 == [.previouslyAccepted "PAYMENT_RECEIVED"])
    "the simultaneous payment must count on the next turn"

  let denied ← compileChart (← replace machine handlers (json% {
    PAYMENT_RECEIVED: {deny: true}, DISPATCHED: {target: "#shipped"}}))
  let invalid := json% {kind: "event", event: {type: "PAYMENT_RECEIVED", extra: true}}
  let unpaid ← history denied input [invalid, pay, dispatch, tick]
  check (unpaid.reverse.map (·.decision.outcome) == [.accepted, .invalid, .denied, .accepted, .accepted])
    "expected malformed and denied payments before dispatch"
  expect denied unpaid paidBeforeShipping ⟨5, 3, 2, some (3, 1)⟩
  check ((paidBeforeShipping.scan denied unpaid).1.isEmpty) "a refused payment counted"

  let raised ← compileChart (← replace machine handlers (json% {
    PAYMENT_RECEIVED: {target: "#shipped"}, DISPATCHED: {raise: ["PAYMENT_RECEIVED"]}}))
  let internal ← history raised input [dispatch]
  expect raised internal paidBeforeShipping ⟨2, 2, 1, some (1, 1)⟩
  check ((paidBeforeShipping.scan raised internal).1.isEmpty) "a raised payment counted"

private def guards : IO Unit := do
  let d ← compileChart (json% {
    format: "statechart/1", id: "Amounts", version: "1", initial: "open", states: {"open": {}},
    input: {amount: "integer?", name: "string"}})
  let expression := json% {"and": [{"eq": ["$input.name", "$$context.name"]},
    {"or": [false, {"gte": ["$input.amount", 2]}]}]}
  let term := Condition.and (.eq (.input "name") (.literal (.str "$context.name")))
    (.or (.bool false) (.gte (.input "amount") (.literal (.int 2))))
  for amount in [Json.null, toJson 1, toJson 2, toJson 3] do
    let [a] ← history d (json% {amount: $(amount), name: "$context.name"}) []
      | throw (IO.userError "missing initial observation")
    let some root := a.settled? | throw (IO.userError "missing initial root")
    let active := paths d root
    check (term.eval (fun _ => false) active root == Reprise.Core.passes expression
      (Reprise.Core.actorScopes root) active) "translated scalar condition disagrees with guard"

private def family : IO Unit := do
  let data ← readJson "tests/cases/tree-children.case.json"
  let d ← compileChart ((data.getObjValD "machine").getObjValD "inline")
  let quit := json% {kind: "deliver", actor: 1, recorded: {kind: "event", event: {type: "QUIT"}}}
  let h ← history d (json% {}) [quit]
  let watched := [Fact.previouslyAccepted "QUIT", .previouslyAccepted "REPORT", .previouslyIn "rest"]
  check (monitor d watched h == [.previouslyIn "rest"])
    "child delivery and the child's message are not external root events"

private def booking : IO Unit := do
  let machine ← readJson "examples/booking.machine.json"
  let bindings ← readJson "examples/booking.bindings.json"
  let d ← compileChart machine bindings
  let admission ← portable d "booking-admission"
  expect d admission reservedHasId ⟨8, 7, 1, none⟩
  expect d (← portable d "booking-retry") reservedHasId ⟨14, 13, 2, none⟩
  expect d (← portable d "booking-correlation") reservedHasId ⟨17, 3, 1, none⟩
  let _ :: _ :: success :: mail :: _ := admission.reverse | throw (IO.userError "missing booking turns")
  let some root := success.settled? | throw (IO.userError "missing reservation result")
  check (success.event?.isNone && root.context.get? "reservationId" == some (.str "R7"))
    "worker completion is observed but supplies no event"
  let #[.invoke 0 notice] := mail.decision.intents | throw (IO.userError "expected one root request")
  check (notice.id == "notice" && notice.request.get? "reservationId" == some (.str "R7"))
    "wrong captured mail request"

  let broken ← compileChart (← replace machine ["states", "reserving", "invoke", "onError", "target"]
    "reserved") bindings
  let reserve := json% {kind: "event", event: {type: "RESERVE", seatId: "A1"}}
  let refusal := json% {kind: "error", id: "reserve", generation: 1, error: {code: "REFUSED"}}
  let confirm := json% {kind: "event", event: {type: "CONFIRM"}}
  let h ← history broken (json% {showId: "S9", customerId: "C7"}) [reserve, refusal, confirm]
  expect broken h reservedHasId ⟨4, 3, 1, some (2, 2)⟩
  let failed :: before :: _ := h | throw (IO.userError "missing failed attempt")
  check (failed.decision.outcome == .failed .type && failed.decision.snapshot == before.decision.snapshot &&
    failed.decision.intents.isEmpty && !failed.decision.trace.isEmpty && failed.event?.isNone)
    "expected p3 rollback with attempted trace, no publication and no CONFIRM fact"
  check (monitor broken [.previouslyIn "notifying", .previouslyAccepted "CONFIRM"] h == [])
    "rollback advanced the monitor"

def main : IO Unit := do
  order
  guards
  family
  booking
  IO.println "Kernel history and property checks passed: Order, child delivery, Booking and rollback"
