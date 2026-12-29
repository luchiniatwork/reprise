import Reprise.Core

/-! Erasing the write-only log gives the original state/error equations.
The reference loop below is a specification, never a source of observations. -/
open Lean
namespace Reprise.Core

namespace TreeM

theorem run_bind {s : Draft} (op : TreeM α) (f : α → TreeM β) :
    (op >>= f).run s = match op.run s with
      | .ok x t => (f x).run t
      | .error e t => .error e t := by
  unfold run
  cases h : (op.observe s).1 <;> simp [bind, h] <;> rfl

@[simp] theorem run_pure (x : α) (s : Draft) : (pure x : TreeM α).run s = .ok x s := rfl
@[simp] theorem run_get (s : Draft) : (get : TreeM Draft).run s = .ok s s := rfl
@[simp] theorem run_modify (f : Draft → Draft) (s : Draft) :
    (modify f : TreeM Unit).run s = .ok () (f s) := rfl
@[simp] theorem run_throw (e : Failure) (s : Draft) :
    (throw e : TreeM α).run s = .error e s := rfl

theorem ext {a b : TreeM α} (same : ∀ s, a.observe s = b.observe s) : a = b := by
  cases a; cases b
  exact congrArg TreeM.mk (funext same)

theorem observe_bind (s : Draft) (op : TreeM α) (f : α → TreeM β) :
    (op >>= f).observe s = match op.observe s with
      | (.ok x t, before) => ((f x).run t, before ++ ((f x).observe t).2)
      | (.error e t, before) => (.error e t, before) := by
  change (_, _ ++ _) = _
  cases h : op.observe s with
  | mk result log => cases result <;> simp [run]

theorem pure_bind (x : α) (f : α → TreeM β) : (pure x >>= f) = f x := by
  apply ext; intro s
  rw [observe_bind]
  change (_, #[] ++ _) = _
  simp [run]

theorem bind_assoc (a : TreeM α) (f : α → TreeM β) (g : β → TreeM γ) :
    ((a >>= f) >>= g) = (a >>= fun x => f x >>= g) := by
  apply ext; intro s
  cases ha : a.observe s with
  | mk r l =>
    cases r with
    | error => simp only [observe_bind, ha]
    | ok x t =>
      cases hf : (f x).observe t with
      | mk res log =>
        cases res <;> simp only [observe_bind, run, ha, hf, Array.append_assoc]

/-- The failed prefix is retained verbatim and the continuation never runs. -/
theorem stopped {s t : Draft} {op : TreeM α} {e reads} (f : α → TreeM β)
    (stop : op.observe s = (.error e t, reads)) :
    (op >>= f).observe s = (.error e t, reads) := by
  change (_, _ ++ _) = _
  simp [stop]

end TreeM

namespace Reads

def plain (xs : J.Pairs) (schema : Json) (σ : Scopes) (m : Model) (acc : Fields) :
    Except Failure Fields := do
  let mut result := acc
  for (key, expr) in xs do
    let some value := readExpr expr σ m | throw .type
    let some spec := J.field? schema key | throw .type
    unless writable m spec value do throw .type
    result := result.insert key value
  return result

/-- For every prefix, success and error, not just successful requests. -/
theorem erase_fields (schema σ m w xs acc log) :
    (evaluateFields schema σ m w xs acc log).1 = plain xs schema σ m acc := by
  induction xs generalizing acc log with
  | nil => rfl
  | cons p xs ih =>
    obtain ⟨key, expr⟩ := p
    simp only [evaluateFields, plain, List.forIn_cons]
    cases hv : readExpr expr σ m <;> cases hs : J.field? schema key <;> try rfl
    rename_i v decl
    cases hw : writable m decl v <;> simp only [hw, Bool.false_eq_true, ↓reduceIte] <;> try rfl
    exact ih _ _

theorem erase_evaluate (expr schema σ m w) :
    (evaluateObserved expr schema σ m w).1 = evaluate expr schema σ m := by
  unfold evaluate evaluateObserved
  cases J.obj expr <;> simp [erase_fields]

theorem evaluate_plain (expr schema σ m) :
    evaluate expr schema σ m = match J.obj expr with
      | .ok entries => plain (J.sorted entries) schema σ m {}
      | .error _ => .error .type := by
  unfold evaluate evaluateObserved
  cases J.obj expr <;> simp [erase_fields]

theorem request_run (id w schema σ s) :
    (Tree.request id w schema σ).run s = (Tree.checked (evaluate w.input schema σ)).run s := by
  simp only [TreeM.run, Tree.request, erase_evaluate]

theorem request_reads (w schema σ s) :
    ((Tree.request 0 w schema σ).observe s).2 =
      (evaluateObserved w.input schema σ {} (some w)).2 := rfl

/-- When a required key faults, the log ends at exactly this occurrence.
    No condition on the remaining expressions or on previous invocations. -/
theorem fault {w : Invoke} {key expr schema σ m} (xs acc log)
    (decl : J.field? schema key = some (.str "id"))
    (value : readExpr expr σ m = some .null) :
    evaluateFields schema σ m (some w) ((key,expr)::xs) acc log =
      (.error .type, log.push ⟨w.id,w.src,key,some "null"⟩) := by
  simp [evaluateFields, decl, value, noteRead, writable, Model.Field.rich, fits]

/-- Independent of the fate of the staged snapshot, clock and intents. -/
theorem turn (s prev op) : (observeTurn s prev op).1 = publish s prev (Tree.attempt s op) := rfl

theorem init (d x) : (observeInitialize d x).1 = Core.initialize d x := by
  unfold observeInitialize Core.initialize
  split <;> cases readInput x d.input <;> rfl

theorem step (d s x) : (observeStep d s x).1 = Core.step d s x := by
  unfold observeStep Core.step
  cases compatible? d s with
  | none => rfl
  | some start => dsimp only; cases Turn.ingress start x <;> rfl

end Reads
end Reprise.Core
