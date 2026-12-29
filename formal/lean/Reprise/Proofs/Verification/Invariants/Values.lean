import Reprise.Proofs.Verification.Invariants.Attempts

/-! Value-level corollaries for custom proofs. Never infer an exact value
from a non-null fact, or read the receipt as the result. -/
open Lean
namespace Reprise.Verification.Invariants
open Core

/-- Require the reference at every occurrence, without a well-formedness
assumption on the raw JSON tree. No dependence on the sorting comparator. -/
def readsFrom (expressions : Json) (key scope field : String) : Bool :=
  match J.obj expressions with
  | .error _ => false
  | .ok entries =>
    entries.toList.any (·.1 == key) &&
    entries.toList.all fun (k,j) => k != key ||
      match decode j with
      | some (.ref s f) => scope == s && field == f
      | _ => false

/-- A field of an evaluated map is the value read in the original scopes.
This says nothing about the safety of an attempted read. -/
theorem evaluate_from {expressions schema key scope field σ out}
    (ref : readsFrom expressions key scope field)
    (run : evaluate expressions schema σ = .ok out) :
    ∃ v, fetch σ scope field = some v ∧ out.get? key = some v := by
  unfold readsFrom at ref
  split at ref <;> try contradiction
  rename_i entries obj
  obtain ⟨present,only⟩ := Bool.and_eq_true_iff.mp ref
  let tracked := fun ctx : Fields => ∃ v, fetch σ scope field = some v ∧ ctx.get? key = some v
  have found : tracked ∅ ∨ ∃ j, (key,j) ∈ J.sorted entries := by
    obtain ⟨⟨_,j⟩,mem,eq⟩ := List.any_eq_true.mp present
    simp only [beq_iff_eq] at eq
    subst key
    exact .inr ⟨j,List.mem_mergeSort.mpr mem⟩
  have reads : ∀ j, (key,j) ∈ J.sorted entries → readExpr j σ = fetch σ scope field := by
    intro j hj
    have ok := List.all_eq_true.mp only _ (List.mem_mergeSort.mp hj)
    simp only [bne_self_eq_false, Bool.false_or] at ok
    split at ok <;> try contradiction
    rename_i s f h
    simp only [Bool.and_eq_true, beq_iff_eq] at ok
    rw [ok.1,ok.2,read_eq h]; rfl
  simp only [Reads.evaluate_plain,Reads.plain,obj] at run
  generalize J.sorted entries = xs at run found reads
  generalize (∅ : Fields) = init at run found
  change tracked out
  induction xs generalizing init with
  | nil =>
    cases run
    exact found.resolve_right (by simp)
  | cons p xs ih =>
    obtain ⟨k,j⟩ := p
    rw [List.forIn_cons] at run
    cases hr : readExpr j σ <;> simp only [hr] at run <;> try contradiction
    rename_i v
    cases hs : J.field? schema k <;> simp only [hs] at run <;> try contradiction
    rename_i spec
    cases fit : writable {} spec v <;> simp only [fit,Bool.false_eq_true,↓reduceIte] at run <;> try contradiction
    refine ih (fun j h => reads j (List.mem_cons_of_mem _ h)) (init.insert k v) run ?_
    by_cases eq : k = key
    · subst k
      exact .inl ⟨v,(reads j (by simp)).symm.trans hr,by simp⟩
    rcases found with ⟨x,old,lookup⟩ | ⟨x,hx⟩
    · exact .inl ⟨x,old,by simpa [Std.TreeMap.getElem?_insert,eq] using lookup⟩
    · exact .inr ⟨x,by simpa [Ne.symm eq] using hx⟩

def copies (maps : Array Json) (key scope field : String) : Bool :=
  match maps.toList with
  | [j] => (single j).any fun (k,expr) =>
    k == key && match decode expr with
      | some (.ref s f) => scope == s && field == f
      | _ => false
  | _ => false

theorem assign_from {maps key scope field schema a σ ctx model}
    (ref : copies maps key scope field)
    (run : assign maps schema (actorScopes a σ) model = .ok ctx) :
    ∃ v, fetch ((actorScopes a σ).insert "context" a.context) scope field = some v ∧
      ctx.get? key = some v := by
  unfold copies at ref
  split at ref <;> try contradiction
  rename_i j mapsEq
  rw [show maps = #[j] from Array.toList_inj.mp mapsEq] at run
  simp only [Option.any_eq_true,Prod.exists,Bool.and_eq_true,beq_iff_eq] at ref
  obtain ⟨k,expr,pair,rfl,h⟩ := ref
  split at h <;> try contradiction
  rename_i s f eq
  simp only [Bool.and_eq_true,beq_iff_eq] at h
  obtain ⟨v,read,rfl⟩ := assign_single pair run
  rw [read_eq eq _ model] at read
  rw [h.1,h.2]
  exact ⟨v,read,by simp⟩

def preserves (maps : Array Json) (key : String) : Bool :=
  match maps.toList with
  | [] => true
  | [j] => (single j).any (·.1 != key)
  | _ => false

theorem assign_preserved {maps key schema a σ ctx model}
    (keep : preserves maps key)
    (run : assign maps schema (actorScopes a σ) model = .ok ctx) :
    ctx.get? key = a.context.get? key := by
  unfold preserves at keep
  split at keep <;> try contradiction
  · rename_i empty
    have old : (actorScopes a σ).get? "context" = some a.context := by simp [actorScopes]
    rw [show maps = #[] from Array.toList_inj.mp empty,assign,old] at run
    cases run; rfl
  rename_i j mapsEq
  rw [show maps = #[j] from Array.toList_inj.mp mapsEq] at run
  simp only [Option.any_eq_true,Prod.exists,bne_iff_ne] at keep
  obtain ⟨k,expr,pair,ne⟩ := keep
  obtain ⟨_,_,rfl⟩ := assign_single pair run
  simp [Std.TreeMap.getElem?_insert,ne]

/-- Discharge event-only side conditions on the finite indexed groups
rather than symbolically reducing selection on unconstrained payloads. -/
theorem event_checked {d rows visit past prev a fields e σ} {test : Edge → Bool}
    (checked : check d rows visit) (reach : Reachable d past prev) (root : prev.actor? 0 = some a)
    (all : rows.all fun (src,_) => Static.handlers (Chart.build d) src test)
    (sel : Selected (Chart.build d) a (.deliver 0 (.event fields)) e σ) :
    e.event = some ((eventType? fields).getD "") ∧ test e := by
  obtain ⟨_,src,_,_,state⟩ := valid_root checked reach root
  have cases := List.all_eq_true.mp all _ state.row
  obtain ⟨_,win,ev,ok⟩ := Static.select_event state.value cases sel.handled
  cases sel with
  | event hit =>
    rw [hit] at win
    cases win
    exact ⟨ev,ok⟩
  | reply _ r => cases r

end Reprise.Verification.Invariants
