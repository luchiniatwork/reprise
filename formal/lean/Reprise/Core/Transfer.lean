import Reprise.Data.Model

open Lean
namespace Reprise.Core.Transfer

/-- Maps move whole entries. Vectors and sets move unkeyed occurrences.
    Keeping the original Json here avoids re-evaluating a value after removal. -/
abbrev Item := Option String × Json
abbrev Items := List Item

inductive Slot where
  | key (wire : String)
  | index (i : Nat)
  | member (value : Json)
  | omitted

def items (j : Json) : Option Items := do
  match j with
  | .arr xs => return xs.toList.map (none, ·)
  | .obj o => return (J.sorted o).map fun (k,v) => (some k,v)
  | _ => none

/-- No implicit overwrites or key loss at the representation boundary.
    The enclosing field normalizer checks and orders sets after both edits. -/
def pack (kind : Model.Kind) (xs : Items) : Option Json := do
  match kind with
  | .map .. =>
    let pairs ← xs.mapM fun (k,v) => do pure (← k, v)
    let j := Json.mkObj pairs
    guard ((← j.getObj?.toOption).size == xs.length)
    return j
  | .vector .. | .set .. =>
    guard (xs.all (·.1.isNone))
    return .arr (xs.map Prod.snd).toArray
  | _ => none

def locate (kind : Model.Kind) (slot : Slot) (xs : Items) : Option Nat := do
  match kind, slot with
  | .vector .., .index i => return i
  | .map .., .key k => return xs.findIdx (·.1 == some k)
  | .set .., .member v => return xs.findIdx (·.2 == v)
  | _, _ => none

def extract (xs : Items) (i : Nat) : Option (Item × Items) := do
  let x ← xs[i]?
  return (x, xs.eraseIdx i)

/-- The standalone set no-op is handled by insert only. A transfer must
    always add a fresh occurrence or fail before publishing either side. -/
def vacancy (kind : Model.Kind) (slot : Slot) (x : Item) (xs : Items) : Option Nat := do
  let (_,limit) ← kind.collection?
  guard (xs.length < limit)
  match kind, slot, x.1 with
  | .vector _ _ unique, _, none =>
    guard (!unique || !xs.contains x)
    match slot with
    | .omitted => return xs.length
    | .index i => return i
    | _ => none
  | .map .., .omitted, some k =>
    guard (!xs.any (·.1 == some k))
    return 0
  | .set .., .omitted, none =>
    guard (!xs.contains x)
    return 0
  | _, _, _ => none

def place (kind : Model.Kind) (slot : Slot) (x : Item) (xs : Items) : Option Items := do
  let i ← vacancy kind slot x xs
  if i ≤ xs.length then return xs.insertIdx i x
  none

def insert (kind : Model.Kind) (slot : Slot) (v : Json) (xs : Items) : Option Items := do
  match kind, slot with
  | .map .., .key k => place kind .omitted (some k,v) xs
  | .set .., .omitted =>
    if xs.contains (none,v) then return xs
    place kind slot (none,v) xs
  | _, _ => place kind slot (none,v) xs

/-- A missing second inventory denotes one resolved vector, not an empty
    destination. Its shortened contents supply the insertion bounds. -/
def move (src dst : Model.Kind) (fromSlot toSlot : Slot) (xs : Items) (ys : Option Items) :
    Option (Items × Items) := do
  let i ← locate src fromSlot xs
  let (item, rest) ← extract xs i
  match ys with
  | some other => return (rest, ← place dst toSlot item other)
  | none =>
    guard (src matches .vector ..)
    return (← place dst toSlot item rest, [])

end Reprise.Core.Transfer
