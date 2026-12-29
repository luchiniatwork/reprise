import Reprise.Proofs.Journal
import Reprise.Runtime.Decision

open Lean
namespace Reprise.Proofs.Fork
open Reprise.Runtime Reprise.Runtime.Journal Reprise.Proofs.Journal

variable {j b : Journal} {p n : Nat} {id : String} {e : Entry} {s : Snapshot}
  {x : Json} {i : Ingress} {cp : Checkpoint}

theorem branch_writer : (j.branch p n id).writer = id := by
  simp [branch, writer]

theorem branch_entry {k : Nat} (h : k ≤ p) :
    (j.branch p n id).entries[k]? = j.entries[k]? := by
  simp only [branch, Array.getElem?_extract]
  split
  · simp
  · exact (Array.getElem?_eq_none (by omega)).symm

theorem branch_end : (j.branch p n id).entries.size ≤ p + 1 := by
  simp [branch, Array.size_extract]
  omega

theorem pending_iff {ref : Effect} :
    ref ∈ pending s id ↔ ref.timeline = id ∧
      ∃ a ∈ s.actors, ref.actor = a.incarnation ∧ ref.work ∈ a.pending := by
  cases ref
  simp [pending, Array.mem_flatMap, Array.mem_map, eq_comm]
  constructor
  · rintro ⟨a, ha, w, hw, eq, act, rfl⟩
    exact ⟨eq, a, ha, act, hw⟩
  · rintro ⟨eq, a, ha, act, hw⟩
    exact ⟨a, ha, _, hw, eq, act, rfl⟩

/-- A branch keeps the exact boundary decision, including timers, counters
and captured requests, but regenerates all references in its own namespace. -/
theorem branch_checkpoint
    (index : j.positions[n]? = some p) (stored : j.entries[p]? = some e)
    (pointed : j.point e = .ok cp) (snap : cp.decision.snapshot = some s) :
    (j.branch p n id).checkpoint n =
      .ok { cp with timeline := id, pending := pending s id } := by
  obtain ⟨s₀, hs, ho, rfl⟩ := point_ok pointed
  change e.decision.snapshot = some s at snap
  cases Option.some.inj (snap.symm.trans hs)
  have idx : (j.branch p n id).positions[n]? = some p := by
    have hn := (Array.getElem?_eq_some_iff.mp index).1
    simp only [branch, Array.getElem?_extract, Nat.zero_add, index]
    rw [ite_eq_left (by omega)]
  simp only [checkpoint, idx, branch_entry (Nat.le_refl p), stored, point, hs, ho, branch_writer]
  rfl

theorem fork_ok {revision fresh family}
    (h : j.fork revision fresh family = .ok b) :
    ∃ c name, j.at revision = .ok c ∧ b = j.branch c.position c.revision name ∧
      (∀ part ∈ j.lineage, part.timeline ≠ name) := by
  simp only [fork, bind, Except.bind] at h
  split at h <;> try cases h
  split at h <;> try cases h
  split at h <;> cases h
  rename_i name _ fresh
  refine ⟨_, name, by assumption, rfl, ?_⟩
  intro part member
  obtain ⟨k, hk, rfl⟩ := Array.mem_iff_getElem.mp member
  simpa using Array.any_eq_false.mp (Bool.or_eq_false_iff.mp (Bool.eq_false_iff.mpr fresh)).2 k hk

theorem observed_foreign {d old writer}
    (ingress : checkIngress x = .ok i)
    (foreign : i.timeline ≠ writer)
    (snap : old.snapshot = some s) :
    observedStep d old writer x =
      .ok ({ old with outcome := .stale, trace := #[], intents := #[] }, #[]) := by
  simp [observedStep, ingress, snap, disposition, foreign, bind, Except.bind, pure, Except.pure]

theorem foreign_step {d old writer}
    (ingress : checkIngress x = .ok i)
    (foreign : i.timeline ≠ writer)
    (snap : old.snapshot = some s) :
    Runtime.step d old writer x =
      .ok { old with outcome := .stale, trace := #[], intents := #[] } := by
  simp [Runtime.step, observed_foreign ingress foreign snap, Except.map]

/-- The successful fork's writer differs even at a repeated fork position.
No worker-specific checks are needed after successful ingress parsing. -/
theorem fork_rejects_source {revision fresh family part ref} {old : Decision}
    (forked : j.fork revision fresh family = .ok b)
    (source : j.lineage.back? = some part)
    (inherited : ref ∈ pending s j.writer)
    (ingress : checkIngress x = .ok i) (fromRef : i.timeline = ref.timeline)
    (snap : old.snapshot = some s) :
    ref ∉ pending s b.writer ∧
    Runtime.step b.definition old b.writer x =
      .ok { old with outcome := .stale, trace := #[], intents := #[] } := by
  obtain ⟨c, name, _, rfl, unused⟩ := fork_ok forked
  obtain ⟨parts, hparts⟩ := Array.back?_eq_some_iff.mp source
  have distinct := unused part (by simp [hparts])
  have ne : ref.timeline ≠ (j.branch c.position c.revision name).writer := by
    rw [branch_writer, (pending_iff.mp inherited).1]
    simpa [writer, source] using distinct
  exact ⟨fun h => ne (pending_iff.mp h).1, foreign_step ingress (fromRef ▸ ne) snap⟩

theorem append_foreign {old : Decision}
    (head : j.head? = some old) (snap : old.snapshot = some s)
    (accepted : old.outcome = .accepted) (settledHead : settled old)
    (nonempty : j.entries.size ≠ 0)
    (data : checkData x = .ok ()) (recorded : (J.field? x "recorded").isSome)
    (ingress : checkIngress x = .ok i) (foreign : i.timeline ≠ j.writer) :
    let stale := entryOf j.writer j.entries.size x
      { old with outcome := .stale, trace := #[], intents := #[] }
    j.append x = .ok (stale, { j with entries := j.entries.push stale }) := by
  have hs : settled { old with outcome := .stale, trace := #[], intents := #[] } = true :=
    settledHead
  simp only [Journal.append, head, Runtime.decide, observedDecide, data, bind, Except.bind, observedTurn, accepted,
    recorded, show (Outcome.accepted == Outcome.accepted && true) = true by rfl,
    observed_foreign ingress foreign snap, hs, pure, Except.pure, Except.map,
    beq_eq_false_iff_ne.mpr nonempty, Bool.false_eq_true, ↓reduceIte]
  rfl

end Reprise.Proofs.Fork
