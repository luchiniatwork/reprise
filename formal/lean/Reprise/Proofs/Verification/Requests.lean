import Reprise.Proofs.Verification.Invariants
import Reprise.Proofs.Reads

/-! A required read is an obligation *before* invocation, not a property of
published intents. Classify attempts before the Tree.attempt rollback. -/
open Lean
namespace Reprise.Verification.Requests
open Core Proofs Invariants

structure Site where
  state : String
  worker : String
  src : String
  field : String
  deriving DecidableEq, ToJson, FromJson

variable {d : Definition} {site : Site} {rows : Rows} {limit : Nat}

/-- Pin the indexed invocation, actual schema lookup and a real occurrence
in the request. In particular an absent key cannot prove safety vacuously. -/
def Binding (d : Definition) (site : Site) (n : Node) (w : Invoke) (schema : Json)
    (entries : J.Object) : Prop :=
  (Chart.build d).nodes.get? site.state = some n ∧ n.id = site.state ∧
  n.invoke = some w ∧ w.id = site.worker ∧ w.src = site.src ∧
  workerSchema? d w.src "request" = some schema ∧ J.field? schema site.field = some (.str "id") ∧
  J.obj w.input = .ok entries ∧ ∃ j, (site.field,j) ∈ J.sorted entries

def bound (d : Definition) (site : Site) : Bool :=
  ((Chart.build d).nodes.get? site.state).any fun n => n.id == site.state &&
    n.invoke.any fun w => w.id == site.worker && w.src == site.src &&
      (workerSchema? d w.src "request").any fun schema =>
        match J.field? schema site.field, J.obj w.input with
        | some (.str ty), .ok entries => ty == "id" && entries.toList.any (·.1 == site.field)
        | _, _ => false

theorem bound_sound (h : bound d site) : ∃ n w schema entries, Binding d site n w schema entries := by
  simp only [bound, Option.any_eq_true, Bool.and_eq_true, beq_iff_eq] at h
  obtain ⟨n,lookup,id,w,worker,⟨name,src⟩,schema,req,ok⟩ := h
  split at ok <;> try contradiction
  rename_i ty entries spec obj
  simp only [Bool.and_eq_true, List.any_eq_true, Prod.exists, beq_iff_eq] at ok
  obtain ⟨rfl,k,j,mem,rfl⟩ := ok
  exact ⟨n,w,schema,entries,lookup,id,worker,name,src,req,spec,obj,j,List.mem_mergeSort.mpr mem⟩

/-- Request scopes contain no event, worker result or receipt. -/
def knownId (d : Definition) (f : Facts) (j : Json) : Bool :=
  match decode j with
  | some (.literal v) => classify v == .id
  | some (.ref scope key) =>
    (scope == "context" && Invariants.get f key == .id) || (scope == "input" && required d.input key)
  | _ => false

theorem knownId_sound {f j a} (inp : matchesSchema (Actor.input a) d.input)
    (ctx : Models f a.context) (known : knownId d f j) :
    IsId (readExpr j (actorScopes a)) := by
  unfold knownId at known
  split at known <;> try contradiction
  · rename_i v eq
    rw [read_eq eq]
    have h := classify_sound v
    rw [beq_iff_eq.mp known] at h
    exact h
  · rename_i scope key eq
    rw [read_eq eq]
    simp only [Bool.or_eq_true,Bool.and_eq_true,beq_iff_eq] at known
    rcases known with ⟨rfl,h⟩ | ⟨rfl,h⟩
    · have fact := ctx.get key
      rw [h] at fact
      simpa [Term.read,fetch,actorScopes] using (show IsId _ from fact)
    · simp only [Term.read,fetch,actorScopes,Std.TreeMap.get?_eq_getElem?,
        Std.TreeMap.getElem?_insert,Std.compare_eq_iff_eq,show "context" ≠ "input" by decide,
        ↓reduceIte, Option.bind_some]
      exact required_sound inp h

def visit (d : Definition) (site : Site) : Visit := fun dst f =>
  dst != site.state || ((Chart.build d).nodes.get? dst).any fun n =>
    n.invoke.any fun w => match J.obj w.input with
      | .ok entries => entries.toList.all fun (k,j) => k != site.field || knownId d f j
      | _ => false

/-- The loop body of Core.evaluate and the continuation of Tree.invoke.
The executable equalities below keep both reductions checked by Lean. -/
def loop (xs : J.Pairs) (schema : Json) (σ : Scopes) : Except Failure Fields := do
  let mut result : Fields := {}
  for (key, expr) in xs do
    let some value := readExpr expr σ | throw .type
    let some spec := J.field? schema key | throw .type
    unless writable {} spec value do throw .type
    result := result.insert key value
  return result

def allocate (w : Invoke) (request : Fields) : TreeM Unit := do
  let generation ← Tree.increment (← get).snapshot.generation
  let pending : Invocation := ⟨w.id, generation, w.src, request⟩
  Tree.modifySnapshot fun s => {s with generation}
  Tree.updateActor 0 fun a => {a with pending := a.pending.push pending}
  modify fun s => {s with intents := s.intents.push (.invoke 0 pending)}

/-- The actual invocation uses the instrumented loop, with exactly the same
    allocation continuation, including failure before any pending insertion. -/
theorem invoke_observed {w : Invoke} {schema} (req : workerSchema? d w.src "request" = some schema)
    (σ s) :
    (Tree.invoke 0 d w σ).observe s =
      (Tree.request 0 w schema σ >>= allocate w).observe s := by
  simp only [Tree.invoke, req]; rfl

private theorem silent {op : TreeM α} {f : α → TreeM β}
    (first : ∀ s, (op.observe s).2 = #[])
    (rest : ∀ x s, ((f x).observe s).2 = #[]) (s : Draft) :
    ((op >>= f).observe s).2 = #[] := by
  rw [TreeM.observe_bind]
  specialize first s
  cases h : op.observe s with
  | mk r log => cases r <;> simp_all

theorem invoke_reads {w : Invoke} {schema} (req : workerSchema? d w.src "request" = some schema)
    (σ s) :
    ((Tree.invoke 0 d w σ).observe s).2 =
      (evaluateObserved w.input schema σ {} (some w)).2 := by
  rw [invoke_observed req, TreeM.observe_bind, ← Reads.request_reads w schema σ s]
  cases (Tree.request 0 w schema σ).observe s with
  | mk r log =>
    cases r with
    | error => rfl
    | ok fields t =>
      change log ++ ((allocate w fields).observe t).2 = log
      suffices ((allocate w fields).observe t).2 = #[] by simp [this]
      unfold allocate
      apply silent (fun _ => rfl)
      intro u
      apply silent
      · intro a
        unfold Tree.increment
        split <;> rfl
      intro g
      apply silent (fun _ => rfl)
      intro _
      apply silent
      · unfold Tree.updateActor
        apply silent (fun _ => rfl)
        intro b v
        split <;> rfl
      · intros; rfl

/-- Stronger than reaching the field in the loop: even if an earlier key
faults, *every* occurrence would read a present ID in these very scopes. -/
def ReadSafe (d : Definition) (site : Site) (n : Node) (u : Draft) (b : Actor) : Prop :=
  ∃ w schema entries, Binding d site n w schema entries ∧
    (Tree.enter 0 n).run u = (Tree.invoke 0 d w (actorScopes b)).run (entered u n) ∧
    (Tree.invoke 0 d w (actorScopes b)).run (entered u n) =
      (Tree.checked (evaluate w.input schema (actorScopes b)) >>= allocate w).run (entered u n) ∧
    evaluate w.input schema (actorScopes b) = loop (J.sorted entries) schema (actorScopes b) ∧
    ∀ j, (site.field,j) ∈ J.sorted entries → ∃ v,
      readExpr j (actorScopes b) = some v ∧ fits v "id"

private def Clean (key : String) (log : Array RequestRead) :=
  ∀ r ∈ log, r.field = key → r.fault = none

private theorem clean_loop {key xs σ log} (w schema acc)
    (prior : Clean key log)
    (safe : ∀ j, (key,j) ∈ xs → ∃ v, readExpr j σ = some v ∧ fits v "id") :
    Clean key (evaluateFields schema σ {} (some w) xs acc log).2 := by
  induction xs generalizing acc log with
  | nil => exact prior
  | cons pair xs ih =>
    obtain ⟨k,j⟩ := pair
    have next : Clean key (noteRead (some w) k (J.field? schema k) (readExpr j σ) log) := by
      unfold noteRead
      split
      · intro r mem field
        rcases Array.mem_push.mp mem with old | rfl
        · exact prior r old field
        change k = key at field
        subst k
        obtain ⟨v,hv,fit⟩ := safe j (by simp)
        cases v <;> simp [fits] at fit <;> simp [hv, fits, fit]
      · exact prior
    simp only [evaluateFields]
    split
    · split
      · exact ih _ next (fun j mem => safe j (List.mem_cons_of_mem _ mem))
      · exact next
    · exact next

/-- The existing certificate implies no reported fault at this invocation,
    even when another field or a later phase aborts the attempt. -/
theorem ReadSafe.observed {n u b} (safe : ReadSafe d site n u b) :
    ∃ w, n.invoke = some w ∧
      ∀ r ∈ ((Tree.invoke 0 d w (actorScopes b)).observe (entered u n)).2,
        r.field = site.field → r.fault = none := by
  obtain ⟨w,schema,entries,⟨_,_,worker,_,_,req,_,obj,_⟩,_,_,_,valid⟩ := safe
  refine ⟨w,worker,?_⟩
  simp only [invoke_reads req, evaluateObserved, obj]
  exact clean_loop w schema {} (by simp [Clean]) valid

/-- This is the actual raw suffix, with a single entry. Failure stops it;
a successful entry has no further reactions in settlement or mail. -/
def Entry (d : Definition) (site : Site) (dst : String) (input ctx : Fields)
    (result : Result Outcome) : Prop :=
  ∃ n u b, (Chart.build d).nodes.get? dst = some n ∧ Static.Frame (Chart.build d) u b ∧
    b.context = ctx ∧ b.input = input ∧ b.value = #[dst] ∧
    result = (enterThen n >>= fun _ => finishTurn 0).run u ∧
    (dst = site.state → ReadSafe d site n u b) ∧
    ∀ t, (enterThen n).run u = .ok () t → ∃ trace,
      (Turn.settle 0).run t = .ok () {t with trace} ∧
      Turn.drain.run {t with trace} = .ok () {t with trace}

theorem entry_safe {dst input ctx result} (pin : bound d site)
    (atEntry : AtEntry d (visit d site) dst input ctx result) :
    Entry d site dst input ctx result := by
  obtain ⟨n,g,u,b,lookup,node,stable,pass,inp,facts,frame,hc,hi,hv,empty,exec⟩ := atEntry
  refine ⟨n,u,b,lookup,frame,hc,hi,hv,exec,?_,?_⟩
  · rintro rfl
    obtain ⟨m,w,schema,entries,binding⟩ := bound_sound pin
    cases Option.some.inj (lookup.symm.trans binding.1)
    refine ⟨w,schema,entries,binding,?_,?_,?_,?_⟩ <;>
      obtain ⟨_,_,worker,_,_,req,_,obj,_⟩ := binding
    · rw [enter_eq frame node,worker]; rfl
    · simp only [Tree.invoke,req,allocate,TreeM.run_bind,Reads.request_run]
    · simp only [Reads.evaluate_plain,obj]; rfl
    · intro j mem
      simp only [visit,bne_self_eq_false,Bool.false_or,lookup,Option.any_some,worker,obj] at pass
      have h := List.all_eq_true.mp pass _ (List.mem_mergeSort.mp mem)
      simp only [bne_self_eq_false,Bool.false_or] at h
      rw [← hc] at facts
      rw [← hi] at inp
      obtain ⟨s,read,ne⟩ := knownId_sound inp facts h
      exact ⟨.str s,read,by simp [fits,ne]⟩
  · intro t done
    obtain ⟨a,mid,value,_⟩ := enter_ok frame node empty done
    obtain ⟨trace,settled⟩ := Static.settle mid (value.trans hv) stable
    exact ⟨trace,settled,Static.drain (mid.log trace).mail⟩

/-- Show where the raw result (including errors with a speculative draft)
enters the executable rollback and publication boundary. -/
def Published (decision : Decision) (s : Draft) (prev : Option Snapshot)
    (raw : Result Outcome) : Prop :=
  decision = publish s prev (match raw with
    | .ok outcome t => .ok outcome t
    | .error reason t => .error reason {s with trace := t.trace})

def Initial (d : Definition) (site : Site) (input : Json) : Prop :=
  match readInput input d.input with
  | none => Core.initialize d input = {outcome := .invalid}
  | some fields =>
    let start := Tree.initial d fields
    Published (Core.initialize d input) start none (Turn.start.run start) ∧
    Entry d site d.initial fields d.context (Turn.start.run start)

/-- Account for every way an admitted attempt can stop before entry.
The selected edge and patch here are the kernel operations, not table data. -/
def Execution (d : Definition) (site : Site) (s : Draft) (a : Actor) (cmd : Turn.Command) : Prop :=
  let c := Chart.build d
  let raw := (Turn.execute cmd).run s
  (∃ to, cmd = .advance to ∧ raw =
    if to ≤ maxSafe then .ok .accepted (Advance.atTime s to) else .error .overflow s) ∨
  (∃ fields o t, cmd = .deliver 0 (.event fields) ∧ (c.select a (some fields)).edges = #[] ∧
    o ≠ Outcome.accepted ∧ raw = .ok o t) ∨
  ∃ e σ dst, Selected c a cmd e σ ∧ e.target = some dst ∧
    match assign e.assign d.contextSchema (actorScopes a σ) d.model with
    | .error reason => ∃ t, raw = .error reason t
    | .ok ctx => Entry d site dst a.input ctx raw

def Step (d : Definition) (site : Site) (prev : Snapshot) (x : Json) : Prop :=
  match compatible? d prev with
  | none => Core.step d prev x = {outcome := .invalid, snapshot := some prev}
  | some s => match Turn.ingress s x with
    | .error o => Core.step d prev x = Core.rollback s (some prev) o #[]
    | .ok cmd => Published (Core.step d prev x) s (some prev) ((Turn.execute cmd).run s) ∧
      ∃ a, prev.actor? 0 = some a ∧ Execution d site s a cmd

/-- No acceptance, successful request, published intent, bounded history or
starting snapshot assumption. Even failing initialization is covered. -/
def Safe (d : Definition) (site : Site) : Prop :=
  (∃ n w schema entries, Binding d site n w schema entries) ∧
  (∀ input, Initial d site input) ∧
  ∀ {past prev}, Reachable d past prev → ∀ x, Step d site prev x

theorem execution_safe {past prev x s a cmd} (pin : bound d site)
    (checked : check d rows (visit d site)) (reach : Reachable d past prev)
    (root : prev.actor? 0 = some a) (hc : compatible? d prev = some s)
    (hi : Turn.ingress s x = .ok cmd) : Execution d site s a cmd := by
  have valid := valid_root checked reach root
  have admitCmd := ingress_sound s x
  rw [hi] at admitCmd
  obtain ⟨src,f,n,state,node,action⟩ := valid.branch hc admitCmd checked
  have frame := Static.resume valid.1 hc
  rcases action with ⟨to,rfl⟩ | ⟨fields,rfl,miss⟩ | ⟨e,σ,p,u,sel,payload,edge,fr,spent,_,exec⟩
  · exact .inl ⟨to,rfl,advance_eq frame⟩
  · obtain ⟨o,t,ne,eq⟩ := event_miss frame miss
    exact .inr (.inl ⟨fields,o,t,rfl,miss,ne,eq⟩)
  obtain ⟨batch,dst,m,g,target,l,_⟩ := along_sound state node payload edge
  refine .inr (.inr ⟨e,σ,dst,sel,target,?_⟩)
  cases ha : assign e.assign d.contextSchema (actorScopes a σ) d.model with
  | error reason =>
    have eq : assigned (Chart.build d) (consumed a) #[e] σ = .error reason := ha
    obtain ⟨_,fresh,_⟩ := compatible_fresh hc
    have h := raw_suffix (σ := σ) fr (spent.trans fresh) state.value batch l
    dsimp only at h
    rw [eq] at h
    rw [exec]; exact h
  | ok ctx =>
    exact entry_safe pin (step_entry checked (past := past) (prev := prev) (x := x)
      (a := a) (e := e) (σ := σ) ⟨reach,root,hc,hi,sel,target,ha⟩)

theorem sound (pin : bound d site) (checked : check d rows (visit d site)) : Safe d site := by
  refine ⟨bound_sound pin,?_,?_⟩
  · intro input
    have profileOk := checked
    simp only [check,eligible,Bool.and_eq_true,beq_iff_eq] at profileOk
    have same : d.profile = profile := profileOk.1.1.1.1.1.1.1.1
    unfold Initial
    cases hx : readInput input d.input with
    | none => simp [Core.initialize,same,hx]
    | some fields =>
      refine ⟨?_,entry_safe pin (initial_entry checked hx)⟩
      simp [Published,Core.initialize,same,hx,Tree.attempt]
      cases Turn.start.run (Tree.initial d fields) <;> rfl
  · intro past prev reach x
    unfold Step
    cases hc : compatible? d prev with
    | none => simp [Core.step,hc]
    | some s =>
      dsimp only
      cases hi : Turn.ingress s x with
      | error o => simp [Core.step,hc,hi]
      | ok cmd =>
        obtain ⟨a,h⟩ := invariant checked reach
        refine ⟨?_,a,h.1.root_eq,execution_safe pin checked reach h.1.root_eq hc hi⟩
        simp [Published,Core.step,hc,hi,Tree.attempt]
        cases (Turn.execute cmd).run s <;> rfl

def verify (d : Definition) (site : Site) (limit := 32) : Bool :=
  bound d site && (propose d limit).any fun rows => check d rows (visit d site)

theorem verify_sound (verified : verify d site limit) : Safe d site := by
  simp only [verify,Bool.and_eq_true,Option.any_eq_true] at verified
  obtain ⟨pin,_,_,checked⟩ := verified
  exact sound pin checked

end Reprise.Verification.Requests
