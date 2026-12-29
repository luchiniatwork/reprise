import Reprise.Core.Evaluate
import Reprise.Core.Transfer

open Lean (Json toJson)
namespace Reprise.Core.Mutations
open Selectors

private structure Address where
  root : String
  path : List Position
  field : Model.Field
  current : Json
  slot : Transfer.Slot

private def checkedArg (env : Env) (field : Model.Field) (arg : Json) : Eval Json := do
  let v ← argument (Selectors.evaluate maxStages) env arg
  requireSome (env.model.normalize field v).toOption

private def slot (env : Env) (field : Model.Field) (j : Json) : Eval Transfer.Slot := do
  if let some arg := J.field? j "member" then
    pay 1
    let .set t .. := field.kind | failure
    let item ← requireSome (env.model.resolve (.str t)).toOption
    return .member (← checkedArg env item arg)
  match ← position (Selectors.evaluate maxStages) env j with
  | .field k => return .key k
  | .index i =>
    guard (i ≥ 0)
    return .index i.toNat

/-- Resolve both schema and address under the actor's own model. Keep
    concrete positions: no expression runs again while rebuilding a root. -/
private def resolve (env : Env) (schema : Json) (op : String) (a : WritePath) : Eval Address := do
  let m := env.model
  let decl ← requireSome (J.field? schema a.root)
  let mut field ← requireSome (m.resolve decl).toOption
  let ctx ← requireSome (env.scopes.get? "context")
  let mut v := toJson (← requireSome (ctx.get? a.root))
  let mut path := #[]
  guard (a.path.size ≤ J.depthLimit)
  for step in a.path do
    guard (field.descend op)
    let p ← position (Selectors.evaluate maxStages) env step
    let child ← match field.kind, p with
      | .record fs, .field k => requireSome (J.field? fs k)
      | .map k t _, .field _ => do
        guard (J.field? step "keyType" == some (.str k))
        pure (.str t)
      | .vector t .., .index _ => pure (.str t)
      | _, _ => failure
    field ← requireSome (m.resolve child).toOption
    v ← requireSome (← p.lookup v)
    path := path.push p
  guard (m.canMutate field op)
  if op != "set" then pay (← cardinality v)
  let arg ← match a.slot? with
    | none => pure Transfer.Slot.omitted
    | some j => slot env field j
  return ⟨a.root, path.toList, field, v, arg⟩

private def replace (v : Json) : List Position → Json → Option Json
  | [], _ => some v
  | .field k :: ps, .obj o => do
    let item ← o.get? k
    return .obj (o.insert k (← replace v ps item))
  | .index i :: ps, .arr xs => do
    guard (i ≥ 0)
    if h : i.toNat < xs.size then return .arr (xs.set i.toNat (← replace v ps xs[i.toNat]))
    none
  | _, _ => none

private def store (m : Model) (schema : Json) (ctx : Fields) (root : String) (v : Json) : Eval Fields := do
  let decl ← requireSome (J.field? schema root)
  let normalized ← requireSome (m.normalizeField decl v).toOption
  let value ← requireSome (J.readValue normalized).toOption
  return ctx.insert root value

/-- Join disjoint sibling edits before inspecting any enclosing uniqueness
    constraint. In particular, never overwrite one with the other's old root. -/
private def commit (m : Model) (schema : Json) (ctx : Fields) (a : Address) (v : Json)
    (other : Option (Address × Json) := none) : Eval Fields := do
  let parent := toJson (← requireSome (ctx.get? a.root))
  let first ← requireSome (replace v a.path parent)
  let some (b,w) := other | return ← store m schema ctx a.root first
  if a.root == b.root then
    return ← store m schema ctx a.root (← requireSome (replace w b.path first))
  let next ← store m schema ctx a.root first
  let second := toJson (← requireSome (ctx.get? b.root))
  store m schema next b.root (← requireSome (replace w b.path second))

private def transfer (m : Model) (schema : Json) (ctx : Fields) (a b : Address) : Eval Fields := do
  guard (m.canTransfer a.field b.field)
  let same := a.root == b.root && a.path == b.path
  if !same && a.root == b.root then
    guard (!a.path.isPrefixOf b.path && !b.path.isPrefixOf a.path)
  let xs ← requireSome (Transfer.items a.current)
  let ys ← if same then pure none else some <$> requireSome (Transfer.items b.current)
  let (left, right) ← requireSome (Transfer.move a.field.kind b.field.kind a.slot b.slot xs ys)
  let v ← requireSome (Transfer.pack a.field.kind left)
  if same then return ← commit m schema ctx a v
  let w ← requireSome (Transfer.pack b.field.kind right)
  commit m schema ctx a v (some (b,w))

private def applyOne (env : Env) (schema : Json) (ctx : Fields) (op : Mutation) : Eval Fields := do
  pay 1
  let m := env.model
  let env := {env with scopes := env.scopes.insert "context" ctx}
  if op.op == "move" then
    let src ← resolve env schema op.op (← requireSome op.source?)
    let dst ← resolve env schema op.op op.target
    return ← transfer m schema ctx src dst
  let dst ← resolve env schema op.op op.target
  if op.op == "set" then
    let v ← checkedArg env dst.field (← requireSome op.value?)
    return ← commit m schema ctx dst v
  let kind := dst.field.kind
  let xs ← requireSome (Transfer.items dst.current)
  let ys ← match op.op with
    | "insert" => do
      let (t,_) ← requireSome kind.collection?
      let f ← requireSome (m.resolve (.str t)).toOption
      let v ← checkedArg env f (← requireSome op.value?)
      requireSome (Transfer.insert kind dst.slot v xs)
    | "remove" => do
      let i ← requireSome (Transfer.locate kind dst.slot xs)
      pure (← requireSome (Transfer.extract xs i)).2
    | _ => failure
  commit m schema ctx dst (← requireSome (Transfer.pack kind ys))

/-- One allowance for the entire ordered list, including nested plans. -/
def run (ops : Array Mutation) (schema : Json) (env : Env) (ctx : Fields) : Eval Fields := do
  guard (!ops.isEmpty && ops.size ≤ vectorLimit)
  ops.foldlM (applyOne env schema) ctx

end Reprise.Core.Mutations

namespace Reprise.Core

def writeActions (a : Actions) (d : Definition) (scopes : Scopes) : Except Failure Fields :=
  match a.mutate? with
  | none => assign a.assign d.contextSchema scopes d.model
  | some ops => do
    let ctx ← assign a.assign d.contextSchema scopes d.model
    let env : Selectors.Env := {scopes, model := d.model}
    let some (out,_) := Mutations.run ops d.contextSchema env ctx Selectors.budget | throw .type
    return out

end Reprise.Core
