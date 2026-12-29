import Reprise.Proofs.Verification

/-! A single active leaf allows at most one winner. For safety we need only
containment, not completeness or uniqueness of selection. -/
namespace Reprise.Verification.Static
open Core

private def Step (inv post : β → Prop) : ForInStep β → Prop
  | .done t => post t
  | .yield t => inv t

private theorem loop {xs : List α} {b out : β} {f : α → β → Id (ForInStep β)}
    (run : forIn xs b f = out) (inv post : β → Prop)
    (start : inv b) (exit : ∀ s, inv s → post s)
    (body : ∀ x ∈ xs, ∀ s, inv s → Step inv post (f x s)) : post out := by
  induction xs generalizing b with
  | nil => exact run ▸ exit b start
  | cons x xs ih =>
    have step := body x (by simp) b start
    rw [List.forIn_cons] at run
    simp only [bind] at run
    cases he : f x b <;> rw [he] at run step
    · exact run ▸ step
    · exact ih run step (fun y hy => body y (by simp [hy]))

private def Wild (key : String) : Prop := key.toList.getLast? = some '*'

private theorem descriptors_cover {event key : String} (hk : key ∈ descriptors event) :
    key = event ∨ Wild key := by
  simp only [descriptors, Id.run, bind, pure, List.mem_cons] at hk
  rcases hk with h | h
  · exact .inl h
  right
  generalize run : forIn (m := Id) (event.splitOn ".") _ _ = out at h
  let inv := fun p : List String × String => ∀ t ∈ p.1, Wild t
  suffices inv out from this key h
  apply loop run inv inv _ (fun _ h => h)
  · intro s _ p hp
    split
    · intro t ht
      rcases List.mem_cons.mp ht with rfl | ht
      · simp only [Wild, String.toList_append, List.getLast?_append]; rfl
      exact hp t ht
    · exact hp
  · intro t ht
    simp only [List.mem_singleton] at ht
    subst t
    rfl

private def keys : Option Fields → List (Option String)
  | some e => (descriptors ((eventType? e).getD "")).map some
  | none => [none]

/-- The `P` required of every inspected group is inherited by any winner.
This proof runs the invariant through the three nested loops of Chart.select. -/
private theorem select_cover (c : Chart) (a : Actor) (event : Option Fields)
    {leaf} (ha : a.value = #[leaf]) (P : Edge → Prop)
    (cover : ∀ id ∈ c.path leaf, ∀ key ∈ keys event,
      ∀ e ∈ c.group id (if event.isSome then .on else .always) key, P e) :
    (c.select a event).edges = #[] ∨ ∃ e, (c.select a event).edges = #[e] ∧ P e := by
  let one := fun xs : Array Edge => xs = #[] ∨ ∃ e, xs = #[e] ∧ P e
  change one (c.select a event).edges
  unfold Chart.select
  simp only [ha, Id.run, ← Array.forIn_toList, List.forIn_cons, List.forIn_nil, bind, pure]
  split
  · exact .inl rfl
  generalize run : forIn (m := Id) (c.path leaf).reverse _ _ = out
  suffices one out.2.1 by
    split
    · exact .inl rfl
    rcases this with h | ⟨e,h,hp⟩
    · rw [h]; exact .inl (by simp [Chart.winners])
    · rw [h]
      exact .inr ⟨e, by
        simp only [Chart.winners, List.mergeSort_singleton, List.forIn_cons, List.forIn_nil, bind, pure, Id.run]
        cases e.target <;> simp only [Array.any_empty, Bool.false_eq_true, ↓reduceIte] <;> rfl, hp⟩
  apply loop run (fun p => p.2.1 = #[]) (fun p => one p.2.1) rfl (fun _ h => .inl h)
  clear run
  intro id hid s hs
  have group := cover id (List.mem_reverse.mp hid)
  split
  · split
    · exact .inl hs
    · exact hs
  generalize hk : forIn (m := Id) (_ : List (Option String)) _ _ = found
  let hit := fun p : GuardLog × Option Edge => ∀ e, p.2 = some e → P e
  suffices hit found by
    split
    · rename_i e he
      split
      · exact .inl hs
      · exact .inr ⟨e, by simp only [hs]; rfl, this e he⟩
    · exact hs
  apply loop hk hit hit (by intro e h; cases h) (fun _ h => h)
  clear hk
  intro key hkey p hp
  generalize he : forIn (m := Id) (_ : List Edge) _ _ = result
  suffices hit result by split <;> exact this
  apply loop he hit hit hp (fun _ h => h)
  clear he
  intro e he q hq
  split
  · intro t ht
    cases ht
    exact group key hkey e (by simpa using he)
  · exact hq

def stable (c : Chart) (leaf : String) : Bool :=
  (c.path leaf).all fun id => (c.group id .always).isEmpty

theorem select_none {c a leaf} (ha : Actor.value a = #[leaf]) (h : stable c leaf) :
    (c.select a).edges = #[] := by
  refine (select_cover c a none ha (fun _ => False) ?_).resolve_right ?_
  · intro id hid key hk e he
    have no := Array.isEmpty_iff.mp (List.all_eq_true.mp h id hid)
    simp [keys] at hk
    subst key
    simp [no] at he
  · rintro ⟨_, _, hf⟩; exact hf

private def tag (id : String) := id ++ ":" ++ "on" ++ ":"

/-- Inspect the actual index, including every edge of any group selection
can consult. Check key round-tripping rather than assume delimiter safety. -/
def handlers (c : Chart) (leaf : String) (check : Edge → Bool) : Bool :=
  (c.path leaf).all fun id =>
    c.groups.toList.all fun (k, es) =>
      !(tag id).toList.isPrefixOf k.toList ||
        es.all fun e => e.source == id && e.event.any (fun name =>
          k == tag id ++ name && name.toList.getLast? != some '*') && check e

private theorem group_cover {c leaf check id key e}
    (h : handlers c leaf check) (hi : id ∈ c.path leaf) (he : e ∈ c.group id .on (some key)) :
    e.event = some key ∧ ¬Wild key ∧ check e := by
  change e ∈ c.groups.getD (id ++ ":" ++ "on" ++ (":" ++ key)) #[] at he
  rw [← String.append_assoc, Std.TreeMap.getD_eq_getD_getElem?] at he
  change e ∈ c.groups[tag id ++ key]?.getD #[] at he
  cases hg : c.groups[tag id ++ key]? with
  | none => simp [hg] at he
  | some es =>
    rw [hg] at he
    have test := List.all_eq_true.mp (List.all_eq_true.mp h id hi) (tag id ++ key, es)
      (Std.TreeMap.mem_toList_iff_getElem?_eq_some.mpr hg)
    simp only [String.toList_append, List.isPrefixOf_iff_prefix.mpr (List.prefix_append _ _),
      Bool.not_true, Bool.false_or, Array.all_eq_true_iff_forall_mem] at test
    have chosen := test e he
    simp only [Bool.and_eq_true, Option.any_eq_true, beq_iff_eq, String.append_right_inj,
      bne_iff_ne] at chosen
    obtain ⟨⟨_, name, hn, rfl, notWild⟩, pass⟩ := chosen
    exact ⟨hn, notWild, pass⟩

theorem select_event {c a leaf check fields}
    (ha : Actor.value a = #[leaf]) (h : handlers c leaf check)
    (win : (c.select a (some fields)).edges ≠ #[]) :
    ∃ e, (c.select a (some fields)).edges = #[e] ∧
      e.event = some ((eventType? fields).getD "") ∧ check e := by
  refine (select_cover c a (some fields) ha _ ?_).resolve_left win
  intro id hi k hk e he
  obtain ⟨key, matchKey, rfl⟩ := List.mem_map.mp hk
  obtain ⟨evt, plain, pass⟩ := group_cover h hi he
  rw [(descriptors_cover matchKey).resolve_right plain] at evt
  exact ⟨evt, pass⟩

end Reprise.Verification.Static
