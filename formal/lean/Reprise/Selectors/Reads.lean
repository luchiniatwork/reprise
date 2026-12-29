import Reprise.Data.Model
import Reprise.Selectors.Cedar

open Lean
namespace Reprise.Selectors

/-- Outer Option failure is Error. A successful `none` is Missing; a
    successful `some .null` is a present value. -/
abbrev Eval := StateT Nat Option
abbrev Read := Eval (Option Json)

structure Env where
  scopes : Dict Fields
  model : Model
  locals : Dict Json := {}

abbrev Nested := Env → Json → Read

def requireSome (x : Option α) : Eval α := fun credit => x.map (·, credit)

def pay (units : Nat) : Eval Unit := fun credit =>
  if units ≤ credit then some ((), credit - units) else none

def source (env : Env) (ref : String) : Eval Json := do
  let [scope,key] := (ref.drop 1).toString.splitOn "." | failure
  if scope == "catalog" then return (← requireSome (env.model.catalog key).toOption).2
  if scope == "local" then return ← requireSome (env.locals.get? key)
  let fields ← requireSome (env.scopes.get? scope)
  let value ← requireSome (fields.get? key)
  if let .str s := value then guard (s.utf8ByteSize ≤ stringLimit)
  return toJson value

/-- Compiled scalar arguments and captures require a present result. -/
def argument (nested : Nested) (env : Env) (arg : Json) : Eval Json := do
  if let .str ref := arg then return ← source env ref
  if let some plan := J.field? arg "plan" then return ← requireSome (← nested env plan)
  requireSome (J.field? arg "literal")

inductive Position where
  | field (wire : String)
  | index (index : Int)
  deriving BEq, Repr

private def keyType (m : Model) (j : Json) : Eval Model.Field := do
  let t ← requireSome (J.field? j "keyType")
  requireSome (m.resolve t).toOption

/-- Resolve an address, not its contents. Insertion can target an absent
    position. Mutation callers must still enforce bounds and permissions. -/
def position (nested : Nested) (env : Env) (step : Json) : Eval Position := do
  pay 1
  if let some (.str key) := J.field? step "field" then return .field key
  if let some arg := J.field? step "index" then
    return .index (← requireSome (J.safeInt (← argument nested env arg)).toOption)
  let key ← argument nested env (← requireSome (J.field? step "key"))
  let typ ← keyType env.model step
  return .field (← requireSome (env.model.encodeKey typ key).toOption)

def Position.lookup (pos : Position) (value : Json) : Read := do
  match pos, value with
  | .field k, .obj o => return o.get? k
  | .index i, .arr xs => return if i < 0 then none else xs[i.toNat]?
  | _, _ => failure

/-- Incremental output limits. Check each proposed member before retaining
    it, including duplicates that might later disappear in a set. -/
structure Space where
  nodes : Nat := 1
  bytes : Nat := 2
  count : Nat := 0

private def nodeCount : Json → Nat := J.fold (fun _ => 1)
  (fun xs => xs.foldl (· + ·) 1) (fun xs => xs.foldl (fun a p => a + p.2) 1)

def Space.add (s : Space) (v : Json) (wire : Option String := none) : Eval Space := do
  let count := s.count + 1
  let nn := s.nodes + nodeCount v
  guard (count ≤ vectorLimit && nn ≤ J.nodeLimit && J.depth v < J.depthLimit)
  let encoded ← requireSome (J.canonical v).toOption
  let key := wire.map (fun k => (J.quote k).utf8ByteSize + 1) |>.getD 0
  let bytes := s.bytes + encoded.utf8ByteSize + key + (if s.count == 0 then 0 else 1)
  guard (bytes ≤ J.byteLimit)
  return ⟨nn, bytes, count⟩

def cardinality : Json → Eval Nat
  | .arr xs => pure xs.size
  | .obj o => pure o.size
  | _ => failure

private def enumerate (m : Model) (op : String) (stage v : Json) : Eval Json := do
  let o ← requireSome (J.obj v).toOption
  pay o.size
  let typ ← keyType m stage
  let mut space : Space := {}
  let mut out := #[]
  for (wire,value) in J.sorted o do
    let k ← requireSome (m.decodeKey typ wire).toOption
    let member := match op with
      | "keys" => k
      | "values" => value
      | _ => Json.mkObj [("key", k), ("value", value)]
    space ← space.add member
    out := out.push member
  return .arr out

def structural (nested : Nested) (env : Env) (op : String) (j v : Json) : Read := do
  let m := env.model
  let arg := fun key => do argument nested env (← requireSome (J.field? j key))
  match op with
  | "read" =>
    let some (.arr steps) := J.field? j "path" | failure
    guard (steps.size ≤ J.depthLimit)
    let mut current := v
    for step in steps do
      let some x ← (← position nested env step).lookup current | return none
      current := x
    return some current
  | "deref" =>
    let some (.str catalog) := J.field? j "catalog" | failure
    requireSome (m.lookup? catalog v).toOption
  | "size" => return some (toJson (← cardinality v))
  | "keys" | "values" | "entries" => return some (← enumerate m op j v)
  | "hasKey" =>
    let o ← requireSome (J.obj v).toOption
    let k ← arg "key"
    let key ← keyType m j
    let wire ← requireSome (m.encodeKey key k).toOption
    return some (.bool (o.contains wire))
  | _ =>
    let .arr xs := v | failure
    if op == "first" then return xs[0]?
    if op == "last" then return xs.back?
    pay xs.size
    match op with
    | "asSet" => return some (.arr (← requireSome (Model.orderedSet xs "" false).toOption))
    | "slice" =>
      let i ← requireSome (J.safeNat (← arg "start")).toOption
      let k ← requireSome (J.safeNat (← arg "end")).toOption
      guard (i ≤ k && k ≤ xs.size)
      return some (.arr (xs.extract i k))
    | "indexOf" =>
      let item ← arg "value"
      return some (toJson (((xs.idxOf? item).map Int.ofNat).getD (-1)))
    | _ => failure

end Reprise.Selectors
