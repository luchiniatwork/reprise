import Reprise.Compiler.Policies
import Reprise.Compiler.Selectors
import Reprise.Compiler.Parallel

open Lean Reprise Reprise.Compiler

#print axioms Reprise.Compiler.policyOrder_safe
#print axioms Reprise.Compiler.policyOrder_perm

private def ok (result : Check α) : Except String α :=
  result.mapError fun ds => (toJson ds).compress

private def expect (condition : Bool) (msg : String) : Except String Unit :=
  unless condition do throw msg

private def rejects (result : Check α) (wanted : List (Code × String)) : Except String Unit := do
  let .error errors := result | throw s!"expected {repr wanted}, got success"
  let actual := (sortDiagnostics errors).toList.map fun d => (d.code, d.path)
  expect (actual == wanted && errors.all (!·.message.isEmpty))
    s!"expected {repr wanted}, got {(toJson errors).compress}"

private def testValidation : Except String Unit := do
  let _ ← ok (manifest emptyBindings)
  rejects (manifest (json% {"workers":{}})) [(.shape, "/bindings/format")]
  rejects (manifest (json% {"format":"bindings/1", "workers":{
    "bad@0":{}, "unused@1":{"request":{},"receipt":{},"error":{"a":"id??"},"result":{}},
    "a.prototype@1":{}, "missing@1":{"request":{},"result":{}}
  }})) [(.shape, "/bindings/workers/a.prototype@1"), (.shape, "/bindings/workers/bad@0"),
    (.shape, "/bindings/workers/missing@1/error"), (.shape, "/bindings/workers/missing@1/receipt"),
    (.unsupported, "/bindings/workers/unused@1/error/a")]
  rejects (schema (json% {"_":"boolean?", "__proto__":"id", "é":"id", "x/~":"string"}) "/s")
    [(.shape, "/s/__proto__"), (.shape, "/s/x~1~0"), (.shape, "/s/é")]
  let events := json% {"cart":{},"cart.item.add":{"n":"integer?","id":"id","x":"id?"},
    "cart.del":{"n":"integer?","x":"id"},"cartoon.add":{}}
  let scope ← ok (eventScope events "cart.*" "/on")
  expect (scope == (json% {"n":"integer?","type":"id"})) "wildcard intersection"
  rejects (eventScope events "cart.del.*" "/on") [(.reference, "/on")]
  let scopes := Scopes.ofList [("event", scope)]
  rejects (reference "$catalogs.name" "/r" scopes) [(.reference, "/r")]
  rejects (reference "$schemas.name" "/r" scopes) [(.reference, "/r")]
  let dest := json% {"n":"integer","s":"string"}
  let _ ← ok (fields (json% {"n":"$event.n","s":"$event.type"}) "/" dest .request scopes)
  let _ ← ok (fields (json% {"s":"$$event.n"}) "/" dest .assign {})
  let _ ← ok (Model.context {} dest (json% {"s":"$context.notAReference","n":0}))
  rejects (fields emptyObject "/a" dest .assign scopes) [(.shape, "/a")]
  rejects (fields (json% {"s":"$event.id","x":null,"n":"$event.type"}) "/a" dest .assign scopes)
    [(.type, "/a/n"), (.reference, "/a/s"), (.reference, "/a/x")]
  let _ ← ok (checkGuard (json% {"and":[{"stateIn":"a"},{"gte":["$event.n",0]},
    {"or":[{"not":false},{"eq":[null,"$event.n"]}]}]}) "/g" scopes (· == "a"))
  rejects (checkGuard (json% {"or":[true,{"gte":[null,"$event.id"]}]}) "/g" scopes (· == "a"))
    [(.type, "/g/or/1/gte/0"), (.reference, "/g/or/1/gte/1")]
  let mut deep := json% {"bad/Op~":false}
  let mut path := "/guard"
  for _ in [:3000] do
    deep := Json.mkObj [("not", deep)]
    path := path ++ "/not"
  rejects (checkGuard deep "/guard" {} (fun _ => false)) [(.unsupported, path ++ "/bad~1Op~0")]

private def testOrder : Except String Unit := do
  let rules : Requirements := Std.TreeMap.ofList (β := Requirement) [
    ("z", .after []), ("b", .after ["c"]), ("c", .after []),
    ("a", .after ["z", "b"]), ("entry", .boundary)]
  expect ((← ok (policyOrder rules)) == ["c", "b", "z", "a"]) "least newly ready"
  let p := "/machine/recovery/policies/"
  let cycle := rules.insert "c" (.after ["b"])
  rejects (policyOrder cycle) [(.dependency, p ++ "b/after")]
  rejects (policyOrder (cycle.insert "z" (.after ["a"]))) [(.dependency, p ++ "a/after")]
  rejects (policyOrder (rules.insert "z" (.after ["entry", "z", "absent"])))
    [(.dependency, p ++ "z/after/0"), (.dependency, p ++ "z/after/1"), (.dependency, p ++ "z/after/2")]

private def testRecovery : Except String Unit := do
  let p := "/machine/recovery/policies/"
  let forward := json% {"request":{"label":"string","key":"id?"}, "receipt":{"ref":"id"},
    "result":{"ref":"id"}, "error":{}}
  let invokes : Dict Json := Std.TreeMap.ofList [("a", forward)]
  let bindings ← ok (manifest (json% {"format":"bindings/1","workers":{
    "undo@1":{"request":{"ref":"id","name":"string"},"result":{},"error":{},"receipt":{}}
  }}))
  let valid := json% {"mode":"remedy","residual":"record remains","with":"undo@1",
    "input":{"ref":"$request.key","name":"$receipt.ref"}}
  let run := fun rule => recovery (Json.mkObj [("policies", Json.mkObj [("a", rule)])]) bindings invokes {}
  let expected := Json.mkObj [("order", toJson ["a"]), ("policies", Json.mkObj [("a", valid)]),
    ("landing", emptyObject)]
  expect ((← ok (run valid)) == expected) "preserve omissions and residual"
  expect ((← ok (recovery emptyObject emptyBindings {} {})) ==
    (json% {"order":[],"policies":{},"landing":{}})) "recovery defaults"
  rejects (recovery (json% {"policies":{"b/~":{}}}) bindings invokes {})
    [(.policy, p ++ "a"), (.policy, p ++ "b~1~0")]
  rejects (run (json% {"mode":"boundary"})) [(.policy, p ++ "a/reason")]
  rejects (run (json% {"mode":"boundary","reason":""})) [(.shape, p ++ "a/reason")]
  rejects (run (json% {"mode":"boundary","reason":"x","after":[]})) [(.unsupported, p ++ "a/after")]
  rejects (run (json% {"mode":"manual"})) [(.policy, p ++ "a/mode")]
  rejects (run (json% {"mode":"remedy"}))
    [(.policy, p ++ "a/input"), (.policy, p ++ "a/residual"), (.policy, p ++ "a/with")]
  rejects (run (valid.mergeObj (json% {"after":["x","x",null]})))
    [(.shape, p ++ "a/after/1"), (.shape, p ++ "a/after/2")]
  rejects (run (valid.mergeObj (json% {"with":"unknown@1"}))) [(.binding, p ++ "a/with")]
  let input := fun v => run (valid.mergeObj (Json.mkObj [("input", v)]))
  rejects (input emptyObject) [(.type, p ++ "a/input/name"), (.type, p ++ "a/input/ref")]
  rejects (input (json% {"ref":"$request.label", "name":null,"extra":true}))
    [(.type, p ++ "a/input/extra"), (.type, p ++ "a/input/name"), (.type, p ++ "a/input/ref")]
  for ref in ["$result.ref", "$context.ref", "$request.ref", "$receipt.ref.x", "$"] do
    rejects (input (Json.mkObj [("ref", .str ref), ("name", .str "$$bad")]))
      [(.reference, p ++ "a/input/ref")]

private def testLanding : Except String Unit := do
  let p := "/machine/recovery/landing/"
  let graph : Graph := ⟨#[{ id := "a" }, { id := "done", final := true },
    { id := "p", initial := "p.b" }, { id := "p.b", parent := "p" }], #[]⟩
  let raw := json% {"landing":{"a":{"from":["p.b"],"restore":"checkpoint"}}}
  let run := fun g => recovery raw emptyBindings {} (quiescentLeaves g false)
  let _ ← ok (run graph)
  rejects (recovery raw emptyBindings {} (quiescentLeaves graph true)) [(.landing, p ++ "a")]
  for trigger in [Trigger.after, .always] do
    rejects (run { graph with transitions := #[{
      id := "e", source := "p", trigger, guard := some (.bool false) }] }) [(.landing, p ++ "a/from/0")]
  let spawn : Child := ⟨"task", emptyObject⟩
  rejects (run { graph with transitions := #[{
    id := "e", source := "p", trigger := .on, spawn? := some spawn }] }) [(.landing, p ++ "a")]
  let parent := fun n => run { graph with nodes := graph.nodes.setIfInBounds 2 n }
  rejects (parent { id := "p", child? := some spawn, initial := "p.b" }) [(.landing, p ++ "a/from/0")]
  rejects (parent { id := "p", regions? := some #["p.b"] }) [(.landing, p ++ "a/from/0")]
  rejects (parent { id := "p", exit? := some { spawn? := some spawn } }) [(.landing, p ++ "a")]
  let invalid := json% {"landing":{"a":{"from":["done","p"],"restore":"checkpoint"},
    "missing/~":{}, "p.b":{"from":[],"restore":"manual"}}}
  rejects (recovery invalid emptyBindings {} (quiescentLeaves graph false))
    [(.landing, p ++ "a/from/0"), (.landing, p ++ "a/from/1"), (.landing, p ++ "missing~1~0"),
      (.landing, p ++ "p.b/restore")]
  rejects (recovery (json% {"landing":{"a":{"from":[],"restore":"checkpoint"}}})
    emptyBindings {} (quiescentLeaves graph false)) [(.shape, p ++ "a/from")]

private def testParallel : Except String Unit := do
  let write : Actions := { assign := #[json% {"n":1}, json% {"n":2}] }
  let l : Node := { id := "p.l", initial := "p.l.x" }
  let r : Node := { id := "p.right", initial := "p.right.x" }
  let p : Node := { id := "p", regions? := some #[r.id, l.id] }
  let x : Edge := { toActions := write, id := "x", trigger := .on, source := "p.l.x", event := "cart.*" }
  let y : Edge := { x with id := "y", source := "p.right.x", event := "cart.add" }
  let pointers := Std.TreeMap.ofList [("x", "/x"), ("y", "/y"), (r.id, "/r")]
  let events := json% {"cart.add":{}, "cartoon.add":{}}
  let run := fun a b edges => checkParallel ⟨#[p, a, b], edges⟩ pointers events
  let pair := fun a b => run l r #[a, b]
  rejects (pair x y) [(.shape, "/y")]
  rejects (pair { x with event := "*" } y) [(.shape, "/y")]
  let _ ← ok (pair x { y with event := "cartoon.add" })
  let _ ← ok (pair x { y with source := l.id })
  let _ ← ok (pair x { y with trigger := .always, event := none })
  let _ ← ok (pair x { y with trigger := .after, event := none })
  rejects (pair { x with trigger := .always, event := none, guard := some (.bool false) }
    { y with trigger := .always, event := none }) [(.shape, "/y")]
  rejects (pair { x with source := "p" } y) [(.shape, "/y")]
  let localY := { y with target := r.id }
  rejects (pair { x with target := l.id } localY) [(.shape, "/y")]
  let _ ← ok (pair { x with source := "p", target := "p" } localY)
  let _ ← ok (pair { x with target := "outside" } localY)
  rejects (pair { x with target := "outside" } y) [(.shape, "/y")]
  rejects (run l r #[{ x with trigger := .after, target := r.id }]) [(.reference, "/x/target")]
  rejects (run l { r with initial := none } #[]) [(.shape, "/r")]
  rejects (run { l with exit? := some write } { r with entry? := some write } #[]) [(.shape, "/r/entry")]
  rejects (run { l with entry? := some write } r #[y]) [(.shape, "/y")]
  let slot := some (Child.mk "kid" emptyObject)
  let stop := { y with assign := #[], stop? := some "kid" }
  rejects (pair { x with assign := #[], spawn? := slot } stop) [(.shape, "/y")]
  let _ ← ok (pair { x with stop? := some "other" } stop)
  let _ ← ok (pair { x with stop? := some "kid", spawn? := slot } { stop with stop? := some "other" })

private def booking (machine bindings : Json) : Except String Unit := do
  let _ ← ok (manifest bindings)
  let raw ← machine.getObjVal? "recovery"
  let states ← J.obj (← machine.getObjVal? "states")
  let mut invokes : Dict Json := {}
  let mut leaves : Dict Unit := {}
  for (id, v) in states do
    if let some invocation := J.field? v "invoke" then
      let key ← J.field invocation "src"
      invokes := invokes.insert (← J.field invocation "id") (← ok (worker bindings key "/src"))
    else if J.field? v "type" != some (.str "final") then leaves := leaves.insert id ()
  let compiled ← ok (recovery raw bindings invokes leaves)
  expect (compiled == raw.mergeObj (json% {"order":["reserve","notice"]})) "Booking declaration/order"

def main : IO Unit := do
  let machine ← IO.FS.readFile "../../examples/booking.machine.json"
  let bindings ← IO.FS.readFile "../../examples/booking.bindings.json"
  let result : Except String Unit := do
    testValidation
    testOrder
    testRecovery
    testLanding
    testParallel
    booking (← Json.parse machine) (← Json.parse bindings)
  match result with
  | .error msg => throw (IO.userError msg)
  | .ok _ => IO.println "Compiler: validation, policy order, landings, parallel writes and Booking passed"
