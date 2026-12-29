import Reprise.Selectors.Reads

open Lean
namespace Reprise.Selectors

private abbrev Attrs := List (String × Cedar.Spec.Value)

private def scalar (j : Json) : Eval Cedar.Spec.Value := do
  let v ← requireSome (fromJson? (α := Scalar) j).toOption
  requireSome (scalarValue v)

private def expose (attrs : Attrs) (name : String) (value : Json) (desc : Option Json) : Eval Attrs := do
  if value.isNull then return attrs
  let v ← match desc with
    | some .null => return attrs
    | some (.arr fields) => do
      let mut members := []
      for k in fields do
        let .str key := k | failure
        let x ← requireSome (J.field? value key)
        unless x.isNull do members := (key, ← scalar x) :: members
      pure (Cedar.Spec.Value.record (.make members))
    | some (.num _) => do
      let .arr xs := value | failure
      guard (xs.size ≤ vectorLimit)
      pure (Cedar.Spec.Value.set (.make (← xs.toList.mapM scalar)))
    | none => scalar value
    | _ => failure
  return (name, v) :: attrs

private def captures (nested : Nested) (env : Env) (bindings project : J.Object) (base : Attrs) : Eval Attrs := do
  let mut attrs := base
  for (key,ref) in J.sorted bindings do
    if let some arg := J.field? ref "asSet" then
      pay vectorLimit
      let v ← argument nested env arg
      guard (!v.isNull)
      attrs ← expose attrs key v (some (toJson vectorLimit))
    else
      attrs ← expose attrs key (← argument nested env ref) (project.get? key)
  return attrs

structure Row where
  wire : Option String
  item : Json

/-- Apply a predicate mask to complete rows. In particular a filter never
    zips surviving values with unrelated keys or collapses equal values. -/
def retained : List Row → List Bool → List Row
  | x :: xs, b :: bs => if b then x :: retained xs bs else retained xs bs
  | _, _ => []

private def rows (value : Json) : Eval (List Row) := do
  match value with
  | .obj o => return (J.sorted o).map fun (k,v) => ⟨some k,v⟩
  | .arr xs => return xs.toList.map fun v => ⟨none,v⟩
  | _ => failure

private def collect (stage : Json) (result : List Row) : Eval Json := do
  if (J.field? stage "keyType").isSome then
    return Json.mkObj (← result.mapM fun r => do return (← requireSome r.wire, r.item))
  let xs := (result.map Row.item).toArray
  if J.field? stage "setSource" == some (.bool true) then
    return .arr (← requireSome (Model.orderedSet xs "" false).toOption)
  return .arr xs

private def object (j : Json) (k : String) : Eval J.Object :=
  requireSome (J.obj ((J.field? j k).getD (Json.mkObj []))).toOption

private def cedarStage (nested : Nested) (env : Env) (op : String) (j input : Json) : Eval Json := do
  let tree ← requireSome (J.field? j "body")
  let expression ← requireSome (body tree).toOption
  let fixed ← object j "bind"
  let each ← object j "each"
  let project ← object j "project"
  let count := fixed.size + each.size
  guard (count ≤ 16)
  let charge := callCost (bodySize tree) count project
  let n ← if op == "value" then pure 1 else cardinality input
  if op != "value" then
    let limit ← requireSome (J.serial j "maxItems").toOption
    guard (limit ≤ vectorLimit && n ≤ limit)
  -- Pay the traversal unit for every row before sorting or allocating.
  -- Reserve fixed projection work even for an empty input.
  let setup := fixed.toList.foldl (fun a p => a + ((project.get? p.1).map projectionCost).getD 0) 0
  pay (n + setup)
  let base ← captures nested env fixed project []
  if op == "value" then
    pay (charge - 1 - setup)
    return toJson (← requireSome (runBody expression base))
  let keyType ← (J.field? j "keyType").mapM fun k => requireSome (env.model.resolve k).toOption
  let mut acc := (J.field? j "initial").getD .null
  if op == "reduce" then
    let _ ← scalar acc
  let inputRows ← rows input
  let mut mask := #[]
  let mut output := #[]
  let mut space : Space := {}
  for row in inputRows, index in [:n] do
    pay (charge - 1 - setup)
    let mut locals : Dict Json := Std.TreeMap.ofList [("item", row.item), ("index", toJson index)]
    let mut attrs ← expose base "item" row.item (project.get? "item")
    attrs ← expose attrs "index" (toJson index) none
    if let some typ := keyType then
      let wire ← requireSome row.wire
      let k ← requireSome (env.model.decodeKey typ wire).toOption
      locals := locals.insert "key" k
      attrs ← expose attrs "key" k none
    if op == "reduce" then
      locals := locals.insert "acc" acc
      attrs ← expose attrs "acc" acc none
    attrs ← captures nested { env with locals } each project attrs
    let value ← requireSome (runBody expression attrs)
    match op, value with
    | "map", v =>
      let member := toJson v
      space ← space.add member row.wire
      output := output.push {row with item := member}
    | "filter", .bool keep => mask := mask.push keep
    | "any", .bool found => if found then return .bool true
    | "all", .bool ok => if !ok then return .bool false
    | "reduce", v => acc := toJson v
    | _, _ => failure
  match op with
  | "map" => collect j output.toList
  | "filter" => collect j (retained inputRows mask.toList)
  | "any" | "all" => return .bool (op == "all")
  | "reduce" => return acc
  | _ => failure

/-- All nested uses share the same decreasing credit. A missing source
    propagates without forcing arguments. Only exists consumes Missing. -/
def evaluate : Nat → Nested
  | 0, _, _ => failure
  | fuel+1, env, plan => do
    let .arr stages := plan | failure
    guard (stages.size ≤ fuel + 1)
    let first ← requireSome stages[0]?
    let mut current := some Json.null
    if J.field? first "op" != some (.str "value") then
      let some (.str src) := J.field? first "from" | failure
      current := some (← source env src)
    for j in stages do
      pay 1
      let some (.str op) := J.field? j "op" | failure
      if op == "exists" then
        current := some (.bool current.isSome)
      else if let some v := current then
        if (J.field? j "body").isSome then
          current := some (← cedarStage (evaluate fuel) env op j v)
        else current ← structural (evaluate fuel) env op j v
    return current

inductive Outcome where
  | value (v : Json)
  | missing
  | error

def outcome (plan : Json) (scopes : Dict Fields) (model : Model) (credit := budget) : Outcome :=
  match evaluate maxStages ⟨scopes, model, {}⟩ plan (min credit budget) with
  | some (some v, _) => .value v
  | some (none, _) => .missing
  | none => .error

/-- Assignment and guard sites both fail closed on Missing or Error. -/
def run (plan : Json) (scopes : Dict Fields) (model : Model := {}) : Option Scalar := do
  let .value value := outcome plan scopes model | none
  (J.readValue value).toOption

end Reprise.Selectors
