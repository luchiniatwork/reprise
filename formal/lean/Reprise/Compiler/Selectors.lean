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
open Cedar.Validation Reprise.Selectors

private def initialType (j : Json) (path : String) : Check String := do
  match j with
  | .num _ => return "integer"
  | .bool _ => return "boolean"
  | .str s =>
    if s.utf8ByteSize > stringLimit then invalid .type path "Accumulator string too large"
    return "string"
  | _ => invalid .type path "Expected a scalar initial accumulator"

private def captures (j : Json) (path : String) (scopes : Scopes) : Check (List (String × QualifiedType)) := do
  let raw ← record j path
  if raw.size > 16 then invalid .shape path "Too many Cedar captures"
  readMap j path fun key value loc => do
    let _ ← name (.str key) loc
    if ["item", "index", "acc"].contains key then invalid .shape loc "Reserved iteration binding"
    if let .obj obj := value then
      members obj loc ["asSet"] ["asSet"]
      let .str ref := obj.getD "asSet" .null | invalid .reference loc "Expected a vector reference"
      unless (← reference ref (loc ++ "/asSet") scopes) == "integers" do
        invalid .type loc "asSet requires a vector"
      return .required (.set .int)
    let .str ref := value | invalid .reference loc "Expected a field reference"
    let t ← reference ref loc scopes
    let some ty := scalarType (t.replace "?" "") | invalid .type loc "Capture must be scalar"
    return if t.endsWith "?" then .optional ty else .required ty

structure Plan where
  stages : Array Json
  result : String
  cost : Nat

/-- A pipeline has one source. Expand only that dependency chain, checking the
    actual use-site scopes, not a union of unrelated event and worker fields. -/
private def resolve (scopes : Scopes) (seen : List String) : Nat → String → String → Check Plan
  | 0, _, loc => invalid .shape loc "Selector pipeline too deep"
  | fuel+1, key, loc => do
    if seen.contains key then invalid .cycle loc "Recursive selector"
    let some stage := (scopes.records.get? "selectors").bind (J.field? · key)
      | invalid .reference loc "Unknown selector"
    let path := J.pointer "/machine/selectors" key
    let raw ← record stage path
    let .str op := raw.getD "op" .null | invalid .shape (path ++ "/op") "Missing selector operation"
    let syntaxTree := raw.getD "body" .null
    let bodyPath := path ++ "/body"
    let .ok e := body syntaxTree | invalid .shape bodyPath "Invalid or oversized Cedar EST"
    let bind := raw.getD "bind" emptyObject
    let bindings ← captures bind (path ++ "/bind") scopes
    let obj ← record bind (path ++ "/bind")
    let setup := setupCost obj
    let charge := callCost (bodySize syntaxTree) obj
    if op == "value" then
      members raw path ["op", "body", "bind"] ["op", "body"]
      let .ok t := resultType e bindings | invalid .type bodyPath "Cedar type check failed"
      return ⟨#[stage.setObjVal! "name" (.str key)], t, setup + charge⟩
    unless ["map", "filter", "reduce", "any", "all"].contains op do
      invalid .unsupported (path ++ "/op") "Unknown selector operation"
    let required := ["from", "op", "body", "maxItems"] ++ (if op == "reduce" then ["initial"] else [])
    members raw path ("bind" :: required) required
    let atFrom := path ++ "/from"
    let .str src := raw.getD "from" .null | invalid .reference atFrom "Expected a vector source"
    let prior ← if src.startsWith "$selectors." then
        resolve scopes (key :: seen) fuel (src.drop 11).toString atFrom
      else do pure (Plan.mk #[] (← reference src atFrom scopes) 0)
    unless prior.result == "integers" do invalid .type atFrom "Expected a vector source"
    let .ok limit := J.serial stage "maxItems" | invalid .shape (path ++ "/maxItems") "Expected a positive size"
    if limit > vectorLimit then invalid .shape (path ++ "/maxItems") "Vector limit exceeded"
    let mut attrs := [("item", Qualified.required CedarType.int), ("index", .required .int)] ++ bindings
    let mut expected := if op == "map" then "integer" else "boolean"
    if op == "reduce" then
      expected ← initialType (raw.getD "initial" .null) (path ++ "/initial")
      let some ty := scalarType expected | invalid .type path "Unsupported accumulator"
      attrs := ("acc", .required ty) :: attrs
    let cost := prior.cost + setup + limit * charge
    if cost > budget then invalid .shape path "Selector worst-case budget exceeded"
    let .ok t := resultType e attrs | invalid .type bodyPath "Cedar type check failed"
    unless t == expected do invalid .type bodyPath s!"Expected a Cedar {expected} result"
    let result := if op == "map" || op == "filter" then "integers" else t
    return ⟨prior.stages.push (stage.setObjVal! "name" (.str key)), result, cost⟩

def compile (j : Json) (path : String) (scopes : Scopes) (dest : String) : Check Json := do
  members (← record j path) path ["selector"] ["selector"]
  let loc := path ++ "/selector"
  let key ← name (j.getObjValD "selector") loc
  let plan ← resolve scopes [] maxStages key loc
  unless dest.replace "?" "" == plan.result do invalid .type loc "Selector result type mismatch"
  return Json.mkObj [("selector", .arr plan.stages)]

/-- Reject unused declarations rather than allowing dead, untyped bodies. -/
def checkUses (selectors : Json) (graph : Graph) : Check Unit := do
  let declared ← record selectors "/machine/selectors"
  if declared.isEmpty then return
  let mut used : Dict Unit := {}
  let actions := graph.nodes.flatMap fun n => #[n.entry?, n.exit?].filterMap id
  let patches := (actions ++ graph.transitions.map (·.toActions)).flatMap (·.assign)
  let rhs := patches.flatMap fun patch => ((J.obj patch).toOption.map (·.toList.toArray.map Prod.snd)).getD #[]
  for j in rhs ++ graph.transitions.filterMap (·.guard) do
    if let some (.arr stages) := J.field? j "selector" then
      for stage in stages do
        if let some (.str key) := J.field? stage "name" then used := used.insert key ()
  for (key, _) in J.sorted declared do
    let path := J.pointer "/machine/selectors" key
    let _ ← name (.str key) path
    unless used.contains key do invalid .reference path "Unused selector"

end Selector
end Reprise.Compiler
