import Reprise.Proofs.Host.Rules
import Reprise.Proofs.Journal

open Lean Reprise.Runtime
namespace Reprise.Proofs.Host
open DB

variable {s t : DB} {c : Command} {e : Entry} {cause : Json}

theorem accepted_iff (o : Outcome) : (o == .accepted) = true ↔ o = .accepted := by
  cases o <;> simp [BEq.beq, instBEqOutcome.beq]

private theorem published {rev} (h : publishes e rev) :
    e.decision.outcome = .accepted ∧ rev ≤ maxSafe ∧
    (∃ snap, e.decision.snapshot = some snap ∧ snap.revision = rev) ∧
    (∃ p, e.decision.projection = some p ∧ p.revision = rev) := by
  simpa [publishes, accepted_iff, Option.map_eq_some_iff, and_assoc] using h

/-- Single issuer (no forks or migration in this model), complete replayable
    history and agreement of the resident decision, revision and stream cut. -/
structure Sound (s : DB) : Prop where
  nonempty : 0 < s.journal.entries.size
  issuer : ∀ n, s.journal.issuer n = .ok s.journal.writer
  recorded : ∃ cp, Journal.History s.journal s.journal.entries.size (some cp) ∧
    cp.decision = s.last ∧ cp.revision = s.head.revision
  count : s.feed.length = s.head.revision + 1

private theorem recordedAt {j : Runtime.Journal} {prev : Option Checkpoint}
    (issued : j.issuer j.entries.size = .ok j.writer)
    (ok : candidate j.definition (prev.map (·.decision)) j.writer j.entries.size cause = some e) :
    Journal.RecordedAt (j.push e) j.entries.size prev e := by
  unfold candidate at ok
  split at ok <;> try contradiction
  rename_i a hd
  split at ok <;> try contradiction
  rename_i valid
  cases ok
  simp only [Bool.and_eq_true, decide_eq_true_eq] at valid
  have he := Journal.decide_entry hd
  have ht := congrArg Entry.timeline he
  have hc := congrArg Entry.cause he
  simp only [entryOf] at ht hc
  refine ⟨by simp [Runtime.Journal.push], by rw [ht]; exact issued,
    by rw [ht, hc]; exact hd, valid.1.1, by rw [hc]; exact valid.1.2, ?_⟩
  cases hb : Runtime.canonical (toJson e) with
  | ok bytes => exact ⟨bytes, rfl⟩
  | error => rw [hb] at valid; cases valid.2

private theorem acceptedPoint {j : Runtime.Journal} {rev} (ok : publishes e rev) :
    ∃ cp, j.point e = .ok cp ∧ cp.decision = e.decision ∧ cp.revision = rev := by
  obtain ⟨ho, _, ⟨snap, hs, hr⟩, _⟩ := published ok
  simp only [Runtime.Journal.point, hs, ho]
  exact ⟨_, rfl, rfl, hr⟩

theorem installed {d machine input writer} (ok : install c d machine input writer = some s) :
    Sound s ∧ s.head = {} ∧ s.stamp.position = 0 ∧
    s.saved c.key = some ⟨c.canonical, .committed {}⟩ := by
  simp only [install, bind, Option.bind] at ok
  split at ok <;> try contradiction
  split at ok <;> try contradiction
  rename_i a ha
  dsimp only at ok
  split at ok <;> try contradiction
  rename_i pub
  cases ok
  have hp : publishes a 0 := by simpa [guard] using pub
  let j : Runtime.Journal := ⟨machine, d, #[⟨writer, -1⟩], #[], #[]⟩
  have at0 := recordedAt (j := j) (prev := none) (cause := Json.mkObj [("kind", "initialize"),
    ("input", input)]) rfl ha
  obtain ⟨cp, hc, hd, hr⟩ := acceptedPoint (j := j.push a) hp
  obtain ⟨ho, _, _, ⟨p, hv, _⟩⟩ := published hp
  refine ⟨⟨by exact Nat.zero_lt_succ _, ?_, ⟨cp, .push .empty at0 (.accept hc), hd, hr⟩,
    ?_⟩, rfl, rfl, by simp [memo]⟩
  · intro n
    change j.issuer n = .ok writer
    simp [j, Runtime.Journal.issuer, Array.findSomeRev?, show (-1 : Int) < n by omega]
    rfl
  · change ([a].filterMap change).length = 0 + 1
    simp [change, accepted_iff, ho, hv]

theorem prepare_ok (ok : s.prepare cause = some e) :
    candidate s.journal.definition (some s.last) s.journal.writer s.journal.entries.size cause = some e ∧
    (e.decision.outcome = .accepted → publishes e (s.head.revision + 1)) := by
  simp only [prepare, bind, Option.bind] at ok
  split at ok <;> try contradiction
  rename_i a ha
  dsimp only at ok
  split at ok
  · split at ok <;> try contradiction
    rename_i hp
    cases ok
    exact ⟨ha, fun _ => by simpa [guard] using hp⟩
  · rename_i h
    cases ok
    exact ⟨ha, fun he => False.elim (h ((accepted_iff _).mpr he))⟩

theorem recorded_position (ok : s.prepare cause = some e) (hs : Sound s) :
    e.position = s.stamp.position + 1 ∧ e.cause = cause := by
  have ha := (prepare_ok ok).1
  unfold candidate at ha
  split at ha <;> try contradiction
  rename_i hd
  split at ha <;> try contradiction
  cases ha
  have he := Journal.decide_entry hd
  refine ⟨(congrArg Entry.position he).trans ?_, congrArg Entry.cause he⟩
  simp only [stamp, entryOf]
  have hn := hs.nonempty
  omega

theorem Sound.record (hs : Sound s) (ok : s.prepare cause = some e) : Sound (s.record e) := by
  obtain ⟨old, hist, hd, hr⟩ := hs.recorded
  obtain ⟨ha, hp⟩ := prepare_ok ok
  rw [← hd] at ha
  have recd := recordedAt (prev := some old) (hs.issuer _) ha
  have before := hist.weaken e
  have count := hs.count
  unfold feed at count
  unfold DB.record
  split
  · rename_i h
    have pub := hp ((accepted_iff _).mp h)
    obtain ⟨cp, hc, eq, rev⟩ := acceptedPoint (j := s.journal.push e) pub
    obtain ⟨_, _, _, ⟨p, hv, _⟩⟩ := published pub
    refine ⟨by simp [Runtime.Journal.push], hs.issuer, ⟨cp, ?_, eq, rev⟩, ?_⟩
    · simp only [Runtime.Journal.push, Array.size_push]
      exact .push before recd (.accept hc)
    · simp [feed, Runtime.Journal.push, count, show change e = some p by simp [change, h, hv]]
  · rename_i h
    refine ⟨by simp [Runtime.Journal.push], hs.issuer, ⟨old, ?_, hd, hr⟩, ?_⟩
    · simp only [Runtime.Journal.push, Array.size_push]
      exact .push before recd (.refuse (mt (accepted_iff _).mpr h))
    · simp [feed, Runtime.Journal.push, count, show change e = none by simp [change, h]]

/-- Genesis replay recomputes all decisions and compares all evidence, not
    only accepted snapshots. It cannot issue a host transaction. -/
theorem Sound.replay (hs : Sound s) : ∃ cp, cp.decision = s.last ∧
    s.journal.replayFrom none s.journal.entries.size = .ok ⟨s.journal.entries, some cp⟩ := by
  obtain ⟨cp, hist, hd, _⟩ := hs.recorded
  exact ⟨cp, hd, by simpa [Runtime.Journal.replayFrom] using hist.genesis⟩

end Reprise.Proofs.Host
