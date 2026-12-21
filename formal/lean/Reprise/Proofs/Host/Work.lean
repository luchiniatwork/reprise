import Reprise.Proofs.Host.History

open Lean Reprise.Runtime
namespace Reprise.Proofs.Host
open DB

variable {s t : DB} {e : Entry} {f : Fact} {i : Nat}

theorem current_iff (a b : Stamp) : current a b ↔
    a.epoch = b.epoch ∧ a.revision = b.revision ∧ a.profile = b.profile ∧
    a.fingerprint = b.fingerprint ∧ a.position = b.position := by
  obtain ⟨⟨_, _⟩, _, _, _⟩ := a
  obtain ⟨⟨_, _⟩, _, _, _⟩ := b
  simp [current, and_assoc]

/-- Even a refused attempt invalidates the previous conditional stamp. -/
theorem record_fences (hs : Sound s) (e : Entry) :
    (s.record e).stamp.position = s.stamp.position + 1 ∧
    current s.stamp (s.record e).stamp = false := by
  have hn := hs.nonempty
  have moved : (s.record e).stamp.position = s.stamp.position + 1 := by
    unfold record
    split <;> simp [stamp, Runtime.Journal.push] <;> omega
  refine ⟨moved, ?_⟩
  simp only [current, decide_eq_false_iff_not]
  intro same
  have equal := congrArg Stamp.position same
  omega

/-- A speculative candidate cannot become current again, even across an
    arbitrary sequence of later commits, retries and restarts. -/
theorem lost_condition (hs : Sound s) (later : History (s.record e) t) :
    current s.stamp t.stamp = false := by
  have moved := (record_fences hs e).1
  obtain ⟨suffix, h⟩ := later.extendsDB.log
  have size := congrArg List.length h
  simp only [Array.length_toList, List.length_append] at size
  simp only [current, decide_eq_false_iff_not]
  intro same
  have pos := congrArg Stamp.position same
  simp only [stamp] at pos moved
  omega

/-- No replacement state, effect or projection escapes a refusal. The
    position may have moved; the consumed marker may also have changed. -/
structure Quiet (s t : DB) : Prop where
  head : t.head = s.head
  last : t.last = s.last
  outbox : t.outbox = s.outbox
  feed : t.feed = s.feed

theorem refusal (h : e.decision.outcome ≠ .accepted) : Quiet s (s.record e) := by
  have no := mt (accepted_iff _).mp h
  simp only [record, ite_eq_right no]
  refine ⟨rfl, rfl, ?_, ?_⟩
  · simp [outbox, Runtime.Journal.push, no]
  · simp [feed, Runtime.Journal.push, change, no]

/-- A nonempty intent batch occupies one place, in order, in the same
    commit as its projection. No promise about provider calls is implied. -/
theorem accepted_batch {p : Projection} (h : e.decision.outcome = .accepted)
    (view : e.decision.projection = some p) (work : e.decision.intents.isEmpty = false) :
    (s.record e).outbox = s.outbox ++ [(e.revision.getD 0, e.decision.intents)] ∧
    (s.record e).feed = s.feed ++ [p] := by
  simp [record, accepted_iff, h, outbox, feed, Runtime.Journal.push, work, change, view]

theorem correlated_pending (yes : correlated s.scope s.head.epoch s.work f) :
    f.id.effect.scope = s.scope ∧ f.id.effect.epoch = s.head.epoch ∧
    f.id.effect.actor = f.capture.actor ∧
    ∃ w ∈ s.work, f.capture.timeline = w.timeline ∧ f.capture.actor = w.actor ∧
      f.capture.work.id = w.work.id ∧ f.capture.work.generation = w.work.generation ∧
      f.capture.work.src = w.work.src ∧ (f.capture.work.request == w.work.request) = true := by
  simp [correlated, sameWork, Array.any_eq_true, and_assoc] at yes
  obtain ⟨scope, epoch, actor, n, h, rest⟩ := yes
  exact ⟨scope, epoch, actor, s.work[n], Array.getElem_mem h, rest⟩

theorem fenced (no : ¬correlated s.scope s.head.epoch s.work f) : Quiet s (s.applyFact f) := by
  unfold applyFact
  split
  · exact ⟨rfl, rfl, rfl, rfl⟩
  split
  · exact ⟨rfl, rfl, rfl, rfl⟩
  split
  · exact ⟨rfl, rfl, rfl, rfl⟩
  rename_i e _
  split
  · rename_i h
    have stale : e.decision.outcome = .stale := by
      cases ho : e.decision.outcome <;> simp [no, ho, BEq.beq, instBEqOutcome.beq] at h ⊢
    have q := refusal (s := s) (e := e) (by simp [stale])
    exact ⟨q.head, q.last, q.outbox, q.feed⟩
  · exact ⟨rfl, rfl, rfl, rfl⟩

theorem stale_epoch (old : f.id.effect.epoch ≠ s.head.epoch) : s.applyFact f = s.mark f := by
  simp [applyFact, old]

/-- The slot may still exist and the id/request may be identical. There is
    no pending invocation on the removed incarnation, not even in a sibling. -/
theorem stale_incarnation (gone : ∀ w ∈ s.work, f.capture.actor ≠ w.actor) :
    Quiet s (s.applyFact f) := by
  apply fenced
  intro matched
  obtain ⟨_, _, _, w, mem, _, eq, _⟩ := correlated_pending matched
  exact gone w mem eq

theorem stale_drain (atIndex : s.inbox[i]? = some f)
    (no : ¬correlated s.scope s.head.epoch s.work f) : Quiet s (s.drain i) := by
  simp only [drain, atIndex]
  split
  · exact ⟨rfl, rfl, rfl, rfl⟩
  exact fenced no

/-- First durable evidence wins per (effect, provider event). The full
    original row remains available even after a stale delivery and restart. -/
theorem late_evidence (fresh : ∀ g ∈ s.inbox, g.id ≠ f.id)
    (later : History (s.receive f) t) : f ∈ t.inbox := by
  apply later.extendsDB.evidence
  unfold receive
  split
  · rename_i present
    obtain ⟨g, mem, eq⟩ := List.any_eq_true.mp present
    exact False.elim (fresh g mem (of_decide_eq_true eq))
  · simp

theorem duplicate_fact {g : Fact} (seen : f ∈ s.inbox) (same : f.id = g.id)
    (later : History s t) : t.receive g = t := by
  exact ite_eq_left (List.any_eq_true.mpr ⟨f, later.extendsDB.evidence seen, decide_eq_true same⟩)

theorem consumed_once (used : f.id ∈ s.consumed) (later : History s t)
    (atIndex : t.inbox[i]? = some f) : t.drain i = t := by
  simp [drain, atIndex, later.extendsDB.used used]

/-- Every journaled inbox turn, even an unknown/refusal, commits its
    consumed marker. Look the same row up again at any index after restart. -/
theorem applied_once {j : Nat} (row : s.inbox[i]? = some f)
    (recorded : (s.drain i).stamp.position ≠ s.stamp.position)
    (later : History (s.drain i) t) (again : t.inbox[j]? = some f) : t.drain j = t := by
  apply consumed_once _ later again
  simp only [drain, row] at recorded ⊢
  split
  · assumption
  · rename_i fresh
    rw [ite_eq_right fresh] at recorded
    unfold applyFact at recorded ⊢
    split
    · simp [mark]
    rename_i localRow
    rw [ite_eq_right localRow] at recorded
    split
    · rename_i err; simp [err] at recorded
    rename_i ok
    simp only [ok] at recorded
    split
    · rename_i missing; simp [missing] at recorded
    split <;> simp [mark]

end Reprise.Proofs.Host
