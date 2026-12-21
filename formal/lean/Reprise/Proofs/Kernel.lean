import Reprise.Proofs.RollbackBudget

/-! Public entry point for the decision rules. Extra consequences for
resumption, evidence and consumption connect the rules to booking lifetimes. -/
namespace Reprise.Proofs
open Core

/-- Re-indexing does not edit the checkpoint, replay old logs, or carry over
credit from previous turns. In particular step_stale and step_unknown route
against the caller's actor tree. -/
theorem compatible_fresh {d p s} (h : compatible? d p = some s) :
    s.snapshot = p ∧ s.spent = 0 ∧ s.trace = #[] ∧ s.intents = #[] := by
  simp only [compatible?, bind, Option.bind_eq_some_iff] at h
  obtain ⟨_, _, t, ht, _, _, he⟩ := h
  change some t = some s at he
  cases he
  cases hr : Tree.resume d p with
  | error e => simp [hr, Except.toOption] at ht
  | ok result =>
    simp [hr, Except.toOption] at ht
    subst result
    simp only [Tree.resume, bind, Except.bind] at hr
    split at hr <;> cases hr
    exact ⟨rfl, rfl, rfl, rfl⟩

/-- Both receipts must have passed ingress. Receipts are *not* public
commands, action inputs, or a part of the checkpoint; separate journal
evidence is needed even when comparing complete decisions. -/
theorem step_receipt_independent {d prev x y s actor name g result r₁ r₂}
    (hc : compatible? d prev = some s)
    (first : Turn.ingress s x = .ok (.deliver actor (.done name g result r₁)))
    (second : Turn.ingress s y = .ok (.deliver actor (.done name g result r₂))) :
    step d prev x = step d prev y := by
  have same : (Turn.execute (.deliver actor (.done name g result r₁))).run s =
      (Turn.execute (.deliver actor (.done name g result r₂))).run s := by
    apply (execute_exact _ _ _).mp
    exact (execute_exact (.deliver actor (.done name g result r₂)) _ _).mpr rfl
  simp only [step, hc, first, second, Tree.attempt, same]

/-- Pending membership after consumption, prior to exit. Unique
tree-wide generations are required to infer removal of just one invocation;
the theorem itself characterizes even repeated generations. -/
theorem consume_pending {s : Draft} {id i g : Nat} {a : Actor}
    (found : s.snapshot.actors.findIdx? (·.incarnation == id) = some i)
    (actor : s.snapshot.actors[i]? = some a) :
    ∃ t b, (Tree.consumeWorker id g).run s = .ok () t ∧
      t.snapshot.actors[i]? = some b ∧
      (∀ p, p ∈ b.pending ↔ p ∈ a.pending ∧ p.generation ≠ g) ∧
      (∀ j, i ≠ j → t.snapshot.actors[j]? = s.snapshot.actors[j]?) ∧
      t.intents = s.intents ∧ t.trace = s.trace := by
  let consume := fun (actor : Actor) =>
    { actor with pending := actor.pending.filter (·.generation != g) }
  let after := { s.snapshot with actors := s.snapshot.actors.modify i consume }
  refine ⟨{ s with snapshot := after }, consume a, ?_, ?_, ?_, ?_, rfl, rfl⟩
  · simp only [Tree.consumeWorker, Tree.updateActor, EStateM.run_bind, EStateM.run_get, found]
    rfl
  · simp [after, Array.getElem?_modify, actor]
  · intro p
    simp [consume]
  · intro j notSame
    simp [after, Array.getElem?_modify, notSame]

end Reprise.Proofs
