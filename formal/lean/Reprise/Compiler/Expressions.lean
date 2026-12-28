import Reprise.Compiler.Validation

open Lean
namespace Reprise.Compiler

/-- Scope names map to validated flat schemas. -/
abbrev Scopes := Dict Json

def fits (v : Json) (fieldType : String) : Bool :=
  match v with
  | .obj _ => false
  | .arr xs => fieldType == "integers" && xs.size ≤ vectorLimit && xs.all (J.safeInt · |>.isOk)
  | .null => fieldType.endsWith "?"
  | .num _ => (fieldType == "integer" || fieldType == "integer?") && (J.safeInt v).isOk
  | .bool _ => fieldType == "boolean" || fieldType == "boolean?"
  | .str s => fieldType == "string" || fieldType == "string?" ||
      ((fieldType == "id" || fieldType == "id?") && !s.isEmpty)

def reference (value path : String) (scopes : Scopes) : Check String := do
  unless value.startsWith "$" do invalid .reference path "Expected a field reference"
  if let [scope, field] := (value.drop 1).toString.splitOn "." then
    if let some (.str t) := (scopes.get? scope).bind (J.field? · field) then return t
  invalid .reference path s!"Unknown field reference {value}"

private def signature (op loc : String) (arity : Nat) : Check (List String × String) := do
  let i := "integer"
  let v := "integers"
  match op with
  | "pack" =>
    if arity > vectorLimit then invalid .shape loc "Oversized pack"
    return (List.replicate arity i, v)
  | "add" | "div" | "mod" => return ([i,i], i)
  | "length" | "max" => return ([v], i)
  | "at" | "indexOf" => return ([v,i], i)
  | "put" | "slice" | "indices" => return ([v,i,i], v)
  | "removeAt" | "append" => return ([v,i], v)
  | "unique" => return ([v], v)
  | "intersect" | "except" | "neighbors" => return ([v,v], v)
  | _ => invalid .unsupported loc "Unknown value operation"

private def checkExpr (scopes : Scopes) : Nat → Json → String → Option String → Check Json
  | fuel, value, path, destination => do
  if let .obj raw := value then
    let n + 1 := fuel | invalid .shape path "Expression nesting limit"
    let [(op, args)] := raw.toList | invalid .shape path "Expected a single value operation"
    let loc := J.pointer path op
    let xs ← list args loc
    let (types, result) ← signature op loc xs.size
    unless types.length == xs.size do invalid .shape loc "Wrong operand count"
    if let some t := destination then
      unless t.replace "?" "" == result do invalid .type path "Wrong result type"
    for x in xs, t in types, i in [:xs.size] do
      let _ ← checkExpr scopes n x s!"{loc}/{i}" (some t)
    return value
  if value matches .arr _ then invalid .type path "Expected an expression"
  if let .str s := value then
    if s.startsWith "$" && !s.startsWith "$$" then
      let source := (← reference s path scopes).replace "?" ""
      if let some t := destination then
        let target := t.replace "?" ""
        unless target == source || (source == "id" && target == "string") do
          invalid .type path s!"Cannot use {source} as {target}"
      return value
  unless (fromJson? (α := Scalar) value).isOk do
    invalid .type path "Expected a scalar expression"
  if let some t := destination then
    unless fits value t do invalid .type path s!"Expected {t}"
  -- Retain $$ for the interpreter. An escaped literal is always nonempty.
  return value

def expression (value : Json) (path : String) (scopes : Scopes)
    (destination : Option String := none) : Check Json :=
  checkExpr scopes expressionLimit value path destination

inductive FieldMode where
  | context | request | assign
  deriving BEq

/-- Initial context is data, requests are exact, assignments are nonempty patches. -/
def fields (value : Json) (path : String) (dest : Json) (mode : FieldMode)
    (scopes : Scopes) : Check Json := do
  let patch := mode == .assign
  let raw ← record value path (if patch then .shape else .type)
  let types ← record dest path .type
  if patch && raw.isEmpty then invalid .shape path "Empty assignment"
  unless patch do
    let _ ← checked (J.sorted types).toArray fun (key, _) _ => do
      unless raw.contains key do invalid .type (J.pointer path key) s!"Missing field {key}"
  let _ ← checked (J.sorted raw).toArray fun (key, item) _ => do
    let loc := J.pointer path key
    let some (.str t) := types.get? key
      | invalid (if patch then .reference else .type) loc s!"Unknown field {key}"
    if mode == .context then
      unless fits item t do invalid .type loc s!"Expected {t}"
    else
      if mode == .request && (item matches .obj _) then invalid .type loc "Expected a scalar request expression"
      let _ ← expression item loc scopes (some t)
  return value

def matchesEvent (descriptor event : String) : Bool :=
  descriptor == event || descriptor == "*" ||
    (descriptor.endsWith ".*" && event.startsWith (descriptor.dropEnd 1).toString)

def eventScope (events : Json) (descriptor path : String) : Check Json := do
  let declared ← record events path
  let matched := declared.toList.filter fun (event, _) => matchesEvent descriptor event
  let (_, first) :: rest := matched
    | invalid .reference path "Descriptor matches no declared event"
  let common := (← record first path).toList.filter fun (key, t) =>
    rest.all fun (_, other) => J.field? other key == some t
  return Json.mkObj (("type", .str "id") :: common)

/-- Every recursive descent passes through an operator object; the input depth
    bounds the path, without a fixed compiler nesting limit. -/
private def guardAt (scopes : Scopes) (hasNode : String → Bool) : Nat → Json → String → Check Unit
  | 0, _, path => invalid .shape path "Expected a guard"
  | _ + 1, .bool _, _ => pure ()
  | n + 1, value, path => do
    let raw ← record value path .type
    members raw path ["and", "or", "not", "stateIn", "eq", "gte"]
    let [(op, arg)] := raw.toList
      | invalid .shape path "Expected exactly one guard operator"
    let loc := J.pointer path op
    if op == "and" || op == "or" then
      let terms ← list arg loc true
      for term in terms, i in [:terms.size] do
        guardAt scopes hasNode n term s!"{loc}/{i}"
    else if op == "not" then
      guardAt scopes hasNode n arg loc
    else if op == "stateIn" then
      if let .str id := arg then
        if hasNode id then return
      invalid .reference loc "Expected an absolute state path"
    else
      let xs ← list arg loc
      unless xs.size == 2 do invalid .shape loc "Expected two operands"
      let _ ← checked xs fun x i =>
        expression x s!"{loc}/{i}" scopes (if op == "gte" then some "integer" else none)

def checkGuard (value : Json) (path : String) (scopes : Scopes)
    (hasNode : String → Bool) : Check Json := do
  guardAt scopes hasNode (J.depth value) value path
  return value

end Reprise.Compiler
