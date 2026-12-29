import Reprise.Proofs.Verification.Invariants.Check

/-! Pin down entry before imposing any success hypothesis. The same
decomposition retains the actual captured request on publication. -/
namespace Reprise.Verification.Invariants
open Core Proofs Static

variable {c : Chart} {s t : Draft} {a : Actor} {ps : Array Invocation} {n : Node}

def replace (s : Draft) (b : Actor) :=
  {s with snapshot := {s.snapshot with actors := #[b]}}

theorem update (h : Frame c s a ps) (f : Actor → Actor) :
    (Tree.updateActor 0 f).run s = .ok () (replace s (f a)) := by
  simp [Tree.updateActor, Tree.modifySnapshot, h.actors, h.root, TreeM.run_bind, replace]

theorem unchanged (h : Frame c s a ps) : replace s a = s := by
  simp [replace, ← h.actors]

theorem replace_frame (h : Frame c s a ps) (ctx v pending) :
    Frame c (replace s {a with context := ctx, value := v, pending})
      {a with context := ctx, value := v, pending} pending :=
  ⟨⟨rfl,h.root,h.parent,rfl,h.queue,h.timers,h.mail⟩,h.lookup⟩

def entered (s : Draft) (n : Node) := {s with trace := s.trace.push (.enter 0 n.id)}

/-- Equality at entry, including errors from evaluate and increment. -/
theorem enter_eq (h : Frame c s a) (hn : flat c n) :
    (Tree.enter 0 n).run s =
      match n.invoke with
      | none => .ok () (entered s n)
      | some w => (Tree.invoke 0 c.definition w (actorScopes a)).run (entered s n) := by
  simp only [flat, Bool.and_eq_true, Option.isNone_iff_eq_none, Array.isEmpty_iff] at hn
  obtain ⟨⟨⟨⟨_,entry⟩,_⟩,child⟩,after⟩ := hn
  simp only [Tree.enter, TreeM.run_bind, h.chart, Tree.emit, TreeM.run_modify, entry,
    (h.log (s.trace.push (.enter 0 n.id))).actor, child, after, ← Array.forIn_toList,
    List.forIn_nil, entered]
  cases n.invoke with
  | none => rfl
  | some w =>
    simp only [TreeM.run_bind, TreeM.run_pure]
    cases run : (Tree.invoke 0 c.definition w (actorScopes a)).run
      {s with trace := s.trace.push (.enter 0 n.id)} <;> rfl

/-- The only pending invocation belongs to the entered worker. -/
def Owned (n : Node) (a : Actor) : Prop :=
  match n.invoke with
  | none => a.pending = #[]
  | some w => ∃ p, a.pending = #[p] ∧ p.id = w.id ∧ p.src = w.src

def Capture (d : Definition) (n : Node) (a : Actor) (intents : Array Intent) : Prop :=
  match n.invoke with
  | none => intents = #[]
  | some w => ∃ p schema, intents = #[.invoke 0 p] ∧ a.pending = #[p] ∧
    p.id = w.id ∧ p.src = w.src ∧ workerSchema? d w.src "request" = some schema ∧
    evaluate w.input schema (actorScopes a) = .ok p.request

/-- A successful invocation records exactly the immutable input. -/
theorem invoke_ok {w : Invoke} (h : Frame c s a) (empty : s.intents = #[])
    (run : (Tree.invoke 0 c.definition w (actorScopes a)).run s = .ok () t) :
    ∃ p schema, t.intents = #[.invoke 0 p] ∧
      Frame c t {a with pending := #[p]} #[p] ∧ p.id = w.id ∧ p.src = w.src ∧
      workerSchema? c.definition w.src "request" = some schema ∧
      evaluate w.input schema (actorScopes a) = .ok p.request := by
  simp only [Tree.invoke, Tree.modifySnapshot] at run
  split at run <;> try contradiction
  rename_i schema hs
  rw [TreeM.run_bind, Reads.request_run] at run
  unfold Tree.checked at run
  cases he : evaluate w.input schema (actorScopes a) <;> rw [he] at run <;> try contradiction
  rename_i request
  simp only [TreeM.run_bind, TreeM.run_pure, TreeM.run_get, TreeM.run_modify] at run
  split at run <;> try contradiction
  rename_i g u hu
  have eq : u = s := by
    unfold Tree.increment at hu
    split at hu <;> cases hu
    rfl
  subst u
  let next := {s with snapshot := {s.snapshot with generation := g}}
  have f : Frame c next a :=
    ⟨⟨h.actors,h.root,h.parent,h.pending,h.queue,h.timers,h.mail⟩,h.lookup⟩
  rw [update f] at run
  simp only [h.pending] at run
  cases run
  refine ⟨⟨w.id,g,w.src,request⟩,schema,?_,?_,rfl,rfl,hs,he⟩
  · simp [replace, next, empty]
  · exact ⟨⟨rfl,h.root,h.parent,rfl,h.queue,h.timers,h.mail⟩,h.lookup⟩

/-- Residual operations of Turn.react when no completions are enqueued. -/
def finalize (n : Node) : TreeM Unit := do
  if n.final then
    Tree.updateActor 0 fun a => {a with status := .done, queue := #[]}
    Tree.stopDescendants 0
    if (← Tree.actor 0).parent.isSome then Tree.enqueue (.finish 0)
  else
    Tree.updateActor 0 fun a => {a with queue := a.queue ++ #[]}

theorem finalize_ok (h : Frame c s a ps) (run : (finalize n).run s = .ok () t) :
    ∃ b, Frame c t b ps ∧ b.value = a.value ∧ b.context = a.context ∧ b.input = a.input ∧
      t.intents = s.intents := by
  unfold finalize at run
  split at run
  · let b := {a with status := Status.done, queue := #[]}
    have frame : Frame c (replace s b) b ps :=
      ⟨⟨rfl,h.root,h.parent,h.pending,rfl,h.timers,h.mail⟩,h.lookup⟩
    dsimp only [b] at frame
    simp only [TreeM.run_bind, update h, stop frame, frame.actor] at run
    rw [ite_eq_right (by simp [h.parent])] at run
    cases run
    exact ⟨b,frame,rfl,rfl,rfl,rfl⟩
  · simp only [update h, Array.append_empty, unchanged h] at run
    cases run
    exact ⟨a,h,rfl,rfl,rfl,rfl⟩

def enterThen (n : Node) := Tree.enter 0 n >>= fun _ => finalize n

theorem enter_ok (h : Frame c s a) (hn : flat c n) (empty : s.intents = #[])
    (run : (enterThen n).run s = .ok () t) :
    ∃ b, Frame c t b b.pending ∧ b.value = a.value ∧ b.context = a.context ∧ b.input = a.input ∧
      Owned n b ∧ Capture c.definition n b t.intents := by
  rw [enterThen, TreeM.run_bind, enter_eq h hn] at run
  have en : Frame c (entered s n) a := h.log _
  cases hi : n.invoke with
  | none =>
    rw [hi] at run
    obtain ⟨b,f,v,ctx,inp,ints⟩ := finalize_ok en run
    refine ⟨b,?_,v,ctx,inp,?_,?_⟩
    · rw [f.pending]; exact f
    · simp [Owned, hi, f.pending]
    · simp [Capture, hi, ints, entered, empty]
  | some w =>
    rw [hi] at run
    cases hr : (Tree.invoke 0 c.definition w (actorScopes a)).run (entered s n) <;>
      simp only [hr] at run <;> try contradiction
    obtain ⟨p,schema,intent,mid,id,src,sch,req⟩ := invoke_ok en empty hr
    obtain ⟨b,f,v,ctx,inp,ints⟩ := finalize_ok mid run
    refine ⟨b,?_,v,ctx,inp,?_,?_⟩
    · rw [f.pending]; exact f
    · rw [Owned,hi]; exact ⟨p,f.pending,id,src⟩
    · rw [Capture,hi]
      refine ⟨p,schema,ints.trans intent,f.pending,id,src,sch,?_⟩
      simpa only [actorScopes,ctx,inp] using req

end Reprise.Verification.Invariants
