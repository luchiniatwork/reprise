import Lean.Data.Json
import Std.Data.TreeMap

open Lean
namespace Reprise

def profile := "reprise-core/1"
def treeLimit : Nat := 32
def workLimit : Nat := 100
def maxSafe : Nat := 9007199254740991

namespace J

abbrev Read := Except String
abbrev Object := Std.TreeMap.Raw String Json
abbrev Pairs := List (String × Json)

def obj (j : Json) : Read Object := j.getObj?
def arr (j : Json) : Read (Array Json) := j.getArr?
def field? (j : Json) (key : String) : Option Json := (j.getObjVal? key).toOption

/-- A required field, even for a nullable type. -/
def field [FromJson α] (j : Json) (key : String) : Read α := do
  let v ← j.getObjVal? key
  (fromJson? v).mapError fun e => key ++ ": " ++ e

/-- An omitted field is `none`. An explicit null still goes through the decoder. -/
def optional [FromJson α] (j : Json) (key : String) : Read (Option α) := do
  let some v := (← obj j).get? key | return none
  some <$> (fromJson? v).mapError (fun e => key ++ ": " ++ e)

def members (j : Json) (required : List String) (allowed : List String := []) : Read Unit := do
  let o ← obj j
  for k in required do
    unless o.contains k do throw s!"missing {k}"
  for (k, _) in o do
    unless required.contains k || allowed.contains k do throw s!"unexpected {k}"

-- Derived enum decoders also accept object tags, which are not on this wire.
def enumValue [ToJson α] (values : List α) (j : Json) : Read α := do
  let some value := values.find? (fun x => toJson x == j) | throw "unknown enum value"
  return value

def pointer (path key : String) : String :=
  path ++ "/" ++ ((key.replace "~" "~0").replace "/" "~1")

/-- Integral decimal values (including 1.0) without conversion through Float. -/
def safeInt (j : Json) : Read Int := do
  let n ← j.getNum?
  if n.mantissa == 0 then return 0
  if n.exponent > n.mantissa.natAbs.log2 then throw "expected integer"
  let scale : Int := 10 ^ n.exponent
  unless n.mantissa % scale == 0 do throw "expected integer"
  let i := n.mantissa / scale
  unless i.natAbs ≤ maxSafe do throw "unsafe integer"
  return i

def safeNat (j : Json) : Read Nat := do
  let i ← safeInt j
  if i < 0 then throw "negative counter"
  return i.toNat

def positive (j : Json) : Read Nat := do
  let n ← safeNat j
  if n == 0 then throw "expected positive integer"
  return n

def counter (j : Json) (key : String) : Read Nat := j.getObjVal? key >>= safeNat
def serial (j : Json) (key : String) : Read Nat := j.getObjVal? key >>= positive

def utf16 (s : String) : List Nat := s.toList.flatMap fun c =>
  let n := c.toNat
  if n < 0x10000 then [n]
  else [0xd800 + (n - 0x10000) / 1024, 0xdc00 + (n - 0x10000) % 1024]

def utf16Compare (a b : String) : Ordering := compare (utf16 a) (utf16 b)
def utf16LE (a b : String) : Bool := (utf16Compare a b).isLE

def sorted (o : Object) : Pairs := o.toList.mergeSort fun a b => utf16LE a.1 b.1

/-- Object.keys on a parsed canonical object puts array indices first.
    Use only for diagnostics, never for canonical encoding or hashing. -/
def enumerated (o : Object) : Pairs :=
  (sorted o).mergeSort fun a b => index a.1 ≤ index b.1
where
  index (key : String) : Nat :=
    if key.utf8ByteSize ≤ 10 then
      match key.toNat? with
      | some n => if n < 4294967295 && toString n == key then n else 4294967295
      | none => 4294967295
    else 4294967295

/-- ECMAScript JSON.stringify escaping on Unicode scalar strings. -/
def quote (s : String) : String :=
  let body := s.foldl (fun acc c => match c with
    | '"' => acc ++ "\\\""
    | '\\' => acc ++ "\\\\"
    | '\x08' => acc ++ "\\b"
    | '\x09' => acc ++ "\\t"
    | '\x0a' => acc ++ "\\n"
    | '\x0c' => acc ++ "\\f"
    | '\x0d' => acc ++ "\\r"
    | c => if c.toNat < 32 then
        ((acc ++ "\\u00").push (c.toNat / 16).digitChar).push (c.toNat % 16).digitChar
      else acc.push c) "\""
  body.push '"'

-- Structural recursion over Lean's two JSON containers avoids a depth limit.
section
variable {α : Type} (scalar : Json → α) (array : Array α → α) (object : List (String × α) → α)
mutual
  def fold : Json → α
    | .obj ⟨⟨t⟩⟩ => object (foldEntries t [])
    | .arr xs => array (xs.map fold)
    | j => scalar j
  private def foldEntries : Std.DTreeMap.Internal.Impl String (fun _ => Json) →
      List (String × α) → List (String × α)
    | .leaf, acc => acc
    | .inner _ k j l r, acc => foldEntries l ((k, fold j) :: foldEntries r acc)
end
end

def depth : Json → Nat := fold (fun _ => 1)
  (fun xs => 1 + xs.foldl max 0) (fun xs => 1 + xs.foldl (fun n x => max n x.2) 0)

/-- On a non-domain number, the error is its JSON Pointer relative to the root. -/
def canonical : Json → Read String := fold scalar array object
where
  scalar (j : Json) : Read String := match j with
    | .num _ => (toString <$> safeInt j).mapError fun _ => ""
    | .str s => .ok (quote s)
    | .bool b => .ok (toString b)
    | .null => .ok "null"
    | _ => .error ""
  array (xs : Array (Read String)) : Read String := do
    let items ← xs.mapIdxM fun i x => x.mapError fun path => "/" ++ toString i ++ path
    return "[" ++ String.intercalate "," items.toList ++ "]"
  object (xs : List (String × Read String)) : Read String := do
    let pairs := xs.mergeSort fun a b => utf16LE a.1 b.1
    let items ← pairs.mapM fun (k, x) => do
      let v ← x.mapError fun path => pointer "" k ++ path
      return quote k ++ ":" ++ v
    return "{" ++ String.intercalate "," items ++ "}"

end J

def vectorLimit := 256

def expressionLimit := 32

-- Rich values are private. Their type (including set vs vector) belongs to
-- the pinned schema, never to a second tagged checkpoint representation.
local instance : Repr Json := ⟨fun j _ => j.compress⟩

inductive Scalar where
  | null
  | bool (value : Bool)
  | int (value : Int)
  | str (value : String)
  | ints (values : Array Int)
  | compound (value : Json)
  deriving BEq, Repr, Inhabited

instance : ToJson Scalar where
  toJson
    | .null => .null
    | .bool b => .bool b
    | .int i => toJson i
    | .str s => .str s
    | .ints xs => toJson xs
    | .compound j => j

instance : FromJson Scalar where
  fromJson?
    | .null => .ok .null
    | .bool b => .ok (.bool b)
    | .str s => .ok (.str s)
    | j => Scalar.int <$> J.safeInt j

abbrev Dict := Std.TreeMap String
abbrev Fields := Std.TreeMap String Scalar

namespace J

def depthLimit := 16
def nodeLimit := 4096
def byteLimit := 65536
def textLimit := 1024

/-- A bound on a single private value, independent of its eventual type.
    Count before allocating canonical keys for sorting or duplicate checks. -/
def checkSize (j : Json) : Read Unit := do
  let mut pending := [j]
  let mut nodes := 1
  for _ in [:depthLimit] do
    if pending.isEmpty then break
    let mut next := []
    for item in pending do
      -- Account for an entire child batch before queuing it.
      nodes := nodes + match item with
        | .obj o => o.size
        | .arr xs => xs.size
        | _ => 0
      if nodes > nodeLimit then throw "Too many value nodes"
      match item with
      | .obj o =>
        if o.size > vectorLimit then throw "Too many fields"
        for (_, v) in o do next := v :: next
      | .arr xs =>
        if xs.size > vectorLimit then throw "Too many items"
        for v in xs do next := v :: next
      | _ => pure ()
    pending := next
  unless pending.isEmpty do throw "Value too deep"
  if (← canonical j).utf8ByteSize > byteLimit then throw "Value too large"

/-- Integer-only arrays, including [], always round-trip through .ints.
    Only the schema decides which operations may consume them. -/
def readValue (j : Json) : Read Scalar := do
  match j with
  | .arr xs =>
    unless xs.size ≤ vectorLimit do throw "Oversized vector"
    if let .ok ints := xs.mapM safeInt then return .ints ints
    checkSize j
    return .compound j
  | .obj _ =>
    checkSize j
    return .compound j
  | _ => fromJson? j

/-- The ordinary Fields codec stays scalar-only. A checkpoint decoder has
    no definition; check canonical form and schema on compatibility. -/
def readContext (j : Json) : Read Fields := do
  let mut result : Fields := {}
  for (key, value) in ← obj j do
    result := result.insert key (← readValue value)
  return result

end J

end Reprise
