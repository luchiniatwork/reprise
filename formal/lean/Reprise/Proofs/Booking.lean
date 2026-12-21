import Reprise.Core

/-!
Operational rules between ingress and publication. The steps of a turn are
related by intermediate drafts, *before* rollback. Reaction, settlement,
mailbox draining, timer advancement and the chart operations are primitives,
not independently specified microstep semantics.
-/
namespace Reprise.Proofs
open Core

abbrev Result := EStateM.Result Failure Draft
abbrev Rule (α : Type) := Draft → Result α → Prop

/-- A lower-level operation used as a premise. -/
def phase (op : TreeM α) : Rule α := fun s r => op.run s = r

def yields (x : α) : Rule α := fun s r => r = .ok x s
def fault (e : Failure) : Rule α := fun s r => r = .error e s

/-- Continue only on success and on the very same tree, budget and logs.
A fault excludes the entire remainder, even when that remainder could fail. -/
inductive Seq (first : Rule α) (next : α → Rule β) : Rule β where
  | stop : first s (.error e t) → Seq first next s (.error e t)
  | more : first s (.ok x t) → next x t r → Seq first next s r

def Finish (id : Nat) : Rule Outcome :=
  Seq (phase (Turn.settle id)) fun _ =>
  Seq (phase Turn.drain) fun _ => yields .accepted

def Start : Rule Outcome :=
  Seq (phase (Turn.react 0 #[])) fun _ => Finish 0

/-- A failed selection still contributes its ordered tests and denials.
Only winners can trigger actions, and only acceptance permits settlement. -/
def SelectEvent (id : Nat) (event : Fields) : Rule Selection :=
  Seq (phase (Tree.chart id)) fun c =>
  Seq (phase (Tree.actor id)) fun a =>
  let sel := c.select a (some event)
  Seq (phase (Tree.appendTrace sel.trace)) fun _ => yields sel

def Dispatch (id : Nat) (event : Fields) : Rule Outcome :=
  Seq (SelectEvent id event) fun sel =>
  if sel.edges.isEmpty then yields (if sel.denied then .denied else .unhandled)
  else Seq (phase (Turn.react id sel.edges (Std.TreeMap.ofList [("event", event)])))
       fun _ => yields .accepted

/-- No public event selection here. Consume before reacting; in particular
exit cannot see a still-pending invocation of the consumed generation.
There is no receipt argument in the action scope. -/
def Complete (id : Nat) (name : String) (generation : Nat) (trigger : Trigger)
    (scope : String) (payload : Fields) : Rule Unit :=
  Seq (phase (Tree.chart id)) fun c =>
  match c.definition.graph.nodes.find? (fun n => n.invoke.any (·.id == name)) with
  | none => fault .type
  | some owner =>
    let edges := c.group owner.id trigger
    if edges.isEmpty then fault .type
    else Seq (phase (Tree.consumeWorker id generation)) fun _ =>
      phase (Turn.react id edges (Std.TreeMap.ofList [(scope, payload)]))

def Execute : Turn.Command → Rule Outcome
  | .advance to => Seq (phase (Turn.advance to)) fun _ => yields .accepted
  | .deliver id (.event event) =>
    Seq (Dispatch id event) fun outcome =>
      if outcome == .accepted then Finish id else yields outcome
  | .deliver id (.done name g result _) =>
    Seq (Complete id name g .onDone "result" result) fun _ => Finish id
  | .deliver id (.error name g err) =>
    Seq (Complete id name g .onError "error" err) fun _ => Finish id

/-- Both directions: executable results have derivations and any derivation
determines the result, including failure state, without a reachability premise. -/
def Exact (spec : Rule α) (op : TreeM α) : Prop :=
  ∀ s r, spec s r ↔ op.run s = r

theorem phase_exact (op : TreeM α) : Exact (phase op) op := fun _ _ => Iff.rfl

theorem yields_exact (x : α) : Exact (yields x) (pure x) :=
  fun _ _ => eq_comm

theorem fault_exact (e : Failure) : Exact (fault e : Rule α) (throw e) :=
  fun _ _ => eq_comm

theorem Seq.exact_run {p : Rule α} {q : α → Rule β} {f : TreeM α} {g : α → TreeM β}
    (h : Exact p f) (k : ∀ x, Exact (q x) (g x)) :
    Exact (Seq p q) (f >>= g) := by
  intro s r
  rw [EStateM.run_bind]
  constructor
  · intro derivation
    cases derivation with
    | stop err => rw [(h _ _).mp err]
    | more first rest => rw [(h _ _).mp first]; exact (k _ _ _).mp rest
  · cases run : f.run s with
    | error e t =>
      intro eq
      subst r
      exact .stop ((h _ _).mpr run)
    | ok x t =>
      intro eq
      exact .more ((h _ _).mpr run) ((k _ _ _).mpr eq)

def finishTurn (id : Nat) : TreeM Outcome := do
  Turn.settle id
  Turn.drain
  return .accepted

theorem finish_exact (id : Nat) : Exact (Finish id) (finishTurn id) :=
  Seq.exact_run (phase_exact _) fun _ =>
    Seq.exact_run (phase_exact _) fun _ => yields_exact _

theorem start_exact : Exact Start Turn.start :=
  Seq.exact_run (phase_exact _) fun _ => finish_exact 0

-- Give the two private operations names in the proofs. Definitional
-- equality with the actual private bodies is checked at their call sites.
private def selectEvent (id : Nat) (event : Fields) : TreeM Selection := do
  let sel := (← Tree.chart id).select (← Tree.actor id) (some event)
  Tree.appendTrace sel.trace
  return sel

theorem dispatch_exact (id : Nat) (event : Fields) :
    Exact (Dispatch id event) (Turn.dispatch id event) := by
  have selection : Exact (SelectEvent id event) (selectEvent id event) :=
    Seq.exact_run (phase_exact _) fun _ =>
      Seq.exact_run (phase_exact _) fun _ =>
        Seq.exact_run (phase_exact _) fun _ => yields_exact _
  unfold Dispatch Turn.dispatch
  apply Seq.exact_run selection
  intro sel
  split
  · exact yields_exact _
  · exact Seq.exact_run (phase_exact _) fun _ => yields_exact _

private def workerReaction (id : Nat) (name : String) (g : Nat) (trigger : Trigger)
    (scope : String) (payload : Fields) : TreeM Unit := do
  let c ← Tree.chart id
  let some owner := c.definition.graph.nodes.find? (fun n => n.invoke.any (·.id == name))
    | throw .type
  let edges := c.group owner.id trigger
  if edges.isEmpty then throw .type
  Tree.consumeWorker id g
  Turn.react id edges (Std.TreeMap.ofList [(scope, payload)])

private theorem complete_exact (id name g trigger scope payload) :
    Exact (Complete id name g trigger scope payload)
      (workerReaction id name g trigger scope payload) := by
  unfold Complete workerReaction
  apply Seq.exact_run (phase_exact _)
  intro c
  cases c.definition.graph.nodes.find? (fun n => n.invoke.any (·.id == name))
  · exact fault_exact _
  · dsimp only
    split
    · intro s r
      exact eq_comm
    · exact Seq.exact_run (phase_exact _) fun _ => phase_exact _

theorem execute_exact (cmd : Turn.Command) : Exact (Execute cmd) (Turn.execute cmd) := by
  cases cmd with
  | advance to => exact Seq.exact_run (phase_exact _) fun _ => yields_exact _
  | deliver id delivery =>
    cases delivery with
    | event event =>
      unfold Execute Turn.execute
      apply Seq.exact_run (dispatch_exact _ _)
      intro o
      cases o <;> first | exact finish_exact id | exact yields_exact _
    | done name g result receipt =>
      exact Seq.exact_run (complete_exact id name g .onDone "result" result) fun _ => finish_exact id
    | error name g err =>
      exact Seq.exact_run (complete_exact id name g .onError "error" err) fun _ => finish_exact id

end Reprise.Proofs
