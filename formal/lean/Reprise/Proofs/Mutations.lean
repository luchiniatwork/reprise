import Reprise.Core.Mutations

/-! Conservation at the executable collection operation, before the path
    writer checks enclosing fields. Inventory counts exact occurrences,
    including duplicate vector entries and the original key of each map row. -/
namespace Reprise.Proofs.Mutations
open Core.Transfer

private theorem remove_perm {xs : Items} {i : Nat} {x : Item} (h : xs[i]? = some x) :
    xs.Perm (x :: xs.eraseIdx i) := by
  induction xs generalizing i with
  | nil => simp at h
  | cons y ys ih =>
    cases i with
    | zero => simp at h; subst x; simp
    | succ i =>
      rw [List.getElem?_cons_succ] at h
      rw [List.eraseIdx_cons_succ]
      exact ((ih h).cons y).trans (.swap ..)

theorem extract_one {xs i x rest} (h : extract xs i = some (x, rest)) :
    xs.Perm (x :: rest) := by
  obtain ⟨y, lookup, eq⟩ := Option.bind_eq_some_iff.mp h
  cases eq
  exact remove_perm lookup

theorem place_one {kind slot x xs out} (h : place kind slot x xs = some out) :
    out.Perm (x :: xs) := by
  obtain ⟨i, _, eq⟩ := Option.bind_eq_some_iff.mp h
  dsimp at eq
  split at eq
  · rename_i bound
    cases eq
    exact List.perm_insertIdx x xs bound
  · contradiction

/-- The very same item leaves one inventory and enters the other. The
    statement needs no hypothesis about capacities or item uniqueness. -/
theorem move_one {src dst a b xs ys left right}
    (h : move src dst a b xs (some ys) = some (left, right)) :
    ∃ x, xs.Perm (x :: left) ∧ right.Perm (x :: ys) := by
  obtain ⟨i, _, step⟩ := Option.bind_eq_some_iff.mp h
  obtain ⟨⟨x, rest⟩, take, put⟩ := Option.bind_eq_some_iff.mp step
  obtain ⟨out, added, eq⟩ := Option.bind_eq_some_iff.mp put
  cases eq
  exact ⟨x, extract_one take, place_one added⟩

/-- A reorder consumes a single inventory. No second copy survives. -/
theorem reorder_perm {src dst a b xs left right}
    (h : move src dst a b xs none = some (left, right)) :
    xs.Perm left ∧ right = [] := by
  obtain ⟨i, _, step⟩ := Option.bind_eq_some_iff.mp h
  obtain ⟨⟨x, rest⟩, take, put⟩ := Option.bind_eq_some_iff.mp step
  obtain ⟨_, _, insertStep⟩ := Option.bind_eq_some_iff.mp put
  obtain ⟨out, added, eq⟩ := Option.bind_eq_some_iff.mp insertStep
  cases eq
  exact ⟨(extract_one take).trans (place_one added).symm, rfl⟩

theorem move_conserves {src dst a b xs ys left right}
    (h : move src dst a b xs ys = some (left, right)) :
    (xs ++ ys.getD []).Perm (left ++ right) := by
  cases ys with
  | none =>
    obtain ⟨p, rfl⟩ := reorder_perm h
    simpa using p
  | some ys =>
    obtain ⟨x, take, put⟩ := move_one h
    exact (take.append_right ys).trans (List.perm_middle.symm.trans (put.symm.append_left left))

/-- The exceptional idempotence rule is specific to standalone insertion. -/
theorem duplicate_set_insert {xs : Items} {v} (t cap) (has : xs.contains (none, v)) :
    Core.Transfer.insert (.set t cap) .omitted v xs = some xs := by
  simp [Core.Transfer.insert, has]

theorem set_collision {xs : Items} {v} (t cap) (has : xs.contains (none, v)) :
    place (.set t cap) .omitted (none, v) xs = none := by
  simp [place, vacancy, Model.Kind.collection?, has, guard, failure]

/-- Failure after successful ordinary assignments cannot publish the
    intermediate context through the action boundary. -/
theorem write_failure {a : Actions} {d : Definition} {σ ops ctx}
    (present : a.mutate? = some ops)
    (assigned : Core.assign a.assign d.contextSchema σ d.model = .ok ctx)
    (failed : Core.Mutations.run ops d.contextSchema ⟨σ, d.model, {}⟩ ctx Selectors.budget = none) :
    Core.writeActions a d σ = .error .type := by
  simp [Core.writeActions, present, assigned, failed, bind, Except.bind]
  rfl

end Reprise.Proofs.Mutations
