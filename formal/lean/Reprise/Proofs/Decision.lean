import Reprise.Proofs.Booking
import Reprise.Proofs.Ingress

open Lean
namespace Reprise.Proofs
open Core

/-- Only the old state can supply a view on failure. Incompatibility is
handled separately and never attempts to project an untrusted fingerprint. -/
def unchanged (s : Draft) (old : Option Snapshot) (o : Outcome) (log : Array Trace) : Decision :=
  { outcome := o, snapshot := old, projection := old.bind fun p => (project s p).toOption
    intents := #[], trace := log }

def nextRevision (old : Option Snapshot) : Nat := old.elim 0 (fun p => p.revision + 1)

def staged (old : Option Snapshot) (t : Draft) : Snapshot :=
  { t.snapshot with revision := nextRevision old }

/-- The premise is the *raw* final draft (even on error), not the result of
Tree.attempt. Only commit can expose staged work. No field is existentially
hidden in the conclusion; e.g. different trace orders are different outputs. -/
inductive Publish (s : Draft) (old : Option Snapshot) : Result Outcome → Decision → Prop where
  | abort : Publish s old (.error e t) (unchanged s old (.failed e) t.trace)
  | refuse : o ≠ .accepted → Publish s old (.ok o t) (unchanged s old o t.trace)
  | overflow : maxSafe < nextRevision old →
      Publish s old (.ok .accepted t) (unchanged s old (.failed .overflow) t.trace)
  | badView : nextRevision old ≤ maxSafe → project s (staged old t) = .error e →
      Publish s old (.ok .accepted t) (unchanged s old (.failed e) t.trace)
  | commit : nextRevision old ≤ maxSafe → project s (staged old t) = .ok view →
      Publish s old (.ok .accepted t) {
        outcome := .accepted, snapshot := some (staged old t), projection := some view
        trace := t.trace, intents := t.intents }

inductive LegalInit (d : Definition) (x : Json) : Decision → Prop where
  | profileMismatch : d.profile ≠ profile → LegalInit d x { outcome := .invalid }
  | invalid : d.profile = profile → readInput x d.input = none → LegalInit d x { outcome := .invalid }
  | run : d.profile = profile → readInput x d.input = some fields →
      Start (Tree.initial d fields) r → Publish (Tree.initial d fields) none r out →
      LegalInit d x out

inductive LegalStep (d : Definition) (prev : Snapshot) (x : Json) : Decision → Prop where
  | incompatible : compatible? d prev = none →
      LegalStep d prev x { outcome := .invalid, snapshot := some prev }
  | reject : compatible? d prev = some s → Admission s x (.error o) →
      LegalStep d prev x (unchanged s (some prev) o #[])
  | run : compatible? d prev = some s → Admission s x (.ok cmd) →
      Execute cmd s r → Publish s (some prev) r out → LegalStep d prev x out

theorem next_eq (old) : nextRevision old = revisionFor old := by cases old <;> rfl

theorem publish_sound (s old) (op : TreeM Outcome) :
    Publish s old (op.run s) (publish s old (Tree.attempt s op)) := by
  unfold Tree.attempt
  cases op.run s with
  | error e t => exact .abort
  | ok o t =>
    cases o <;> try (apply Publish.refuse; intro h; cases h)
    simp only [Tree.unwind, publish, ← next_eq]
    split
    · exact .overflow (by assumption)
    · split
      · exact .badView (by omega) (by assumption)
      · exact .commit (by omega) (by assumption)

theorem Publish.determines {s old r out} {op : TreeM Outcome}
    (h : Publish s old r out) (hr : op.run s = r) :
    publish s old (Tree.attempt s op) = out := by
  unfold Tree.attempt
  rw [hr]
  cases h with
  | abort => rfl
  | @refuse o t ho => cases o <;> first | contradiction | rfl
  | overflow bound =>
    simp only [Tree.unwind, publish, ← next_eq, ite_eq_left bound]
    rfl
  | badView bound hp | commit bound hp =>
    unfold staged at hp
    simp only [Tree.unwind, publish, ← next_eq, ite_eq_right (Nat.not_lt.mpr bound), hp]
    <;> rfl

theorem initialize_sound (d x) : LegalInit d x (Core.initialize d x) := by
  simp only [Core.initialize, Id.run, ne_eq, bne_iff_ne]
  split
  · exact .profileMismatch (by assumption)
  · cases hi : readInput x d.input with
    | none => exact .invalid (by simp_all) hi
    | some f => exact .run (by simp_all) hi ((start_exact _ _).mpr rfl) (publish_sound _ _ _)

theorem LegalInit.determines {d x out} (h : LegalInit d x out) :
    Core.initialize d x = out := by
  cases h with
  | profileMismatch hp => simp [Core.initialize, hp]
  | invalid hp hi => simp [Core.initialize, hp, hi]
  | run hp hi hs pub =>
    simp [Core.initialize, hp, hi]
    exact pub.determines ((start_exact _ _).mp hs)

theorem step_sound (d prev x) : LegalStep d prev x (step d prev x) := by
  unfold step
  cases hc : compatible? d prev with
  | none => exact .incompatible hc
  | some s =>
    dsimp only
    have admission := ingress_sound s x
    cases hi : Turn.ingress s x with
    | error o => exact .reject hc (hi ▸ admission)
    | ok cmd =>
      exact .run hc (hi ▸ admission) ((execute_exact cmd _ _).mpr rfl) (publish_sound _ _ _)

theorem LegalStep.determines {d prev x out} (h : LegalStep d prev x out) :
    step d prev x = out := by
  unfold step
  cases h with
  | incompatible hc => rw [hc]
  | reject hc hi => simp only [hc, hi.determines]; rfl
  | run hc hi hr pub =>
    simp only [hc, hi.determines]
    exact pub.determines ((execute_exact _ _ _).mp hr)

theorem initialize_unique {d x a b} (ha : LegalInit d x a) (hb : LegalInit d x b) : a = b :=
  ha.determines.symm.trans hb.determines

theorem step_unique {d prev x a b} (ha : LegalStep d prev x a) (hb : LegalStep d prev x b) :
    a = b :=
  ha.determines.symm.trans hb.determines

end Reprise.Proofs
