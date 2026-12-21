import Reprise.Core

open Lean
namespace Reprise.Proofs
open Core

/-- Address the actor before looking at its pending work. The two validators
are premises; neither command execution nor publication is a premise. -/
inductive Admission (s : Draft) (x : Json) : Except Outcome Turn.Command → Prop where
  | outer : readOuter x s.snapshot = .error o → Admission s x (.error o)
  | advance : readOuter x s.snapshot = .ok (.advance to) → Admission s x (.ok (.advance to))
  | missing : readOuter x s.snapshot = .ok (.recorded a v) →
      s.charts.get? a.incarnation = none → Admission s x (.error .invalid)
  | refused : readOuter x s.snapshot = .ok (.recorded a v) →
      s.charts.get? a.incarnation = some c →
      readRecorded v c.definition a.pending = .error o → Admission s x (.error o)
  | deliver : readOuter x s.snapshot = .ok (.recorded a v) →
      s.charts.get? a.incarnation = some c →
      readRecorded v c.definition a.pending = .ok msg →
      Admission s x (.ok (.deliver a.incarnation msg))

theorem Admission.determines {s x r} (h : Admission s x r) : Turn.ingress s x = r := by
  unfold Turn.ingress
  cases h with
  | outer ho | advance ho => rw [ho]; rfl
  | missing ho hc => simp only [ho, bind, Except.bind, hc]; rfl
  | refused ho hc hr | deliver ho hc hr => simp only [ho, bind, Except.bind, hc, hr] <;> rfl

theorem ingress_sound (s x) : Admission s x (Turn.ingress s x) := by
  suffices ∃ r, Admission s x r by
    obtain ⟨r, h⟩ := this
    rw [h.determines]
    exact h
  cases ho : readOuter x s.snapshot with
  | error o => exact ⟨_, .outer ho⟩
  | ok route =>
    cases route with
    | advance to => exact ⟨_, .advance ho⟩
    | recorded a v =>
      cases hc : s.charts.get? a.incarnation with
      | none => exact ⟨_, .missing ho hc⟩
      | some c =>
        cases hr : readRecorded v c.definition a.pending with
        | error o => exact ⟨_, .refused ho hc hr⟩
        | ok msg => exact ⟨_, .deliver ho hc hr⟩

/-- `Except Outcome` doesn't statically exclude an "accepted" refusal. -/
theorem ingress_ne_accepted (s x) : Turn.ingress s x ≠ .error .accepted := by
  intro h
  have legal := ingress_sound s x
  rw [h] at legal
  cases legal with
  | outer ho =>
    unfold readOuter at ho
    repeat' first | split at ho | dsimp only at ho | cases ho
  | refused _ _ hr =>
    unfold readRecorded at hr
    repeat' first | split at hr | unfold resolveWorker at hr | dsimp only at hr | cases hr

theorem correlation_iff (ps id g) :
    (correlate? ps id g).isSome = true ↔
      ∃ p ∈ ps, id = p.id ∧ g = p.generation := by
  simp [correlate?, Array.find?_isSome, correlates]

theorem selected_worker {ps id g p} (h : correlate? ps id g = some p) :
    p ∈ ps ∧ id = p.id ∧ g = p.generation := by
  refine ⟨Array.mem_of_find?_eq_some h, ?_⟩
  have matched := Array.find?_some h
  simpa [correlates] using matched

/-- Generic shape must parse, but no assumptions on the worker-specific
result, receipt or error schemas. An absent pair takes precedence. -/
theorem step_stale {d prev x s a v c id g reply}
    (compat : compatible? d prev = some s)
    (route : readOuter x s.snapshot = .ok (.recorded a v))
    (chart : s.charts.get? a.incarnation = some c)
    (parsed : parseEnvelope v = some (.worker id g reply))
    (old : ∀ p ∈ a.pending, id = p.id → g ≠ p.generation) :
    step d prev x = {
      outcome := .stale, snapshot := some prev,
      projection := (project s prev).toOption } := by
  have miss : correlate? a.pending id g = none := by
    apply Array.find?_eq_none.mpr
    intro p hp
    simp [correlates]
    exact old p hp
  have ingress := (Admission.refused route chart
    (o := .stale) (by simp [readRecorded, parsed, resolveWorker, miss])).determines
  rw [step, compat]
  simp only [ingress]
  rfl

/-- Even in a parallel tree any actual pending pair suffices. Returning the
entire previous snapshot preserves the request, generation and all siblings. -/
theorem step_unknown {d prev x s a v c p}
    (compat : compatible? d prev = some s)
    (route : readOuter x s.snapshot = .ok (.recorded a v))
    (chart : s.charts.get? a.incarnation = some c)
    (pending : p ∈ a.pending)
    (parsed : parseEnvelope v = some (.worker p.id p.generation .unknown)) :
    step d prev x = {
      outcome := .unknown, snapshot := some prev,
      projection := (project s prev).toOption } := by
  have hit := (correlation_iff a.pending p.id p.generation).mpr ⟨p, pending, rfl, rfl⟩
  cases found : correlate? a.pending p.id p.generation with
  | none => simp [found] at hit
  | some worker =>
    have ingress := (Admission.refused route chart
      (o := .unknown) (by simp [readRecorded, parsed, resolveWorker, found])).determines
    rw [step, compat]
    simp only [ingress]
    rfl

/-- Flat booking: a replacement is the only pending request. Neither
success, confirmed failure nor unknown for its old generation can consume it. -/
theorem stale_replacement {d prev x s a v c g reply} {p : Invocation}
    (compat : compatible? d prev = some s)
    (route : readOuter x s.snapshot = .ok (.recorded a v))
    (chart : s.charts.get? a.incarnation = some c)
    (replacement : a.pending = #[p]) (different : g ≠ p.generation)
    (parsed : parseEnvelope v = some (.worker p.id g reply)) :
    step d prev x = {
      outcome := .stale, snapshot := some prev,
      projection := (project s prev).toOption } := by
  apply step_stale compat route chart parsed
  simp [replacement, different]

def workerPair : Delivery → Option (String × Nat)
  | .event _ => none
  | .done name g _ _ | .error name g _ => some (name, g)

/-- A delivered success or confirmed error is backed by a pending pair
on the addressed actor. This derives correlation from actual ingress,
without assuming any envelope parsing or lookup result. -/
theorem delivery_correlated {s x actor msg id g}
    (hi : Turn.ingress s x = .ok (.deliver actor msg))
    (pair : workerPair msg = some (id, g)) :
    ∃ a v, readOuter x s.snapshot = .ok (.recorded a v) ∧
      a.incarnation = actor ∧ ∃ p ∈ a.pending, id = p.id ∧ g = p.generation := by
  have h := ingress_sound s x
  rw [hi] at h
  cases h with
  | deliver route _ hr =>
    refine ⟨_, _, route, rfl, ?_⟩
    unfold readRecorded at hr
    split at hr
    · contradiction
    · unfold resolveWorker at hr
      split at hr
      · contradiction
      · rename_i p hp
        have hit := selected_worker hp
        split at hr <;> try contradiction
        all_goals
          dsimp only at hr
          split at hr <;> try contradiction
          cases hr
          cases pair
          exact ⟨p, hit⟩
    · repeat' first | split at hr | dsimp only at hr | cases hr
      cases pair

end Reprise.Proofs
