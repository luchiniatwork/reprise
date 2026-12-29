import Reprise.Proofs.Kernel
import Reprise.Proofs.Journal

namespace Reprise.Proofs.Advance
open Core

def fired (s : Draft) (tm : Timer) : Draft :=
  { s with
    spent := s.spent + 1
    snapshot := { s.snapshot with time := tm.deadline, timers := s.snapshot.timers.extract 1 }
    trace := s.trace.push (.fire tm.actor tm.transition tm.occurrence tm.deadline) }

/-- This is a test of the timer head; a settled tree has timers in firing order. -/
def Quiet (s : Snapshot) (to : Nat) : Prop :=
  ∀ tm, s.timers[0]? = some tm → to < tm.deadline

inductive Fire (to : Nat) : Rule (Option Timer) where
  | quiet : Quiet s.snapshot to → Fire to s (.ok none s)
  | limit : s.snapshot.timers[0]? = some tm → tm.deadline ≤ to → workLimit ≤ s.spent →
      Fire to s (.error .limit s)
  | due : s.snapshot.timers[0]? = some tm → tm.deadline ≤ to → s.spent < workLimit →
      Fire to s (.ok (some tm) (fired s tm))

variable {s : Draft} {to : Nat} {tm : Timer}

theorem fire_due (head : s.snapshot.timers[0]? = some tm)
    (due : tm.deadline ≤ to) (paid : s.spent < workLimit) :
    (Tree.fireDue to).run s = .ok (some tm) (fired s tm) := by
  simp [Tree.fireDue, EStateM.run_bind, head, Nat.not_lt.mpr due, charge_success paid,
    Tree.modifySnapshot, Tree.emit, fired]
  rfl

theorem fire_quiet (h : Quiet s.snapshot to) : (Tree.fireDue to).run s = .ok none s := by
  cases head : s.snapshot.timers[0]? with
  | none => simp [Tree.fireDue, EStateM.run_bind, head]
  | some t => simp [Tree.fireDue, EStateM.run_bind, head, h t head]

theorem fire_exact (target : Nat) : Exact (Fire target) (Tree.fireDue target) := by
  intro start r
  constructor
  · intro rule
    cases rule with
    | quiet h => exact fire_quiet h
    | limit head due over => exact timer_exhausted over head due
    | due head due paid => exact fire_due head due paid
  · rintro rfl
    by_cases h : Quiet start.snapshot target
    · rw [fire_quiet h]; exact .quiet h
    obtain ⟨t, head, due⟩ : ∃ t, start.snapshot.timers[0]? = some t ∧ t.deadline ≤ target := by
      cases hh : start.snapshot.timers[0]? with
      | none => exact False.elim (h (by simp [Quiet, hh]))
      | some t => exact ⟨t, rfl, Nat.le_of_not_gt fun lt => h (by simp [Quiet, hh, lt])⟩
    by_cases paid : start.spent < workLimit
    · rw [fire_due head due paid]; exact .due head due paid
    · rw [timer_exhausted (Nat.le_of_not_gt paid) head due]
      exact .limit head due (Nat.le_of_not_gt paid)

/-- The operation inside Turn.advance, named only so the proof can discuss
its private loop body. The loop itself is checked by definitional equality. -/
private def tick (to : Nat) : TreeM Bool := do
  let some timer ← Tree.fireDue to | return false
  let id := timer.actor
  let chart ← Tree.chart id
  let some edge := chart.definition.edge? timer.transition | throw .type
  let (pass, trace) := chart.enabled edge (← Tree.actor id)
  Tree.appendTrace trace.trace
  if trace.failed then throw .type
  if pass then
    Turn.react id #[edge]
    Turn.settle id
    Turn.drain
  return true

private def repeatList (is : List Nat) (op : TreeM Bool) : TreeM Unit := do
  for _ in is do
    unless ← op do return
  throw .limit

private theorem loop (to : Nat) :
    Turn.advance to =
      (repeatList (List.range' 0 (workLimit + 1)) (tick to) >>= fun _ => Tree.setTime to) := by
  let rep : TreeM Unit := do
    for _ in [:workLimit + 1] do
      unless ← tick to do return
    throw .limit
  change (rep >>= fun _ => Tree.setTime to) = _
  unfold rep
  rw [Std.Legacy.Range.forIn_eq_forIn_range']
  rfl


/-- A fired occurrence is gone even if its guard fails. A passing guard
requires settlement *and* mailbox drain before reconsidering timers. -/
def Tick (to : Nat) : Rule Bool :=
  Seq (Fire to) fun
    | none => yields false
    | some t =>
      Seq (phase (Tree.chart t.actor)) fun chart =>
      match chart.definition.edge? t.transition with
      | none => fault .type
      | some edge =>
        Seq (phase (Tree.actor t.actor)) fun actor =>
        let (pass, log) := chart.enabled edge actor
        Seq (phase (Tree.appendTrace log.trace)) fun _ =>
          if log.failed then fault .type
          else if pass then
            Seq (phase (Turn.react t.actor #[edge])) fun _ =>
            Seq (phase (Turn.settle t.actor)) fun _ =>
            Seq (phase Turn.drain) fun _ => yields true
          else yields true

private theorem tick_exact (target : Nat) : Exact (Tick target) (tick target) := by
  unfold Tick tick
  apply Seq.exact_run (fire_exact target)
  intro found
  cases found with
  | none => exact yields_exact false
  | some t =>
    apply Seq.exact_run (phase_exact _)
    intro chart
    dsimp only
    cases chart.definition.edge? t.transition with
    | none => exact fault_exact .type
    | some edge =>
      apply Seq.exact_run (phase_exact _)
      intro actor
      apply Seq.exact_run (phase_exact _)
      intro
      split
      · exact fault_exact .type
      split
      · exact Seq.exact_run (phase_exact _) fun _ =>
          Seq.exact_run (phase_exact _) fun _ =>
          Seq.exact_run (phase_exact _) fun _ => yields_exact true
      · exact yields_exact true

def Rounds (to : Nat) : Nat → Rule Unit
  | 0 => fault .limit
  | k + 1 => Seq (Tick to) fun more =>
    if more then Rounds to k else yields ()

private theorem repeat_cons (i : Nat) (is : List Nat) (op : TreeM Bool) :
    repeatList (i :: is) op =
      (op >>= fun more => if more then repeatList is op else pure ()) := by
  funext start
  change (repeatList (i :: is) op).run start = (op >>= _).run start
  unfold repeatList
  rw [List.forIn_cons]
  simp only [EStateM.run_bind]
  cases op.run start with
  | error => rfl
  | ok more next => cases more <;> rfl

private theorem rounds_exact (target : Nat) (is : List Nat) :
    Exact (Rounds target is.length) (repeatList is (tick target)) := by
  induction is with
  | nil => exact fault_exact .limit
  | cons i is ih =>
    rw [List.length_cons, Rounds, repeat_cons]
    apply Seq.exact_run (tick_exact target)
    intro more
    cases more
    · exact yields_exact ()
    · exact ih

def atTime (s : Draft) (to : Nat) : Draft :=
  { s with snapshot := { s.snapshot with time := to } }

def Clock (to : Nat) : Rule Unit := fun start r =>
  if to ≤ maxSafe then r = .ok () (atTime start to) else r = .error .overflow start

def Advance (to : Nat) : Rule Unit :=
  Seq (Rounds to (workLimit + 1)) fun _ => Clock to

theorem clock_exact (target : Nat) : Exact (Clock target) (Tree.setTime target) := by
  intro start r
  by_cases safe : target ≤ maxSafe
  · simp [Clock, safe, Tree.setTime, Nat.not_lt.mpr safe, Tree.modifySnapshot]
    exact eq_comm
  · simp [Clock, safe, Tree.setTime, Nat.lt_of_not_ge safe, EStateM.run_bind]
    exact eq_comm

theorem advance_exact (target : Nat) : Exact (Advance target) (Turn.advance target) := by
  rw [loop]
  apply Seq.exact_run _ (fun _ => clock_exact target)
  simpa only [List.length_range'] using rounds_exact target (List.range' 0 (workLimit + 1))

theorem execute_advance {r} :
    Execute (.advance to) s r ↔ (Seq (Advance to) fun _ => yields Outcome.accepted) s r :=
  (execute_exact _ _ _).trans
    ((Seq.exact_run (advance_exact to) fun _ => yields_exact Outcome.accepted) s r).symm

theorem advance_quiet (h : Quiet s.snapshot to) (safe : to ≤ maxSafe) :
    Advance to s (.ok () (atTime s to)) := by
  have firstTick : Tick to s (.ok false s) := .more (.quiet h) rfl
  apply Seq.more (t := s) (x := ())
  · rw [Rounds]
    exact .more firstTick rfl
  · simp [Clock, safe]

def command (target : Nat) : Lean.Json :=
  Lean.Json.mkObj [("kind", "advance"), ("to", Lean.toJson target)]

theorem read_advance (prev : Snapshot) (safe : to ≤ maxSafe) :
    readOuter (command to) prev =
      if to < prev.time then .error .invalid else .ok (.advance to) := by
  have kind : J.field? (command to) "kind" = some (.str "advance") := by rfl
  have shape : Core.exact (command to) ["kind", "to"] = true := by rfl
  have counter : J.counter (command to) "to" = .ok to := Journal.safeNat_encode safe
  simp only [readOuter, kind, shape, counter, ↓reduceIte]
  split <;> rfl

theorem step_backwards {d prev}
    (hc : compatible? d prev = some s) (safe : to ≤ maxSafe) (back : to < prev.time) :
    step d prev (command to) = unchanged s (some prev) .invalid #[] := by
  apply LegalStep.determines
  refine .reject hc (.outer ?_)
  rw [(compatible_fresh hc).1, read_advance prev safe, ite_eq_left back]

/-- The public decision for an admitted advance with no due head. Equality
with the current time costs no work but still commits one new revision. -/
theorem step_quiet {d prev view}
    (hc : compatible? d prev = some s)
    (forward : prev.time ≤ to) (safe : to ≤ maxSafe)
    (quiet : Quiet prev to) (room : prev.revision + 1 ≤ maxSafe)
    (projected : project s { prev with time := to, revision := prev.revision + 1 } = .ok view) :
    step d prev (command to) = {
      outcome := .accepted
      snapshot := some { prev with time := to, revision := prev.revision + 1 }
      projection := some view, intents := #[], trace := #[] } := by
  obtain ⟨snap, _, trace, intents⟩ := compatible_fresh hc
  have input : readOuter (command to) s.snapshot = .ok (.advance to) := by
    rw [snap, read_advance prev safe, ite_eq_right (Nat.not_lt.mpr forward)]
  rw [← snap] at quiet
  have pub : Publish s (some prev) (.ok .accepted (atTime s to))
      { outcome := .accepted, snapshot := some (staged (some prev) (atTime s to))
        projection := some view, intents := s.intents, trace := s.trace } := by
    refine .commit room ?_
    simpa [staged, nextRevision, atTime, snap] using projected
  have exec : Execute (.advance to) s (.ok .accepted (atTime s to)) :=
    execute_advance.mpr (.more (advance_quiet quiet safe) rfl)
  simpa [staged, nextRevision, atTime, snap, trace, intents] using
    (LegalStep.run hc (.advance input) exec pub).determines

end Reprise.Proofs.Advance
