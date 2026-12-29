import Lean.Util.CollectAxioms
import Reprise.Proofs.Mutations

/-! Castle Field: consequences of the actual collection operation executed by
    Core.Mutations.transfer. These are operation proofs, not a certificate for
    the JSON compiler, path reconstruction, Cedar predicates or whole game.
    castle.mjs checks the starting stock and declarations on the real chart. -/
open Lean Reprise Reprise.Core.Transfer
namespace CastleField

def tile (n : Nat) : Item := (none, toJson n)
def stock : Items := (List.range 48).map tile

theorem stock_unique : stock.Nodup := by
  unfold stock List.Nodup
  rw [List.pairwise_map]
  apply (List.nodup_range (n := 48)).imp
  intro a b ne eq
  change (none, Json.num ⟨a, 0⟩) = (none, Json.num ⟨b, 0⟩) at eq
  exact ne (Int.ofNat_inj.mp (JsonNumber.mk.inj (Json.num.inj (congrArg Prod.snd eq))).1)

/-- Flatten all physical locations (including boxed tiles, trophy and discards).
    Regroup the two participating locations at each step. The others must be
    unchanged; neither their order nor the number of locations matters. -/
inductive Transfers : Items → Prop where
  | initial : Transfers stock
  | step {before after xs ys other left right src dst a b}
      (prior : Transfers before)
      (locate : before.Perm (xs ++ ys ++ other))
      (change : move src dst a b xs (some ys) = some (left, right))
      (store : (left ++ right ++ other).Perm after) : Transfers after

theorem all_tiles {inventory} (h : Transfers inventory) : stock.Perm inventory := by
  induction h with
  | initial => exact .refl _
  | step _ locate change store ih =>
    exact (ih.trans locate).trans (((Proofs.Mutations.move_conserves change).append_right _).trans store)

theorem forty_eight_distinct {inventory} (h : Transfers inventory) :
    inventory.length = 48 ∧ inventory.Nodup := by
  have p := all_tiles h
  exact ⟨by rw [← p.length_eq]; simp [stock], p.nodup_iff.mp stock_unique⟩

def zone (cap : Nat) : Model.Kind := .vector "@Tile" cap true

/-- All v3 transfers use an omitted destination slot (append). A successful
    transfer to a stack, rack, reserve or discard never disturbs earlier items. -/
theorem append_tile {cap : Nat} {xs ys : Items} {t : Item}
    (h : place (zone cap) .omitted t xs = some ys) :
    ys = xs ++ [t] ∧ ys.length ≤ cap := by
  obtain ⟨i, vacancyOk, added⟩ := Option.bind_eq_some_iff.mp h
  have room : xs.length < cap := by
    by_contra full
    simp [zone, vacancy, Model.Kind.collection?, guard, full, failure] at vacancyOk
  have last : i = xs.length := by
    rcases t with ⟨_ | key, v⟩ <;>
      simp [zone, vacancy, Model.Kind.collection?, room, guard, failure] at vacancyOk
    split at vacancyOk <;> simp_all
  subst i
  simp at added
  subst ys
  exact ⟨rfl, by simp; omega⟩

/-- A successful draw or return to a rack leaves at most eight tiles, in
    order, with the exact transferred tile at the end. -/
theorem rack_limit {src a xs rack left right}
    (h : move src (zone 8) a .omitted xs (some rack) = some (left, right)) :
    right.length ≤ 8 ∧ ∃ t, xs.Perm (t :: left) ∧ right = rack ++ [t] := by
  obtain ⟨i, _, step⟩ := Option.bind_eq_some_iff.mp h
  obtain ⟨⟨t,rest⟩, take, put⟩ := Option.bind_eq_some_iff.mp step
  obtain ⟨out, added, eq⟩ := Option.bind_eq_some_iff.mp put
  cases eq
  exact ⟨(append_tile added).2, t, Proofs.Mutations.extract_one take, (append_tile added).1⟩

/-- For Jumbo or a retreat the source index is height minus one. The entire
    buried stack survives, including any previously covered trigger. -/
theorem uncover {cap : Nat} {buried dst left right : Items} {top : Item}
    (h : move (zone 40) (zone cap) (.index buried.length) .omitted
      (buried ++ [top]) (some dst) = some (left, right)) :
    left = buried ∧ right = dst ++ [top] := by
  obtain ⟨⟨t,rest⟩, take, put⟩ := Option.bind_eq_some_iff.mp h
  simp [extract, List.eraseIdx_append_of_length_le] at take
  obtain ⟨out, added, eq⟩ := Option.bind_eq_some_iff.mp put
  cases eq
  obtain ⟨rfl, rfl⟩ := take
  exact ⟨rfl, (append_tile added).1⟩

run_cmd do
  for decl in [``stock_unique, ``all_tiles, ``forty_eight_distinct, ``append_tile, ``rack_limit, ``uncover] do
    for ax in ← collectAxioms decl do
      unless [``propext, ``Classical.choice, ``Quot.sound].contains ax do
        throwError "unexpected dependency in {decl}: {ax}"

end CastleField
