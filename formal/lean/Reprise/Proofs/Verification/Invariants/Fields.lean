import Reprise.Proofs.Verification.Static
import Std.Data.TreeMap.Raw.Lemmas

/-! A deliberately small domain. Unknown does not even assert presence.
The concrete side uses kernel field lookups, not an encoding of scalar IDs. -/
open Lean
namespace Reprise.Verification.Invariants
open Core

inductive Kind where
  | unknown | nil | id
  deriving DecidableEq, Repr, Inhabited

def IsId (x : Option Scalar) : Prop :=
  ∃ s : String, x = some (.str s) ∧ s.isEmpty = false

def Holds (x : Option Scalar) : Kind → Prop
  | .unknown => True
  | .nil => x = some .null
  | .id => IsId x

def classify : Scalar → Kind
  | .null => .nil
  | .str s => if s.isEmpty then .unknown else .id
  | _ => .unknown

theorem classify_sound (v : Scalar) : Holds (some v) (classify v) := by
  cases v <;> try trivial
  simp only [classify]
  split
  · trivial
  · exact ⟨_, rfl, by simp_all⟩

abbrev Facts := List (String × Kind)

def Models (f : Facts) (ctx : Fields) : Prop :=
  ∀ p ∈ f, Holds (ctx.get? p.1) p.2

def get (f : Facts) (key : String) : Kind := (f.lookup key).getD .unknown

theorem Models.get {f ctx} (h : Models f ctx) (key) :
    Holds (ctx.get? key) (Invariants.get f key) := by
  unfold Invariants.get
  cases he : f.lookup key with
  | none => trivial
  | some k =>
    obtain ⟨l,r,rfl,_⟩ := List.lookup_eq_some_iff.mp he
    exact h (key,k) (by simp)

def entails (f g : Facts) : Bool :=
  g.all fun (key,k) => k == .unknown || get f key == k

theorem Models.weaken {f g ctx} (h : Models f ctx) (w : entails f g) : Models g ctx := by
  rintro ⟨key,k⟩ hk
  have ok := List.all_eq_true.mp w _ hk
  simp only [Bool.or_eq_true, beq_iff_eq] at ok
  rcases ok with rfl | rfl
  · trivial
  · exact h.get key

def seed (d : Definition) : Facts :=
  d.context.toList.map fun (key,v) => (key, classify v)

theorem seed_sound (d : Definition) : Models (seed d) d.context := by
  intro p hp
  obtain ⟨⟨k,v⟩,mem,rfl⟩ := List.mem_map.mp hp
  simp only [Std.TreeMap.get?_eq_getElem?, Std.TreeMap.mem_toList_iff_getElem?_eq_some.mp mem]
  apply classify_sound

/-- Inspect exactly the entries iterated by matchesSchema. -/
def required (schema : Json) (key : String) : Bool :=
  match J.obj schema with
  | .error _ => false
  | .ok specs => specs.toList.any fun (k,v) =>
    match v with
    | .str ty => key == k && ty == "id"
    | _ => false

theorem required_sound {payload schema key} (m : matchesSchema payload schema)
    (r : required schema key) : IsId (payload.get? key) := by
  unfold required at r
  unfold matchesSchema at m
  cases hs : J.obj schema <;> simp only [hs] at r m
  · contradiction
  simp only [Std.TreeMap.Raw.forIn_eq_forIn_toList, Id.run, bind, pure] at m
  split at m <;> try contradiction
  rename_i specs _
  generalize specs.toList = xs at r m
  induction xs with
  | nil => contradiction
  | cons p xs ih =>
    obtain ⟨k,v⟩ := p
    rw [List.forIn_cons] at m
    cases v <;> simp only [bind, pure] at m <;> try contradiction
    rename_i ty
    cases hv : payload.get? k <;> simp only [hv] at m <;> try contradiction
    rename_i x
    cases fit : fits x ty <;> simp only [fit, Bool.false_eq_true, ↓reduceIte] at m <;> try contradiction
    simp only [List.any_cons, Bool.or_eq_true, Bool.and_eq_true, beq_iff_eq] at r
    rcases r with ⟨rfl,rfl⟩ | rest
    · rw [hv]
      cases x <;> simp [fits] at fit
      exact ⟨_,rfl,by simpa using fit⟩
    · exact ih rest m

/-- Kernel-reducible unfolding of the library's well-founded splitOnAux.
Fuel exhaustion drops the expression, never yields a guessed reference. -/
private def splitAux (s : String) :
    Nat → String.Pos.Raw → String.Pos.Raw → String.Pos.Raw → List String → Option (List String)
  | 0, _, _, _, _ => none
  | k+1,b,i,j,r =>
    if i.atEnd s then some (b.extract s i :: r).reverse
    else if i.get s == j.get "." then
      let i := i.next s
      let j := j.next "."
      if j.atEnd "." then splitAux s k i i 0 (b.extract s (i.unoffsetBy j) :: r)
      else splitAux s k b i j r
    else splitAux s k b ((i.unoffsetBy j).next s) 0 r

private theorem splitAux_eq (s : String) (k b i j r xs)
    (h : splitAux s k b i j r = some xs) :
    s.splitOnAux "." b i j r = xs := by
  induction k generalizing b i j r with
  | zero => contradiction
  | succ k ih =>
    rw [String.splitOnAux.eq_1]
    rw [splitAux] at h
    split
    · rename_i e; rw [ite_eq_left e] at h; exact Option.some.inj h
    · rename_i e; rw [ite_eq_right e] at h
      split
      · rename_i eq; rw [ite_eq_left eq] at h
        dsimp only at h ⊢
        split
        · rename_i done; rw [ite_eq_left done] at h; exact ih _ _ _ _ h
        · rename_i more; rw [ite_eq_right more] at h; exact ih _ _ _ _ h
      · rename_i ne; rw [ite_eq_right ne] at h; exact ih _ _ _ _ h

def parts (s : String) := splitAux s (s.utf8ByteSize + 1) 0 0 0 []

theorem parts_eq {s xs} (h : parts s = some xs) : s.splitOn "." = xs :=
  splitAux_eq s _ _ _ _ _ _ h

example : parts "result.reservationId" = some ["result", "reservationId"] := by decide +kernel

end Reprise.Verification.Invariants
