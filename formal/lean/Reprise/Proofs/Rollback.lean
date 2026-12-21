import Reprise.Proofs.Decision

open Lean
namespace Reprise.Proofs
open Core

def attemptedTrace : Result Outcome → Array Trace
  | .ok _ t | .error _ t => t.trace

/-- Traces from the raw evaluation, before Tree.attempt or publication. -/
def stepTrace (d : Definition) (prev : Snapshot) (x : Json) : Array Trace := Id.run do
  let some s := compatible? d prev | return #[]
  let .ok cmd := Turn.ingress s x | return #[]
  return attemptedTrace ((Turn.execute cmd).run s)

def initTrace (d : Definition) (x : Json) : Array Trace := Id.run do
  if d.profile != profile then return #[]
  let some f := readInput x d.input | return #[]
  return attemptedTrace (Turn.start.run (Tree.initial d f))

theorem Publish.rollback {s old r out} (pub : Publish s old r out) (h : out.outcome ≠ .accepted) :
    out = unchanged s old out.outcome (attemptedTrace r) := by
  cases pub <;> first | rfl | exact False.elim (h rfl)

/-- No contribution from attempted work except its log. This includes
denials after guards, errors after settlement, and pre-execution refusals. -/
theorem step_rollback (d prev x) (h : (step d prev x).outcome ≠ .accepted) :
    step d prev x = {
      outcome := (step d prev x).outcome
      snapshot := some prev
      projection := (compatible? d prev).bind fun s => (project s prev).toOption
      trace := stepTrace d prev x
      intents := #[] } := by
  have legal := step_sound d prev x
  generalize step d prev x = out at *
  cases legal with
  | incompatible hc => simp [stepTrace, hc]
  | reject hc hi => simp [stepTrace, hc, hi.determines, unchanged]
  | run hc hi hr pub =>
    simp [stepTrace, hc, hi.determines, (execute_exact _ _ _).mp hr]
    exact pub.rollback h

theorem initialize_rollback (d x) (h : (Core.initialize d x).outcome ≠ .accepted) :
    Core.initialize d x = {
      outcome := (Core.initialize d x).outcome, trace := initTrace d x } := by
  have legal := initialize_sound d x
  generalize Core.initialize d x = out at *
  cases legal with
  | profileMismatch hp => simp [initTrace, hp]
  | invalid hp hi => simp [initTrace, hp, hi]
  | run hp hi hr pub =>
    simp [initTrace, hp, hi, (start_exact _ _).mp hr]
    exact pub.rollback h

theorem Publish.accepted {s old r out} (pub : Publish s old r out) (h : out.outcome = .accepted) :
    ∃ t view, r = .ok .accepted t ∧ nextRevision old ≤ maxSafe ∧
      project s (staged old t) = .ok view ∧
      out = ⟨.accepted, some (staged old t), some view, t.intents, t.trace⟩ := by
  cases pub with
  | abort | overflow | badView => cases h
  | refuse ho => exact False.elim (ho h)
  | commit bound hp => exact ⟨_, _, rfl, bound, hp, rfl⟩

/-- Includes targetless events, successful workers, and clock advances.
There is no assumption that a selector always finds a transition. -/
theorem step_revision (d prev x) (h : (step d prev x).outcome = .accepted) :
    ∃ p, (step d prev x).snapshot = some p ∧ p.revision = prev.revision + 1 ∧
      p.revision ≤ maxSafe := by
  have legal := step_sound d prev x
  generalize step d prev x = out at *
  cases legal with
  | incompatible => cases h
  | reject _ hi =>
    have denied := hi.determines
    simp only [unchanged] at h
    rw [h] at denied
    exact False.elim (ingress_ne_accepted _ _ denied)
  | run _ _ _ pub =>
    obtain ⟨t, v, _, bound, _, rfl⟩ := pub.accepted h
    exact ⟨_, rfl, rfl, bound⟩

theorem initialize_revision (d x) (h : (Core.initialize d x).outcome = .accepted) :
    ∃ p, (Core.initialize d x).snapshot = some p ∧ p.revision = 0 := by
  have legal := initialize_sound d x
  generalize Core.initialize d x = out at *
  cases legal with
  | profileMismatch | invalid => cases h
  | run _ _ _ pub =>
    obtain ⟨t, v, _, _, _, rfl⟩ := pub.accepted h
    exact ⟨_, rfl, rfl⟩

/-- Overflow is checked only for an otherwise successful turn. A rejected
envelope or an earlier failure does not turn into a revision overflow. -/
theorem step_overflow {d prev x s cmd t} (hc : compatible? d prev = some s)
    (hi : Turn.ingress s x = .ok cmd) (hr : (Turn.execute cmd).run s = .ok .accepted t)
    (bound : maxSafe ≤ prev.revision) :
    step d prev x = unchanged s (some prev) (.failed .overflow) t.trace := by
  have admission := ingress_sound s x
  rw [hi] at admission
  apply LegalStep.determines
  apply LegalStep.run hc admission ((execute_exact _ _ _).mpr hr)
  apply Publish.overflow
  change maxSafe < prev.revision + 1
  omega

theorem step_failure {d prev x s cmd t e} (hc : compatible? d prev = some s)
    (hi : Turn.ingress s x = .ok cmd) (hr : (Turn.execute cmd).run s = .error e t) :
    step d prev x = unchanged s (some prev) (.failed e) t.trace := by
  have admission := ingress_sound s x
  rw [hi] at admission
  exact (LegalStep.run hc admission ((execute_exact _ _ _).mpr hr) .abort).determines

end Reprise.Proofs
