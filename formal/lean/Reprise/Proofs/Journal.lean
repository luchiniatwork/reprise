import Reprise.Runtime.Journal
import Reprise.Runtime.Decision

open Lean
namespace Reprise.Proofs.Journal
open Reprise.Runtime Reprise.Runtime.Journal

variable {xs : Array Entry} {j : Journal} {p n m : Nat} {r t : Replay} {cp : Checkpoint}

/-- Previously accumulated evidence cannot affect the next verification or
its failure. In particular there is no dispatch of accumulated intents. -/
def prepend (xs : Array Entry) (s : Replay) : Replay :=
  { s with entries := xs ++ s.entries }

theorem replayStep_prepend (xs : Array Entry) :
    j.replayStep (prepend xs r) p = (j.replayStep r p).map (prepend xs) := by
  unfold replayStep
  cases j.entries[p]? with
  | none => rfl
  | some e =>
    simp only [prepend, bind, Except.bind]
    cases j.verify (r.checkpoint.map (·.decision)) p (toJson e) with
    | error => rfl
    | ok a =>
      simp only [extend, bind, Except.bind]
      split
      · cases j.point a <;> simp only [Functor.map, Except.map, pure, Except.pure, prepend, Array.append_push]
      · simp only [Except.map, pure, Except.pure, prepend, Array.append_push]

theorem replayN_prepend (xs : Array Entry) :
    j.replayN p (prepend xs r) n = (j.replayN p r n).map (prepend xs) := by
  induction n generalizing p r with
  | zero => rfl
  | succ n ih =>
    rw [replayN, replayStep_prepend, replayN]
    cases j.replayStep r p with
    | error => rfl
    | ok a => exact ih

theorem replayN_continue (h : j.replayN p r n = .ok t) (m : Nat) :
    j.replayN p r (n + m) = j.replayN (p + n) t m := by
  induction n generalizing p r with
  | zero => simp [replayN] at h; simp [h]
  | succ n ih =>
    rw [Nat.succ_add, replayN]
    rw [replayN] at h
    cases hs : j.replayStep r p with
    | error e => simp [hs] at h
    | ok a =>
      simp only [hs] at h ⊢
      rw [ih h, Nat.add_right_comm p 1 n]
      rfl

/-- Resume exactly after an accepted prefix. This law also covers divergence:
both runs stop at the same error, with the same evidence. -/
theorem replayFrom_resume (h : j.replayN 0 {} (cp.position + 1) = .ok ⟨xs, some cp⟩)
    (bound : cp.position < n) :
    j.replayFrom none n = (j.replayFrom (some cp) n).map (prepend xs) := by
  simp [replayFrom, show ¬ n < cp.position + 1 by omega]
  have eq := replayN_continue h (n - (cp.position + 1))
  simp only [Nat.zero_add, Nat.add_sub_of_le bound] at eq
  rw [eq]
  simpa [prepend] using replayN_prepend (j := j) (p := cp.position + 1)
    (n := n - (cp.position + 1)) (r := { checkpoint := some cp }) xs

theorem compareEvidence_iff {cause a b : Json} {path : String} {prior : Option Snapshot} :
    compareEvidence p cause path a b prior = .ok () ↔
      ∃ bytes, canonical a = .ok bytes ∧ canonical b = .ok bytes := by
  simp only [compareEvidence, bind, Except.bind]
  cases canonical a <;> cases canonical b <;>
    simp [pure, Except.pure]
  split <;> constructor
  all_goals
    first
    | (intro h; exact Classical.byContradiction (fun ne => nomatch h (Ne.symm ne)))
    | (intro h ne; exact False.elim (ne h.symm))

theorem safeNat_encode {x : Nat} (h : x ≤ maxSafe) :
    J.safeNat (toJson x) = .ok x := by
  change J.safeNat (.num ⟨x, 0⟩) = .ok x
  cases x with
  | zero => rfl
  | succ n =>
    simp [J.safeNat, J.safeInt, Json.getNum?, bind, Except.bind, pure, Except.pure,
      show (n : Int) + 1 ≠ 0 by omega, show ((n : Int) + 1).natAbs ≤ maxSafe by omega,
      show ¬(n : Int) + 1 < 0 by omega]
    <;> omega

theorem checkpoint_revision (c : Checkpoint) :
    field (toJson c) "revision" = toJson c.revision := by rfl

theorem entry_cause (a : Entry) :
    field (toJson a) "cause" = a.cause := by rfl

theorem entry_position (a : Entry) :
    J.counter (toJson a) "position" = J.safeNat (toJson a.position) := by rfl

variable {v : Json} {a : Entry}

theorem point_ok (h : j.point a = .ok cp) :
    ∃ s, a.decision.snapshot = some s ∧ a.decision.outcome = .accepted ∧
      cp = ⟨a.position, j.writer, j.definition.profile, s.revision, a.decision, pending s j.writer⟩ := by
  unfold point at h
  cases hs : a.decision.snapshot with
  | none => rw [hs] at h; cases h
  | some s =>
    refine ⟨s, rfl, ?_⟩
    rw [hs] at h
    cases ho : a.decision.outcome <;> rw [ho] at h <;> cases h
    exact ⟨rfl, rfl⟩

theorem checkpoint_ok (h : j.checkpoint n = .ok cp) :
    ∃ i e, j.positions[n]? = some i ∧ j.entries[i]? = some e ∧ j.point e = .ok cp := by
  unfold checkpoint at h
  cases hi : j.positions[n]? with
  | none => rw [hi] at h; cases h
  | some i =>
    rw [hi] at h
    dsimp only at h
    cases he : j.entries[i]? <;> rw [he] at h
    · cases h
    · exact ⟨i, _, rfl, he, h⟩

/-- No deserialized decision is trusted. The returned value is an indexed,
accepted local point, with matching canonical evidence for the entire object. -/
theorem checkBoundary_ok (h : j.checkBoundary v = .ok cp) :
    ∃ rev bytes, j.checkpoint rev = .ok cp ∧ canonical v = .ok bytes ∧
      canonical (toJson cp) = .ok bytes := by
  simp only [checkBoundary, bind, Except.bind, Journal.«at»] at h
  split at h <;> try cases h
  cases hn : J.safeNat (field v "revision") with
  | error => rw [hn] at h; cases h
  | ok n =>
    rw [hn] at h
    dsimp only at h
    cases hp : j.checkpoint n with
    | error => rw [hp] at h; cases h
    | ok c =>
      rw [hp] at h
      dsimp only at h
      split at h <;> try cases h
      split at h <;> cases h
      obtain ⟨bytes, ha, hb⟩ := compareEvidence_iff.mp (by assumption)
      exact ⟨n, bytes, hp, ha, hb⟩

/-- Actual ToJson → checkBoundary round trip, with safe counters, an
addressable position and a canonicalizable value, not a parser assumption. -/
theorem checkpoint_roundtrip {bytes}
    (localPoint : j.checkpoint cp.revision = .ok cp)
    (safe : cp.revision ≤ maxSafe) (present : j.entries[cp.position]? = some a)
    (serial : canonical (toJson cp) = .ok bytes) :
    j.checkBoundary (toJson cp) = .ok cp := by
  have equal : compareEvidence cp.position a.cause "/checkpoint" (toJson cp) (toJson cp)
      (j.priorSnapshot cp.position) = .ok () :=
    compareEvidence_iff.mpr ⟨bytes, serial, serial⟩
  have obj : (toJson cp).getObj?.isOk = true := by rfl
  simp only [checkBoundary, obj, checkpoint_revision, Journal.«at», safeNat_encode safe,
    bind, Except.bind, pure, Except.pure, localPoint, present, equal, ↓reduceIte]

/-- Recording invariants at one position, independent of the replay fold:
an actual decision from the prior accepted head and the original issuer,
with an object cause and representable evidence. -/
structure RecordedAt (j : Journal) (p : Nat) (prev : Option Checkpoint) (e : Entry) : Prop where
  stored : j.entries[p]? = some e
  issuer : j.issuer p = .ok e.timeline
  produced : Runtime.decide j.definition (prev.map (·.decision)) e.timeline p e.cause = .ok e
  safe : p ≤ maxSafe
  object : e.cause.getObj?.isOk
  serial : ∃ bytes, canonical (toJson e) = .ok bytes

variable {prev last : Option Checkpoint}

theorem decide_entry {d old id x} (h : Runtime.decide d old id p x = .ok a) :
    a = entryOf id p x a.decision := by
  simp only [Runtime.decide, observedDecide, bind, Except.bind] at h
  split at h <;> try cases h
  split at h <;> try cases h
  split at h <;> cases h
  rfl

theorem RecordedAt.position (h : RecordedAt j p prev a) : a.position = p :=
  congrArg Entry.position (decide_entry h.produced)

theorem RecordedAt.verify (h : RecordedAt j p prev a) :
    j.verify (prev.map (·.decision)) p (toJson a) = .ok a := by
  obtain ⟨bytes, hb⟩ := h.serial
  have same : compareEvidence p a.cause "" (toJson a) (toJson a)
      ((prev.map (·.decision)).bind (·.snapshot)) = .ok () :=
    compareEvidence_iff.mpr ⟨bytes, hb, hb⟩
  simp [Journal.verify, entry_cause, entry_position, h.position, safeNat_encode h.safe,
    Except.toOption, h.object, bind, Except.bind, pure, Except.pure, h.issuer, h.produced, same]

/-- The checkpoint only moves on acceptance; every other outcome is still
a recorded position, including failures and trailing foreign replies. -/
inductive Next (j : Journal) (e : Entry) (prev : Option Checkpoint) : Option Checkpoint → Prop where
  | accept {cp : Checkpoint} : j.point e = .ok cp → Next j e prev (some cp)
  | refuse : e.decision.outcome ≠ .accepted → Next j e prev prev

inductive History (j : Journal) : Nat → Option Checkpoint → Prop where
  | empty : History j 0 none
  | push {p : Nat} {prev : Option Checkpoint} {e : Entry} {last : Option Checkpoint} :
      History j p prev → RecordedAt j p prev e → Next j e prev last →
      History j (p + 1) last

theorem Next.extend (h : Next j a prev last) :
    j.extend ⟨xs, prev⟩ a = .ok ⟨xs.push a, last⟩ := by
  cases h with
  | accept ha =>
    obtain ⟨_, _, ho, _⟩ := point_ok ha
    simp only [Journal.extend, ho, ha]
    rfl
  | refuse ne =>
    unfold Journal.extend
    cases ho : a.decision.outcome <;> first | contradiction | rfl

theorem History.genesis (h : History j n last) :
    j.replayN 0 {} n = .ok ⟨j.entries.extract 0 n, last⟩ := by
  induction h with
  | empty => simp [replayN]
  | @push p prev e last _ atP next ih =>
    obtain ⟨lt, he⟩ := Array.getElem?_eq_some_iff.mp atP.stored
    rw [replayN_continue ih 1, Nat.zero_add, Array.extract_succ_right (by omega) lt, he]
    have step : j.replayStep ⟨j.entries.extract 0 p, prev⟩ p =
        .ok ⟨(j.entries.extract 0 p).push e, last⟩ := by
      simp only [replayStep, atP.stored, atP.verify, bind, Except.bind]
      exact next.extend
    rw [replayN, step]
    rfl

theorem History.take (h : History j n last) (le : m ≤ n) :
    ∃ head, History j m head := by
  induction h with
  | empty =>
    obtain rfl : m = 0 := by omega
    exact ⟨_, .empty⟩
  | @push p prev e last h recd next ih =>
    by_cases eq : m = p + 1
    · subst m; exact ⟨_, .push h recd next⟩
    exact ih (by omega)

theorem History.point_at (h : History j n last) (lt : p < n)
    (stored : j.entries[p]? = some a) (accepted : j.point a = .ok cp) :
    cp.position = p ∧ History j (p + 1) (some cp) := by
  obtain ⟨head, hist⟩ := h.take (m := p + 1) lt
  cases hist with
  | push before recd _ =>
    have eq := Option.some.inj (recd.stored.symm.trans stored)
    subst a
    obtain ⟨_, _, _, hc⟩ := point_ok accepted
    exact ⟨by rw [hc]; exact recd.position, .push before recd (.accept accepted)⟩

theorem History.boundary (h : History j j.entries.size last)
    (checked : j.checkBoundary v = .ok cp) :
    cp.position < j.entries.size ∧ History j (cp.position + 1) (some cp) := by
  obtain ⟨_, _, hp, _⟩ := checkBoundary_ok checked
  obtain ⟨i, _, _, he, ha⟩ := checkpoint_ok hp
  have hi := (Array.getElem?_eq_some_iff.mp he).1
  obtain ⟨eq, hist⟩ := h.point_at hi he ha
  rw [eq]
  exact ⟨hi, hist⟩

/-- A trusted internal cursor may cut even after a refusal. Its position m
is the number of attempts, not one plus the last accepted position. -/
theorem History.resumeN (h : History j n last)
    (cut : History j m prev) (le : m ≤ n) :
    j.replayN m { checkpoint := prev } (n - m) =
      .ok ⟨j.entries.extract m n, last⟩ := by
  have whole := replayN_continue cut.genesis (n - m)
  rw [Nat.add_sub_of_le le, Nat.zero_add, h.genesis] at whole
  have acc := replayN_prepend (j := j) (p := m) (n := n - m)
    (r := { checkpoint := prev }) (j.entries.extract 0 m)
  simp only [prepend, Array.append_empty] at acc
  rw [acc] at whole
  cases he : j.replayN m { checkpoint := prev } (n - m) with
  | error err => rw [he] at whole; cases whole
  | ok s =>
    rw [he] at whole
    obtain ⟨es, ck⟩ := s
    simp only [Except.map, prepend, Except.ok.injEq, Replay.mk.injEq] at whole
    obtain ⟨eq, rfl⟩ := whole
    have chunks : j.entries.extract 0 m ++ j.entries.extract m n =
        j.entries.extract 0 n := by
      rw [Array.extract_append_extract, Nat.zero_min, Nat.max_eq_right le]
    have both := congrArg Array.toList (chunks.trans eq)
    simp only [Array.toList_append, List.append_cancel_left_eq, Array.toList_inj] at both
    rw [both]

/-- Public checkpoints cut at the acceptance itself, retaining all refusals
after it. The stop is exclusive and need not be an accepted boundary. -/
theorem History.suffix (h : History j n last)
    (cut : History j (cp.position + 1) (some cp)) (lt : cp.position < n) :
    j.replayFrom (some cp) n =
      .ok ⟨j.entries.extract (cp.position + 1) n, last⟩ := by
  simpa [replayFrom, show ¬ n < cp.position + 1 by omega] using h.resumeN cut lt

/-- Cut and stop are independent: stop need not itself be an acceptance. -/
theorem History.checked_suffix (h : History j j.entries.size last)
    (checked : j.checkBoundary v = .ok cp)
    (lt : cp.position < n) (le : n ≤ j.entries.size) :
    ∃ head, j.replayFrom none n = .ok ⟨j.entries.extract 0 n, head⟩ ∧
      j.replayFrom (some cp) n = .ok ⟨j.entries.extract (cp.position + 1) n, head⟩ := by
  obtain ⟨head, hist⟩ := h.take le
  exact ⟨head, by simpa [replayFrom] using hist.genesis, hist.suffix (h.boundary checked).2 lt⟩

theorem History.replay_to_end {interval}
    (h : History j j.entries.size last)
    (data : checkData interval = .ok ()) (obj : interval.getObj?.isOk)
    (opts : keys interval [] ["from", "to"])
    (start : J.field? interval "from" = some v) (stop : J.field? interval "to" = none)
    (checked : j.checkBoundary v = .ok cp) :
    j.replay interval =
      .ok ⟨j.entries.extract (cp.position + 1) j.entries.size, last⟩ := by
  obtain ⟨lt, cut⟩ := h.boundary checked
  simp only [replay, data, bind, Except.bind, pure, Except.pure, obj, opts, ↓reduceIte,
    start, stop, Option.mapM, checked]
  exact h.suffix cut lt

theorem History.entry_at {i : Nat}
    (h : History j j.entries.size last)
    (checked : j.checkBoundary v = .ok cp)
    (resumed : j.replayFrom (some cp) j.entries.size = .ok t)
    (lt : cp.position < i) (hi : i < j.entries.size) :
    t.entries[i - (cp.position + 1)]? = j.entries[i]? ∧ t.checkpoint = last := by
  obtain ⟨bound, cut⟩ := h.boundary checked
  cases Except.ok.inj (resumed.symm.trans (h.suffix cut bound))
  simp only [Array.getElem?_extract]
  rw [ite_eq_left (by omega), Nat.add_sub_of_le lt]
  exact ⟨rfl, trivial⟩

/-- Appending cannot invalidate the provenance of any earlier entry. -/
theorem History.weaken (h : History j n last) (new : Entry) :
    History (j.push new) n last := by
  induction h with
  | empty => exact .empty
  | @push p prev e last _ atP next ih =>
    have lt := (Array.getElem?_eq_some_iff.mp atP.stored).1
    refine .push (e := e) ih ⟨?_, atP.issuer, atP.produced, atP.safe, atP.object, atP.serial⟩ ?_
    · simp [Journal.push, Array.getElem?_push, lt, Nat.ne_of_lt lt, (Array.getElem?_eq_some_iff.mp atP.stored).2]
    · cases next with
      | accept hp => exact .accept hp
      | refuse ne => exact .refuse ne

theorem History.record {cause : Json}
    (h : History j j.entries.size prev)
    (issued : j.issuer j.entries.size = .ok j.writer)
    (hd : Runtime.decide j.definition (prev.map (·.decision)) j.writer j.entries.size cause = .ok a)
    (safe : j.entries.size ≤ maxSafe) (object : cause.getObj?.isOk)
    (serial : ∃ bytes, canonical (toJson a) = .ok bytes)
    (snap : a.decision.outcome = .accepted → ∃ s, a.decision.snapshot = some s) :
    ∃ head, History (j.push a) (j.push a).entries.size head := by
  have he := decide_entry hd
  have timeline : a.timeline = j.writer := congrArg Entry.timeline he
  have input : a.cause = cause := congrArg Entry.cause he
  have recorded : RecordedAt (j.push a) j.entries.size prev a := by
    refine ⟨by simp [Journal.push], by rw [timeline]; exact issued, ?_, safe,
      by rw [input]; exact object, serial⟩
    rw [timeline, input]
    exact hd
  have next : ∃ after, Next (j.push a) a prev after := by
    by_cases accepted : a.decision.outcome = .accepted
    · obtain ⟨s, hs⟩ := snap accepted
      refine ⟨some ⟨a.position, j.writer, j.definition.profile, s.revision, a.decision,
        pending s j.writer⟩, .accept ?_⟩
      simp only [point, hs, accepted]
      rfl
    exact ⟨_, .refuse accepted⟩
  obtain ⟨after, ok⟩ := next
  refine ⟨after, ?_⟩
  rw [show (j.push a).entries.size = j.entries.size + 1 by simp [Journal.push]]
  exact .push (h.weaken a) recorded ok

theorem History.start {d machine input name}
    (started : Journal.start d machine input name = .ok j)
    (serial : ∀ e ∈ j.entries, ∃ bytes, canonical (toJson e) = .ok bytes)
    (snap : ∀ e ∈ j.entries, e.decision.outcome = .accepted → ∃ s, e.decision.snapshot = some s) :
    ∃ head, History j j.entries.size head := by
  simp only [Journal.start, bind, Except.bind, pure, Except.pure] at started
  split at started <;> cases started
  rename_i e hd
  let initial : Journal := ⟨machine, d, #[⟨name, -1⟩], #[], #[]⟩
  have mem : e ∈ (initial.push e).entries := by simp [Journal.push]
  exact History.record (j := initial) (a := e) .empty rfl hd (Nat.zero_le _) rfl
    (serial e mem) (snap e mem)

/-- One more actual successful append extends the invariant, assuming the
prior index resolves to the accepted head and the new evidence is in domain. -/
theorem History.append {cause : Json} {b : Journal} {old : Decision}
    (h : History j j.entries.size prev)
    (head : j.head? = some old) (agrees : prev.map (·.decision) = some old)
    (issued : j.issuer j.entries.size = .ok j.writer)
    (app : j.append cause = .ok (a, b))
    (safe : j.entries.size ≤ maxSafe) (object : cause.getObj?.isOk)
    (serial : ∃ bytes, canonical (toJson a) = .ok bytes)
    (snap : a.decision.outcome = .accepted → ∃ s, a.decision.snapshot = some s) :
    ∃ head, History b b.entries.size head := by
  simp only [Journal.append, head, bind, Except.bind, pure, Except.pure] at app
  cases hd : Runtime.decide j.definition (some old) j.writer j.entries.size cause with
  | error => rw [hd] at app; cases app
  | ok e =>
    rw [hd] at app
    cases app
    rw [← agrees] at hd
    exact h.record issued hd safe object serial snap

end Reprise.Proofs.Journal
