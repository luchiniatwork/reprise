import Reprise.Proofs.Verification.Invariants.Fields

open Lean
namespace Reprise.Verification.Invariants
open Core

inductive Term where
  | literal (v : Scalar)
  | ref (scope key : String)

def decode (j : Json) : Option Term :=
  match j with
  | .str s =>
    if s.startsWith "$$" then some (.literal (.str (s.drop 1).toString))
    else if s.startsWith "$" then
      match parts (s.drop 1).toString with
      | some [scope,key] => some (.ref scope key)
      | _ => none
    else some (.literal (.str s))
  | .obj _ => none
  | _ => (fromJson? j).toOption.map Term.literal

def fetch (σ : Scopes) (scope key : String) := (σ.get? scope).bind (·.get? key)

def Term.read (σ : Scopes) : Term → Option Scalar
  | .literal v => some v
  | .ref scope key => fetch σ scope key

theorem read_eq {j t} (h : decode j = some t) (σ) (model : Model := {}) : readExpr j σ model = t.read σ := by
  cases j <;> simp only [decode, Option.map_eq_some_iff, readExpr, atom] at h ⊢
  case obj => contradiction
  case str s =>
    split at h <;> rename_i he
    · rw [ite_eq_left he]; cases h; rfl
    rw [ite_eq_right he]
    split at h <;> rename_i hs
    · rw [ite_eq_left hs]
      split at h <;> try (cases h; done)
      rename_i scope key hp
      rw [parts_eq hp]
      cases h; rfl
    rw [ite_eq_right hs]; cases h; rfl
  all_goals
    obtain ⟨v,hv,rfl⟩ := h
    exact hv

structure Payload where
  name : String
  schema : Json

def schemaFact (schema : Json) (key : String) : Kind :=
  if required schema key then .id else .unknown

def known (d : Definition) (f : Facts) (p : Payload) (scope key : String) : Kind :=
  if scope = "context" then get f key
  else if scope = "input" then schemaFact d.input key
  else if scope = p.name ∧ key ≠ "type" then schemaFact p.schema key
  else .unknown

def infer (d : Definition) (f : Facts) (p : Payload) : Term → Kind
  | .literal v => classify v
  | .ref scope key => known d f p scope key

def Provides (p : Payload) (σ : Scopes) : Prop :=
  ∀ key, key ≠ "type" → required p.schema key → IsId (fetch σ p.name key)

def extra (scope : String) (payload : Fields) : Scopes :=
  Std.TreeMap.ofList [(scope,payload)]

theorem provides {fields schema} (m : matchesSchema fields schema) (name) :
    Provides ⟨name,schema⟩ (extra name fields) := by
  intro key _ r
  have l : (extra name fields).get? name = some fields := by
    change ((∅ : Scopes).insert name fields).get? name = _
    simp
  simp only [fetch, l, Option.bind_some]
  exact required_sound m r

theorem provides_event {fields schema} (m : matchesSchema (fields.erase "type") schema) :
    Provides ⟨"event",schema⟩ (extra "event" fields) := by
  intro key ne r
  have h := required_sound m r
  change IsId (fields.get? key)
  simpa [Std.TreeMap.getElem?_erase, Ne.symm ne] using h

theorem infer_sound {d a f p σ j term}
    (inp : matchesSchema (Actor.input a) (Definition.input d)) (ctx : Models f a.context)
    (payload : Provides p σ) (h : decode j = some term) :
    Holds (readExpr j ((actorScopes a σ).insert "context" a.context) d.model) (infer d f p term) := by
  rw [read_eq h _ d.model]
  cases term with
  | literal v => exact classify_sound v
  | ref scope key =>
    simp only [Term.read, fetch, actorScopes, Std.TreeMap.get?_eq_getElem?,
      Std.TreeMap.getElem?_insert, Std.compare_eq_iff_eq, infer, known]
    by_cases hc : scope = "context"
    · subst scope; simpa using ctx.get key
    by_cases hi : scope = "input"
    · subst scope
      simp only [ite_eq_right hc, ite_eq_right (Ne.symm hc), ↓reduceIte, Option.bind_some, schemaFact]
      split
      · exact required_sound inp (by assumption)
      · trivial
    simp only [ite_eq_right hc, ite_eq_right hi, ite_eq_right (Ne.symm hc),
      ite_eq_right (Ne.symm hi)]
    split
    · rename_i hp
      rw [hp.1, schemaFact]
      split
      · exact payload key hp.2 (by assumption)
      · trivial
    · trivial

def single (j : Json) : Option (String × Json) :=
  match J.obj j with
  | .ok entries => match entries.toList with
    | [p] => some p
    | _ => none
  | _ => none

theorem evaluate_single {j key rhs schema σ updates model}
    (h : single j = some (key,rhs)) (run : evaluate j schema σ model = .ok updates) :
    ∃ v, readExpr rhs σ model = some v ∧ updates = (∅ : Fields).insert key v := by
  unfold single at h
  split at h <;> try contradiction
  rename_i entries obj
  split at h <;> try contradiction
  rename_i pair pairs
  cases h
  simp only [Reads.evaluate_plain, Reads.plain, obj, J.sorted, pairs, List.mergeSort_singleton, List.forIn_cons,
    List.forIn_nil, bind, Except.bind, pure, Except.pure] at run
  cases read : readExpr rhs σ model <;> rw [read] at run <;> try contradiction
  cases hs : J.field? schema key <;> rw [hs] at run <;> try contradiction
  rename_i spec
  rename_i v
  cases fit : writable model spec v <;> simp only [fit, Bool.false_eq_true, ↓reduceIte] at run <;> cases run
  exact ⟨_,rfl,rfl⟩

theorem assign_single {a σ j key rhs schema ctx model}
    (h : single j = some (key,rhs))
    (run : assign #[j] schema (actorScopes a σ) model = .ok ctx) :
    ∃ v, readExpr rhs ((actorScopes a σ).insert "context" a.context) model = some v ∧
      ctx = a.context.insert key v := by
  have old : (actorScopes a σ).get? "context" = some a.context := by simp [actorScopes]
  simp only [assign, old, ← Array.foldlM_toList, List.foldlM_cons, List.foldlM_nil,
    bind, Except.bind, pure, Except.pure] at run
  cases ev : evaluate j schema ((actorScopes a σ).insert "context" a.context) model <;>
    rw [ev] at run <;> try contradiction
  obtain ⟨v,hv,rfl⟩ := evaluate_single h ev
  cases run
  exact ⟨v,hv,rfl⟩

/-- Zero or one singleton patch. Do not flatten simultaneous writes into
sequential updates. Extend this boundary by proving another assign lemma. -/
def transfer (d : Definition) (f : Facts) (p : Payload) (maps : Array Json) : Option Facts :=
  match maps.toList with
  | [] => some f
  | [j] => do
    let (key,rhs) ← single j
    let term ← decode rhs
    return f.map fun (k,old) => (k, if key = k then infer d f p term else old)
  | _ => none

theorem transfer_sound {d f p maps g a σ ctx}
    (inp : matchesSchema (Actor.input a) (Definition.input d)) (facts : Models f a.context)
    (payload : Provides p σ) (check : transfer d f p maps = some g)
    (run : assign maps d.contextSchema (actorScopes a σ) d.model = .ok ctx) :
    Models g ctx := by
  unfold transfer at check
  split at check <;> try contradiction
  · rename_i hempty
    have eq : maps = #[] := Array.toList_inj.mp hempty
    have old : (actorScopes a σ).get? "context" = some a.context := by simp [actorScopes]
    rw [eq, assign, old] at run
    cases run; cases check; exact facts
  rename_i j hj
  have eq : maps = #[j] := Array.toList_inj.mp hj
  rw [eq] at run
  simp only [bind, Option.bind, pure] at check
  split at check <;> try contradiction
  rename_i kx hs
  obtain ⟨key,rhs⟩ := kx
  dsimp only at check
  split at check <;> try contradiction
  rename_i t ht
  cases check
  obtain ⟨v,hv,rfl⟩ := assign_single hs run
  have value := infer_sound inp facts payload ht
  rw [hv] at value
  intro q mem
  obtain ⟨⟨k,old⟩,hk,rfl⟩ := List.mem_map.mp mem
  simp only [Std.TreeMap.get?_eq_getElem?, Std.TreeMap.getElem?_insert, Std.compare_eq_iff_eq]
  split
  · exact value
  · exact facts _ hk

end Reprise.Verification.Invariants
