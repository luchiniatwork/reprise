import Reprise.Recovery.Execution

/-!
Safety implications of the actual private Booking decision functions.
The host must supply an authentic, complete cut for the same authorized root,
use the writer's plan, then retain those steps and the monotone confirmed
prefix. Freshness is the host's comparison, not a claim about the provider.
No appeal to storage, hashing, JSON equality laws or the fixed-epoch model.
-/
open Lean
namespace Reprise.Recovery.Safety
open Execution
open Reprise.Runtime (field)

section Approval

variable {reg : Host.Resident.Registry} {c : Cut} {p : Plan}
variable {id fp digest : String} {now expiry : Nat}

theorem approval_exact (h : accepts id fp digest now expiry p = true) :
    now < expiry ∧ fp = digest ∧ id = p.identity ∧ ∃ steps, p.result = .ready steps := by
  unfold accepts at h
  split at h
  · contradiction
  · simp only [Bool.and_eq_true, decide_eq_true_eq, beq_iff_eq] at h
    exact ⟨h.1.1,h.1.2,h.2,_,by assumption⟩

theorem stale_or_blocked (bad : expiry ≤ now ∨ fp ≠ digest ∨ id ≠ p.identity ∨
    ∃ b, p.result = .blocked b) : accepts id fp digest now expiry p = false := by
  apply Bool.eq_false_iff.mpr
  intro yes
  obtain ⟨live,hash,same,steps,ready⟩ := approval_exact yes
  rcases bad with old | changed | changed | ⟨b,blocked⟩
  · exact Nat.not_lt_of_ge old live
  · exact changed hash
  · exact changed same
  · rw [blocked] at ready; contradiction

private theorem ready_clear {steps : Array Step}
    (h : planRewind reg c = .ok p) (hr : p.result = .ready steps) :
    c.effects.all Work.gateClear = true := by
  simp only [planRewind, bind, Except.bind, pure, Except.pure] at h
  repeat' first | contradiction | assumption | split at h
  all_goals cases h; contradiction

/-- Applies to every gate, not just the latest generation. The premise is
membership in the complete forward cut, not a chart path or phase. -/
theorem admission_clear {steps : Array Step} (planned : planRewind reg c = .ok p)
    (ready : p.result = .ready steps) (w : Work) (mem : w ∈ c.effects) (gate : w.adapter = "gate.admit@1") :
    w.status = "complete" ∧
    (∃ f ∈ w.facts, field (field f.evidence "outcome") "kind" = .str "error" ∧
      f.reconciliation = "applied") ∧
    (∀ f ∈ w.facts, field (field f.evidence "outcome") "kind" ≠ .str "done") := by
  have hw := Array.all_eq_true_iff_forall_mem.mp (ready_clear planned ready) w mem
  simp only [Work.gateClear, gate, bne_self_eq_false, Bool.false_or, Bool.and_eq_true, beq_iff_eq,
    Array.any_eq_true, Array.all_eq_true_iff_forall_mem] at hw
  obtain ⟨⟨status,i,hi,applied⟩,all⟩ := hw
  refine ⟨status, ⟨w.facts[i], Array.getElem_mem hi, ?_, applied⟩, ?_⟩
  · have fact := all w.facts[i] (Array.getElem_mem hi)
    rw [applied] at fact
    split at fact <;> first | assumption | contradiction
  · intro f hf done
    have fact := all f hf
    rw [done] at fact
    contradiction

theorem admission_blocks (planned : planRewind reg c = .ok p)
    (w : Work) (mem : w ∈ c.effects) (gate : w.adapter = "gate.admit@1")
    (unsafeGate : w.status ≠ "complete" ∨
      (∃ f ∈ w.facts, field (field f.evidence "outcome") "kind" = .str "done") ∨
      ¬ ∃ f ∈ w.facts, field (field f.evidence "outcome") "kind" = .str "error" ∧
        f.reconciliation = "applied") :
    accepts id fp digest now expiry p = false := by
  apply Bool.eq_false_iff.mpr
  intro yes
  obtain ⟨_,_,_,steps,ready⟩ := approval_exact yes
  obtain ⟨closed,refused,never⟩ := admission_clear planned ready w mem gate
  rcases unsafeGate with pending | ⟨f,hf,done⟩ | unresolved
  · exact pending closed
  · exact never f hf done
  · exact unresolved refused

end Approval

section Settlement

private theorem tags {a b : Json} (h : agrees a b = true) : kind a = kind b := by
  simp only [agrees, Bool.and_eq_true, beq_iff_eq] at h
  exact h.1

variable {s : Step} {attempt : Nat} {lookup expired fresh : Bool} {prior : Option Json} {answer : Json}

theorem completion (h : assess s attempt lookup expired fresh prior answer = .complete) :
    fresh = true ∧ expired = false ∧ (∀ p ∈ prior, agrees p answer = true) ∧ success s answer = true := by
  unfold assess at h
  repeat' first | contradiction | split at h
  cases prior <;> simp_all

theorem retry (h : assess s attempt lookup expired fresh prior answer = .retry) :
    fresh = true ∧ expired = false ∧ lookup = true ∧ attempt < 4 ∧
    (∀ p ∈ prior, agrees p answer = true) ∧ agrees answer (json% {kind:"absent"}) = true := by
  unfold assess at h
  repeat' first | contradiction | split at h
  cases prior <;> simp_all [agrees]

theorem lookup_only (h : assess s attempt lookup expired fresh prior answer = .lookup) :
    kind answer = some "unknown" ∨ expired = true ∧ ∀ p ∈ prior, agrees p answer = true := by
  unfold assess at h
  repeat' first | contradiction | split at h
  · left
    exact tags (by assumption : agrees answer (json% {kind:"unknown"}) = true)
  · right
    cases prior <;> simp_all

theorem done {s : Step} {answer : Json} (h : success s answer = true) :
    kind answer = some "done" := tags ((Bool.and_eq_true _ _).mp h).1

theorem refused (failure : kind answer = some "error") :
    (∃ reason, assess s attempt lookup expired fresh prior answer = .review reason) ∨
    (expired = true ∧ assess s attempt lookup expired fresh prior answer = .lookup ∧
      remember prior answer = some answer) := by
  cases h : assess s attempt lookup expired fresh prior answer with
  | review why => exact .inl ⟨why,rfl⟩
  | lookup =>
    rcases lookup_only h with k | ⟨exp,_⟩
    · rw [failure] at k; contradiction
    exact .inr ⟨exp,rfl,by simp [remember, failure]⟩
  | retry =>
    obtain ⟨_,_,_,_,_,absent⟩ := retry h
    have k : kind answer = some "absent" := tags absent
    rw [failure] at k
    contradiction
  | complete =>
    have k := done (completion h).2.2.2
    rw [failure] at k
    contradiction

/-- Inductive step for any subsequent observation. Even another lookup
must retain a refusal; neither completion nor retry is possible. -/
theorem refused_stays {old : Json} (failure : kind old = some "error") :
    (∃ reason, assess s attempt lookup expired fresh (some old) answer = .review reason) ∨
    (assess s attempt lookup expired fresh (some old) answer = .lookup ∧
      ∃ saved, remember (some old) answer = some saved ∧ kind saved = some "error") := by
  cases h : assess s attempt lookup expired fresh (some old) answer with
  | review why => exact .inl ⟨why,rfl⟩
  | lookup =>
    refine .inr ⟨rfl,?_⟩
    rcases lookup_only h with k | ⟨_,ok⟩
    · exact ⟨old,by simp [remember,k],failure⟩
    · have k := (tags (ok old rfl)).symm.trans failure
      exact ⟨answer,by simp [remember,k],k⟩
  | retry =>
    obtain ⟨_,_,_,_,ok,absent⟩ := retry h
    have k : kind old = some "absent" := (tags (ok old rfl)).trans (tags absent)
    rw [failure] at k
    contradiction
  | complete =>
    obtain ⟨_,_,ok,succeeded⟩ := completion h
    have k := (tags (ok old rfl)).trans (done succeeded)
    rw [failure] at k
    contradiction

end Settlement

section Progress

variable {fresh : Bool} {phase : String} {steps : List Step} {confirmed : List Json}

theorem changed_forward {phase : String} (live : phase ≠ "resumed") (original current : Cut)
    (changed : (toJson current.effects == toJson original.effects) = false ∨
      (current.conflicts == original.conflicts) = false)
    (steps : List Step) (confirmed : List Json) (s : Step) (n : Nat)
    (lookup expired : Bool) (prior : Option Json) (answer : Json) :
    let fresh := sameForward phase original current
    (next fresh phase steps confirmed = .review ∨ next fresh phase steps confirmed = .idle) ∧
      assess s n lookup expired fresh prior answer = .review "forwardChanged" := by
  have stale : sameForward phase original current = false := by
    cases changed <;> simp [sameForward, *]
  dsimp only
  rw [stale]
  refine ⟨?_,rfl⟩
  unfold next
  split <;> simp

theorem review (fresh : Bool) (steps : List Step) (confirmed : List Json) :
    next fresh "needsReview" steps confirmed = .idle := by rfl

theorem release_first (h : next fresh phase steps confirmed = .release) :
    fresh = true ∧ phase = "fenced" ∧ confirmed = [] := by
  unfold next at h
  repeat' first | contradiction | split at h
  all_goals simp_all

/-- Any extension of the durable confirmed prefix excludes release,
independent of the phase string supplied on reload. -/
theorem no_repeat {r : Json} {tail : List Json} :
    next fresh phase steps (r :: tail) ≠ .release := by
  intro h
  cases (release_first h).2.2

theorem receipt {release : Step} {r : Json} (src : release.src = "inventory.release@1")
    (h : success release r = true) :
    (field r "receipt" == toJson release.request) = true ∧
      ∃ id, (field (field r "receipt") "reservationId").getStr?.toOption = some id ∧ id.isEmpty = false := by
  simp [success,src] at h
  refine ⟨h.2.1.1,?_⟩
  cases hi : (field (field r "receipt") "reservationId").getStr?.toOption <;> simp_all

theorem mail_receipt {mail : Step} {m : Json} (src : mail.src = "mail.correct@1")
    (h : success mail m = true) :
    ∃ id, (field (field m "receipt") "messageId").getStr?.toOption = some id ∧
      id.isEmpty = false ∧ (Json.str id != field (toJson mail.request) "inReplyTo") = true := by
  simp [success,src] at h
  cases hi : (field (field m "receipt") "messageId").getStr?.toOption <;> simp_all

theorem correction (h : next fresh phase steps confirmed = .correct) :
    fresh = true ∧ phase = "released" ∧ ∃ release mail r, steps = [release,mail] ∧
    confirmed = [r] ∧ release.src = "inventory.release@1" ∧ mail.src = "mail.correct@1" ∧
    mail.after = #[release.effect] ∧ success release r = true ∧
    (field r "receipt" == toJson release.request) = true := by
  unfold next at h
  repeat' first | contradiction | split at h
  simp_all
  refine ⟨_,_,⟨rfl,rfl⟩,?_⟩
  simp_all
  rename_i src ok
  exact (receipt src.1 ok.1.1).1

theorem resume (h : next fresh phase steps confirmed = .resume) :
    fresh = true ∧ steps.length = confirmed.length ∧
    ∀ pair ∈ steps.zip confirmed, success pair.1 pair.2 = true := by
  unfold next at h
  repeat' first | contradiction | split at h
  all_goals simp_all

/-- After a failed correction the prefix is still [r]. Even presenting
the refusal itself as a second confirmation cannot authorize draft. -/
theorem failed_mail {release mail : Step} {r m : Json} (failure : kind m = some "error")
    (prior : confirmed = [r] ∨ confirmed = [r,m]) :
    next fresh phase [release,mail] confirmed ≠ .release ∧
      next fresh phase [release,mail] confirmed ≠ .resume := by
  rcases prior with h | h <;> subst confirmed <;> refine ⟨no_repeat,fun res => ?_⟩
  · simpa using (resume res).2.1
  · have k := done ((resume res).2.2 (mail,m) (by simp))
    rw [failure] at k
    contradiction

end Progress

end Reprise.Recovery.Safety
