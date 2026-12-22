import Reprise.Proofs.Verification.Static.Selection

/-! Reduction support. List.mergeSort is well-founded; kernel reduction of
closed terms can get stuck on its termination proofs. Use a structurally
recursive presentation proved equal for *any* comparator, even with ties. -/
namespace Reprise.Verification.Static
open Core

private def merge (le : α → α → Bool) : Nat → List α → List α → List α
  | 0, _, _ => []
  | _+1, [], ys => ys
  | _+1, xs, [] => xs
  | k+1, x::xs, y::ys => if le x y then x :: merge le k xs (y::ys)
    else y :: merge le k (x::xs) ys

private theorem merge_eq (le : α → α → Bool) (k : Nat) (xs ys : List α)
    (bound : xs.length + ys.length < k) : merge le k xs ys = xs.merge ys le := by
  induction k generalizing xs ys with
  | zero => omega
  | succ k ih =>
    cases xs <;> cases ys <;> simp only [merge, List.merge, List.length_cons] at *
    split <;> rw [ih] <;> simp only [List.length_cons] <;> omega

private def sort (le : α → α → Bool) : Nat → List α → List α
  | 0, xs => xs
  | _+1, [] => []
  | _+1, [x] => [x]
  | k+1, xs =>
    let n := (xs.length + 1) / 2
    merge le (xs.length + 1) (sort le k (xs.take n)) (sort le k (xs.drop n))

private theorem sort_eq (le : α → α → Bool) (k : Nat) (xs : List α) (bound : xs.length ≤ k) :
    sort le k xs = xs.mergeSort le := by
  induction k generalizing xs with
  | zero =>
    have := List.eq_nil_of_length_eq_zero (Nat.eq_zero_of_le_zero bound)
    simp [this, sort]
  | succ k ih =>
    match xs with
    | [] | [_] => simp [sort]
    | x::y::ys =>
      let xs := x::y::ys
      let n := (xs.length + 1) / 2
      have hn : 2 ≤ xs.length := by simp [xs]
      have ht : (xs.take n).length = n := by rw [List.length_take]; unfold n; omega
      have hd := List.length_drop (l := xs) (i := n)
      change xs.length ≤ k+1 at bound
      have half : 2*n ≤ xs.length+1 ∧ xs.length ≤ 2*n := by unfold n; omega
      rw [sort] <;> try simp
      change merge le (xs.length + 1) (sort le k (xs.take n)) (sort le k (xs.drop n)) = _
      rw [ih _ (by omega), ih _ (by omega), merge_eq _ _ _ _ (by simp only [List.length_mergeSort]; omega)]
      rw [← List.mergeSort_append _ _ (by omega) (by omega), List.take_append_drop]

private def order (c : Chart) (ids : Array String) (deepest : Bool) :=
  let le := fun a b =>
    let da := c.depth.getD a 0
    let db := c.depth.getD b 0
    if da == db then decide (c.rank.getD a 0 ≤ c.rank.getD b 0)
    else if deepest then decide (da > db) else decide (da < db)
  (sort le ids.toList.length ids.toList).toArray

private theorem order_eq (c : Chart) (ids deepest) :
    order c ids deepest = c.order ids deepest := by
  dsimp only [order]
  rw [sort_eq _ _ _ (Nat.le_refl _)]
  rfl

def active (c : Chart) (leaves : Array String) : Array String := Id.run do
  let mut paths : Dict Unit := {}
  for leaf in leaves do
    for id in c.path leaf do paths := paths.insert id ()
  return order c paths.keys.toArray false

theorem active_eq (c : Chart) (leaves) : active c leaves = c.active leaves := by
  simp only [active, order_eq]
  rfl

def exiting (c : Chart) (edges : Array Edge) (before : Array String) :=
  let roots := edges.filterMap fun e => e.target.map fun t => (c.boundary e.source t).1
  order c (before.filter fun id => roots.any (within · id)) true

theorem exiting_eq (c : Chart) (edges before) :
    exiting c edges before = c.exiting edges before := by
  simp only [exiting, order_eq]
  rfl

/-- No behavior on entry or exit; in particular a final cannot generate
a completion for a parent and no entry schedules a timer. -/
def quietNode (c : Chart) (n : Node) : Bool :=
  n.entry?.isNone && n.exit?.isNone && n.invoke.isNone && n.child?.isNone &&
    n.regions?.isNone && (!n.final || n.parent.isNone) && (c.group n.id .after).isEmpty

def quiet (c : Chart) : Bool := c.nodes.toList.all fun p => quietNode c p.2

theorem quiet_lookup {c path n} (h : quiet c) (hn : c.nodes.get? path = some n) :
    quietNode c n :=
  List.all_eq_true.mp h (path,n)
    (Std.TreeMap.mem_toList_iff_getElem?_eq_some.mpr hn)

theorem no_completion {c} (h : quiet c) (paths) : c.completed paths = #[] := by
  unfold Chart.completed
  simp only [Id.run, bind, pure, ← Array.forIn_toList]
  generalize run : forIn (m := Id) (_ : List String) _ _ = result
  suffices result = (∅ : Dict Unit) by
    rw [this, ← order_eq]
    rfl
  generalize (c.order paths true).toList = ids at run
  induction ids generalizing result with
  | nil => exact run.symm
  | cons id ids ih =>
    rw [List.forIn_cons] at run
    cases hn : c.nodes.get? id with
    | none => simp only [hn, bind] at run; exact ih _ run
    | some n =>
      have node := quiet_lookup h hn
      simp only [quietNode, Bool.and_eq_true, Bool.or_eq_true, Bool.not_eq_eq_eq_not, Bool.not_true,
        Option.isNone_iff_eq_none] at node
      obtain ⟨⟨⟨_, regions⟩, fin⟩, _⟩ := node
      rcases fin with fin | parent
      · simp only [hn, bind, fin, regions, Bool.false_eq_true, ↓reduceIte] at run
        exact ih _ run
      · cases hf : n.final <;>
          simp only [hn, bind, hf, regions, parent, Bool.false_eq_true, ↓reduceIte] at run <;>
          exact ih _ run

end Reprise.Verification.Static
