import Reprise.Selectors.Cedar

open Lean
namespace Reprise.Selectors

private def readField (scopes : Dict Fields) (src : String) : Option Scalar := do
  let [scope, key] := (src.drop 1).toString.splitOn "." | none
  (← scopes.get? scope).get? key

private def captures (scopes : Dict Fields) (bindings : J.Object) : Option (List (String × Cedar.Spec.Value)) := do
  let mut attrs := []
  for (key, ref) in bindings do
    if let some (.str src) := J.field? ref "asSet" then
      let .ints xs ← readField scopes src | none
      guard (xs.size ≤ vectorLimit)
      let items ← xs.toList.mapM fun x => scalarValue (.int x)
      attrs := (key, .set (.make items)) :: attrs
      continue
    let .str src := ref | none
    let value ← readField scopes src
    if value == .null then continue
    attrs := (key, ← scalarValue value) :: attrs
  return attrs

/-- The bound is on calls times the full body charge, not on the number
    of elements that pass a filter. No application code runs in this loop. -/
private def stage (scopes : Dict Fields) (j : Json) (xs : Array Int) (credit : Nat) :
    Option (Scalar × Nat) := do
  let op : String ← (J.field j "op").toOption
  let code ← J.field? j "body"
  let expression ← (body code).toOption
  let bindings ← (J.obj ((J.field? j "bind").getD (Json.mkObj []))).toOption
  let setup := setupCost bindings
  guard (bindings.size ≤ 16 && credit ≥ setup)
  let env ← captures scopes bindings
  let charge := callCost (bodySize code) bindings
  let mut remaining := credit - setup
  if op == "value" then
    guard (remaining ≥ charge)
    return (← runBody expression env, remaining - charge)
  let limit ← (J.serial j "maxItems").toOption
  guard (limit ≤ vectorLimit && xs.size ≤ limit)
  let mut acc : Scalar := .null
  if op == "reduce" then
    acc ← (J.field j "initial").toOption
    let _ ← scalarValue acc
  let mut output := #[]
  for item in xs, index in [:xs.size] do
    guard (remaining ≥ charge)
    remaining := remaining - charge
    let mut attrs := ("item", ← scalarValue (.int item)) :: ("index", ← scalarValue (.int index)) :: env
    if op == "reduce" then attrs := ("acc", ← scalarValue acc) :: attrs
    let value ← runBody expression attrs
    match op, value with
    | "map", .int n => output := output.push n
    | "filter", .bool keep => if keep then output := output.push item
    | "any", .bool found => if found then return (.bool true, remaining)
    | "all", .bool ok => if !ok then return (.bool false, remaining)
    | "reduce", v => acc := v
    | _, _ => none
  match op with
  | "map" | "filter" => return (.ints output, remaining)
  | "any" | "all" => return (.bool (op == "all"), remaining)
  | "reduce" => return (acc, remaining)
  | _ => none

def run (plan : Json) (scopes : Dict Fields) : Option Scalar := do
  let .arr stages := plan | none
  guard (stages.size ≤ maxStages)
  let first ← stages[0]?
  if J.field? first "op" == some (.str "value") then
    guard (stages.size == 1)
    return (← stage scopes first #[] budget).1
  let src ← (J.field first "from").toOption
  let mut value ← readField scopes src
  let mut remaining := budget
  for spec in stages do
    let .ints xs := value | none
    let (next, credit) ← stage scopes spec xs remaining
    value := next
    remaining := credit
  return value

end Reprise.Selectors
