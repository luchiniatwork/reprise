import Reprise.Compiler.Paths

open Lean
namespace Reprise.Compiler.Selector

private def scalar (m : Model) (t : String) : Check Result := do
  return ⟨← m.resolve (.str t), none⟩

/-- Return the closed operation, its result type, and additional cost
    beyond the source and one stage setup unit. -/
def structural (m : Model) (resolve : Resolve) (locals : Locals) (credit : Nat)
    (input : Result) (stage : Json) (op path : String) : Check (Json × Result × Nat) := do
  let raw ← record stage path
  let check := fun extra => members raw path ("op" :: "from" :: extra) ("op" :: "from" :: extra)
  let wrong := fun {α : Type} (msg : String) => invalid (α := α) .type (path ++ "/from") msg
  let arg := fun key expected left => operand m resolve locals left expected (raw.getD key .null) (J.pointer path key)
  let kind := input.field.kind
  match op with
  | "read" =>
    check ["path"]
    let p ← pathPlan m resolve locals credit input (raw.getD "path" .null) (path ++ "/path")
    return (stage.setObjVal! "path" (.arr p.steps), if p.steps.isEmpty then input else ⟨p.target, none⟩, p.cost)
  | "deref" =>
    check []
    let catalog ← match kind with
      | .text _ _ (some c) | .integer _ _ (some c) => pure c
      | _ => wrong "Expected a catalog reference"
    let (f, _) ← m.catalog catalog path
    let .map _ t _ := f.kind | wrong "Expected a catalog map"
    return (stage.setObjVal! "catalog" (.str catalog), ← scalar m t, 0)
  | "exists" => check []; return (stage, ← scalar m "boolean", 0)
  | "size" =>
    check []
    unless kind matches .map .. | .vector .. | .set .. do wrong "Expected a collection"
    return (stage, ← scalar m "integer", 0)
  | "first" | "last" | "slice" | "indexOf" | "asSet" =>
    let .vector t limit _ := kind | wrong "Expected a vector"
    let item ← input.element m t path
    if op == "first" || op == "last" then
      check []
      return (stage, ⟨item, none⟩, 0)
    withinBudget limit credit path
    if op == "indexOf" then
      check ["value"]
      let (v,c) ← arg "value" item (credit - limit)
      return (stage.setObjVal! "value" v, ← scalar m "integer", limit + c)
    if op == "asSet" then
      check []
      return (stage, {computed (.set t limit) with entry? := input.entry?}, limit)
    check ["start", "end"]
    let typ ← m.resolve (.str "integer")
    let (a,u) ← arg "start" typ (credit - limit)
    let (b,v) ← arg "end" typ (credit - limit - u)
    return ((stage.setObjVal! "start" a).setObjVal! "end" b, input, limit + u + v)
  | "keys" | "values" | "entries" | "hasKey" =>
    let .map k v limit := kind | wrong "Expected a map"
    let code := stage.setObjVal! "keyType" (.str k)
    if op == "hasKey" then
      check ["key"]
      let (a,c) ← keyOperand m resolve locals credit (← m.resolve (.str k))
        (raw.getD "key" .null) (path ++ "/key")
      return (code.setObjVal! "key" a, ← scalar m "boolean", c)
    check []
    if op == "entries" then
      let fs := Json.mkObj [("key", .str k), ("value", .str v)]
      let entry := (computed (.record fs)).field
      let out := computed (.vector "#entry" limit false)
      return (code, {out with entry? := some entry}, limit)
    let t := if op == "keys" then k else v
    return (code, computed (.vector t limit false), limit)
  | _ => invalid .unsupported (path ++ "/op") "Unknown selector operation"

end Reprise.Compiler.Selector
