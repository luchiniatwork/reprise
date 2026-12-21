import Reprise.Data

open Lean
namespace Reprise.Core

abbrev Scopes := Dict Fields

def actorScopes (actor : Actor) (extra : Scopes := {}) : Scopes :=
  (extra.insert "input" actor.input).insert "context" actor.context

def fits (value : Scalar) (schema : String) : Bool :=
  match value with
  | .null => ["id?", "string?", "integer?", "boolean?"].contains schema
  | .bool _ => schema == "boolean" || schema == "boolean?"
  | .int i => (schema == "integer" || schema == "integer?") && i.natAbs ≤ maxSafe
  | .str s => schema == "string" || schema == "string?" ||
      ((schema == "id" || schema == "id?") && !s.isEmpty)

/-- Read compiled syntax once. Neither referenced data nor escaped literals are expressions. -/
def readExpr (expression : Json) (scopes : Scopes) : Option Scalar := do
  if let .str s := expression then
    if s.startsWith "$$" then return .str (s.drop 1).toString
    if s.startsWith "$" then
      let [scope, key] := (s.drop 1).toString.splitOn "." | none
      return ← (← scopes.get? scope).get? key
  (fromJson? expression).toOption

/-- A compiled map may be a patch. Evaluate every RHS against the same scopes. -/
def evaluate (expressions schema : Json) (scopes : Scopes) : Except Failure Fields := do
  let .ok entries := J.obj expressions | throw .type
  let mut result : Fields := {}
  for (key, expr) in J.sorted entries do
    let some value := readExpr expr scopes | throw .type
    let some (.str spec) := J.field? schema key | throw .type
    unless fits value spec do throw .type
    result := result.insert key value
  return result

/-- Sequential patches can see earlier patches, but never their own writes. -/
def assign (maps : Array Json) (schema : Json) (scopes : Scopes) : Except Failure Fields := do
  let some context := scopes.get? "context" | throw .type
  maps.foldlM (init := context) fun current patch => do
    let updates ← evaluate patch schema (scopes.insert "context" current)
    return updates.foldl (fun acc key value => acc.insert key value) current

private def compareOperands (op : String) (args : Array Json) (scopes : Scopes) : Bool := Id.run do
  let [a, b] := args.toList | return false
  let some left := readExpr a scopes | return false
  let some right := readExpr b scopes | return false
  if op == "eq" then return left == right
  let .int x := left | return false
  let .int y := right | return false
  return op == "gte" && x >= y

-- A compiled operator has exactly one key. Match the entry directly so Lean sees
-- structural descent through Json; carry polarity through chains of negations.
private def checkGuard (scopes : Scopes) (paths : Array String) (neg : Bool) : Json → Bool
  | .bool value => value != neg
  | .obj ⟨⟨.inner _ key arg .leaf .leaf⟩⟩ =>
    match key, arg with
    | "not", term => checkGuard scopes paths (!neg) term
    | "and", .arr terms => terms.all (checkGuard scopes paths false) != neg
    | "or", .arr terms => terms.any (checkGuard scopes paths false) != neg
    | "stateIn", .str path => paths.contains path != neg
    | op, .arr args => compareOperands op args scopes != neg
    | _, _ => false
  | _ => false

def passes (guard : Json) (scopes : Scopes) (paths : Array String) : Bool :=
  checkGuard scopes paths false guard

end Reprise.Core
