import Reprise.Proofs.Verification.Invariants.Reaction

/-! Classify admitted inputs before executing the reaction. A completion is
checked against the source of the actual pending invocation. -/
namespace Reprise.Verification.Invariants
open Core Proofs Static

variable {c : Chart} {s : Draft} {a : Actor} {n : Node} {src : String}
  {f : Facts} {visit : Visit} {cmd : Turn.Command}

inductive Reply (p : Invocation) : Turn.Command → Trigger → String → Fields → Prop where
  | done {result receipt} :
    Reply p (.deliver 0 (.done p.id p.generation result receipt)) .onDone "result" result
  | error {err} :
    Reply p (.deliver 0 (.error p.id p.generation err)) .onError "error" err

inductive Incoming (c : Chart) (a : Actor) : Turn.Command → Prop where
  | advance (to) : Incoming c a (.advance to)
  | event {fields name schema} :
    eventType? fields = some name → J.field? c.definition.public.events name = some schema →
    matchesSchema (fields.erase "type") schema →
    Incoming c a (.deliver 0 (.event fields))
  | reply {cmd p trigger scope data schema} :
    p ∈ a.pending → Reply p cmd trigger scope data →
    workerSchema? c.definition p.src scope = some schema → matchesSchema data schema →
    Incoming c a cmd

theorem incoming {x} (frame : Frame c s a a.pending) (admitCmd : Admission s x (.ok cmd)) :
    Incoming c a cmd := by
  cases admitCmd with
  | advance => exact .advance _
  | deliver route chart read =>
    have eq := routed frame.toSingle route
    subst_vars
    rw [frame.root] at chart ⊢
    rw [frame.lookup] at chart
    cases chart
    unfold readRecorded at read
    split at read
    · contradiction
    · unfold resolveWorker at read
      split at read <;> try contradiction
      rename_i p hit
      obtain ⟨mem,rfl,rfl⟩ := selected_worker hit
      split at read <;> try contradiction
      · dsimp only at read
        split at read <;> try contradiction
        rename_i ok
        cases read
        simp only [Bool.and_eq_true, Option.any_eq_true] at ok
        obtain ⟨⟨_,schema,m⟩,_⟩ := ok
        exact .reply mem .done schema m
      · dsimp only at read
        split at read <;> try contradiction
        rename_i ok
        cases read
        simp only [Option.any_eq_true] at ok
        obtain ⟨_,schema,m⟩ := ok
        exact .reply mem .error schema m
    · repeat' first | split at read | dsimp only at read | cases read
      rename_i valid
      exact .event (by assumption) (by assumption) (Bool.and_eq_true_iff.mp valid).2

/-- Concrete cause, selected edge and scope. Keep the payload, not merely
its schema or a fact that some invocation completed. -/
inductive Selected (c : Chart) (a : Actor) : Turn.Command → Edge → Scopes → Prop where
  | event {fields e} : (c.select a (some fields)).edges = #[e] →
    Selected c a (.deliver 0 (.event fields)) e (extra "event" fields)
  | reply {p cmd trigger scope data schema n e} :
    a.pending = #[p] → Reply p cmd trigger scope data →
    workerSchema? c.definition p.src scope = some schema → matchesSchema data schema →
    owner c.definition p.id = some n → c.group n.id trigger = #[e] →
    Selected c a cmd e (extra scope data)

/-- The start of the exact executable suffix, including a possible failure
in the reaction itself. -/
def suffix (edges : Array Edge) (σ : Scopes) : TreeM Outcome := do
  Turn.react 0 edges σ
  finishTurn 0

def consumed (a : Actor) := {a with pending := #[]}

def logged (c : Chart) (s : Draft) (a : Actor) (fields : Fields) :=
  {s with trace := s.trace ++ (c.select a (some fields)).trace}

theorem event_exec {fields} (frame : Frame c s a a.pending)
    (ne : (c.select a (some fields)).edges ≠ #[]) :
    (Turn.execute (.deliver 0 (.event fields))).run s =
    (suffix (c.select a (some fields)).edges (extra "event" fields)).run (logged c s a fields) := by
  apply (execute_exact _ _ _).mp
  let sel := c.select a (some fields)
  have choose : SelectEvent 0 fields s (.ok sel (logged c s a fields)) :=
    .more frame.chart (.more frame.actor (.more rfl rfl))
  have win : sel.edges.isEmpty ≠ true := fun h => ne (Array.isEmpty_iff.mp h)
  rw [suffix, EStateM.run_bind]
  cases run : (Turn.react 0 sel.edges (extra "event" fields)).run (logged c s a fields) with
  | error =>
    apply Seq.stop
    refine .more choose ?_
    rw [ite_eq_right win]
    exact .stop run
  | ok _ t =>
    refine Seq.more (x := Outcome.accepted) (t := t) (.more choose ?_) ?_
    · rw [ite_eq_right win]
      exact .more run rfl
    · exact (finish_exact _ _ _).mpr rfl

theorem reply_exec {p : Invocation} {trigger scope data o e}
    (frame : Frame c s a a.pending) (pending : a.pending = #[p])
    (reply : Reply p cmd trigger scope data)
    (found : owner c.definition p.id = some o) (edges : c.group o.id trigger = #[e]) :
    (Turn.execute cmd).run s =
      (suffix #[e] (extra scope data)).run (replace s (consumed a)) := by
  have clear : (Tree.consumeWorker 0 p.generation).run s = .ok () (replace s (consumed a)) := by
    rw [Tree.consumeWorker, update frame]
    simp [pending, consumed]
  have step : Complete 0 p.id p.generation trigger scope data s
      ((Turn.react 0 #[e] (extra scope data)).run (replace s (consumed a))) := by
    refine .more frame.chart ?_
    unfold owner at found
    rw [found]
    simp only [edges]
    exact .more clear rfl
  apply (execute_exact _ _ _).mp
  rw [suffix, EStateM.run_bind]
  cases hr : (Turn.react 0 #[e] (extra scope data)).run (replace s (consumed a)) <;>
    rw [hr] at step
  · cases reply <;> exact Seq.more step ((finish_exact _ _ _).mpr rfl)
  · cases reply <;> exact Seq.stop step

theorem event_miss {fields} (frame : Frame c s a a.pending)
    (miss : (c.select a (some fields)).edges = #[]) :
    ∃ o t, o ≠ Outcome.accepted ∧
      (Turn.execute (.deliver 0 (.event fields))).run s = .ok o t := by
  let sel := c.select a (some fields)
  have choose : SelectEvent 0 fields s (.ok sel (logged c s a fields)) :=
    .more frame.chart (.more frame.actor (.more rfl rfl))
  have empty : sel.edges.isEmpty := Array.isEmpty_iff.mpr miss
  let o := sel.miss
  have refuse : o ≠ .accepted := by
    unfold o Selection.miss
    split
    · simp
    · split <;> simp
  refine ⟨o,logged c s a fields,refuse,(execute_exact _ _ _).mp ?_⟩
  refine Seq.more (x := o) (t := logged c s a fields) (.more choose ?_) ?_
  · rw [ite_eq_left empty]; rfl
  · unfold o Selection.miss
    split
    · rfl
    · split <;> rfl

/-- Classify all raw executions after admission. The third branch reaches
react regardless of whether any subsequent operation succeeds. -/
def Branch (c : Chart) (a : Actor) (s : Draft) (src : String) (f : Facts)
    (visit : Visit) (cmd : Turn.Command) : Prop :=
  (∃ to, cmd = .advance to) ∨
  (∃ fields, cmd = .deliver 0 (.event fields) ∧ (c.select a (some fields)).edges = #[]) ∨
  ∃ e σ p u, Selected c a cmd e σ ∧ Provides p σ ∧ along c src f visit p e ∧
    Frame c u (consumed a) ∧ u.spent = s.spent ∧ u.intents = s.intents ∧
    (Turn.execute cmd).run s = (suffix #[e] σ).run u

theorem branch (frame : Frame c s a a.pending) (value : a.value = #[src])
    (owned : Owned n a) (check : choices c src f visit n)
    (admitted : Incoming c a cmd) : Branch c a s src f visit cmd := by
  simp only [choices, Bool.and_eq_true] at check
  obtain ⟨⟨_,handlers⟩,replies⟩ := check
  cases admitted with
  | advance => exact .inl ⟨_,rfl⟩
  | @event fields name schema ty read matchesEvent =>
    right
    by_cases miss : (c.select a (some fields)).edges = #[]
    · exact .inl ⟨_,rfl,miss⟩
    obtain ⟨e,win,ev,ok⟩ := select_event value handlers miss
    simp only [ty,Option.getD_some] at ev
    simp only [onEvent,ev,read,Option.any_some,Bool.and_eq_true,Option.isNone_iff_eq_none] at ok
    rw [Owned,ok.1] at owned
    have current : consumed a = a := by unfold consumed; rw [← owned]
    refine .inr ⟨e,_,_,logged c s a fields,.event win,provides_event matchesEvent,ok.2,?_,rfl,rfl,?_⟩
    · rw [current]
      have fr := frame.log (s.trace ++ (c.select a (some fields)).trace)
      rw [owned] at fr
      exact fr
    · rw [event_exec frame miss,win]
  | @reply cmd p trigger scope data schema mem reply read matchesData =>
    right; right
    unfold Owned at owned
    cases hw : n.invoke <;> rw [hw] at owned replies
    · simp [owned] at mem
    rename_i w
    obtain ⟨q,pending,id,source⟩ := owned
    have eq : p = q := by simpa [pending] using mem
    subst q
    have ok : onReply c src f visit w trigger scope := by
      cases reply
      · exact (Bool.and_eq_true_iff.mp replies).1
      · exact (Bool.and_eq_true_iff.mp replies).2
    unfold onReply at ok
    rw [← id] at ok
    simp only [Option.any_eq_true] at ok
    obtain ⟨o,found,ok⟩ := ok
    split at ok <;> try contradiction
    rename_i e group
    have edges : c.group o.id trigger = #[e] := Array.toList_inj.mp group
    rw [← source,read] at ok
    exact ⟨e,_,_,replace s (consumed a),.reply pending reply read matchesData found edges,
      provides matchesData scope, ok, replace_frame frame a.context a.value #[], rfl,rfl,
      reply_exec frame pending reply found edges⟩

end Reprise.Verification.Invariants
