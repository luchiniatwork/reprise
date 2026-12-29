import Reprise.Data.Model
import Reprise.Compiler.Validation
import Reprise.Selectors.Cedar

open Lean
namespace Reprise.Compiler

/-- Keep model metadata separate from term scopes. No path string can
    accidentally read a catalog or schema as a legacy scalar. -/
structure Scopes where
  records : Dict Json := {}
  model : Model := {}

def Scopes.ofList (pairs : List (String × Json)) (model : Model := {}) : Scopes :=
  ⟨Std.TreeMap.ofList pairs, model⟩

def Scopes.insert (s : Scopes) (key : String) (schema : Json) : Scopes :=
  { s with records := s.records.insert key schema }

def Scopes.field? (s : Scopes) (ref : String) : Option Json := do
  guard (ref.startsWith "$")
  let [scope, field] := (ref.drop 1).toString.splitOn "." | none
  guard (scope != "selectors")
  J.field? (← s.records.get? scope) field

def Scopes.privateRef? (s : Scopes) (expr : Json) : Option Json := do
  let .str ref := expr | none
  let decl ← s.field? ref
  guard (Model.Field.rich decl)
  return decl

def reference (value path : String) (scopes : Scopes) : Check String := do
  unless value.startsWith "$" do invalid .reference path "Expected a field reference"
  if let some decl := scopes.field? value then
    if Model.Field.rich decl then invalid .type path "Private type requires a typed use"
    if let .str t := decl then return t
  invalid .reference path s!"Unknown field reference {value}"

namespace Selector
open Reprise.Selectors

/-- An anonymous collection can carry the synthetic {key,value} record
    produced by entries. All other child types are ordinary model uses. -/
structure Result where
  field : Model.Field
  entry? : Option Model.Field := none

def computed (kind : Model.Kind) : Result := ⟨⟨"", kind, false, []⟩, none⟩

def Result.element (r : Result) (m : Model) (t : String) (path : String) : Check Model.Field := do
  if let some entry := r.entry? then return entry
  m.resolve (.str t) path

private def compatibleField (a b : Model.Field) : Bool :=
  (!a.type.isEmpty && a.sameType b) ||
    match a.kind.base?, b.kind.base? with
    | some x, some y => x == y || (x == "id" && y == "string")
    | _, _ => false

private def compatibleEntry (m : Model) (a b : Model.Field) : Check Bool := do
  let .record xs := a.kind | return false
  let .record ys := b.kind | return false
  let x ← record xs ""
  let y ← record ys ""
  if x.size != y.size then return false
  for (k,t) in x do
    let some u := y.get? k | return false
    unless compatibleField (← m.resolve t) (← m.resolve u) do return false
  return true

/-- Preserve nominal container types on reads. Derived collections are
    checked by kind and children; the write boundary checks refinements. -/
def compatible (m : Model) (src : Result) (dst : Model.Field) : Check Bool := do
  if compatibleField src.field dst then return true
  unless src.field.type.isEmpty do return false
  let child := fun a b => do
    let target ← m.resolve (.str b)
    if let some e := src.entry? then compatibleEntry m e target
    else return compatibleField (← m.resolve (.str a)) target
  match src.field.kind, dst.kind with
  | .vector a .., .vector b .. | .set a .., .set b .. => child a b
  | .map k a _, .map l b _ => if k == l then child a b else return false
  | .record .., .record .. => compatibleEntry m src.field dst
  | _, _ => return false

structure Plan where
  stages : Array Json
  result : Result
  cost : Nat

abbrev Locals := Dict Model.Field
abbrev Resolve := Locals → Nat → String → String → Check Plan

def withinBudget (cost credit : Nat) (path : String) : Check Unit := do
  if cost > credit then invalid .shape path "Selector worst-case budget exceeded"

/-- Literals are wrapped in compiled operands; never parse data as code. -/
def operand (m : Model) (resolve : Resolve) (locals : Locals) (credit : Nat)
    (expected : Model.Field) (j : Json) (path : String) : Check (Json × Nat) := do
  if let .str s := j then
    if s.startsWith "$" && !s.startsWith "$$" then
      let p ← resolve locals credit s path
      unless ← compatible m p.result expected do invalid .type path "Incompatible operand"
      return (if p.stages.isEmpty then j else Json.mkObj [("plan", .arr p.stages)], p.cost)
  if j matches .obj _ | .arr _ then invalid .type path "Expected a scalar literal or reference"
  let v := match j with
    | .str s => if s.startsWith "$$" then Json.str (s.drop 1).toString else j
    | _ => j
  let v ← m.normalize expected v path
  return (Json.mkObj [("literal", v)], 0)

def keyOperand (m : Model) (resolve : Resolve) (locals : Locals) (credit : Nat)
    (key : Model.Field) (j : Json) (path : String) : Check (Json × Nat) := do
  let (a,c) ← operand m resolve locals credit key j path
  if let some v := J.field? a "literal" then
    let _ ← m.encodeKey key v path
  return (a,c)

structure PathPlan where
  steps : Array Json
  /-- Root followed by every selected field, with mutation metadata intact. -/
  fields : Array Model.Field
  target : Model.Field
  cost : Nat

/-- Shared by selectors and write targets. A typed path never implies
    write authority. Its caller must check all enclosing policies. -/
def pathPlan (m : Model) (resolve : Resolve) (locals : Locals) (credit : Nat)
    (root : Result) (segments : Json) (path : String) : Check PathPlan := do
  let xs ← list segments path
  if xs.size > J.depthLimit then invalid .shape path "Path depth limit exceeded"
  let mut steps := #[]
  let mut fields := #[root.field]
  let mut current := root.field
  let mut cost := xs.size
  withinBudget cost credit path
  for j in xs, i in [:xs.size] do
    let loc := s!"{path}/{i}"
    let [(op, arg)] := (← record j loc).toList | invalid .shape loc "Expected one path segment"
    let atArg := J.pointer loc op
    match op, current.kind with
    | "field", .record fs =>
      let k ← name arg atArg
      let some decl := J.field? fs k | invalid .reference atArg "Unknown record field"
      current ← m.resolve decl atArg
      steps := steps.push j
    | "key", .map keys values _ =>
      let key ← m.resolve (.str keys) atArg
      let (a,c) ← keyOperand m resolve locals (credit - cost) key arg atArg
      steps := steps.push (Json.mkObj [("key", a), ("keyType", .str keys)])
      cost := cost + c
      current ← m.resolve (.str values) atArg
    | "index", .vector t .. =>
      let (a,c) ← operand m resolve locals (credit - cost) (← m.resolve (.str "integer")) arg atArg
      steps := steps.push (Json.mkObj [("index", a)])
      cost := cost + c
      current ← if i == 0 then root.element m t atArg else m.resolve (.str t) atArg
    | _, _ =>
      unless ["field","index","key"].contains op do invalid .unsupported atArg "Unknown path operation"
      invalid .type atArg "Path operation does not apply to this type"
    fields := fields.push current
  return ⟨steps, fields, current, cost⟩

end Selector
end Reprise.Compiler
