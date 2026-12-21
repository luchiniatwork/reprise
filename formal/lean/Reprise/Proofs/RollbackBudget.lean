import Reprise.Proofs.Rollback

namespace Reprise.Proofs
open Core

theorem charge_success {s : Draft} (h : s.spent < workLimit) :
    Tree.charge.run s = .ok () { s with spent := s.spent + 1 } := by
  simp [Tree.charge, EStateM.run_bind, Nat.not_le.mpr h]

theorem charge_exhausted {s : Draft} (h : workLimit ≤ s.spent) :
    Tree.charge.run s = .error .limit s := by
  simp [Tree.charge, EStateM.run_bind, h]

/-- Charge failure precedes popping, cancelling, clock mutation and tracing.
No constraint on previously staged work or how the budget was spent. -/
theorem mail_exhausted {s : Draft} (h : workLimit ≤ s.spent)
    (queued : s.snapshot.mail[0]? = some item) :
    Tree.popMail.run s = .error .limit s := by
  simp [Tree.popMail, EStateM.run_bind, queued, charge_exhausted h]

theorem local_exhausted {s : Draft} {id : Nat} (h : workLimit ≤ s.spent)
    (actor : s.snapshot.actor? id = some a) (queued : a.queue[0]? = some item) :
    (Tree.popLocal id).run s = .error .limit s := by
  simp [Tree.popLocal, Tree.actor, Tree.find?, EStateM.run_bind, actor, queued, charge_exhausted h]

theorem timer_exhausted {s : Draft} (h : workLimit ≤ s.spent)
    (head : s.snapshot.timers[0]? = some timer) (due : timer.deadline ≤ to) :
    (Tree.fireDue to).run s = .error .limit s := by
  simp [Tree.fireDue, EStateM.run_bind, head, Nat.not_lt.mpr due, charge_exhausted h]

/-- Precise failure state for a batch of winners too large for the remaining
budget. In particular there is no trace record for the unfunded take. -/
def exhausted (s : Draft) (id : Nat) (edges : List Edge) : Draft :=
  let left := workLimit - s.spent
  { s with spent := s.spent + left
           trace := s.trace ++ ((edges.take left).map fun e => Trace.take id e.id).toArray }

private def takeOne (id : Nat) (edge : Edge) (_ : PUnit) : TreeM (ForInStep PUnit) := do
  Tree.charge
  Tree.emit (.take id edge.id)
  return .yield .unit

private theorem takes_exhausted (id : Nat) (edges : List Edge) (s : Draft)
    (over : workLimit - s.spent < edges.length) :
    (forIn edges PUnit.unit (takeOne id)).run s = .error .limit (exhausted s id edges) := by
  induction edges generalizing s with
  | nil => simp at over
  | cons e es ih =>
    rw [List.forIn_cons, EStateM.run_bind]
    by_cases h : workLimit ≤ s.spent
    · simp [takeOne, EStateM.run_bind, charge_exhausted h, exhausted, Nat.sub_eq_zero_of_le h]
    · let t := { s with spent := s.spent + 1, trace := s.trace.push (.take id e.id) }
      have paid : (takeOne id e .unit).run s = .ok (.yield .unit) t := by
        simp [takeOne, EStateM.run_bind, charge_success (Nat.lt_of_not_ge h), Tree.emit, t]
        rfl
      have remainder : workLimit - t.spent < es.length := by
        simp only [List.length_cons] at over
        dsimp [t]
        omega
      have left : workLimit - s.spent = workLimit - (s.spent + 1) + 1 := by omega
      have total : s.spent + 1 + (workLimit - (s.spent + 1)) = s.spent + (workLimit - s.spent) := by omega
      rw [paid]
      simp only [ih t remainder]
      simp only [exhausted, t, total, left, List.take_succ_cons, List.map_cons]
      rw [List.toArray_cons, ← Array.append_assoc, Array.append_singleton]

theorem reaction_exhausted (id : Nat) (edges : Array Edge) (extra : Scopes) (s : Draft)
    (over : workLimit - s.spent < edges.size) :
    (Turn.react id edges extra).run s = .error .limit (exhausted s id edges.toList) := by
  have charged := takes_exhausted id edges.toList s (by simpa using over)
  rw [Array.forIn_toList] at charged
  unfold Turn.react
  rw [EStateM.run_bind]
  unfold takeOne at charged
  rw [charged]

def tested (s : Draft) (sel : Selection) : Draft :=
  { s with trace := s.trace ++ sel.trace }

theorem selection_derivation {id : Nat} {s : Draft} {c : Chart} {a : Actor} (event : Fields)
    (chart : s.charts.get? id = some c) (actor : s.snapshot.actor? id = some a) :
    let sel := c.select a (some event)
    SelectEvent id event s (.ok sel (tested s sel)) := by
  dsimp only
  have hc : phase (Tree.chart id) s (.ok c s) := by
    simp only [phase, Tree.chart, EStateM.run_bind, EStateM.run_get, chart, EStateM.run_pure]
  have ha : phase (Tree.actor id) s (.ok a s) := by
    simp [phase, Tree.actor, Tree.find?, EStateM.run_bind, actor]
  exact .more hc (.more ha (.more (t := tested s (c.select a (some event))) (x := ()) rfl rfl))

/-- A whole-step budget theorem, not conditional on observing a limit error.
If the actual winner list exceeds remaining credit, the guard trace and
precisely the paid prefix of takes survive, with no checkpoint or intent changes. -/
theorem step_excess_winners {d prev x s event} {id : Nat}
    (hc : compatible? d prev = some s)
    (hi : Turn.ingress s x = .ok (.deliver id (.event event)))
    (chart : s.charts.get? id = some c) (actor : s.snapshot.actor? id = some a)
    (over : workLimit - s.spent < (c.select a (some event)).edges.size) :
    let sel := c.select a (some event)
    step d prev x = unchanged s (some prev) (.failed .limit)
      (exhausted (tested s sel) id sel.edges.toList).trace := by
  let sel := c.select a (some event)
  have winners : sel.edges.isEmpty = false := by
    change workLimit - s.spent < sel.edges.size at over
    simp [Array.isEmpty, Nat.ne_of_gt (Nat.zero_lt_of_lt over)]
  have failed : Dispatch id event s
      (.error .limit (exhausted (tested s sel) id sel.edges.toList)) := by
    apply Seq.more (selection_derivation event chart actor)
    simp only [show (c.select a (some event)).edges.isEmpty = false from winners, Bool.false_eq_true, ↓reduceIte]
    exact .stop (reaction_exhausted id sel.edges _ (tested s sel) over)
  apply step_failure hc hi
  apply (execute_exact _ _ _).mp
  exact .stop failed

end Reprise.Proofs
