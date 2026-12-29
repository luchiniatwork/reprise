-- Compile legacy syntax unchanged. Cedar is explicit and only allowed at whole expression sites.
import Reprise.Compiler.Selectors
import Reprise.Data.Model

open Lean
namespace Reprise.Compiler

def fits (v : Json) (fieldType : String) : Bool :=
  match v with
  | .obj _ => false
  | .arr xs => fieldType == "integers" && xs.size ≤ vectorLimit && xs.all (J.safeInt · |>.isOk)
  | .null => fieldType.endsWith "?"
  | .num _ => (fieldType == "integer" || fieldType == "integer?") && (J.safeInt v).isOk
  | .bool _ => fieldType == "boolean" || fieldType == "boolean?"
  | .str s => fieldType == "string" || fieldType == "string?" ||
      ((fieldType == "id" || fieldType == "id?") && !s.isEmpty)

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

private def privateAssignment (scopes : Scopes) (decl item : Json) (loc : String) : Check Json := do
  let f ← scopes.model.resolve decl loc
  unless scopes.model.canReplace f do invalid .type loc "Whole-field replacement is forbidden"
  if let some v := J.field? item "literal" then
    members (← record item loc) loc ["literal"]
    let normalized ← scopes.model.normalize f v (loc ++ "/literal")
    return Json.mkObj [("literal", normalized)]
  if let .str s := item then
    if s.startsWith "$" && !s.startsWith "$$" then
      let some src := scopes.field? s | invalid .reference loc s!"Unknown field reference {s}"
      if f.sameType (← scopes.model.resolve src loc) then return item
      if Model.Field.rich src then invalid .type loc "Incompatible private types"
  if Selector.isSelection item then return ← Selector.compile item loc scopes f.type
  let some base := f.kind.base? | invalid .type loc "Expected a typed reference or literal"
  let target := if f.nullable then base ++ "?" else base
  let _ ← expression item loc scopes (some target)
  -- Scalar literals, including $$ escapes, must satisfy refinements now.
  if let .str s := item then
    if s.startsWith "$" && !s.startsWith "$$" then return item
    let _ ← scopes.model.normalize f (.str (if s.startsWith "$$" then (s.drop 1).toString else s)) loc
  else if !(item matches .obj _) then
    let _ ← scopes.model.normalize f item loc
  return item

inductive FieldMode where
  | request | assign
  deriving BEq

/-- Requests are exact; assignments are nonempty patches. Context is validated as data by Model. -/
def fields (value : Json) (path : String) (dest : Json) (mode : FieldMode)
    (scopes : Scopes) : Check Json := do
  let patch := mode == .assign
  let raw ← record value path (if patch then .shape else .type)
  let types ← record dest path .type
  if patch && raw.isEmpty then invalid .shape path "Empty assignment"
  unless patch do
    let _ ← checked (J.sorted types).toArray fun (key, _) _ => do
      unless raw.contains key do invalid .type (J.pointer path key) s!"Missing field {key}"
  let entries ← checked (J.sorted raw).toArray fun (key, item) _ => do
    let loc := J.pointer path key
    let some decl := types.get? key
      | invalid (if patch then .reference else .type) loc s!"Unknown field {key}"
    if patch && Model.Field.rich decl then
      return (key, ← privateAssignment scopes decl item loc)
    let .str t := decl | invalid .type loc "Expected a scalar type"
    if patch && Selector.isSelection item then
      return (key, ← Selector.compile item loc scopes t)
    else
      if mode == .request && (item matches .obj _) then invalid .type loc "Expected a scalar request expression"
      let _ ← expression item loc scopes (some t)
    return (key, item)
  return Json.mkObj entries.toList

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
      if op == "eq" then
        let [a, b] := xs.toList | invalid .shape loc "Expected two operands"
        match scopes.privateRef? a, scopes.privateRef? b with
        | some l, some r =>
          unless (← scopes.model.resolve l loc).sameType (← scopes.model.resolve r loc) do
            invalid .type loc "Cannot compare different private types"
          return
        | some _, none => if b.isNull then return
        | none, some _ => if a.isNull then return
        | _, _ => pure ()
      let _ ← checked xs fun x i =>
        expression x s!"{loc}/{i}" scopes (if op == "gte" then some "integer" else none)

/-- Only whole guards may use Cedar: a selector error must reach GuardLog,
    not be converted into a false operand by the legacy Boolean evaluator. -/
def checkGuard (value : Json) (path : String) (scopes : Scopes)
    (hasNode : String → Bool) : Check Json := do
  if Selector.isSelection value then return ← Selector.compile value path scopes "boolean"
  guardAt scopes hasNode (J.depth value) value path
  return value

end Reprise.Compiler
