import Reprise.Proofs.Verification.Invariants.Entry

namespace Reprise.Verification.Invariants
open Core Proofs Static

variable {c : Chart} {s : Draft} {a : Actor} {before : Array String} {es : Array Edge}
  {dst : String} {σ : Scopes} {e : Edge}

inductive Batch (c : Chart) : Array String → Array Edge → Prop where
  | start : Batch c #[] #[]
  | edge {src n e} : c.nodes.get? src = some n → flat c n → basic e → Batch c #[src] #[e]

structure Land (c : Chart) (before : Array String) (es : Array Edge) (dst : String) (n : Node) : Prop where
  active : c.active before = before
  exiting : c.exiting es before = before
  leaves : nextValue c before es = #[dst]
  paths : c.active #[dst] = #[dst]
  stable : Static.stable c dst
  completed : c.completed #[dst] = #[]
  lookup : c.nodes.get? dst = some n
  id : n.id = dst
  flatNode : flat c n

theorem land {c before es dst} (h : landing c before es dst) : ∃ n, Land c before es dst n := by
  simp only [landing, Bool.and_eq_true, active_eq, exiting_eq, beq_iff_eq, Array.isEmpty_iff,
    Option.any_eq_true] at h
  obtain ⟨⟨⟨⟨⟨⟨a,b⟩,v⟩,p⟩,q⟩,done⟩,n,lookup,id,node⟩ := h
  exact ⟨n,a,b,v,p,q,done,lookup,id,node⟩

theorem Batch.leaves {n} (batch : Batch c before es) (l : Land c before es dst n)
    (v : a.value = before) : c.leaves a es before = #[dst] := by
  rw [← l.leaves, nextValue, active_eq, exiting_eq, l.active, l.exiting]
  cases batch with
  | start => simp only [Chart.leaves,v,← Array.forIn_toList,List.forIn_nil]
  | edge _ _ basicEdge =>
    have hist := (Bool.and_eq_true_iff.mp (Bool.and_eq_true_iff.mp (Bool.and_eq_true_iff.mp
      (Bool.and_eq_true_iff.mp (Bool.and_eq_true_iff.mp basicEdge).1).1).1).1).2
    simp only [Chart.leaves, v, ← Array.forIn_toList, List.forIn_cons, List.forIn_nil,
      Option.isNone_iff_eq_none.mp hist]

private theorem idle {f : Actor → Actor} (h : Frame c s a) (eq : f a = a) :
    (Tree.updateActor 0 f).run s = .ok () s := by rw [update h, eq, unchanged h]

private theorem leave {n} (h : Frame c s a) (node : flat c n) :
    (Tree.exit 0 n).run s = .ok () {s with trace := s.trace.push (.exit 0 n.id)} := by
  simp only [flat, Bool.and_eq_true, Option.isNone_iff_eq_none] at node
  obtain ⟨⟨⟨_,ex⟩,child⟩,_⟩ := node
  have actor := (h.log (s.trace.push (.exit 0 n.id))).actor
  cases hw : n.invoke <;>
    simp [Tree.exit, ex, hw, child, EStateM.run_bind, Tree.emit, actor, h.pending] <;>
    rw [show s = {s with snapshot := {s.snapshot with timers := #[]}} by rw [← h.timers]] <;> rfl

def writeContext (s : Draft) (a : Actor) (ctx : Fields) := replace s {a with context := ctx}

private theorem act (h : Frame c s a) (ok : basic e) (σ) :
    (Tree.act 0 e.toActions σ).run s =
      match assign e.assign c.definition.contextSchema (actorScopes a σ) c.definition.model with
      | .error reason => .error reason s
      | .ok ctx => .ok () (writeContext s a ctx) := by
  simp only [basic, Bool.and_eq_true, Array.isEmpty_iff, Option.isNone_iff_eq_none] at ok
  obtain ⟨⟨⟨⟨_,raise⟩,stop⟩,spawn⟩,send⟩ := ok
  simp only [Tree.act, EStateM.run_bind, h.actor, h.chart, Tree.checked, stop, spawn,
    send, Option.getD_none, raise, Array.map_empty, Array.append_empty,
    ← Array.forIn_toList, List.forIn_nil]
  cases assign e.assign c.definition.contextSchema (actorScopes a σ) c.definition.model <;> try rfl
  simp only [EStateM.run_pure,update h]
  rfl

def patches (es : Array Edge) := (es[0]?.map (·.assign)).getD #[]

def assigned (c : Chart) (a : Actor) (es : Array Edge) (σ : Scopes) :=
  assign (patches es) c.definition.contextSchema (actorScopes a σ) c.definition.model

theorem assigned_empty (c : Chart) (a : Actor) (σ) : assigned c a #[] σ = .ok a.context := by
  have eq : (actorScopes a σ).get? "context" = some a.context := by simp [actorScopes]
  rw [assigned, assign, eq]
  rfl

private theorem actions (h : Frame c s a) (batch : Batch c before es) (σ) :
    (Turn.actions 0 es σ).run s =
      match assigned c a es σ with
      | .error reason => .error reason s
      | .ok ctx => .ok () (writeContext s a ctx) := by
  cases batch with
  | start =>
    rw [assigned_empty]
    change EStateM.Result.ok () s = .ok () (replace s a)
    rw [unchanged h]
  | @edge _ _ e _ _ basicEdge =>
    simp only [Turn.actions, ← Array.forIn_toList, List.forIn_cons, List.forIn_nil,
      EStateM.run_bind, act h basicEdge, EStateM.run_pure]
    rw [assigned, show patches #[e] = e.assign from rfl]
    cases assign e.assign c.definition.contextSchema (actorScopes a σ) c.definition.model <;> rfl

private def takeAll (es : Array Edge) : TreeM PUnit :=
  forIn es PUnit.unit fun edge _ => do
    Tree.charge
    Tree.emit (.take 0 edge.id)
    pure (.yield .unit)

private def leaveAll (c : Chart) (before : Array String) : TreeM PUnit :=
  forIn before PUnit.unit fun path _ => do
    let some n := c.nodes.get? path | throw .type
    if n.initial.isSome || n.regions?.isSome then
      Tree.updateActor 0 fun a => { a with history := a.history.insert path (before.filter (within path)) }
    Tree.exit 0 n
    pure (.yield .unit)

private theorem takeAll_run (h : Frame c s a) (batch : Batch c before es) (fresh : s.spent = 0) :
    ∃ t, (takeAll es).run s = .ok .unit t ∧ Frame c t a ∧ t.intents = s.intents := by
  cases batch with
  | start => exact ⟨s,rfl,h,rfl⟩
  | edge =>
    have paid : s.spent < workLimit := by simp [fresh, workLimit]
    simp only [takeAll, ← Array.forIn_toList, List.forIn_cons, List.forIn_nil,
      EStateM.run_bind, charge_success paid, Tree.emit, EStateM.run_modify, EStateM.run_pure]
    exact ⟨_,rfl,⟨h.toSingle,h.lookup⟩,rfl⟩

private theorem leaveAll_run (h : Frame c s a) (batch : Batch c before es) :
    ∃ t, (leaveAll c before).run s = .ok .unit t ∧ Frame c t a ∧ t.intents = s.intents := by
  cases batch with
  | start => exact ⟨s,rfl,h,rfl⟩
  | edge lookup node _ =>
    have hl := leave h node
    simp only [flat, Bool.and_eq_true, Option.isNone_iff_eq_none] at node
    obtain ⟨⟨⟨⟨⟨⟨_,init⟩,regions⟩,_⟩,_⟩,_⟩,_⟩ := node
    simp only [leaveAll, ← Array.forIn_toList, List.forIn_cons, List.forIn_nil, lookup,
      init, regions, Option.isSome_none, Bool.or_self, Bool.false_eq_true, ↓reduceIte,
      EStateM.run_bind, hl, EStateM.run_pure]
    exact ⟨_,rfl,h.log _,rfl⟩

/-- Actual entry point. No condition on the result of the reaction. -/
def Before (c : Chart) (n : Node) (ctx : Fields) (a : Actor) (s : Draft)
    (r : Result Unit) : Prop :=
  ∃ t b, Frame c t b ∧ b.context = ctx ∧ b.input = a.input ∧ b.value = #[n.id] ∧
    t.intents = s.intents ∧ r = (enterThen n).run t

theorem reaction {n} (h : Frame c s a) (fresh : s.spent = 0)
    (v : a.value = before) (batch : Batch c before es) (l : Land c before es dst n)
    (σ : Scopes) :
    let r := (Turn.react 0 es σ).run s
    match assigned c a es σ with
    | .error reason => ∃ t, r = .error reason t
    | .ok ctx => Before c n ctx a s r := by
  obtain ⟨u,take,hu,iu⟩ := takeAll_run h batch fresh
  obtain ⟨w,exit,hw,iw⟩ := leaveAll_run hu batch
  have entry : (!es.isEmpty && es.all (·.target.isNone)) = false := by
    cases batch with
    | start => rfl
    | @edge _ _ e _ _ he =>
      simp only [basic, Bool.and_eq_true] at he
      cases te : e.target <;> simp [te] at he ⊢
  have retained : before.filter (fun x => !before.contains x) = #[] := by
    cases batch <;> simp
  dsimp only
  unfold Turn.react
  rw [EStateM.run_bind]
  unfold takeAll at take
  rw [take]
  simp only [entry, Bool.false_eq_true, ↓reduceIte, EStateM.run_bind, hu.chart, hu.actor,
    v, l.active, l.exiting, retained]
  rw [idle hu (by simp [hu.queue]; rw [← hu.queue])]
  dsimp only
  unfold leaveAll at exit
  erw [exit]
  simp only [actions hw batch]
  cases ha : assigned c a es σ with
  | error => exact ⟨w,rfl⟩
  | ok ctx =>
    let cur := {a with context := ctx}
    have mid : Frame c (writeContext w a ctx) cur :=
      ⟨⟨rfl,h.root,h.parent,h.pending,h.queue,hw.timers,hw.mail⟩,hw.lookup⟩
    have lv := batch.leaves l (a := cur) v
    let b := {cur with value := #[dst]}
    let t := replace (writeContext w a ctx) b
    have frame : Frame c t b :=
      ⟨⟨rfl,h.root,h.parent,h.pending,h.queue,hw.timers,hw.mail⟩,hw.lookup⟩
    refine ⟨t,b,frame,rfl,rfl,by rw [l.id],iw.trans iu,?_⟩
    simp only [mid.actor,lv,update mid,l.paths,← Array.forIn_toList,List.forIn_cons,
      List.forIn_nil,Array.contains_empty,Bool.false_eq_true,↓reduceIte,l.lookup,
      show #[dst][0]? = some dst from rfl, Option.bind_some,l.completed,Array.filter_empty,Array.map_empty,
      EStateM.run_bind, EStateM.run_pure]
    unfold enterThen
    rw [EStateM.run_bind]
    cases eq : (Tree.enter 0 n).run t <;> rfl

end Reprise.Verification.Invariants
