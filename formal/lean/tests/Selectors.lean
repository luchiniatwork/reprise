import Reprise.Compiler.Selectors
import Reprise.Selectors.Run

open Lean Reprise Reprise.Selectors
namespace SelectorTest
open Reprise.Compiler.Selector

private def test : Except String Unit := do
  let schemas := json% {
    "Cell":{"type":"record","fields":{"xs":{"type":"integers","mutations":["move"]}}},
    "Grid":{"type":"map","keys":"integer","values":"@Cell","maxItems":8}}
  let .ok m := Model.build schemas (json% {}) | throw "invalid grid"
  let root := json% {"type":"@Grid","mutations":[]}
  let .ok grid := m.resolve root | throw "no grid type"
  let schema := json% {"grid":$root,"xs":"integers"}
  let .ok ctx := m.context schema (json% {"grid":{"10":{"xs":[3,4]}},"xs":[1,2]})
    | throw "invalid context"
  let stages := json% {
    "key":{"op":"value","body":{"Value":10}},
    "index":{"op":"value","body":{"Value":1}},
    "double":{"op":"value","bind":{"x":"$local.item"},
      "body":{"*":{"left":{".":{"left":{"Var":"context"},"attr":"x"}},"right":{"Value":2}}}},
    "nested":{"op":"map","from":"$context.xs","maxItems":2,"each":{"n":"$selectors.double"},
      "body":{".":{"left":{"Var":"context"},"attr":"n"}}}}
  let scopes := Compiler.Scopes.ofList [("selectors",stages),("context",schema)] m
  let env : Env := ⟨Std.TreeMap.ofList [("context",ctx)],m,{}⟩
  let path := json% [{"key":"$selectors.key"},{"field":"xs"},{"index":"$selectors.index"}]
  let .ok p := compilePath scopes grid path "/path" | throw "path rejected"
  unless p.target.type == "integer" && p.fields.map (·.type) == #["@Grid","@Cell","integers","integer"] &&
      p.fields[0]?.any (·.mutations.isEmpty) && p.fields[2]?.any (·.mutations == ["move"]) do
    throw "lost enclosing field policy"
  unless (pathOperands p.steps).flatMap operandNames == ["key","index"] do throw "lost endpoint selectors"
  let addresses := p.steps.mapM (position (evaluate maxStages) env)
  let some (positions, 0) := addresses p.cost | throw "bad path charge"
  unless positions == #[.field "10", .field "xs", .index 1] do throw "wrong typed address"
  if (addresses (p.cost - 1)).isSome then throw "undercharged path"
  let .ok q := Compiler.Selector.source scopes {} budget "$selectors.nested" "/" | throw "bad nested plan"
  let code := Json.arr q.stages
  let some (some v, 0) := evaluate maxStages env code q.cost | throw "bad nested cost"
  unless v == (json% [2,4]) do throw "wrong nested result"
  let .error := outcome code env.scopes m (q.cost - 1) | throw "nested credit reset"
  let .error _ := Compiler.Selector.source scopes {} (q.cost - 1) "$selectors.nested" "/"
    | throw "compiler ignored nested budget"
  -- The anonymous call and its captured selector must spend one shared balance.
  let direct := json% {"cedar":"context.n + 1", "parser":"@cedar-policy/cedar-wasm@4.16.0",
    "bind":{"n":"$selectors.index"},
    "est":{"+":{"left":{".":{"left":{"Var":"context"},"attr":"n"}},"right":{"Value":1}}}}
  let .ok d := directPlan scopes budget p.target direct "/value" | throw "bad direct plan"
  let arg := json% {"plan":$(Json.arr d.stages)}
  unless operandNames arg == ["index"] do throw "lost anonymous capture"
  let run := argument (evaluate maxStages) env arg
  let some (answer, 0) := run d.cost | throw "bad direct charge"
  unless answer == toJson 2 do throw "wrong direct result"
  if (run (d.cost - 1)).isSome then throw "undercharged direct call"
  if (directPlan scopes (d.cost - 1) p.target direct "/value").isOk then
    throw "compiler ignored direct budget"
  let miss := json% [{"op":"read","from":"$context.xs","path":[{"index":{"literal":2}}]}]
  let .missing := outcome miss env.scopes m | throw "out-of-range index is not Missing"
  let .error := outcome miss env.scopes m 1 | throw "underfunded path is not Error"

end SelectorTest

def main : IO Unit := do
  IO.ofExcept SelectorTest.test
  IO.println "Selectors: typed addresses, policy chain, nested credit and failures passed"
