import Reprise.Proofs.Host.Recording

open Lean Reprise.Runtime
namespace Reprise.Proofs.Host
open DB

variable {s t u : DB} {c : Command} {f : Fact} {e : Entry} {cause event : Json}
  {auth : Bool} {r : Reply} {old : Saved}

/-- Relational invariant accumulated across an arbitrary finite schedule. -/
structure Extends (s t : DB) : Prop where
  scope : t.scope = s.scope
  epoch : t.head.epoch = s.head.epoch
  mono : s.head.revision ≤ t.head.revision
  retained : ∀ {k v}, s.saved k = some v → t.saved k = some v
  evidence : ∀ {f}, f ∈ s.inbox → f ∈ t.inbox
  used : ∀ {id}, id ∈ s.consumed → id ∈ t.consumed
  log : ∃ suffix, t.journal.entries.toList = s.journal.entries.toList ++ suffix
  sound : Sound s → Sound t

private theorem Sound.copy (h : Sound s) (saved inbox consumed) :
    Sound { s with saved, inbox, consumed } := ⟨h.nonempty, h.issuer, h.recorded, h.count⟩

namespace Extends

theorem refl (s) : Extends s s :=
  ⟨rfl, rfl, Nat.le_refl _, id, id, id, ⟨[], by simp⟩, id⟩

theorem trans (a : Extends s t) (b : Extends t u) : Extends s u := by
  obtain ⟨x, hx⟩ := a.log
  obtain ⟨y, hy⟩ := b.log
  exact ⟨b.scope.trans a.scope, b.epoch.trans a.epoch, Nat.le_trans a.mono b.mono,
    fun h => b.retained (a.retained h), fun h => b.evidence (a.evidence h),
    fun h => b.used (a.used h), ⟨x ++ y, by rw [hy, hx, List.append_assoc]⟩, b.sound ∘ a.sound⟩

theorem memo (a : Extends s t) (fresh : t.saved c.key = none) (r : Reply) :
    Extends s (t.memo c r) := by
  refine ⟨a.scope, a.epoch, a.mono, ?_, a.evidence, a.used, a.log, fun h => (a.sound h).copy _ _ _⟩
  intro key value prior
  have kept := a.retained prior
  have ne : key ≠ c.key := by intro eq; rw [eq, fresh] at kept; contradiction
  simp [DB.memo, ne, kept]

theorem record (ok : s.prepare cause = some e) : Extends s (s.record e) := by
  have sound := fun hs : Sound s => hs.record ok
  unfold DB.record at *
  split <;> refine ⟨rfl, rfl, by simp, id, id, id, ⟨[e], by simp [Runtime.Journal.push]⟩, ?_⟩
  all_goals simpa [*] using sound

theorem mark (a : Extends s t) (f : Fact) : Extends s (t.mark f) :=
  ⟨a.scope, a.epoch, a.mono, a.retained, a.evidence,
    fun h => List.mem_cons_of_mem _ (a.used h), a.log, fun h => (a.sound h).copy _ _ _⟩

theorem applyFact (s : DB) (f : Fact) : Extends s (s.applyFact f) := by
  unfold DB.applyFact
  split
  · exact (refl s).mark f
  split
  · exact refl s
  split
  · exact refl s
  rename_i ok
  split
  · exact (record ok).mark f
  · exact (refl s).mark f

end Extends

private theorem to_send {v} (h : route auth c v (some s.head) = .send) :
    v = none ∧ c.expected = some s.head := by
  unfold route at h
  split at h <;> try contradiction
  split at h <;> try contradiction
  split at h <;> try contradiction
  split at h <;> try contradiction
  exact ⟨rfl, by grind⟩

private theorem to_reserve {v} (h : route auth c v (some s.head) = .reserve r) : v = none := by
  cases v with
  | none => rfl
  | some => unfold route at h; split at h <;> contradiction

def Reply.durable : Reply → Prop
  | .committed _ | .rejected .. | .conflict _ | .exists => True
  | _ => False

/-- A transition that advances the root must check its *public* head. The
    winning result is durable in that very transition. A cached committed
    reply, even a very old one, is not itself an advance. -/
structure Submitted (s : DB) (c : Command) (result : DB × Reply) : Prop where
  extendsDB : Extends s result.1
  winner : s.head.revision < result.1.head.revision →
    c.expected = some s.head ∧ result.1.head.revision = s.head.revision + 1 ∧
    result.2 = .committed result.1.head ∧
    result.1.saved c.key = some ⟨c.canonical, result.2⟩
  saved : result.2.durable → result.1.saved c.key = some ⟨c.canonical, result.2⟩

private theorem unchanged (r : Reply)
    (saved : r.durable → s.saved c.key = some ⟨c.canonical, r⟩) : Submitted s c (s, r) :=
  ⟨.refl s, fun h => False.elim (Nat.lt_irrefl _ h), saved⟩

private theorem written (fresh : t.saved c.key = none) (ext : Extends s t) (r : Reply)
    (advance : s.head.revision < t.head.revision →
      c.expected = some s.head ∧ t.head.revision = s.head.revision + 1 ∧ r = .committed t.head) :
    Submitted s c (t.memo c r, r) := by
  have kept : (t.memo c r).saved c.key = some ⟨c.canonical, r⟩ := by simp [DB.memo]
  refine ⟨ext.memo fresh r, fun h => ?_, fun _ => kept⟩
  obtain ⟨a, b, d⟩ := advance h
  exact ⟨a, b, d, kept⟩

theorem submitted (s : DB) (auth c event) : Submitted s c (s.submit auth c event) := by
  unfold submit
  split
  · exact unchanged _ False.elim
  split
  · rename_i r h
    apply unchanged
    unfold route at h
    split at h
    · cases h; exact False.elim
    split at h
    · rename_i old saved
      split at h
      · rename_i eq; cases h; intro _; rw [saved, ← eq]
      · cases h; exact False.elim
    · split at h <;> try contradiction
      split at h <;> contradiction
  · rename_i r h
    exact written (to_reserve h) (.refl s) r (fun h => False.elim (Nat.lt_irrefl _ h))
  · exact unchanged _ False.elim
  rename_i h
  obtain ⟨fresh, expected⟩ := to_send h
  split
  · exact unchanged _ False.elim
  rename_i e ok
  have ext := Extends.record ok
  have absent : (s.record e).saved c.key = none := by unfold record; split <;> exact fresh
  dsimp only
  split
  · rename_i ho
    apply written absent ext
    simp [record, accepted_iff, ho, expected]
  · apply written absent ext; simp [record, accepted_iff, *]
  · apply written absent ext; simp [record, accepted_iff, *]
  · apply written absent ext; simp [record, accepted_iff, *]
  · exact unchanged _ False.elim

theorem Step.extendsDB (h : Step s t) : Extends s t := by
  cases h with
  | crash => exact .refl _
  | client => exact (submitted _ _ _ _).extendsDB
  | provider =>
    unfold receive
    split
    · exact .refl _
    · exact ⟨rfl, rfl, Nat.le_refl _, id, fun h => List.mem_cons_of_mem _ h,
        id, ⟨[], by simp⟩, fun h => h.copy _ _ _⟩
  | restartInput =>
    unfold drain
    split
    · exact .refl _
    split
    · exact .refl _
    · exact .applyFact _ _
  | clock =>
    unfold tick
    split
    · exact .refl _
    · exact .record (by assumption)

theorem History.extendsDB (h : History s t) : Extends s t := by
  induction h with
  | start => exact .refl _
  | next _ step ih => exact ih.trans step.extendsDB

theorem History.preserved (h : History s t) (hs : Sound s) : Sound t := h.extendsDB.sound hs

theorem single_winner {a b : Command} {x y : Json} {ha hb : Bool}
    (same : a.expected = b.expected)
    (won : s.head.revision < (s.submit ha a x).1.head.revision)
    (later : History (s.submit ha a x).1 t) :
    (t.submit hb b y).1.head.revision = t.head.revision := by
  have second := submitted t hb b y
  apply Nat.le_antisymm _ second.extendsDB.mono
  apply Nat.le_of_not_gt
  intro advanced
  have eq := ((submitted s ha a x).winner won).1.symm.trans
    (same.trans (second.winner advanced).1)
  have headEq := congrArg Head.revision (Option.some.inj eq)
  have le := later.extendsDB.mono
  omega

theorem booking_r2 {a b : Command} {x y : Json}
    (phone : a.expected = some ⟨1, 2⟩) (laptop : b.expected = some ⟨1, 2⟩)
    (won : s.head.revision < (s.submit true a x).1.head.revision)
    (later : History (s.submit true a x).1 t) :
    (s.submit true a x).1.head.revision = 3 ∧
    (t.submit true b y).1.head.revision = t.head.revision := by
  obtain ⟨h, rev, _⟩ := (submitted s true a x).winner won
  rw [Option.some.inj (h.symm.trans phone)] at rev
  exact ⟨rev, single_winner (phone.trans laptop.symm) won later⟩

/-- Equality of the entire DB includes the inbox, outbox, log and feed. -/
theorem retry (h : History s t) (scope : c.key.scope = s.scope)
    (saved : s.saved c.key = some ⟨c.canonical, r⟩) :
    t.submit true c event = (t, r) := by
  simp [submit, h.extendsDB.scope, scope, h.extendsDB.retained saved, route]

theorem retry_after_submit (scope : c.key.scope = s.scope)
    (committed : (s.submit true c event).2.durable)
    (later : History (s.submit true c event).1 t) :
    t.submit true c event = (t, (s.submit true c event).2) := by
  have initial := submitted s true c event
  exact retry later (scope.trans initial.extendsDB.scope.symm) (initial.saved committed)

/-- A different, still fresh key receives a durable conflict, not even a
    rejected interpreter attempt. The loser may arrive many turns later. -/
theorem loser_conflict {a b : Command} {x y : Json}
    (same : a.expected = b.expected) (won : s.head.revision < (s.submit true a x).1.head.revision)
    (later : History (s.submit true a x).1 t) (scope : b.key.scope = t.scope)
    (fresh : t.saved b.key = none) :
    t.submit true b y = (t.memo b (.conflict t.head), .conflict t.head) := by
  have expected := same.symm.trans ((submitted s true a x).winner won).1
  have lt := Nat.lt_of_lt_of_le won later.extendsDB.mono
  have ne : s.head ≠ t.head := fun eq => Nat.ne_of_lt lt (congrArg Head.revision eq)
  simp [submit, scope, route, fresh, expected, ne]

theorem reused (h : History s t) (scope : c.key.scope = s.scope)
    (saved : s.saved c.key = some old) (different : old.canonical ≠ c.canonical) :
    t.submit true c event = (t, .idReused) := by
  simp [submit, h.extendsDB.scope, scope, h.extendsDB.retained saved, route, different]

theorem revoked (scope : c.key.scope = s.scope) :
    s.submit false c event = (s, .forbidden) := by simp [submit, scope, route]

end Reprise.Proofs.Host
