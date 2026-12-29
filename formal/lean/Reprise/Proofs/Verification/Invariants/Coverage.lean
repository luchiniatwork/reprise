import Reprise.Proofs.Verification.Invariants.Selection

/-! A checked table is an inductive invariant over kernel snapshots.
Expose the sharper intermediate facts and the accepted transition too. -/
namespace Reprise.Verification.Invariants
open Core Proofs Static

variable {d : Definition} {rows : Rows} {visit : Visit} {s t : Draft} {prev next : Snapshot}
  {a b : Actor} {cmd : Turn.Command} {x input : Lean.Json} {c : Chart}

structure Settled (d : Definition) (rows : Rows) (a : Actor) (src : String) (f : Facts) (n : Node) : Prop where
  value : a.value = #[src]
  paths : (Chart.build d).active #[src] = #[src]
  lookup : (Chart.build d).nodes.get? src = some n
  pending : Owned n a
  input : matchesSchema a.input d.input
  facts : Models f a.context
  row : (src,f) ∈ rows

def Valid (d : Definition) (rows : Rows) (prev : Snapshot) (a : Actor) : Prop :=
  Single prev a a.pending ∧ ∃ src f n, Settled d rows a src f n

def Invariant (d : Definition) (rows : Rows) (prev : Snapshot) : Prop :=
  ∃ a, Valid d rows prev a

theorem Valid.branch (valid : Valid d rows prev a) (hc : compatible? d prev = some s)
    (hi : Admission s x (.ok cmd)) (checked : check d rows visit) :
    ∃ src f n, Settled d rows a src f n ∧ flat (Chart.build d) n ∧
      Branch (Chart.build d) a s src f (post rows visit) cmd := by
  obtain ⟨frame,src,f,n,h⟩ := valid
  have start := resume frame hc
  have row := List.all_eq_true.mp (Bool.and_eq_true_iff.mp checked).2 _ h.row
  simp only [h.lookup, Option.any_some] at row
  exact ⟨src,f,n,h,(Bool.and_eq_true_iff.mp (Bool.and_eq_true_iff.mp row).1).1,
    Invariants.branch start h.value h.pending row (incoming start hi)⟩

/-- Unconditional inversion of the check on the selected edge. -/
theorem along_sound {src f σ n e p} (state : Settled d rows a src f n)
    (node : flat (Chart.build d) n) (payload : Provides p σ)
    (ok : along (Chart.build d) src f (post rows visit) p e) :
    Batch (Chart.build d) #[src] #[e] ∧
    ∃ dst m g, e.target = some dst ∧ Land (Chart.build d) #[src] #[e] dst m ∧
      post rows visit dst g ∧
      ∀ ctx, assigned (Chart.build d) (consumed a) #[e] σ = .ok ctx → Models g ctx := by
  simp only [along, Bool.and_eq_true, Option.any_eq_true] at ok
  obtain ⟨basicEdge,dst,target,l,g,tr,pass⟩ := ok
  obtain ⟨m,hl⟩ := land l
  exact ⟨.edge state.lookup node basicEdge,dst,m,g,target,hl,pass,
    fun _ run => transfer_sound state.input state.facts payload tr run⟩

/-- If entry is reached, the suffix starts with the actual Tree.enter;
a failed assignment stops the raw execution before entry. -/
theorem raw_suffix {n before es dst σ} (frame : Frame c s a) (fresh : s.spent = 0)
    (v : a.value = before) (batch : Batch c before es) (l : Land c before es dst n) :
    let result := (suffix es σ).run s
    match assigned c a es σ with
    | .error reason => ∃ u, result = .error reason u
    | .ok ctx => ∃ u b, Frame c u b ∧ b.context = ctx ∧ b.input = a.input ∧
        b.value = #[dst] ∧ u.intents = s.intents ∧
        result = (enterThen n >>= fun _ => finishTurn 0).run u := by
  have h := Invariants.reaction frame fresh v batch l σ
  simp only [suffix,EStateM.run_bind]
  cases he : assigned c a es σ <;> rw [he] at h
  · obtain ⟨u,err⟩ := h
    rw [err]
    exact ⟨u,rfl⟩
  · obtain ⟨u,b,f,ctx,inp,hv,ints,eq⟩ := h
    rw [l.id] at hv
    exact ⟨u,b,f,ctx,inp,hv,ints,by rw [eq]⟩

/-- Accepted suffix, from the same pre-entry point through settlement. -/
theorem suffix_ok {before es dst n σ g old} (frame : Frame (Chart.build d) s a)
    (fresh : s.spent = 0) (empty : s.intents = #[]) (v : a.value = before)
    (batch : Batch (Chart.build d) before es) (l : Land (Chart.build d) before es dst n)
    (inp : matchesSchema a.input d.input) (pass : post rows visit dst g)
    (facts : ∀ ctx, assigned (Chart.build d) a es σ = .ok ctx → Models g ctx)
    (run : (suffix es σ).run s = .ok .accepted t) :
    ∃ b, Valid d rows (staged old t) b ∧ b.value = #[dst] ∧ b.input = a.input ∧
      assigned (Chart.build d) a es σ = .ok b.context ∧ Capture d n b t.intents := by
  have h := raw_suffix (σ := σ) frame fresh v batch l
  dsimp only at h
  rw [run] at h
  cases ha : assigned (Chart.build d) a es σ <;> rw [ha] at h
  · obtain ⟨_,bad⟩ := h; cases bad
  obtain ⟨u,root,pre,ctx,inputEq,value,ints,eq⟩ := h
  rw [EStateM.run_bind] at eq
  cases hr : (enterThen n).run u <;> rw [hr] at eq <;> try contradiction
  rename_i _ after
  obtain ⟨b,mid,hv,hc,hi,owned,capture⟩ := enter_ok pre l.flatNode (ints.trans empty) hr
  have leaf := hv.trans value
  obtain ⟨trace,stable⟩ := Static.settle mid leaf l.stable
  simp only [finishTurn,EStateM.run_bind,stable,Static.drain (mid.log trace).mail,
    EStateM.run_pure] at eq
  cases eq
  have same := hi.trans inputEq
  have wrote := hc.trans ctx
  have single : Single (staged old after) b b.pending :=
    ⟨mid.actors,mid.root,mid.parent,mid.pending,mid.queue,mid.timers,mid.mail⟩
  simp only [post,covers,Bool.and_eq_true,List.any_eq_true,Prod.exists,beq_iff_eq] at pass
  obtain ⟨⟨_,f,mem,rfl,weaken⟩,_⟩ := pass
  have model := (facts _ ha).weaken weaken
  exact ⟨b,⟨single,_,f,n,leaf,l.paths,l.lookup,owned,same.symm ▸ inp,wrote.symm ▸ model,mem⟩,
    leaf,same,by rw [wrote],capture⟩

theorem input_matches {x schema fields} (h : readInput x schema = some fields) :
    matchesSchema fields schema := by
  simp [readInput,bind,Option.bind_eq_some_iff,guard] at h
  grind

theorem accepted_init (checked : check d rows visit)
    (ok : (Core.initialize d input).outcome = .accepted)
    (out : (Core.initialize d input).snapshot = some next) :
    ∃ b n, Valid d rows next b ∧ b.value = #[d.initial] ∧ b.context = d.context ∧
      (Chart.build d).nodes.get? d.initial = some n ∧
      Capture d n b (Core.initialize d input).intents := by
  have legal := initialize_sound d input
  generalize Core.initialize d input = result at *
  cases legal with
  | profileMismatch | invalid => cases ok
  | @run fields _ _ _ read started pub =>
    obtain ⟨t,_,rfl,_,_,rfl⟩ := pub.accepted ok
    cases out
    simp only [check, Bool.and_eq_true] at checked
    obtain ⟨⟨⟨_,landing⟩,pass⟩,_⟩ := checked
    obtain ⟨n,l⟩ := land landing
    have frame : Frame (Chart.build d) (Tree.initial d fields) (Tree.freshActor d fields) :=
      ⟨⟨rfl,rfl,rfl,rfl,rfl,rfl,rfl⟩,rfl⟩
    have run : (suffix #[] {}).run (Tree.initial d fields) = .ok .accepted t :=
      (start_exact _ _).mp started
    obtain ⟨b,h,v,_,ctx,capture⟩ := suffix_ok (old := none) frame rfl rfl rfl .start l
      (input_matches read) pass (by
        intro ctx he
        rw [assigned_empty] at he
        cases he; exact seed_sound d) run
    rw [assigned_empty] at ctx
    exact ⟨b,n,h,v,(Except.ok.inj ctx).symm,l.lookup,capture⟩

/-- An admitted advance cannot run a reaction, including on clock overflow. -/
theorem advance_eq {to} (frame : Frame c s a a.pending) :
    (Turn.execute (.advance to)).run s =
      if to ≤ maxSafe then .ok .accepted (Advance.atTime s to) else .error .overflow s := by
  have quiet : Advance.Quiet s.snapshot to := by simp [Advance.Quiet,frame.timers]
  apply (execute_exact _ _ _).mp
  rw [Advance.execute_advance]
  split
  · exact .more (Advance.advance_quiet quiet (by assumption)) rfl
  · rename_i bound
    refine .stop (.more (t := s) (x := ()) ?_ ?_)
    · rw [Advance.Rounds]
      exact .more (.more (.quiet quiet) rfl) rfl
    · simp [Advance.Clock,bound]

/-- Concrete accepted step. In the second branch the payload in Selected
and the request in Capture are the actual values, including on retries. -/
def Transition (d : Definition) (a b : Actor) (cmd : Turn.Command) (intents : Array Intent) : Prop :=
  (∃ to, cmd = .advance to ∧ b = a ∧ intents = #[]) ∨
  ∃ e σ dst n, Selected (Chart.build d) a cmd e σ ∧
    e.target = some dst ∧ (Chart.build d).nodes.get? dst = some n ∧
    b.value = #[dst] ∧ b.input = a.input ∧
    assign e.assign d.contextSchema (actorScopes a σ) d.model = .ok b.context ∧ Capture d n b intents

theorem execute_ok (valid : Valid d rows prev a) (checked : check d rows visit)
    (hc : compatible? d prev = some s) (hi : Admission s x (.ok cmd))
    (run : (Turn.execute cmd).run s = .ok .accepted t) :
    ∃ b, Valid d rows (staged (some prev) t) b ∧ Transition d a b cmd t.intents := by
  obtain ⟨src,f,n,state,node,action⟩ := valid.branch hc hi checked
  have frame := resume valid.1 hc
  obtain ⟨_,fresh,_,empty⟩ := compatible_fresh hc
  rcases action with ⟨to,rfl⟩ | ⟨fields,rfl,miss⟩ | ⟨e,σ,p,u,sel,payload,edge,fr,spent,ints,exec⟩
  · rw [advance_eq frame] at run
    split at run <;> cases run
    exact ⟨a,⟨⟨frame.actors,frame.root,frame.parent,rfl,frame.queue,frame.timers,frame.mail⟩,
      valid.2⟩,.inl ⟨to,rfl,rfl,empty⟩⟩
  · obtain ⟨_,_,ne,eq⟩ := event_miss frame miss
    rw [eq] at run; cases run; contradiction
  · obtain ⟨batch,dst,m,g,target,l,pass,facts⟩ := along_sound state node payload edge
    rw [exec] at run
    obtain ⟨b,h,v,i,write,capture⟩ := suffix_ok (old := some prev) fr (spent.trans fresh)
      (ints.trans empty) state.value batch l state.input pass facts run
    exact ⟨b,h,.inr ⟨e,σ,dst,m,sel,target,l.lookup,v,i,write,capture⟩⟩

theorem accepted_step (valid : Valid d rows prev a) (checked : check d rows visit)
    (ok : (Core.step d prev x).outcome = .accepted) (out : (Core.step d prev x).snapshot = some next) :
    ∃ b cmd, Valid d rows next b ∧ admitted? d prev x = some cmd ∧
      Transition d a b cmd (Core.step d prev x).intents := by
  have legal := step_sound d prev x
  generalize Core.step d prev x = result at *
  cases legal with
  | incompatible => cases ok
  | reject _ hi =>
    have refused := hi.determines
    simp only [Proofs.unchanged] at ok
    rw [ok] at refused
    exact False.elim (ingress_ne_accepted _ _ refused)
  | run hc hi exec pub =>
    obtain ⟨_,_,rfl,_,_,rfl⟩ := pub.accepted ok
    cases out
    obtain ⟨b,h,tr⟩ := execute_ok valid checked hc hi ((execute_exact _ _ _).mp exec)
    exact ⟨b,_,h,by simp [admitted?,hc,hi.determines,Except.toOption],tr⟩

theorem invariant {past} (checked : check d rows visit) (reach : Reachable d past prev) :
    Invariant d rows prev := by
  apply reach.invariant
  · intro input s ok out
    obtain ⟨b,_,h,_⟩ := accepted_init checked ok out
    exact ⟨b,h⟩
  · rintro s x t ⟨a,valid⟩ ok out
    obtain ⟨b,_,h,_⟩ := accepted_step valid checked ok out
    exact ⟨b,h⟩

theorem valid_root {past} (checked : check d rows visit) (reach : Reachable d past prev)
    (root : prev.actor? 0 = some a) : Valid d rows prev a := by
  obtain ⟨b,h⟩ := invariant checked reach
  cases Option.some.inj (root.symm.trans h.1.root_eq)
  exact h

end Reprise.Verification.Invariants
