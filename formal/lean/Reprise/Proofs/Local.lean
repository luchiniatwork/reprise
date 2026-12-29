import Reprise.Local.Properties

namespace Reprise.Proofs.Local
open Reprise.Local Verification

/-- Includes a stale worker capture and a foreign timeline, which can have
    a non-null snapshot without being kernel steps. -/
theorem skipped (e : Runtime.Entry) (h : e.decision.outcome ≠ .accepted) :
    observation e = none := by
  unfold observation
  cases ho : e.decision.outcome <;> first | contradiction | rfl

private theorem sameFacts {watch left right : Monitor}
    (h : signature watch left = signature watch right) :
    ∀ f ∈ watch, left.contains f = right.contains f := by
  exact List.map_inj_left.mp h

/-- For the same active root the actual search signature retains every bit
    needed to check a watched rule at the *next* accepted observation. -/
theorem sameVerdict (rule : Verification.Rule) (watch left right : Monitor) (active root)
    (covered : ∀ f ∈ rule.watch, f ∈ watch)
    (h : signature watch left = signature watch right) :
    rule.check left.contains active root = rule.check right.contains active root := by
  unfold Verification.Rule.check
  rw [rule.trigger.agree active root (q := right.contains)
        (fun f hf => sameFacts h f (covered f (by simp [Rule.watch, hf]))),
      rule.assertion.agree active root (q := right.contains)
        (fun f hf => sameFacts h f (covered f (by simp [Rule.watch, hf])))]

theorem sameSuccessor (watch left right : Monitor) (event active)
    (h : signature watch left = signature watch right) :
    advance watch left event active = advance watch right event active := by
  apply List.filter_congr
  intro f hf
  rw [sameFacts h f hf]

end Reprise.Proofs.Local
