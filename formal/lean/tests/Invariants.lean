import Reprise.Proofs.Verification.Requests
import Reprise.Proofs.Verification.Invariants.Booking
import Reprise.Proofs.Verification.Target

open Lean Reprise Reprise.Verification Reprise.Verification.Invariants

private def require (ok : Bool) (why : String) : IO Unit :=
  unless ok do throw (IO.userError why)

private def read (path : String) : IO Json := do
  IO.ofExcept (Json.parse (← IO.FS.readFile ("../../" ++ path ++ ".json")))

private def compileChart (machine : Json) (bindings : Option Json := none) : IO Definition := do
  let .ok d ← Reprise.Compiler.compile machine bindings | throw (IO.userError "compile failed")
  return d

private def patch (obj : Json) (path : List String) (value : Json) : IO Json := do
  match path with
  | [] => return value
  | key :: keys =>
    let child ← IO.ofExcept (obj.getObjVal? key)
    return obj.setObjVal! key (← patch child keys value)

private def pinned (d : Definition) : IO Unit := do
  let compiled ← IO.ofExcept (J.canonical (toJson d))
  let theoremInput ← IO.ofExcept (J.canonical (toJson Booking.definition))
  require (compiled == theoremInput) "Booking theorem artifact differs from compilation"
  let companion ← read "examples/booking.properties"
  let #[rule] ← IO.ofExcept (companion.getObjValD "properties").getArr?
    | throw (IO.userError "expected one Booking rule")
  let translated ← IO.ofExcept (Target.rule rule)
  require (translated == reservedHasId &&
    companion.getObjValD "machine" == json% {id: $(d.id), version: $(d.version)})
    "Booking theorem rule differs from companion"
  require (eligible d && verify d translated && check d Booking.rows &&
    ids Booking.rows Booking.protectedStates "reservationId") "Booking certificate"
  require (!verify d translated 1 && !verify d paidBeforeShipping) "incomplete or unsupported proof"
  let site := Booking.noticeId
  require (Requests.verify d site && !Requests.verify d site 1) "confirmation and proposal fuel"
  for wrong in [{site with state := "admitting"}, {site with worker := "reserve"},
      {site with src := "gate.admit@1"}, {site with field := "missing"}] do
    require (!Requests.bound d wrong && !Requests.verify d wrong) "unbound site"
  let weak := Booking.rows.map fun (state,f) => (state,if state == "reserved" then [] else f)
  require (!check d weak (Requests.visit d site)) "weak incoming facts"
  require (!verify d {translated with trigger := .stateIn "absent"}) "nonexistent state"
  for omitted in d.graph.nodes do
    require (!check d (Booking.rows.filter (·.1 != omitted.id))) s!"missing {omitted.id}"
  let forged := Booking.rows.map fun (state,f) =>
    (state, if state == "reserving" then [("reservationId",Kind.id)] else f)
  require (!check d forged) "invented result before completion"
  require (!check d Booking.rows (fun state _ => state != d.initial)) "unchecked initial entry"
  require (!check d Booking.rows (fun state _ => state != "notifying")) "unchecked worker entry"

private def portable (name : String) (notices : List Nat) : IO Unit := do
  let d := Booking.definition
  let data ← read ("tests/cases/booking-" ++ name ++ ".case")
  let turns ← IO.ofExcept (data.getObjValD "turns").getArr?
  let input :: xs := turns.toList.map (·.getObjValD "input") | throw (IO.userError "empty case")
  let some (h,_) := run d input xs | throw (IO.userError "no Booking history")
  let mut previous := none
  let mut seen := []
  for attempt in h.reverse, turn in turns do
    let decision := attempt.decision
    let some a := attempt.root? | throw (IO.userError "missing root")
    require ((turn.getObjValD "expect").getObjValD "/outcome" == .str decision.outcome.name)
      s!"{name}: outcome"
    if decision.outcome != .accepted then
      require (decision.snapshot == previous && decision.intents.isEmpty) s!"{name}: rollback"
    previous := decision.snapshot
    if a.value.any Booking.protectedStates.contains then
      require (a.context.get? "reservationId" == some (.str "R7")) s!"{name}: lost reservation"
    for item in decision.intents do
      if let .invoke 0 p := item then
        if p.id == "notice" then
          require (p.request.get? "reservationId" == some (.str "R7")) s!"{name}: wrong ID"
          seen := p.generation :: seen
  require (seen.reverse == notices) s!"{name}: notice generations"

private def initialInput := json% {showId:"S9", customerId:"C7"}
private def reserve := json% {kind:"event",event:{type:"RESERVE",seatId:"A1"}}
private def success := json% {kind:"done",id:"reserve",generation:1,
  result:{reservationId:"R7"},receipt:{reservationId:"receipt-not-result"}}
private def refusal := json% {kind:"error",id:"reserve",generation:1,error:{code:"REFUSED"}}
private def confirm := json% {kind:"event",event:{type:"CONFIRM"}}

private def negative (machine bindings : Json) : IO Unit := do
  let broken ← compileChart (← patch machine ["states","reserving","invoke","onError","target"]
    "reserved") bindings
  let cleared ← compileChart (← patch machine ["states","reserved","on","CONFIRM"]
    (json% {target:"notifying",assign:{reservationId:null}})) bindings
  for (d,reply,expected) in [(broken,refusal,some (2,2)),(cleared,success,none)] do
    let some rows := propose d | throw (IO.userError "proposal missing")
    require (check d rows && !check d Booking.rows && !ids rows Booking.protectedStates "reservationId")
      "unsafe mutation certified or rejected as unsupported"
    require (Requests.bound d Booking.noticeId && !Requests.verify d Booking.noticeId &&
      !check d rows (Requests.visit d Booking.noticeId)) "pre-entry obligation passed"
    let some (h,_) := run d initialInput [reserve,reply,confirm]
      | throw (IO.userError "missing mutation history")
    let last :: prior :: _ := h | throw (IO.userError "missing mutation turns")
    require ((reservedHasId.scan d h).2.firstFailure == expected &&
      last.decision.outcome == .failed .type && last.decision.intents.isEmpty &&
      last.decision.snapshot == prior.decision.snapshot) "settled failure vs failed attempt"
  require (!verify broken reservedHasId) "unsafe error target"
  let missing ← compileChart (← patch machine ["states","reserving","invoke","onDone"]
    (json% {target:"reserved"})) bindings
  require (eligible missing && !verify missing reservedHasId && !check missing Booking.rows &&
    !Requests.verify missing Booking.noticeId)
    "missing result assignment"
  let nullable ← patch bindings ["workers","inventory.reserve@1","result","reservationId"] "id?"
  let weak ← compileChart machine nullable
  require (eligible weak && !verify weak reservedHasId && !check weak Booking.rows &&
    !Requests.verify weak Booking.noticeId)
    "a nullable result or a required receipt cannot establish a result ID"
  let some (_,s) := run weak initialInput [reserve,success.setObjVal! "result" (json% {reservationId:null})]
    | throw (IO.userError "missing nullable history")
  require ((s.actor? 0).any fun a => a.value == #["reserved"] &&
    a.context.get? "reservationId" == some .null) "receipt incorrectly used"
  let nested ← compileChart (← read "examples/order.machine")
  require (!eligible nested && !check nested Booking.rows) "nested chart"
  let d := Booking.definition
  for edges in [d.graph.transitions.modify 0 (fun e => {e with trigger := .always}),
      d.graph.transitions.modify 0 (fun e => {e with raise := #["CONFIRM"]}),
      d.graph.transitions.modify 0 (fun e => {e with guard := some (.bool true)}),
      d.graph.transitions.modify 0 (fun e => {e with assign := #[json% {seatId:null,reservationId:null}]})] do
    let bad := {d with graph := {d.graph with transitions := edges}}
    require (!eligible bad && !check bad Booking.rows) "unsupported edge"
  let nodes := d.graph.nodes.modify 0 fun n => {n with entry? := some {}}
  require (!eligible {d with graph := {d.graph with nodes}}) "node action"

private def boundaries : IO Unit := do
  let d := Booking.definition
  let invalid := success.setObjVal! "result" (json% {reservationId:""})
  let some (h,s) := run d initialInput [reserve, invalid, success, json% {kind:"advance",to:$(maxSafe)}]
    | throw (IO.userError "missing history")
  require (h.reverse.map (·.decision.outcome) == [.accepted,.accepted,.invalid,.accepted,.accepted] &&
    (s.actor? 0).any (·.context.get? "reservationId" == some (.str "R7"))) "invalid result or advance"
  -- Synthetic boundary probes are NOT assumed reachable by the theorem.
  for p in [{s with revision := maxSafe},{s with generation := maxSafe}] do
    let result := Core.step d p confirm
    require (result.outcome == .failed .overflow && result.snapshot == some p &&
      result.intents.isEmpty && result.trace.contains (.enter 0 "notifying")) "overflow rollback"
  let near := {s with revision := maxSafe - 1, generation := maxSafe - 1}
  let accepted := Core.step d near confirm
  require (accepted.outcome == .accepted &&
    accepted.snapshot.any (fun q => q.revision == maxSafe && q.generation == maxSafe)) "last safe counters"

/-- No invocation names, state names, property IDs or aliased bindings hardcoded by the checker. -/
private def unrelated : IO Unit := do
  let d ← compileChart (json% {format:"statechart/1",id:"Key",version:"1",initial:"blank",
    input:{source:"id"},context:{key:null},contextSchema:{key:"id?"},
    events:{COPY:{},RESET:{},AGAIN:{}},
    states:{blank:{on:{COPY:{target:"ready",assign:{key:"$input.source"}}}},
      ready:{on:{RESET:{target:"blank",assign:{key:null}},
        AGAIN:{target:"ready",assign:{key:"$context.key"}}}}}})
  let r : Rule := ⟨"copy",.stateIn "ready",.not (.eq (.context "key") (.literal .null))⟩
  require (verify d r && !verify d {r with trigger := .stateIn "blank"}) "independent machine"

def main : IO Unit := do
  let machine ← read "examples/booking.machine"
  let bindings ← read "examples/booking.bindings"
  pinned (← compileChart machine bindings)
  portable "admission" [2]
  portable "retry" [3,4]
  portable "correlation" []
  negative machine bindings
  boundaries
  unrelated
  IO.println "Inductive data certificates: pinned Booking, closure, mutations, retries and rollback passed"
