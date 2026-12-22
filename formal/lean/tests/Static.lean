import Lean.Data.Json.Elab
import Reprise.Compiler
import Reprise.Proofs.Verification.Static
import Reprise.Proofs.Verification.Static.Order
import Reprise.Proofs.Verification.Static.Propose

open Lean Reprise Reprise.Verification Reprise.Verification.Static

private def require (ok : Bool) (why : String) : IO Unit :=
  unless ok do throw (IO.userError why)

private def read (name : String) : IO Json := do
  IO.ofExcept (Json.parse (← IO.FS.readFile ("../../examples/" ++ name ++ ".json")))

private def compileChart (src : Json) (bindings : Option Json := none) : IO Definition := do
  let .ok d ← Reprise.Compiler.compile src bindings | throw (IO.userError "compile failed")
  return d

private def patch (src : Json) (path : List String) (value : Json) : IO Json := do
  match path with
  | [] => return value
  | k :: ks =>
    let child ← IO.ofExcept (src.getObjVal? k)
    return src.setObjVal! k (← patch child ks value)

/-- Serialize exactly the fragment used by the two pinned rule terms. -/
private def condition : Condition → Json
  | .stateIn p => json% {stateIn: $(p)}
  | .prior (.previouslyAccepted name) => json% {previouslyAccepted: $(name)}
  | .prior (.previouslyIn p) => json% {previouslyIn: $(p)}
  | .not x => json% {"not": $(condition x)}
  | _ => .null

private def property (r : Rule) : Json :=
  json% {id: $(r.id), "when": $(condition r.trigger), "assert": $(condition r.assertion)}

private def pinned (d : Definition) : IO Unit := do
  let compiled ← IO.ofExcept (J.canonical (toJson d))
  let proved ← IO.ofExcept (J.canonical (toJson Order.definition))
  require (compiled == proved) "Order theorem artifact differs from compilation"
  let properties ← read "order.properties"
  require (properties == json% {
    machine: {id: $(d.id), version: $(d.version)},
    properties: [$(property paidBeforeShipping), $(property noShippingAfterCancellation)]})
    "Order theorem terms differ from companion"
  for cert in [Order.payment, Order.cancellation] do
    require (check d cert.rule cert && verify d cert.rule) cert.rule.id
    require (!verify d cert.rule 1) "incomplete proposal passed"
    require (!verify d (exclude cert.rule)) "reachable trigger excluded"
  let impossible := { paidBeforeShipping with trigger := .and (.stateIn "cancelled") (.stateIn "open") }
  require (verify d (exclude impossible)) "disjoint trigger not excluded"
  let atStart : Rule := ⟨"at-start", .stateIn "open", .prior (.previouslyIn "open")⟩
  require (!verify d atStart) "initial observation used its own facts"
  -- Nonvacuity: run the portable shipping case on the theorem term itself.
  let data ← IO.ofExcept (Json.parse (← IO.FS.readFile "../../tests/cases/order-ship.case.json"))
  let turns ← IO.ofExcept (data.getObjValD "turns").getArr?
  let input :: xs := turns.toList.map (·.getObjValD "input") | throw (IO.userError "no turns")
  let some (h,s) := run Order.definition input xs | throw (IO.userError "initialization failed")
  require ((s.actor? 0).any (·.value == #["shipped"]) &&
    (paidBeforeShipping.scan Order.definition h).2 == ⟨6,3,1,none⟩)
    "missing shipping witness"

private def unsafePayment (d : Definition) (event : String) : IO Unit := do
  let some candidate := propose d paidBeforeShipping
    | throw (IO.userError "mutation must be eligible")
  require (!check d paidBeforeShipping candidate) "unsafe proposal passed"
  let some (h,_) := run d (json% {customerId:"C7"}) [json% {kind:"event",event:{type:$(event)}}]
    | throw (IO.userError "mutation did not initialize")
  require ((paidBeforeShipping.scan d h).2.firstFailure == some (1,1))
    "expected a concrete failure at the first step"

private def negative (source : Json) (d : Definition) : IO Unit := do
  let missing := Order.payment.points.filter (·.1 != "shipped")
  require (!check d paidBeforeShipping {Order.payment with points := missing}) "missing successor"
  let wrong := {paidBeforeShipping with assertion := Condition.prior (.previouslyAccepted "DISPATCHED")}
  require (!check d wrong Order.payment && !verify d wrong) "changed event"
  let tick : Rule := ⟨"on-tick", .prior (.previouslyIn "cancelled"), .bool false⟩
  require (!verify d tick) "quiet advance after cancellation must trigger"
  let other ← compileChart (source.setObjVal! "id" "Other")
  require (verify other paidBeforeShipping && !check other paidBeforeShipping Order.payment)
    "another definition's certificate passed"
  let parent := ["states","open"]
  let child := parent ++ ["states","awaitingPayment","on","PAYMENT_RECEIVED"]
  let without ← patch source (parent ++ ["states","readyToShip"]) (json% {})
  let moved ← compileChart (← patch without (parent ++ ["on"]) (json% {
    CANCEL: {target:"cancelled"}, DISPATCHED: {target:"#shipped"}}))
  unsafePayment moved "DISPATCHED"
  unsafePayment (← compileChart (← patch source child (json% {target:"#shipped"}))) "PAYMENT_RECEIVED"
  let guarded ← compileChart (← patch source child (json% {guard:true, target:"readyToShip"}))
  let parallel ← compileChart (← read "proof.machine") (some (← read "proof.bindings"))
  for bad in [guarded, parallel] do
    require (!eligible bad && !verify bad paidBeforeShipping) "unsupported chart"
  -- Corrupt the typed graph without refreshing its label. The checker must
  -- inspect the artifact even if a producer supplied a matching fingerprint.
  let some first := d.graph.transitions[0]? | throw (IO.userError "no edge")
  for edges in [d.graph.transitions.push first,
      d.graph.transitions.modify 0 (fun e => {e with target := some "missing"}),
      d.graph.transitions.modify 0 (fun e => {e with guard := some (.bool true)}),
      d.graph.transitions.modify 0 (fun e => {e with event := some "*"}),
      d.graph.transitions.modify 0 (fun e => {e with trigger := .always}),
      d.graph.transitions.modify 0 (fun e => {e with history? := some .deep}),
      d.graph.transitions.modify 0 (fun e => {e with raise := #["CANCEL"]})] do
    let changed := {d with graph := {d.graph with transitions := edges}}
    require (!eligible changed && !check changed paidBeforeShipping Order.payment) "unsupported edge"
  let broken := d.graph.nodes.modify 1 (fun n => {n with initial := some "open"})
  require (!eligible {d with graph := {d.graph with nodes := broken}}) "cyclic initial"
  require (!verify d {paidBeforeShipping with trigger := .eq (.input "customerId") (.literal .null)})
    "data predicate"

private def compound : IO Unit := do
  let d ← compileChart (json% {
    format:"statechart/1", id:"Access", version:"1", initial:"outer",
    events:{"AUTH.OK":{user:"id"}, RESET:{}},
    states:{
      outer:{initial:"middle", states:{middle:{initial:"idle",states:{idle:{}}}},
        on:{"AUTH.OK":{target:"#inside"}}},
      granted:{id:"inside",initial:"ready",states:{ready:{}},on:{RESET:{target:"outer"}}}
    }})
  let r : Rule := ⟨"came-from-outer", .stateIn "granted.ready", .prior (.previouslyIn "outer")⟩
  require (verify d r) "nested initial, inherited exact dotted event or compound target"
  require (!verify d {r with assertion := .prior (.previouslyAccepted "AUTH.OK")})
    "simultaneous event and compound entry"

def main : IO Unit := do
  let source ← read "order.machine"
  let d ← compileChart source
  pinned d
  negative source d
  compound
  IO.println "Static certificates: pinned Order, mutations, unsupported charts and nested targets passed"
