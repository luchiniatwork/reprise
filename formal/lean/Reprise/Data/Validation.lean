import Reprise.Data.Json

open Lean
namespace Reprise
open J

inductive Code where
  | unsupported | shape | duplicate | reference | type | binding | policy | dependency | landing | cycle
  deriving Inhabited, BEq, Repr, ToJson

instance : FromJson Code := ⟨enumValue [.unsupported, .shape, .duplicate, .reference, .type,
  .binding, .policy, .dependency, .landing, .cycle]⟩

structure Diagnostic where
  code : Code
  path : String
  message : String
  deriving Inhabited, BEq, Repr, ToJson

instance : FromJson Diagnostic where
  fromJson? j := do
    members j ["code", "path", "message"]
    return ⟨← field j "code", ← field j "path", ← field j "message"⟩

namespace Compiler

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

end Compiler
end Reprise
