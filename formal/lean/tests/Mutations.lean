import Reprise.Compiler.Mutations
import Reprise.Proofs.Verification.Invariants.Check

open Lean Reprise

private def test : Except String Unit := do
  let schema := json% {"a":"integers","b":"integers","i":"integer"}
  let m : Model := {}
  let .ok ctx := m.context schema (json% {"a":[1,2],"b":[3],"i":0}) | throw "invalid context"
  let selectors := json% {"i":{"op":"read","from":"$context.i","path":[]}}
  let scopes := Compiler.Scopes.ofList [("context",schema),("selectors",selectors)]
  let ops := json% [
    {"op":"move","from":{"root":"a","index":"$selectors.i"},"to":{"root":"b","index":"$selectors.i"}},
    {"op":"set","at":{"root":"i"},"value":"$selectors.i"}]
  let .ok code := Compiler.mutations ops "/mutate" scopes | throw "mutation rejected"
  let env : Selectors.Env := ⟨Std.TreeMap.ofList [("context",ctx)],m,{}⟩
  -- Two operations, two slots, three visited rows and three selector calls.
  let run := Core.Mutations.run code schema env ctx
  let some (out, 0) := run 10 | throw "incorrect mutation charge"
  if (run 9).isSome then throw "credit reset between operands or mutations"
  unless toJson out == (json% {"a":[2],"b":[1,3],"i":0}) do throw "wrong inventory"
  let e : Edge := { id := "test", source := "s", trigger := .on, target := some "t" }
  let changed := {e with mutate? := some code}
  for edge in [e, changed], permitted in [true, false] do
    unless Verification.Static.plain edge == permitted && Verification.Invariants.basic edge == permitted do
      throw "legacy proof fragment accepted a mutation or rejected a plain transition"
  let again : Edge ← fromJson? (toJson changed)
  unless again == changed && (J.field? (toJson e) "mutate").isNone do throw "action codec mismatch"
  for bad in [json% [], json% [{"op":"move","target":{"root":"a","path":[]}}],
      json% [{"op":"other","target":{"root":"a","path":[]}}]] do
    if (fromJson? (α := Edge) ((toJson e).setObjVal! "mutate" bad)).isOk then throw "invalid mutation decoded"

def main : IO Unit := do
  IO.ofExcept test
  IO.println "Mutations: shared credit, codec and proof boundaries passed"
