import Reprise.Proofs.Verification.Static.Chart
import Reprise.Core.Mutations

/-! Frame rules for the real state/error monad. Only a successful operation
has to re-establish the invariant; faults cannot be published. -/
namespace Reprise.Verification.Static
open Core

structure Single (s : Snapshot) (a : Actor) (pendingWork : Array Invocation := #[]) : Prop where
  actors : s.actors = #[a]
  root : a.incarnation = 0
  parent : a.parent = none
  pending : a.pending = pendingWork
  queue : a.queue = #[]
  timers : s.timers = #[]
  mail : s.mail = #[]

theorem Single.root_eq {s a p} (h : Single s a p) : s.actor? 0 = some a := by
  simp [Snapshot.actor?, h.actors, h.root]

structure Frame (c : Chart) (s : Draft) (a : Actor) (pendingWork : Array Invocation := #[]) : Prop extends Single s.snapshot a pendingWork where
  lookup : s.charts.get? 0 = some c

def At (c : Chart) (v : Array String) (s : Draft) : Prop :=
  ∃ a, Frame c s a ∧ a.value = v

variable {s t : Draft} {a : Actor} {c : Chart} {v : Array String}

theorem Frame.chart {p} (h : Frame c s a p) : (Tree.chart 0).run s = .ok c s := by
  simp only [Tree.chart, h.lookup, EStateM.run_bind, EStateM.run_get, EStateM.run_pure]

theorem Frame.actor {p} (h : Frame c s a p) : (Tree.actor 0).run s = .ok a s := by
  simp [Tree.actor, Tree.find?, h.root_eq, EStateM.run_bind]

theorem Frame.log {p} (h : Frame c s a p) (xs : Array Trace) : Frame c {s with trace := xs} a p :=
  ⟨h.toSingle, h.lookup⟩

/-- Partial correctness suffices. In particular, a limit fault during a
reaction is not an extra successful observation. -/
def Ensures (I : Draft → Prop) (op : TreeM α) (Q : α → Draft → Prop) : Prop :=
  ∀ s x t, I s → op.run s = .ok x t → Q x t

private theorem seq {I : Draft → Prop} {f : TreeM α} {g : α → TreeM β}
    {Q : β → Draft → Prop} (P : Draft → Prop)
    (first : Ensures I f (fun _ => P)) (next : ∀ x, Ensures P (g x) Q) :
    Ensures I (f >>= g) Q := by
  intro s y t start run
  rw [EStateM.run_bind] at run
  cases h : f.run s <;> rw [h] at run
  · exact next _ _ _ _ (first _ _ _ start h) run
  · contradiction

private theorem each {I : Draft → Prop} {xs : Array α} {b : β}
    {f : α → β → TreeM (ForInStep β)}
    (body : ∀ x, ∀ p, Ensures I (f x p) (fun _ => I)) :
    Ensures I (forIn xs b f) (fun _ => I) := by
  rw [← Array.forIn_toList]
  generalize xs.toList = ys
  induction ys generalizing b with
  | nil => intro s x t h run; cases run; exact h
  | cons x xs ih =>
    rw [List.forIn_cons]
    refine seq I (body x b) ?_
    intro u
    cases u with
    | done => intro s x t h run; cases run; exact h
    | yield p => exact ih (b := p)

private theorem pure_frame {I : Draft → Prop} (x : α) : Ensures I (pure x) (fun _ => I) := by
  intro s y t h run; cases run; exact h

private theorem update {w : Array String} {f : Actor → Actor}
    (same : ∀ a, a.queue = #[] → (f a).incarnation = a.incarnation ∧ (f a).parent = a.parent ∧
      (f a).pending = a.pending ∧ (f a).queue = #[] ∧ (a.value = v → (f a).value = w)) :
    Ensures (At c v) (Tree.updateActor 0 f) (fun _ => At c w) := by
  rintro s x t ⟨a,h,hv⟩ run
  simp [Tree.updateActor, Tree.modifySnapshot, h.actors, h.root, EStateM.run_bind] at run
  obtain ⟨_,rfl⟩ := run
  obtain ⟨id, parent, pending, queue, value⟩ := same a h.queue
  exact ⟨f a, ⟨⟨rfl, id.trans h.root, parent.trans h.parent, pending.trans h.pending,
    queue, h.timers, h.mail⟩, h.lookup⟩, value hv⟩

private theorem charge : Ensures (At c v) Tree.charge (fun _ => At c v) := by
  rintro s x t ⟨a,h,hv⟩ run
  by_cases paid : s.spent < workLimit
  · rw [Proofs.charge_success paid] at run; cases run
    exact ⟨a, ⟨h.toSingle, h.lookup⟩, hv⟩
  · rw [Proofs.charge_exhausted (Nat.le_of_not_gt paid)] at run; contradiction

private theorem emit (item) : Ensures (At c v) (Tree.emit item) (fun _ => At c v) := by
  rintro s x t ⟨a,h,hv⟩ run
  cases run
  exact ⟨a, h.log _, hv⟩

private theorem exit {n : Node} (hn : quietNode c n) :
    Ensures (At c v) (Tree.exit 0 n) (fun _ => At c v) := by
  rintro s x t ⟨a,h,hv⟩ run
  simp only [quietNode, Bool.and_eq_true, Option.isNone_iff_eq_none] at hn
  obtain ⟨⟨⟨⟨⟨⟨_,hx⟩,hw⟩,hc⟩,_⟩,_⟩,_⟩ := hn
  have eq : (Tree.exit 0 n).run s = .ok () {s with trace := s.trace.push (.exit 0 n.id)} := by
    simp [Tree.exit, hx, hw, hc, EStateM.run_bind, Tree.emit]
    rw [show s = {s with snapshot := {s.snapshot with timers := #[]}} by rw [← h.timers]]
    rfl
  rw [eq] at run; cases run
  exact ⟨a, h.log _, hv⟩

private theorem enter {n : Node} (hn : quietNode c n) :
    Ensures (At c v) (Tree.enter 0 n) (fun _ => At c v) := by
  rintro s x t ⟨a,h,hv⟩ run
  simp only [quietNode, Bool.and_eq_true, Option.isNone_iff_eq_none, Array.isEmpty_iff] at hn
  obtain ⟨⟨⟨⟨⟨⟨he,_⟩,hw⟩,hc⟩,_⟩,_⟩,ht⟩ := hn
  let log := s.trace.push (.enter 0 n.id)
  have eq : (Tree.enter 0 n).run s = .ok () {s with trace := log} := by
    simp only [Tree.enter, h.chart, EStateM.run_bind, Tree.emit, EStateM.run_modify, he,
      (h.log (s.trace.push (.enter 0 n.id))).actor, hw, hc, ht,
      ← Array.forIn_toList, List.forIn_nil, EStateM.run_pure]
    rfl
  rw [eq] at run; cases run
  exact ⟨a, h.log _, hv⟩

theorem stop {p} (h : Frame c s a p) : (Tree.stopDescendants 0).run s = .ok () s := by
  rw [show s = {s with snapshot := {s.snapshot with actors := #[{a with parent := none}]}}
    by rw [← h.parent]; change s = {s with snapshot := {s.snapshot with actors := #[a]}}; rw [← h.actors]]
  rfl

/-- Exactly the batches used by initialization and by a plain event. -/
inductive Batch : Array Edge → Prop
  | start : Batch #[]
  | event {e : Edge} : e.toActions = {} → e.target.isSome → e.history? = none → Batch #[e]

private theorem Batch.entry {es} (b : Batch es) :
    (!es.isEmpty && es.all (·.target.isNone)) = false := by
  cases b with
  | start => rfl
  | @event e _ target _ =>
    cases h : e.target <;> simp [h] at target ⊢

def nextValue (c : Chart) (v : Array String) (es : Array Edge) :=
  c.leaves { (default : Actor) with value := v } es (exiting c es (active c v))

theorem Batch.leaves {es} (b : Batch es) (c : Chart) (ha : a.value = v) :
    c.leaves a es (c.exiting es (c.active v)) = nextValue c v es := by
  rw [nextValue, active_eq, exiting_eq, ← ha]
  cases b with
  | start => rfl
  | event _ _ hist =>
    simp only [Chart.leaves, ← Array.forIn_toList, List.forIn_cons, List.forIn_nil, hist]

private theorem act (extra) :
    Ensures (At c v) (Tree.act 0 {} extra) (fun _ => At c v) := by
  rintro s x t ⟨a,h,hv⟩ run
  simp only [Tree.act, writeActions, EStateM.run_bind, h.actor, h.chart, Tree.checked,
    Option.getD_none, ← Array.forIn_toList, List.forIn_nil, EStateM.run_pure] at run
  cases val : assign #[] c.definition.contextSchema (actorScopes a extra) c.definition.model <;> rw [val] at run
  · cases run
  · simp only [EStateM.run_pure] at run
    split at run <;> try contradiction
    rename_i hu
    cases run
    refine update (c := c) (v := v) ?_ _ _ _ ⟨a,h,hv⟩ hu
    intro a q
    simp [q]

private def actions (es : Array Edge) (extra : Scopes) : TreeM Unit := do
  for e in es do Tree.act 0 e.toActions extra

private theorem batch_frame {es} (b : Batch es) (extra) :
    Ensures (At c v) (actions es extra) (fun _ => At c v) := by
  cases b with
  | start => exact pure_frame ()
  | event empty _ _ =>
    unfold actions
    rw [← Array.forIn_toList]
    simp only [List.forIn_cons, List.forIn_nil, empty]
    refine seq (At c v) ?_ (fun _ => pure_frame _)
    refine seq (At c v) (seq _ (act extra) (fun _ => pure_frame _)) ?_
    intro x; cases x <;> exact pure_frame _

private theorem chart {g : Chart → TreeM α} {Q : α → Draft → Prop}
    (next : Ensures (At c v) (g c) Q) : Ensures (At c v) (Tree.chart 0 >>= g) Q := by
  rintro s x t ⟨a,h,hv⟩ run
  rw [EStateM.run_bind, h.chart] at run
  exact next _ _ _ ⟨a,h,hv⟩ run

private theorem actor {g : Actor → TreeM α} {Q : α → Draft → Prop}
    (next : ∀ a, a.value = v → a.parent = none → Ensures (At c v) (g a) Q) :
    Ensures (At c v) (Tree.actor 0 >>= g) Q := by
  rintro s x t ⟨a,h,hv⟩ run
  rw [EStateM.run_bind, h.actor] at run
  exact next a hv h.parent _ _ _ ⟨a,h,hv⟩ run

private theorem fail {I : Draft → Prop} {Q : α → Draft → Prop} {e : Failure} :
    Ensures I (throw e) Q := by
  intro s x t _ run; cases run

/-- Capture on exit can change arbitrary history. Plain descent ignores it.
The proof visits every exit and entry, skipping retained ancestors. -/
theorem reaction {es} (q : quiet c) (b : Batch es) (extra) :
    Ensures (At c v) (Turn.react 0 es extra) (fun _ => At c (nextValue c v es)) := by
  unfold Turn.react
  refine seq (At c v) ?_ ?_
  · refine each ?_
    intro e _
    exact seq _ charge (fun _ => seq _ (emit _) (fun _ => pure_frame _))
  intro _
  rw [ite_eq_right (by simp [b.entry])]
  refine chart (actor ?_)
  intro old hv _
  dsimp only
  rw [hv]
  refine seq (At c v) (update ?_) ?_
  · intro a h; simp [h]
  intro _
  refine seq (At c v) (each ?_) ?_
  · intro id _
    split
    · rename_i n hn
      have hx := exit (v := v) (quiet_lookup q hn)
      split
      · refine seq (At c v) (update ?_) (fun _ => seq _ hx (fun _ => pure_frame _))
        intro a h; simp [h]
      · exact seq _ hx (fun _ => pure_frame _)
    · exact seq (At c v) fail (fun _ => pure_frame _)
  intro _
  refine seq (At c v) (batch_frame b extra) ?_
  intro _
  refine actor ?_
  intro current hv _
  rw [b.leaves c hv]
  let w := nextValue c v es
  refine seq (At c w) (update ?_) ?_
  · intro a h; simp [h, w]
  intro _
  refine seq (At c w) (each ?_) ?_
  · intro id _
    split
    · exact pure_frame _
    split
    · rename_i n hn
      exact seq _ (enter (quiet_lookup q hn)) (fun _ => pure_frame _)
    · exact seq (At c w) fail (fun _ => pure_frame _)
  intro _
  split
  · split
    · refine seq (At c w) (update ?_) ?_
      · intro a _; simp
      intro _
      refine seq (At c w) ?_ ?_
      · rintro s x t ha run
        obtain ⟨a,h,hv⟩ := ha
        rw [stop h] at run
        cases run
        exact ⟨a,h,hv⟩
      intro _
      refine actor ?_
      intro a _ hp
      rw [hp]
      exact pure_frame _
    · simp only [no_completion q, Array.filter_empty, Array.map_empty, Array.append_empty]
      apply update
      intro a h; simp [h, w]
  · exact fail

end Reprise.Verification.Static
