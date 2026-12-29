import Reprise.Data.Validation

open Lean
namespace Reprise
open Compiler

namespace Model

/-- Children are type uses, not recursively expanded copies of a named DAG. -/
inductive Kind where
  | boolean
  | integer (min max : Int) (catalog : Option String := none)
  | text (id : Bool) (maxBytes : Nat) (catalog : Option String := none)
  | record (fields : Json)
  | map (keys values : String) (maxItems : Nat)
  | vector (items : String) (maxItems : Nat) (unique : Bool)
  | set (items : String) (maxItems : Nat)
  deriving Inhabited

def Kind.base? : Kind → Option String
  | .boolean => some "boolean"
  | .integer .. => some "integer"
  | .text id .. => some (if id then "id" else "string")
  | _ => none

def Kind.operations : Kind → List String
  | .vector .. | .set .. | .map .. => ["set", "insert", "remove", "move"]
  | _ => ["set"]

structure Field where
  type : String
  kind : Kind
  nullable : Bool
  mutations : List String
  deriving Inhabited

def Field.sameType (a b : Field) : Bool := a.type == b.type

def Field.keyType (f : Field) : Bool :=
  !f.nullable && (f.kind.base?).any (["id","integer","string"].contains ·)

def Field.rich (j : Json) : Bool :=
  match j with
  | .str t => t.startsWith "@"
  | _ => true

def maxDeclarations := 64

private def bound (o : J.Object) (key path : String) (limit : Nat) : Check Nat := do
  let .ok n := J.positive (o.getD key .null)
    | invalid .shape (path ++ "/" ++ key) "Expected a positive integer"
  if n > limit then invalid .shape (path ++ "/" ++ key) s!"Maximum is {limit}"
  return n

private def parseKind (value : Json) (path : String) : Check Kind := do
  let o ← record value path
  let .str ty := o.getD "type" .null | invalid .shape (path ++ "/type") "Expected a schema kind"
  let check := fun req opt => members o path ("type" :: req ++ opt) req
  let text := fun k => do
    let .str t := o.getD k .null | invalid .shape (path ++ "/" ++ k) "Expected a type use"
    return t
  let catalog := (o.get? "catalog").mapM (name · (path ++ "/catalog"))
  match ty with
  | "record" =>
    check ["fields"] []
    let j := o.getD "fields" .null
    let fields ← record j (path ++ "/fields")
    if fields.size > vectorLimit then invalid .shape (path ++ "/fields") "Too many fields"
    for (key, _) in fields do
      let _ ← name (.str key) (J.pointer (path ++ "/fields") key)
    return .record j
  | "map" =>
    check ["keys", "values", "maxItems"] []
    return .map (← text "keys") (← text "values") (← bound o "maxItems" path vectorLimit)
  | "vector" | "set" =>
    check ["items", "maxItems"] (if ty == "vector" then ["unique"] else [])
    let limit ← bound o "maxItems" path vectorLimit
    if ty == "set" then return .set (← text "items") limit
    let .bool unique := o.getD "unique" (.bool false)
      | invalid .shape (path ++ "/unique") "Expected a boolean"
    return .vector (← text "items") limit unique
  | "integer" =>
    check [] ["min", "max", "catalog"]
    let number := fun k (fallback : Int) =>
      (J.safeInt (o.getD k (toJson fallback))).mapError fun _ =>
        #[Diagnostic.mk .type (path ++ "/" ++ k) "Expected a safe integer"]
    let lo ← number "min" (-(maxSafe : Int))
    let hi ← number "max" maxSafe
    if lo > hi then invalid .shape (path ++ "/max") "Maximum below minimum"
    return .integer lo hi (← catalog)
  | "string" | "id" =>
    check [] ["maxBytes", "catalog"]
    let n ← if o.contains "maxBytes" then bound o "maxBytes" path J.textLimit else pure J.textLimit
    return .text (ty == "id") n (← catalog)
  | "boolean" => check [] []; return .boolean
  | _ => invalid .unsupported (path ++ "/type") "Unknown schema kind"

end Model

/-- Derived indexes are rebuilt, never serialized into a checkpoint or artifact. -/
structure Model where
  schemas : Json := Json.mkObj []
  catalogs : Json := Json.mkObj []
  types : List (String × Model.Kind) := []
  locked : List String := []
  deriving Inhabited

namespace Model

def resolve (m : Model) (decl : Json) (path := "") : Check Field := do
  let (use, override?, loc) ← match decl with
    | .obj o => do
      members o path ["type", "mutations"] ["type", "mutations"]
      let ops ← distinct (o.getD "mutations" .null) (path ++ "/mutations")
      pure (o.getD "type" .null, some ops.toList, path ++ "/type")
    | _ => pure (decl, none, path)
  let .str t := use | invalid .unsupported loc "Expected a type use"
  let nullable := t.endsWith "?"
  let base := if nullable then (t.dropEnd 1).toString else t
  let kind ← match base with
    | "integer" => pure (Kind.integer (-(maxSafe : Int)) maxSafe none)
    | "string" | "id" => pure (Kind.text (base == "id") J.textLimit none)
    | "boolean" => pure Kind.boolean
    | "integers" =>
      if nullable then invalid .unsupported loc "integers is required"
      else pure (Kind.vector "integer" vectorLimit false)
    | _ => do
      unless base.startsWith "@" do invalid .unsupported loc "Unknown type"
      let some kind := m.types.lookup base | invalid .reference loc s!"Unknown schema {base}"
      pure kind
  let ops := override?.getD kind.operations
  for op in ops, i in [:ops.length] do
    unless kind.operations.contains op do
      invalid .shape s!"{path}/mutations/{i}" s!"Invalid mutation {op} for {base}"
  return ⟨base, kind, nullable, ops⟩

def canReplace (m : Model) (f : Field) : Bool :=
  f.mutations.contains "set" && !m.locked.contains f.type

def Kind.collection? : Kind → Option (String × Nat)
  | .vector t n _ | .map _ t n | .set t n => some (t,n)
  | _ => none

/-- A collection's permission to move whole items is not permission
    to edit their contents. Records can grant descent only via set. -/
def Field.descend (f : Field) (op : String) : Bool :=
  f.mutations.contains "set" && (f.kind.collection?.isNone || f.mutations.contains op)

/-- Creating, discarding or moving an item also affects every protected
    field inside it. Check declarations even if a container is empty. -/
def canMutate (m : Model) (f : Field) (op : String) : Bool :=
  f.mutations.contains op && !m.locked.contains f.type

def canTransfer (m : Model) (src dst : Field) : Bool := Id.run do
  unless m.canMutate src "move" && m.canMutate dst "move" do return false
  if (src.mutations == ["move"]) != (dst.mutations == ["move"]) then return false
  let some (a,_) := src.kind.collection? | return false
  let some (b,_) := dst.kind.collection? | return false
  let .ok x := m.resolve (.str a) | return false
  let .ok y := m.resolve (.str b) | return false
  unless x.sameType y do return false
  match src.kind, dst.kind with
  | .map k .., .map l .. => return k == l
  | .map .., _ | _, .map .. => return false
  | _, _ => return true

def catalog (m : Model) (key : String) (path := "") : Check (Field × Json) := do
  let some raw := J.field? m.catalogs key | invalid .reference path s!"Unknown catalog {key}"
  let loc := J.pointer "/machine/catalogs" key
  let o ← record raw loc
  members o loc ["schema", "value"] ["schema", "value"]
  let some (.str s) := o.get? "schema" | invalid .shape (loc ++ "/schema") "Expected a map type"
  let f ← m.resolve (.str s) (loc ++ "/schema")
  unless !f.nullable && (f.kind matches .map ..) do
    invalid .type (loc ++ "/schema") "Catalogs require a non-nullable map"
  return (f, o.getD "value" .null)

private structure Link where
  target : String
  path : String
  locked : Bool := false
  data : Bool := true

private def links (m : Model) (kind : Kind) (path : String) : Check (List Link) := do
  let child := fun decl loc => do
    let f ← m.resolve decl loc
    return (⟨f.type, loc, !f.mutations.contains "set", true⟩ : Link)
  match kind with
  | .record fields =>
    let pairs ← readMap fields (path ++ "/fields") fun _ j loc => child j loc
    return pairs.map Prod.snd
  | .vector t .. | .set t .. => return [← child (.str t) (path ++ "/items")]
  | .map k v _ =>
    let loc := path ++ "/keys"
    unless (← m.resolve (.str k) loc).keyType do invalid .type loc "Invalid map key type"
    return [← child (.str k) loc, ← child (.str v) (path ++ "/values")]
  | .text _ _ (some c) | .integer _ _ (some c) =>
    let loc := path ++ "/catalog"
    let (f, _) ← m.catalog c loc
    let .map keys .. := f.kind | invalid .type loc "Expected a map"
    let key ← m.resolve (.str keys) (J.pointer "/machine/catalogs" c ++ "/schema")
    unless key.kind.base? == kind.base? do invalid .type loc "Catalog key type mismatch"
    return [{target := f.type, path := loc, data := false}]
  | _ => return []

/-- Memoize height and replacement authority per named schema. A catalog
    reference is a dependency but carries only a key, not the target tree. -/
private def visit (graph : Dict (List Link)) (seen : List String) :
    Nat → Dict (Nat × Bool) → Link → Check (Dict (Nat × Bool))
  | 0, _, edge => invalid .cycle edge.path "Schema dependency cycle"
  | fuel+1, memo, edge => do
    let key := edge.target
    if seen.contains key then invalid .cycle edge.path "Schema or catalog cycle"
    if memo.contains key then return memo
    let mut result := memo
    let mut height := if key == "integers" then 2 else 1
    let mut locked := false
    for next in graph.getD key [] do
      result ← visit graph (key :: seen) fuel result next
      if next.data then
        let some (size, protectedChild) := result.get? next.target
          | invalid .reference next.path "Missing schema"
        height := max height (size + 1)
        if height > J.depthLimit then invalid .shape next.path "Schema nesting limit exceeded"
        locked := locked || next.locked || protectedChild
    return result.insert key (height, locked)

def declarations (schemas catalogs : Json) : Check Model := do
  for (j, loc) in [(schemas, "/machine/schemas"), (catalogs, "/machine/catalogs")] do
    let o ← record j loc
    if o.size > maxDeclarations then invalid .shape loc "Too many declarations"
    for (key, _) in J.sorted o do
      let _ ← name (.str key) (J.pointer loc key)
  let parsed ← readMap schemas "/machine/schemas" fun _ j path => parseKind j path
  let m : Model := { schemas, catalogs, types := parsed.map fun (k,t) => ("@" ++ k, t) }
  let mut graph : Dict (List Link) := {}
  for (key, kind) in parsed do
    graph := graph.insert ("@" ++ key) (← links m kind (J.pointer "/machine/schemas" key))
  let mut memo := {}
  for (key, _) in parsed do
    memo ← visit graph [] (maxDeclarations + 2) memo
      { target := "@" ++ key, path := J.pointer "/machine/schemas" key }
  return { m with locked := memo.toList.filterMap fun (k, _, lock) => if lock then some k else none }

end Model
end Reprise
