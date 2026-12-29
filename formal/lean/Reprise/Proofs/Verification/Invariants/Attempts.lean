import Reprise.Proofs.Verification.Invariants.Coverage

/-! Interface for the separate use-site proof. Entry requires a prefix of
the turn to succeed, not the request evaluation or any subsequent action. -/
namespace Reprise.Verification.Invariants
open Core Proofs Static

variable {c : Chart} {d : Definition} {rows : Rows} {visit : Visit} {s : Draft}
  {a : Actor} {cmd : Turn.Command} {e : Edge} {σ : Scopes} {fields : Fields}

theorem Selected.unique {e' σ'} (h : Selected c a cmd e σ) (k : Selected c a cmd e' σ') :
    e = e' ∧ σ = σ' := by
  cases h with
  | event win =>
    cases k with
    | event win' => simp_all
    | reply _ r => cases r
  | reply pending r _ _ owner edges =>
    cases r <;> cases k with
    | reply pending' r' _ _ owner' edges' =>
      have eq := pending.symm.trans pending'
      simp only [Array.mk.injEq, List.cons.injEq, and_true] at eq
      cases eq; cases r' <;> simp_all

theorem Selected.handled (h : Selected c a (.deliver 0 (.event fields)) e σ) :
    (c.select a (some fields)).edges ≠ #[] := by
  cases h with
  | event win => simp [win]
  | reply _ r => cases r

/-- No analyzer, certificate or success of entry in the statement. A visit
is identified by the effective target and actual successful context patch. -/
structure StepEntry (d : Definition) (past : List Attempt) (prev : Snapshot) (x : Lean.Json)
    (s : Draft) (a : Actor) (cmd : Turn.Command) (e : Edge) (σ : Scopes)
    (dst : String) (ctx : Fields) : Prop where
  reachable : Reachable d past prev
  root : prev.actor? 0 = some a
  compatible : compatible? d prev = some s
  ingress : Turn.ingress s x = .ok cmd
  selected : Selected (Chart.build d) a cmd e σ
  target : e.target = some dst
  patch : assign e.assign d.contextSchema (actorScopes a σ) d.model = .ok ctx

/-- Concrete suffix starting at Tree.enter. Unfold enterThen and apply
enter_eq to get the actual Tree.invoke call on these scopes. -/
def AtEntry (d : Definition) (visit : Visit) (dst : String) (input ctx : Fields)
    (result : Result Outcome) : Prop :=
  ∃ n g u b, (Chart.build d).nodes.get? dst = some n ∧ flat (Chart.build d) n ∧
    Static.stable (Chart.build d) dst ∧ visit dst g ∧ matchesSchema input d.input ∧ Models g ctx ∧
    Frame (Chart.build d) u b ∧ b.context = ctx ∧ b.input = input ∧ b.value = #[dst] ∧
    u.intents = #[] ∧ result = (enterThen n >>= fun _ => finishTurn 0).run u

theorem step_entry {past prev x dst ctx} (checked : check d rows visit)
    (entry : StepEntry d past prev x s a cmd e σ dst ctx) :
    AtEntry d visit dst a.input ctx ((Turn.execute cmd).run s) := by
  have valid := valid_root checked entry.reachable entry.root
  have hi := ingress_sound s x
  rw [entry.ingress] at hi
  obtain ⟨src,f,n,state,node,action⟩ := valid.branch entry.compatible hi checked
  obtain ⟨_,fresh,_,empty⟩ := compatible_fresh entry.compatible
  have sel := entry.selected
  rcases action with ⟨to,rfl⟩ | ⟨fields,rfl,miss⟩ | ⟨e',σ',p,u,sel',payload,edge,fr,spent,ints,exec⟩
  · cases sel with | reply _ r => cases r
  · exact False.elim (sel.handled miss)
  obtain ⟨rfl,rfl⟩ := sel.unique sel'
  obtain ⟨batch,dst',m,g,target,l,pass,facts⟩ := along_sound state node payload edge
  cases Option.some.inj (entry.target.symm.trans target)
  have eq : assigned (Chart.build d) (consumed a) #[e] σ = .ok ctx := entry.patch
  have h := raw_suffix (σ := σ) fr (spent.trans fresh) state.value batch l
  dsimp only at h
  rw [eq] at h
  obtain ⟨t,b,frame,hc,inp,v,i,r⟩ := h
  exact ⟨m,g,t,b,l.lookup,l.flatNode,l.stable,(Bool.and_eq_true_iff.mp pass).2,state.input,
    facts _ eq,frame,hc,inp,v,i.trans (ints.trans empty),exec.trans r⟩

theorem initial_entry {input} (checked : check d rows visit)
    (read : readInput input d.input = some fields) :
    AtEntry d visit d.initial fields d.context (Turn.start.run (Tree.initial d fields)) := by
  simp only [check, Bool.and_eq_true] at checked
  obtain ⟨⟨⟨_,landing⟩,pass⟩,_⟩ := checked
  obtain ⟨n,l⟩ := land landing
  have frame : Frame (Chart.build d) (Tree.initial d fields) (Tree.freshActor d fields) :=
    ⟨⟨rfl,rfl,rfl,rfl,rfl,rfl,rfl⟩,rfl⟩
  have h := raw_suffix (σ := {}) frame rfl rfl .start l
  dsimp only at h
  rw [assigned_empty] at h
  obtain ⟨t,b,fr,ctx,inp,v,i,r⟩ := h
  exact ⟨n,seed d,t,b,l.lookup,l.flatNode,l.stable,(Bool.and_eq_true_iff.mp pass).2,
    input_matches read,seed_sound d,fr,ctx,inp,v,i,r⟩

end Reprise.Verification.Invariants
