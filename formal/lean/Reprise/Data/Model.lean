import Reprise.Data.Schema

open Lean
namespace Reprise.Model
open Compiler

/-- A deterministic membership key for normalized values of one declared
    type. Use this for set operations, including sets of maps and sets. -/
def identity (j : Json) (path := "") : Check String :=
  (J.canonical j).mapError fun suffix => #[⟨.type, path ++ suffix, "Expected a safe integer"⟩]

def orderedSet (items : Array Json) (path := "") (rejectDuplicates := true) : Check (Array Json) := do
  let mut seen : Dict Json := {}
  for item in items, i in [:items.size] do
    let loc := s!"{path}/{i}"
    let key ← identity item loc
    if rejectDuplicates && seen.contains key then invalid .duplicate loc "Duplicate item"
    seen := seen.insert key item
  return ((seen.toList.mergeSort fun a b => J.utf16LE a.1 b.1).map Prod.snd).toArray

private def wireKey (value : Json) (path : String) : Check String := do
  let key ← match value with
    | .str key => pure key
    | .num _ => identity value path
    | _ => invalid .type path "Expected a string or integer key"
  if ["__proto__", "prototype", "constructor"].contains key then invalid .type path "Reserved key"
  return key

private def checkReference (m : Model) (ref : Option String) (v : Json) (path : String) :
    Check Unit := do
  if let some c := ref then
    let (_, entries) ← m.catalog c path
    unless (J.field? entries (← wireKey v path)).isSome do
      invalid .reference path s!"Unknown key in catalog {c}"

private def scalar (m : Model) (kind : Kind) (v : Json) (path : String) : Check Json := do
  match kind, v with
  | .boolean, .bool _ => return v
  | .integer lo hi ref, .num _ =>
    let .ok i := J.safeInt v | invalid .type path "Expected a safe integer"
    unless lo ≤ i && i ≤ hi do invalid .type path "Integer outside declared range"
    let n := toJson i
    checkReference m ref n path
    return n
  | .text id bytes ref, .str s =>
    if id && s.isEmpty then invalid .type path "Expected a nonempty id"
    if s.utf8ByteSize > bytes then invalid .type path "String exceeds byte limit"
    checkReference m ref v path
    return v
  | _, _ => invalid .type path "Wrong value type"

def encodeKey (m : Model) (key : Field) (v : Json) (path := "") : Check String := do
  unless key.keyType do invalid .type path "Invalid map key type"
  wireKey (← scalar m key.kind v path) path

def decodeKey (m : Model) (key : Field) (s : String) (path := "") : Check Json := do
  let mut v := Json.str s
  if key.kind matches .integer .. then
    unless s.utf8ByteSize ≤ 17 do invalid .type path "Oversized integer key"
    let some n := s.toInt? | invalid .type path "Expected an integer key"
    v := toJson n
  unless (← m.encodeKey key v path) == s do invalid .type path "Noncanonical map key"
  return v

/-- None means absent. Some Json.null means present. Errors never mean absent. -/
def lookup? (m : Model) (catalogName : String) (key : Json) (path := "") :
    Check (Option Json) := do
  let (f, entries) ← m.catalog catalogName path
  let .map keys .. := f.kind | invalid .type path "Expected a catalog map"
  let k ← m.resolve (.str keys) path
  return J.field? entries (← m.encodeKey k key path)

private def exact (v fields : Json) (path : String) : Check J.Pairs := do
  let input ← record v path .type
  let specs ← record fields path
  for (key, _) in J.sorted specs do
    unless input.contains key do invalid .type (J.pointer path key) "Missing required field"
  for (key, _) in J.sorted input do
    unless specs.contains key do invalid .type (J.pointer path key) "Undeclared field"
  return J.sorted specs

private def normalizeAt (m : Model) : Nat → Field → Json → String → Check Json
  | 0, _, _, path => invalid .type path "Value nesting limit exceeded"
  | n+1, f, value, path => do
    if value.isNull && f.nullable then return .null
    match f.kind with
    | .record fields =>
      let mut out := []
      for (key, decl) in ← exact value fields path do
        let loc := J.pointer path key
        let field ← m.resolve decl loc
        let some v := J.field? value key | invalid .type loc "Missing required field"
        out := (key, ← normalizeAt m n field v loc) :: out
      return Json.mkObj out
    | .map keys values limit =>
      let o ← record value path .type
      if o.size > limit then invalid .type path "Map exceeds maxItems"
      let key ← m.resolve (.str keys) path
      let element ← m.resolve (.str values) path
      let mut out := []
      for (k, v) in J.sorted o do
        let loc := J.pointer path k
        let _ ← m.decodeKey key k loc
        out := (k, ← normalizeAt m n element v loc) :: out
      return Json.mkObj out
    | .vector items limit _ | .set items limit =>
      let .arr xs := value | invalid .type path "Expected an array"
      if xs.size > limit then invalid .type path "Array exceeds maxItems"
      let element ← m.resolve (.str items) path
      let normalized ← xs.mapIdxM fun i v => normalizeAt m n element v s!"{path}/{i}"
      if f.kind matches .set .. then return .arr (← orderedSet normalized path)
      if f.kind matches .vector _ _ true then
        let _ ← orderedSet normalized path
      return .arr normalized
    | kind => scalar m kind value path

/-- Validate and normalize a new, bounded private value. This entry point
    applies the global size bound once, not once per child. -/
def normalize (m : Model) (f : Field) (value : Json) (path := "") : Check Json := do
  if let .error why := J.checkSize value then invalid .type path why
  normalizeAt m J.depthLimit f value path

/-- Preserve the unbounded string behavior of the shared scalar syntax. -/
def normalizeField (m : Model) (decl value : Json) (path := "") : Check Json := do
  let f ← m.resolve decl path
  if Field.rich decl then return ← m.normalize f value path
  if let .text id _ none := f.kind then
    if let .str s := value then
      if !id || !s.isEmpty then return value
  normalizeAt m J.depthLimit f value path

def build (schemas catalogs : Json) : Check Model := do
  let m ← declarations schemas catalogs
  let data ← readMap catalogs "/machine/catalogs" fun key raw loc => do
    let (f, v) ← m.catalog key loc
    return raw.setObjVal! "value" (← m.normalize f v (loc ++ "/value"))
  return { m with catalogs := Json.mkObj data }

/-- Use the same codec for authored and retained data. Schema validation is
    independent of the initial values, even for empty or nullable containers. -/
def context (m : Model) (schema value : Json) : Check Fields := do
  let specs ← record schema "/machine/contextSchema"
  let rich := !m.types.isEmpty || specs.toList.any fun p => Field.rich p.2
  if rich && specs.size > maxDeclarations then invalid .shape "/machine/contextSchema" "Too many fields"
  for (key, decl) in J.sorted specs do
    let loc := J.pointer "/machine/contextSchema" key
    let _ ← name (.str key) loc
    let _ ← m.resolve decl loc
  let mut result : Fields := {}
  for (key, decl) in ← exact value schema "/machine/context" do
    let path := J.pointer "/machine/context" key
    let some v := J.field? value key | invalid .type path "Missing required field"
    let normalized ← m.normalizeField decl v path
    let .ok item := J.readValue normalized | invalid .type path "Invalid private value"
    result := result.insert key item
  return result

def validContext (m : Model) (schema : Json) (ctx : Fields) : Bool :=
  match m.context schema (toJson ctx) with
  | .ok normalized => normalized == ctx
  | .error _ => false

end Reprise.Model
