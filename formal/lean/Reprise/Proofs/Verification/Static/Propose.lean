import Reprise.Proofs.Verification.Static

/-! Optional untrusted invariant producer. It has no role in `sound`. -/
namespace Reprise.Verification.Static
open Core

/-- Saturate a work list using all handlers on the active path, including
shadowed ones. A candidate is *not* a proof: always apply `sound`. -/
def propose (d : Definition) (r : Rule) (limit : Nat := 512) : Option Certificate := do
  guard (eligible d && supported d r.trigger && supported d r.assertion)
  let c := Chart.build d
  let point := fun bits event leaf =>
    (leaf, advance r.watch bits event (active c #[leaf]))
  let [first] := (nextValue c #[] #[]).toList | none
  let mut points := #[point [] none first]
  for i in [:limit] do
    let some (leaf,bits) := points[i]? | break
    let tick := point bits none leaf
    if !points.contains tick then points := points.push tick
    for e in d.graph.transitions do
      if !(c.path leaf).contains e.source then continue
      let [dst] := (nextValue c #[leaf] #[e]).toList | none
      let next := point bits e.event dst
      if !points.contains next then points := points.push next
  guard (points.size ≤ limit)
  return ⟨d.fingerprint,r,points.toList⟩

/-- Convenience for generated applications. A missing or incomplete
proposal cannot discharge the premise. -/
def verify (d : Definition) (r : Rule) (limit : Nat := 512) : Bool :=
  (propose d r limit).any (check d r)

theorem verify_sound {d r limit} (h : verify d r limit) : r.Safe d := by
  simp only [verify, Option.any_eq_true] at h
  obtain ⟨_, _, valid⟩ := h
  exact sound valid

end Reprise.Verification.Static
