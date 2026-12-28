import Reprise.Data

open Lean
namespace Reprise.Compiler

abbrev Check := Except (Array Diagnostic)

def invalid (code : Code) (path message : String) : Check α :=
  throw #[⟨code, path, message⟩]

def sortDiagnostics (ds : Array Diagnostic) : Array Diagnostic :=
  ds.qsort fun a b => match J.utf16Compare a.path b.path with
    | .lt => true
    | .gt => false
    | .eq => (toJson a.code).compress < (toJson b.code).compress

/-- Accumulate independent sibling errors, without returning any partial values. -/
def checked (xs : Array α) (read : α → Nat → Check β) : Check (Array β) := do
  let mut values := #[]
  let mut errors := #[]
  for x in xs, i in [:xs.size] do
    match read x i with
    | .ok v => values := values.push v
    | .error ds => errors := errors ++ ds
  unless errors.isEmpty do throw errors
  return values

def record (value : Json) (path : String) (code : Code := .shape) : Check J.Object :=
  match value with
  | .obj o => .ok o
  | _ => invalid code path "Expected an object"

def members (o : J.Object) (path : String) (allowed : List String)
    (required : List String := []) (code : Code := .shape) : Check Unit := do
  let _ ← checked (J.sorted o).toArray fun (k, _) _ => do
    unless allowed.contains k do
      invalid .unsupported (J.pointer path k) s!"Unsupported member {k}"
  let _ ← checked required.toArray fun k _ => do
    unless o.contains k do invalid code (J.pointer path k) s!"Missing {k}"

def readMap (value : Json) (path : String) (read : String → Json → String → Check α) :
    Check (List (String × α)) := do
  let o ← record value path
  let pairs ← checked (J.sorted o).toArray fun (k, v) _ => do
    return (k, ← read k v (J.pointer path k))
  return pairs.toList

def list (value : Json) (path : String) (nonempty := false) : Check (Array Json) := do
  let .arr xs := value | invalid .shape path "Expected a list"
  if nonempty && xs.isEmpty then invalid .shape path "Expected a nonempty list"
  return xs

def distinct (value : Json) (path : String) (nonempty := false) : Check (Array String) := do
  let xs ← list value path nonempty
  let mut seen : Dict Unit := {}
  let mut values := #[]
  let mut errors := #[]
  for x in xs, i in [:xs.size] do
    if let .str s := x then
      unless seen.contains s do
        values := values.push s
        seen := seen.insert s ()
        continue
    errors := errors.push ⟨.shape, s!"{path}/{i}", "Expected a distinct string"⟩
  unless errors.isEmpty do throw errors
  return values

def isName (s : String) : Bool :=
  !["__proto__", "constructor", "prototype"].contains s &&
  match s.toList with
  | [] => false
  | c :: cs => (c.isAlpha || c == '_') && cs.all fun x => x.isAlphanum || x == '_' || x == '-'

def name (value : Json) (path : String) : Check String := do
  if let .str s := value then
    if isName s then return s
  invalid .shape path "Expected a name"

def version (value : Json) (path : String) : Check String := do
  if let .str s := value then
    if !s.isEmpty && !s.startsWith "0" && s.toList.all Char.isDigit then return s
  invalid .shape path "Expected a version string"

def workerKey (value : Json) (path : String) : Check String := do
  let .str s := value | invalid .shape path "Expected a versioned worker key"
  let [key, v] := s.splitOn "@" | invalid .shape path "Invalid worker key"
  unless (key.splitOn ".").all isName do invalid .shape path "Invalid worker key"
  let _ ← version (.str v) path
  return s

def worker (bindings : Json) (key path : String) : Check Json := do
  let some w := (J.field? bindings "workers").bind (J.field? · key)
    | invalid .binding path s!"Unknown worker {key}"
  return w

def schema (value : Json) (path : String) (privateContext := false) : Check Json := do
  let _ ← readMap value path fun k v loc => do
    let _ ← name (.str k) loc
    if privateContext && v == .str "integers" then return
    unless ["id", "string", "integer", "boolean"].any (fun t =>
        v == .str t || v == .str (t ++ "?")) do
      invalid .unsupported loc "Unsupported schema type"
  return value

def emptyObject := Json.mkObj []

def emptyBindings := Json.mkObj [("format", .str "bindings/1"), ("workers", emptyObject)]

/-- Validate even unused worker schemas. Call after the whole-tree data-domain check. -/
def manifest (value : Json) : Check Json := do
  let raw ← record value "/bindings"
  unless raw.get? "format" == some (.str "bindings/1") do
    invalid (if raw.contains "format" then .unsupported else .shape)
      "/bindings/format" "Expected bindings/1"
  members raw "/bindings" ["format", "workers"] ["workers"]
  let _ ← readMap (raw.getD "workers" .null) "/bindings/workers" fun k v path => do
    let _ ← workerKey (.str k) path
    let entry ← record v path
    let keys := ["request", "result", "error", "receipt"]
    members entry path keys keys
    for key in keys do
      let _ ← schema (entry.getD key .null) (J.pointer path key)
  return value

end Reprise.Compiler
