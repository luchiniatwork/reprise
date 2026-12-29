import Reprise.Proofs.Reads

/-! Properties of the executable private codec and write boundary. These do
not assert that arbitrary JSON is canonical or that a checkpoint is reachable. -/
open Lean
namespace Reprise.Proofs.Model

theorem safeInt_roundTrip {j i} (h : J.safeInt j = .ok i) :
    i.natAbs ≤ maxSafe ∧ J.safeInt (toJson i) = .ok i := by
  have safe : i.natAbs ≤ maxSafe := by
    unfold J.safeInt at h
    simp only [bind, Except.bind, pure, Except.pure] at h
    split at h <;> try contradiction
    repeat' first | split at h | contradiction | cases h
    all_goals simp_all
  refine ⟨safe, ?_⟩
  change J.safeInt (.num ⟨i,0⟩) = _
  simp [J.safeInt, Json.getNum?, bind, Except.bind, pure, Except.pure, safe]
  intro eq
  exact eq.symm

private theorem list_roundTrip {xs : List Json} {ys : List Int}
    (h : xs.mapM J.safeInt = .ok ys) :
    ys.length = xs.length ∧ (ys.map toJson).mapM J.safeInt = .ok ys := by
  induction xs generalizing ys with
  | nil =>
    change Except.ok [] = Except.ok ys at h
    cases h
    exact ⟨rfl,rfl⟩
  | cons x xs ih =>
    rw [List.mapM_cons] at h
    cases first : J.safeInt x <;> rw [first] at h <;> try contradiction
    cases rest : xs.mapM J.safeInt <;> rw [rest] at h <;> try contradiction
    cases h
    obtain ⟨len, read⟩ := ih rest
    simp only [List.length_cons, len, List.map_cons, List.mapM_cons,
      (safeInt_roundTrip first).2, read]
    exact ⟨trivial,rfl⟩

private theorem vector_roundTrip {xs : Array Json} {ys : Array Int}
    (h : xs.mapM J.safeInt = .ok ys) :
    ys.size = xs.size ∧ (ys.map toJson).mapM J.safeInt = .ok ys := by
  rw [Array.mapM_eq_mapM_toList] at h
  cases read : xs.toList.mapM J.safeInt <;> rw [read] at h <;> try contradiction
  cases h
  obtain ⟨len, roundTrip⟩ := list_roundTrip read
  simp only [Array.mapM_eq_mapM_toList, Array.toList_map,
    List.size_toArray, len, Array.length_toList, roundTrip]
  exact ⟨trivial,rfl⟩

/-- Decode, encode, and decode again. Includes empty arrays, integer arrays
    with integral decimal input, and all mixed or nested containers. -/
theorem readValue_roundTrip {j v} (h : J.readValue j = .ok v) :
    J.readValue (toJson v) = .ok v := by
  cases j with
  | null => cases h; rfl
  | bool b => cases h; rfl
  | str s => cases h; rfl
  | num n =>
    change Scalar.int <$> J.safeInt (.num n) = .ok v at h
    cases r : J.safeInt (.num n) <;> rw [r] at h <;> try contradiction
    cases h
    rename_i i
    change Scalar.int <$> J.safeInt (toJson i) = _
    rw [(safeInt_roundTrip r).2]
    rfl
  | obj o =>
    simp only [J.readValue, bind, Except.bind, pure, Except.pure] at h
    split at h <;> try contradiction
    cases h
    change J.readValue (.obj o) = _
    simp only [J.readValue, bind, Except.bind, pure, Except.pure, *]
  | arr xs =>
    by_cases size : xs.size ≤ vectorLimit
    · simp only [J.readValue, size, ↓reduceIte] at h
      cases read : xs.mapM J.safeInt <;> rw [read] at h
      · cases r : J.checkSize (.arr xs) <;> rw [r] at h <;> try contradiction
        cases h
        change J.readValue (.arr xs) = _
        simp only [J.readValue, size, ↓reduceIte, r, read]
        rfl
      · rename_i ys
        cases h
        obtain ⟨len, eq⟩ := vector_roundTrip read
        change J.readValue (.arr (ys.map toJson)) = _
        simp only [J.readValue, Array.size_map, len, size, ↓reduceIte, eq]
        rfl
    · simp only [J.readValue, size, ↓reduceIte] at h
      contradiction

theorem writable_private {m decl v} (rich : Model.Field.rich decl)
    (h : Core.writable m decl v) :
    ∃ f j, m.resolve decl = .ok f ∧ "set" ∈ f.mutations ∧ f.type ∉ m.locked ∧
      m.normalize f (toJson v) = .ok j ∧ (j == toJson v) := by
  simp only [Core.writable, rich, Bool.not_true, Bool.false_eq_true, ↓reduceIte, Id.run] at h
  split at h <;> try contradiction
  rename_i f resolved
  split at h <;> try contradiction
  rename_i allowed
  split at h <;> try contradiction
  rename_i j normalized
  simp [Model.canReplace] at allowed
  exact ⟨f, j, resolved, allowed.1, allowed.2, normalized, h⟩

/-- Every field in a successful simultaneous patch passed the real write
    check. Even a repeated key in the raw tree cannot bypass it. -/
theorem evaluate_checked {expressions schema σ m updates}
    (run : Core.evaluate expressions schema σ m = .ok updates) :
    ∀ key v, updates.get? key = some v →
      ∃ decl, J.field? schema key = some decl ∧ Core.writable m decl v := by
  rw [Core.Reads.evaluate_plain] at run
  cases obj : J.obj expressions <;> simp only [obj] at run <;> try contradiction
  rename_i entries
  simp only [Core.Reads.plain] at run
  generalize J.sorted entries = xs at run
  let valid := fun fields : Fields => ∀ key v, fields.get? key = some v →
    ∃ decl, J.field? schema key = some decl ∧ Core.writable m decl v
  have empty : valid ∅ := by simp [valid]
  change valid updates
  generalize (∅ : Fields) = acc at run empty
  induction xs generalizing acc with
  | nil => cases run; exact empty
  | cons p xs ih =>
    obtain ⟨k,expr⟩ := p
    rw [List.forIn_cons] at run
    cases read : Core.readExpr expr σ m <;> simp only [read] at run <;> try contradiction
    rename_i value
    cases lookup : J.field? schema k <;> simp only [lookup] at run <;> try contradiction
    rename_i decl
    cases fit : Core.writable m decl value <;>
      simp only [fit,Bool.false_eq_true,↓reduceIte] at run <;> try contradiction
    apply ih (acc.insert k value) run
    intro key v found
    simp only [Std.TreeMap.get?_eq_getElem?, Std.TreeMap.getElem?_insert,
      Std.compare_eq_iff_eq] at found
    split at found
    · rename_i eq
      subst key
      cases found
      exact ⟨_,lookup,fit⟩
    · exact empty key v found

end Reprise.Proofs.Model
