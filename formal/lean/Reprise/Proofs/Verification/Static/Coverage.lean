-- The passive fragment excludes all writes, including typed mutations.
import Reprise.Proofs.Verification.Static.Reaction
import Reprise.Proofs.Advance

/-! Recover a finite successor from an accepted kernel decision. The private
loop, append-trace and selection helpers are checked at their uses by
definitional equality. No assumption that a reached tree is quiescent. -/
namespace Reprise.Verification.Static
open Core Proofs

variable {c : Chart} {s t : Draft} {a : Actor} {leaf : String}

private def rep (tick : TreeM Bool) : TreeM Unit := do
  for _ in [:workLimit + 1] do
    unless ← tick do return
  throw .limit

private theorem once {tick : TreeM Bool} (h : tick.run s = .ok false t) :
    (rep tick).run s = .ok () t := by
  unfold rep
  rw [Std.Legacy.Range.forIn_eq_forIn_range']
  simp only [Std.Legacy.Range.size, workLimit, Nat.reduceAdd, Nat.reduceSub, Nat.reduceDiv]
  rw [List.range'_succ, List.forIn_cons]
  simp only [EStateM.run_bind, h]
  rfl

theorem drain (h : s.snapshot.mail = #[]) : Turn.drain.run s = .ok () s := by
  unfold Turn.drain
  apply once
  simp [Tree.popMail, h, EStateM.run_bind]

private def choose (ev : Option Fields) : TreeM Selection := do
  let sel := (← Tree.chart 0).select (← Tree.actor 0) ev
  Tree.appendTrace sel.trace
  return sel

private theorem choose_run {p} (h : Frame c s a p) (ev) :
    (choose ev).run s = .ok (c.select a ev) {s with trace := s.trace ++ (c.select a ev).trace} := by
  simp [choose, EStateM.run_bind, h.chart, h.actor, Tree.appendTrace]
  rfl

theorem settle {p} (h : Frame c s a p) (ha : a.value = #[leaf]) (no : stable c leaf) :
    ∃ xs, (Turn.settle 0).run s = .ok () {s with trace := xs} := by
  by_cases done : (a.status == .done) = true
  · refine ⟨s.trace, ?_⟩
    unfold Turn.settle
    apply once
    simp only [EStateM.run_bind, h.actor, done, ↓reduceIte, EStateM.run_pure]
  refine ⟨s.trace ++ (c.select a).trace, ?_⟩
  unfold Turn.settle
  apply once
  simp only [EStateM.run_bind, h.actor, done, Bool.false_eq_true, ↓reduceIte]
  erw [choose_run h none]
  have success : (c.select a).failed = false := by
    simp [Chart.select, ha, show (c.path leaf).all (fun id => (c.group id .always).isEmpty) = true from no]
  simp [success, select_none ha no, Tree.popLocal, (h.log (s.trace ++ (c.select a).trace)).actor,
    EStateM.run_bind, h.queue]

private theorem finish (ha : At c #[leaf] s) (no : stable c leaf)
    (ok : Finish 0 s (.ok .accepted t)) : At c #[leaf] t := by
  obtain ⟨a,h,hv⟩ := ha
  obtain ⟨xs, settled⟩ := settle h hv no
  have run := (finish_exact _ _ _).mp ok
  simp only [finishTurn, EStateM.run_bind, settled, drain (h.log xs).mail, EStateM.run_pure] at run
  cases run
  exact ⟨a,h.log xs,hv⟩

theorem resume {d prev p} (h : Single prev a p) (hc : compatible? d prev = some s) :
    Frame (Chart.build d) s a p := by
  have res : Tree.resume d prev = .ok
      {snapshot := prev, charts := Std.TreeMap.ofList [(0, Chart.build d)]} := by
    simp [Tree.resume, h.actors, h.root, ← Array.forIn_toList]
    rfl
  unfold compatible? at hc
  simp only [res, Except.toOption, bind, Option.bind, pure, h.actors, ← Array.forIn_toList,
    List.forIn_cons, List.forIn_nil] at hc
  repeat' first | split at hc | cases hc
  exact ⟨h,rfl⟩

theorem routed {x prev envelope actor p} (h : Single prev a p)
    (hr : readOuter x prev = .ok (.recorded actor envelope)) : actor = a := by
  have only : ∀ id b, prev.actor? id = some b → b = a := by
    intro id b hb
    simp [Snapshot.actor?, h.actors] at hb
    exact hb.2.symm
  unfold readOuter at hr
  repeat' first | split at hr | dsimp only at hr | cases hr
  all_goals exact only _ _ (by assumption)

private theorem admitted {x cmd} (h : Frame c s a) (hi : Admission s x (.ok cmd)) :
    (∃ to, cmd = .advance to) ∨
    ∃ fields name, cmd = .deliver 0 (.event fields) ∧ eventType? fields = some name := by
  cases hi with
  | advance => exact .inl ⟨_,rfl⟩
  | deliver route _ read =>
    have eq := routed h.toSingle route
    subst_vars
    rw [h.root]
    rw [h.pending] at read
    right
    unfold readRecorded at read
    split at read
    · contradiction
    · simp [resolveWorker, correlate?] at read
    · repeat' first | split at read | dsimp only at read | cases read
      exact ⟨_,_,rfl,by assumption⟩

/-- With no timers, the first tick is silent. Acceptance of the whole
operation still requires Clock success; time is not a finite-state key. -/
private theorem time_at {to} (h : At c #[leaf] s)
    (exec : Execute (.advance to) s (.ok .accepted t)) : At c #[leaf] t := by
  obtain ⟨a,frame,hv⟩ := h
  have quiet : Advance.Quiet s.snapshot to := by simp [Advance.Quiet, frame.timers]
  cases Advance.execute_advance.mp exec with
  | more first last =>
    cases last
    cases first with
    | more rounds clock =>
      rw [Advance.Rounds] at rounds
      cases rounds with
      | more tick rest =>
        cases tick with
        | more fire next =>
          have eq := (Advance.fire_exact to _ _).mp fire
          rw [Advance.fire_quiet quiet] at eq
          cases eq
          cases next
          cases rest
          unfold Advance.Clock at clock
          split at clock <;> cases clock
          exact ⟨a, ⟨⟨frame.actors,frame.root,frame.parent,frame.pending,frame.queue,
            frame.timers,frame.mail⟩,frame.lookup⟩, hv⟩

/-- A successful external event dispatch must have actually selected an edge. -/
private theorem dispatch {fields}
    (h : Frame c s a) (run : Dispatch 0 fields s (.ok .accepted t)) :
    let sel := c.select a (some fields)
    sel.edges ≠ #[] ∧ (Turn.react 0 sel.edges (Std.TreeMap.ofList [("event",fields)])).run
      {s with trace := s.trace ++ sel.trace} = .ok () t := by
  have eq := (dispatch_exact _ _ _ _).mp run
  unfold Turn.dispatch at eq
  rw [EStateM.run_bind] at eq
  erw [choose_run h (some fields)] at eq
  dsimp only at eq
  split at eq
  · unfold Selection.miss at eq
    split at eq
    · cases eq
    · split at eq <;> cases eq
  · rename_i ne
    rw [EStateM.run_bind] at eq
    split at eq <;> cases eq
    exact ⟨fun h => ne (Array.isEmpty_iff.mpr h), by assumption⟩

private theorem event_run {fields}
    (exec : Execute (.deliver 0 (.event fields)) s (.ok .accepted t)) :
    ∃ u, Dispatch 0 fields s (.ok .accepted u) ∧ Finish 0 u (.ok .accepted t) := by
  cases exec with
  | @more _ o u _ dispatch rest =>
    cases o <;> first | exact ⟨u,dispatch,rest⟩ | cases rest

/-- Check single-leaf descent and stability at every landing site, not
only those proposed by the producer. -/
def land (c : Chart) (v : Array String) (es : Array Edge) (post : String → Bool) : Bool :=
  match (nextValue c v es).toList with
  | [dst] => stable c dst && post dst
  | _ => false

def passive (a : Actions) : Bool :=
  a.assign.isEmpty && a.raise.isEmpty && a.stop?.isNone && a.spawn?.isNone && a.sendTo?.isNone &&
    a.mutate?.isNone

def plain (e : Edge) : Bool :=
  passive e.toActions && e.target.isSome && e.history?.isNone

theorem plain_batch {e} (h : plain e) : Batch #[e] := by
  simp only [plain, passive, Bool.and_eq_true, Array.isEmpty_iff, Option.isNone_iff_eq_none] at h
  obtain ⟨⟨⟨⟨⟨⟨⟨ha,hr⟩,hs⟩,hc⟩,hm⟩,hw⟩,ht⟩,hh⟩ := h
  exact .event (by change Actions.mk _ _ _ _ _ _ = {}; rw [ha,hr,hs,hc,hm,hw]) ht hh

variable {d : Definition} {prev next : Snapshot}

/-- Invert reaction, settlement, drain, and publication of a staged snapshot. -/
private theorem land_sound {v es extra u old post}
    (q : quiet c) (start : At c v s) (b : Batch es)
    (h : land c v es post)
    (run : (Turn.react 0 es extra).run s = .ok () u)
    (rest : Finish 0 u (.ok .accepted t)) :
    ∃ a leaf, Single (staged old t) a ∧ a.value = #[leaf] ∧ post leaf := by
  have mid := reaction q b extra _ _ _ start run
  unfold land at h
  split at h <;> try contradiction
  rename_i dst hv
  have eq : nextValue c v es = #[dst] := Array.toList_inj.mp hv
  rw [eq] at mid
  obtain ⟨no,pass⟩ := Bool.and_eq_true_iff.mp h
  obtain ⟨a,frame,val⟩ := finish mid no rest
  exact ⟨a,dst,⟨frame.actors,frame.root,frame.parent,frame.pending,frame.queue,
    frame.timers,frame.mail⟩,val,pass⟩

theorem initial_cover {input post} (q : quiet (Chart.build d))
    (check : land (Chart.build d) #[] #[] post)
    (ok : (Core.initialize d input).outcome = .accepted)
    (out : (Core.initialize d input).snapshot = some next) :
    ∃ a leaf, Single next a ∧ a.value = #[leaf] ∧ post leaf := by
  have legal := initialize_sound d input
  generalize Core.initialize d input = result at *
  cases legal with
  | profileMismatch | invalid => cases ok
  | @run fields _ _ _ _ started pub =>
    obtain ⟨t,_,rfl,_,_,rfl⟩ := pub.accepted ok
    cases out
    cases started with
    | more react rest =>
      have first : At (Chart.build d) #[] (Tree.initial d fields) :=
        ⟨Tree.freshActor d fields,⟨⟨rfl,rfl,rfl,rfl,rfl,rfl,rfl⟩,rfl⟩,rfl⟩
      exact land_sound q first .start check react rest

private theorem accepted {x}
    (ok : (Core.step d prev x).outcome = .accepted)
    (out : (Core.step d prev x).snapshot = some next) :
    ∃ s cmd t, compatible? d prev = some s ∧ Admission s x (.ok cmd) ∧
      Execute cmd s (.ok .accepted t) ∧ next = staged (some prev) t := by
  have legal := step_sound d prev x
  generalize Core.step d prev x = result at *
  cases legal with
  | incompatible => cases ok
  | reject _ hi =>
    have refused := hi.determines
    simp only [unchanged] at ok
    rw [ok] at refused
    exact False.elim (ingress_ne_accepted _ _ refused)
  | run hc hi exec pub =>
    obtain ⟨t,_,rfl,_,_,rfl⟩ := pub.accepted ok
    cases out
    exact ⟨_,_,t,hc,hi,exec,rfl⟩

def moves (c : Chart) (leaf : String) (post : Option String → String → Bool) : Bool :=
  post none leaf && handlers c leaf (fun e =>
    plain e && land c #[leaf] #[e] (post e.event))

/-- Irrespective of the payload, a successful step has one of the checked
postconditions, with exactly the event consumed by the history monitor. -/
theorem step_cover {x post}
    (q : quiet (Chart.build d)) (check : moves (Chart.build d) leaf post)
    (h : Single prev a) (ha : a.value = #[leaf])
    (ok : (Core.step d prev x).outcome = .accepted)
    (out : (Core.step d prev x).snapshot = some next) :
    ∃ root dst, Single next root ∧ root.value = #[dst] ∧
      post (recorded d prev x).event? dst := by
  obtain ⟨tick,edges⟩ := Bool.and_eq_true_iff.mp check
  obtain ⟨start,cmd,t,hc,hi,exec,rfl⟩ := accepted ok out
  have frame := resume h hc
  rcases admitted frame hi with ⟨to,rfl⟩ | ⟨fields,name,rfl,ty⟩
  · obtain ⟨root,f,hv⟩ := time_at ⟨a,frame,ha⟩ exec
    have ev : (recorded d prev x).event? = none := by
      simp [recorded, Attempt.event?, admitted?, hc, hi.determines, ok, Except.toOption]
    rw [ev]
    exact ⟨root,leaf,⟨f.actors,f.root,f.parent,f.pending,f.queue,f.timers,f.mail⟩,hv,tick⟩
  · obtain ⟨u,disp,rest⟩ := event_run exec
    obtain ⟨ne,run⟩ := dispatch frame disp
    obtain ⟨e,win,evt,pass⟩ := select_event ha edges ne
    rw [ty, Option.getD_some] at evt
    rw [win] at run
    rw [(recorded_event_iff _ _ _ name).mpr ⟨ok,start,fields,hc,hi.determines,ty⟩, ← evt]
    obtain ⟨p,landed⟩ := Bool.and_eq_true_iff.mp pass
    exact land_sound q ⟨a,frame.log _,ha⟩ (plain_batch p) landed run rest

end Reprise.Verification.Static
