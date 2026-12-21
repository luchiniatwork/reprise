import Reprise.Core.Chart
import Lean.Data.Json.Elab

open Lean Reprise Reprise.Core

private def check (condition : Bool) (why : String) : Except String Unit :=
  unless condition do throw why

private def rejected (r : Except Outcome α) (expected : Outcome) : Bool :=
  match r with
  | .error reason => reason == expected
  | .ok _ => false

private def initialActor (c : Chart) (input : Fields := {}) : Actor :=
  let a : Actor := { input, context := c.definition.context, fingerprint := c.definition.fingerprint }
  { a with value := c.leaves a #[] #[] }

private def event (name : String) : Fields := Std.TreeMap.ofList [("type", Scalar.str name)]

private def testEvaluate : Except String Unit := do
  let context : Fields ← fromJson? (json% {a: 2, b: 3, empty: null, data: "$context.b"})
  let scopes : Scopes := Std.TreeMap.ofList [("context", context)]
  let maps := #[json% {a: "$context.b", b: "$context.a"}, json% {c: "$context.a"}]
  let schema := json% {a: "integer", b: "integer", c: "integer"}
  let .ok updated := assign maps schema scopes | throw "patches"
  check (toJson updated == (json% {a: 3, b: 2, c: 3, empty: null, data: "$context.b"})) "pre-map reads"
  for s in ["$$context.b", "$context.data"] do
    check (readExpr s scopes == some (.str "$context.b")) "reinterpreted string"
  let .error .type := evaluate (json% {a: "$context.empty"}) schema scopes | throw "null write"
  check (!passes (json% {gte: ["$context.empty", 1]}) scopes #[]) "null comparison"
  check (!passes (json% {eq: [1, true]}) scopes #[]) "scalar coercion"
  check (passes (json% {eq: [null, "$context.empty"]}) scopes #[]) "null equality"
  let mut nested := Json.bool true
  for _ in [:12000] do nested := Json.mkObj [("not", nested)]
  check (passes nested scopes #[]) "deep guard"

private def testIngress (d : Definition) : Except String Unit := do
  let input := json% {customerId: "C7", showId: "S9"}
  let some fields := readInput input d.input | throw "booking input"
  for bad in [json% [], json% {customerId: "C7"}, json% {customerId: null, showId: "S9"},
      json% {customerId: "C7", showId: ""}, input.mergeObj (json% {extra: false})] do
    check (readInput bad d.input).isNone "non-exact booking input"
  let notice : Invocation := ⟨"notice", 2, "mail.confirm@1", {}⟩
  let read := fun j => readRecorded j d #[notice]
  let done := json% {kind: "done", id: "notice", generation: 2, result: {}, receipt: {messageId: "M8"}}
  let .ok (.done "notice" 2 result receipt) := read done | throw "matched done"
  check (result.isEmpty && receipt.get? "messageId" == some (.str "M8")) "result and receipt"
  let unknown := json% {kind: "unknown", id: "notice", generation: 2}
  check (rejected (read unknown) .unknown) "matched unknown"
  check (rejected (read (unknown.mergeObj (json% {id: "other"}))) .stale) "wrong id"
  let swapped := done.mergeObj (json% {result: {messageId: "M8"}, receipt: {}})
  check (rejected (read swapped) .invalid) "swapped records"
  check (rejected (read (swapped.mergeObj (json% {generation: 1}))) .stale) "schema before correlation"
  let err := json% {kind: "error", id: "notice", generation: 2, error: {code: "NO"}}
  let .ok (.error "notice" 2 _) := read err | throw "confirmed error"
  check (rejected (read (err.mergeObj (json% {error: {}}))) .invalid) "missing code"
  check (rejected (read (err.mergeObj (json% {error: {}, generation: 3}))) .stale) "stale error"
  for patch in [json% {receipt: []}, json% {receipt: {nested: {}}}, json% {id: "constructor"},
      json% {result: {prototype: false}}, json% {result: {"a.b": true}}, json% {result: {n: 1.2}},
      json% {extra: false}, json% {generation: 9007199254740992}, json% {generation: 0}] do
    check (rejected (readRecorded (done.mergeObj patch) d #[]) .invalid) "shape before stale"
  let .ok (.event _) := read (json% {kind: "event", event: {type: "RESERVE", seatId: "A1"}})
    | throw "valid event"
  for bad in [json% {type: "RESERVE"}, json% {type: "UNKNOWN"}, json% {type: "CONFIRM", kind: "done"}] do
    check (rejected (read (Json.mkObj [("kind", "event"), ("event", bad)])) .invalid) "event validation"
  let root := initialActor (Chart.build d) fields
  let s : Snapshot := { fingerprint := d.fingerprint, time := 5, actors := #[root, {root with incarnation := 7}] }
  let .ok (.advance 5) := readOuter (json% {kind: "advance", to: 5}) s | throw "advance equality"
  check (rejected (readOuter (json% {kind: "advance", to: 4}) s) .invalid) "backward advance"
  let delivery := json% {kind: "deliver", actor: 2, recorded: null}
  check (rejected (readOuter delivery s) .stale) "missing child before inner validation"
  check (rejected (readOuter (delivery.mergeObj (json% {actor: 0})) s) .invalid) "wrapped root"
  let .ok (.recorded child inner) := readOuter (delivery.mergeObj (json% {actor: 7})) s
    | throw "child by incarnation"
  check (child.incarnation == 7 && rejected (read inner) .invalid) "invalid inner envelope"

private def testOrder (chart : Chart) : Except String Unit := do
  let a := initialActor chart (Std.TreeMap.ofList [("customerId", Scalar.str "C7")])
  let .ok p := chart.project a 9 | throw "order projection"
  check (toJson p == (json% {machine: "Order", version: "2", revision: 9, status: "active",
    paths: ["open", "open.awaitingPayment"], tags: ["open"], value: ["open.awaitingPayment"],
    view: {customerId: "C7"}})) "order projection fields"
  check (chart.eventTypes a.value == #["CANCEL", "PAYMENT_RECEIVED"]) "structural candidates"
  let s := chart.select a (event "CANCEL")
  check (s.edges.map (·.id) == #["open:on:CANCEL:0"] && s.trace.isEmpty) "ancestor selection"
  let exits := chart.exiting s.edges p.paths
  check (exits == #["open.awaitingPayment", "open"] && chart.leaves a s.edges exits == #["cancelled"]) "exit order"

private def testSelection (chart : Chart) : Except String Unit := do
  let a := initialActor chart
  let name := "cart.item.add"
  let select := fun qty => chart.select a ((event name).insert "qty" qty)
  let first := "shop.ready:on:cart.item.add:0"
  let second := "shop.ready:on:cart.item.add:1"
  let denial := "shop.ready:on:cart.item.add:2"
  let miss := #[Trace.guard 0 first false, .guard 0 second false]
  let s := select (.int 0)
  check (s.denied && s.edges.isEmpty && s.trace == miss ++ #[.guard 0 denial true, .deny 0 denial]) "denial"
  let s := select .null
  let specific := "shop.ready:on:cart.item.*:0"
  check (s.edges.map (·.id) == #[specific] && s.trace == miss ++ #[.guard 0 denial false, .guard 0 specific true]) "prefix"
  for (type, expected) in [("cart", "shop:on:cart:0"), ("cartoon.add", "shop.ready:on:*:0"),
      ("cart.item.remove", "shop.ready:on:cart.*:0")] do
    check ((chart.select a (event type)).edges.map (·.id) == #[expected]) type
  check ((chart.select a (event "other")).edges.isEmpty && (chart.eventTypes a.value).contains "other") "structural guard"

private def testParallel (chart : Chart) : Except String Unit := do
  let a := initialActor chart
  let paths := chart.active a.value
  check (paths == #["p", "p.z", "p.a", "p.z.x", "p.a.x"]) "region DFS"
  let s := chart.select a (event "GO")
  check (s.edges.map (·.source) == #["p.z.x", "p.a.x"] && s.trace == #[.guard 0 "p.a.x:on:GO:0" true]) "region winners"
  let exits := chart.exiting s.edges paths
  let next := chart.leaves a s.edges exits
  check (exits == a.value && next == #["p.z.y", "p.a.y"]) "independent regions"
  check (chart.completed (chart.active next) == #["p.z", "p.a", "p"]) "parallel completion"
  check (chart.completed (chart.active #["p.z.y", "p.a.x"]) == #["p.z"]) "partial completion"
  let note := chart.select a (event "NOTE")
  check (note.edges.size == 1 && note.trace == #[.guard 0 "p:on:NOTE:0" true]) "shared guard once"
  let some shared := note.edges[0]? | throw "shared branch"
  let d := chart.definition
  let withEdges := fun edges => Chart.build { d with graph := { d.graph with transitions := edges } }
  let miss := withEdges #[{shared with guard := some false}]
  check ((miss.select a (event "NOTE")).trace == #[.guard 0 shared.id false]) "shared miss once"
  let deny : Edge := { source := "p.z.x", trigger := .on, event := some "NOTE", id := "p.z.x:on:NOTE:0", deny := true }
  let mixed := (withEdges #[deny, shared]).select a (event "NOTE")
  check (mixed.denied && mixed.edges == #[shared] && mixed.trace == #[.deny 0 deny.id, .guard 0 shared.id true]) "local denial"
  check ((withEdges #[deny, shared]).eventTypes #["p.z.x"] == #[]) "unconditional denial blocks ancestor"
  let target := { shared with target := some "end" }
  let localAction := { deny with deny := false, raise := #["NOTE"] }
  check (chart.winners #[target, localAction] == #[localAction, target]) "targetless coexistence"
  let back := { target with source := "end", target := some "p" }
  let away := { a with value := #["end"], history := a.history.insert "p" next }
  let resume := fun edge => chart.leaves away #[edge] #["end"]
  check (resume {back with history? := some .deep} == next) "parallel deep"
  check (resume {back with history? := some .shallow} == a.value) "parallel shallow"
  check (resume {back with target := some "p.a.y"} == #["p.z.x", "p.a.y"]) "explicit route and sibling default"

private def testConflict (c : Chart) : Except String Unit := do
  let a := initialActor c
  let s := c.select a (event "DEEP")
  check (s.edges.map (·.id) == #["p.a.x:on:DEEP:0"]) "depth wins"
  let next := c.leaves a s.edges (c.exiting s.edges (c.active a.value))
  check (next == #["p.z.x", "p.a.y"]) "retained sibling"
  let tie := c.select { a with value := next } (event "TIE")
  check (tie.edges.map (·.id) == #["p.z.x:on:TIE:0"]) "rank wins"

private def testHistory (c : Chart) : Except String Unit := do
  let a := initialActor c
  let saved := { a with history := a.history.insert "here" #["here.last.b"] }
  let resume := fun actor type => c.leaves actor (c.select actor (event type)).edges #["away"]
  check (resume a "DEEP" == #["here.first"]) "missing history"
  check (resume saved "DEEP" == #["here.last.b"]) "deep history"
  check (resume saved "SHALLOW" == #["here.last.a"]) "shallow history"

private def run (input : String) : Except String Unit := do
  let data ← Json.parse input
  let chart := fun key => Chart.build <$> J.field data key
  testEvaluate
  testIngress (← J.field data "booking-correlation")
  testOrder (← chart "order-ship")
  testSelection (← chart "selection")
  testParallel (← chart "tree-parallel")
  testConflict (← chart "tree-conflict")
  testHistory (← chart "tree-history")
  let c ← chart "guarded-cycle"
  let s := c.select { (initialActor c) with value := #["busy"] }
  check (s.edges.map (·.id) == #["busy:always:1"] && s.trace == #[.guard 0 "busy:always:0" false]) "always"

def main : IO Unit := do
  match run (← (← IO.getStdin).readToEnd) with
  | .ok () => IO.println "Selection: evaluation, ingress, projection, selection, history and completion passed"
  | .error e => throw (IO.userError e)
