-- Resolve write authority independently of the operand used to compute a new value.
import Reprise.Compiler.Selectors

open Lean
namespace Reprise.Compiler
open Selector

/-- Mutation RHSs use the same reference, result-type and scope checks as
    path operands. Explicit literals, including structured data, are opaque. -/
private def mutationValue (s : Scopes) (credit : Nat) (f : Model.Field) (j : Json) (path : String) :
    Check (Json × Nat) := do
  if let some v := J.field? j "literal" then
    members (← record j path) path ["literal"]
    let normalized ← s.model.normalize f v (path ++ "/literal")
    return (Json.mkObj [("literal", normalized)], 0)
  operand s.model (source s) {} credit f j path

private structure Endpoint where
  address : WritePath
  target : Model.Field
  element : Model.Field
  cost : Nat

private def endpoint (s : Scopes) (credit : Nat) (op : String) (taking : Bool)
    (j : Json) (loc : String) : Check Endpoint := do
  let raw ← record j loc
  let root ← name (raw.getD "root" .null) (loc ++ "/root")
  let some decl := s.field? ("$context." ++ root) | invalid .reference (loc ++ "/root") "Unknown context field"
  let f ← s.model.resolve decl loc
  let plan ← compilePath s f (raw.getD "path" (.arr #[])) (loc ++ "/path") credit
  for parent in plan.fields.pop do
    unless parent.descend op do invalid .type loc "Ancestor forbids this write"
  let field := plan.target
  unless s.model.canMutate field op do invalid .type loc "Operation or subtree is protected"
  let addr : WritePath := ⟨root, plan.steps, none⟩
  let check := fun keys required => members raw loc ("root" :: "path" :: keys) ("root" :: required)
  if op == "set" then
    check [] []
    return ⟨addr, field, field, plan.cost⟩
  let some (t, limit) := field.kind.collection? | invalid .type loc "Expected a collection"
  let elem ← s.model.resolve (.str t) loc
  let cost := plan.cost + limit
  withinBudget cost credit loc
  let bare : Endpoint := ⟨addr, field, elem, cost⟩
  let slot := fun key arg => Json.mkObj [(key,arg)]
  let remaining := credit - (cost + 1)
  let (step, extra) ← match field.kind with
    | .map keys .. => do
      if op == "move" && !taking then
        check [] []
        return bare
      check ["key"] ["key"]
      let key ← s.model.resolve (.str keys) loc
      let (a,c) ← keyOperand s.model (source s) {} remaining key (raw.getD "key" .null) (loc ++ "/key")
      pure (Json.mkObj [("key", a), ("keyType", .str keys)], c)
    | .vector .. => do
      check ["index"] (if taking then ["index"] else [])
      let some idx := raw.get? "index" | return bare
      let (a,c) ← operand s.model (source s) {} remaining (← s.model.resolve (.str "integer")) idx (loc ++ "/index")
      pure (slot "index" a, c)
    | .set .. => do
      if !taking then
        check [] []
        return bare
      check ["member"] ["member"]
      let (a,c) ← mutationValue s remaining elem (raw.getD "member" .null) (loc ++ "/member")
      pure (slot "member" a, c)
    | _ => invalid .type loc "Expected a collection"
  withinBudget (cost + 1 + extra) credit loc
  return {bare with address := {addr with slot? := some step}, cost := cost + 1 + extra}

private def mutation (s : Scopes) (credit : Nat) (j : Json) (loc : String) : Check (Mutation × Nat) := do
  let raw ← record j loc
  let .str op := raw.getD "op" .null | invalid .shape (loc ++ "/op") "Expected an operation"
  let check := fun keys => members raw loc ("op" :: keys) keys
  let atKey := fun key => raw.getD key .null
  let remaining+1 := credit | invalid .shape loc "Mutation budget exceeded"
  if op == "move" then
    check ["from","to"]
    let src ← endpoint s remaining op true (atKey "from") (loc ++ "/from")
    let dst ← endpoint s (remaining - src.cost) op false (atKey "to") (loc ++ "/to")
    unless s.model.canTransfer src.target dst.target do
      invalid .type (loc ++ "/to") "Incompatible transfer types or permissions"
    return (⟨op, dst.address, some src.address, none⟩, 1 + src.cost + dst.cost)
  unless ["set","insert","remove"].contains op do invalid .unsupported (loc ++ "/op") "Unknown mutation"
  check (if op == "remove" then ["at"] else ["at","value"])
  let dst ← endpoint s remaining op (op == "remove") (atKey "at") (loc ++ "/at")
  if op == "remove" then return (⟨op, dst.address, none, none⟩, 1 + dst.cost)
  let value := atKey "value"
  let available := remaining - dst.cost
  let (v,c) ← if (J.field? value "cedar").isSome then do
      let p ← directPlan s available dst.element value (loc ++ "/value")
      pure (Json.mkObj [("plan", .arr p.stages)], p.cost)
    else mutationValue s available dst.element value (loc ++ "/value")
  return (⟨op, dst.address, none, some v⟩, 1 + dst.cost + c)

def mutations (j : Json) (path : String) (s : Scopes) : Check (Array Mutation) := do
  let xs ← list j path true
  if xs.size > vectorLimit then invalid .shape path "Too many mutations"
  let mut credit := Selectors.budget
  let mut result := #[]
  for x in xs, i in [:xs.size] do
    let loc := s!"{path}/{i}"
    let (op,c) ← mutation s credit x loc
    withinBudget c credit loc
    credit := credit - c
    result := result.push op
  return result

end Reprise.Compiler
