import Reprise.Selectors.Run

/-! Facts about the executable selector evaluator, not about which rows
    an arbitrary Cedar predicate should accept. -/
namespace Reprise.Proofs.Selectors
open Reprise.Selectors

/-- No successful Cedar expression can export null, an entity or a collection,
    or bypass the Reprise integer and string bounds. This includes fold steps. -/
theorem runBody_bounded (e : Cedar.Spec.Expr) (attrs : List (String × Cedar.Spec.Value))
    (v : Scalar) : runBody e attrs = some v →
    match v with
    | .int i => i.natAbs ≤ maxSafe
    | .str s => s.utf8ByteSize ≤ stringLimit
    | .bool _ => True
    | _ => False := by
  intro h
  simp only [runBody] at h
  split at h
  · split at h
    · split at h <;> cases h; assumption
    · cases h; trivial
    · split at h <;> cases h; assumption
    · contradiction
  · contradiction

/-- The output keeps exactly the chosen occurrences, including both
    members of an equal pair if both decisions are true. -/
theorem retained_exact (xs : List Row) (mask : List Bool) :
    retained xs mask = ((xs.zip mask).filter Prod.snd).map Prod.fst := by
  induction xs generalizing mask with
  | nil => simp [retained]
  | cons x xs ih =>
    cases mask with
    | nil => simp [retained]
    | cons b bs => cases b <;> simp [retained, ih]

/-- Preserve order and key/value association. No well-formedness or
    uniqueness hypothesis is needed for the input or predicate mask. -/
theorem retained_sublist (xs : List Row) (mask : List Bool) :
    (retained xs mask).Sublist xs := by
  induction xs generalizing mask with
  | nil => simp [retained]
  | cons x xs ih =>
    cases mask with
    | nil => simp [retained]
    | cons b bs =>
      cases b
      · exact (ih bs).cons x
      · exact (ih bs).cons_cons x

theorem retained_bound (xs : List Row) (mask : List Bool) (h : xs.length ≤ n) :
    (retained xs mask).length ≤ n :=
  Nat.le_trans (retained_sublist xs mask).length_le h

/-- Splitting a charge between successive (possibly nested) operations
    never manufactures credit, including when either operation fails. -/
theorem pay_add (a b credit : Nat) :
    (do pay a; pay b : Eval Unit) credit = pay (a + b) credit := by
  change (pay a credit).bind (fun p => pay b p.2) = _
  by_cases ha : a ≤ credit
  · have hb : b ≤ credit - a ↔ a + b ≤ credit := by omega
    simp [pay, ha, hb, Nat.sub_sub]
  · have hab : ¬ a + b ≤ credit := by omega
    simp [pay, ha, hab]

end Reprise.Proofs.Selectors
