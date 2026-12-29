-- Parallel writers reserve context roots, not runtime addresses.
import Reprise.Compiler.Expressions

open Lean
namespace Reprise.Compiler

private def within (root id : String) : Bool :=
  root == id || id.startsWith (root ++ ".")

private structure Writer where
  region : Option String -- none: shared ancestor reached through sibling fallback
  edge : Option Edge     -- none: lifecycle action

private def concurrent (a b : Writer) (events : List String) : Bool := Id.run do
  if a.region == b.region then return false
  -- Entry and exit writes inside a region conservatively overlap every other region.
  let some x := a.edge | return true
  let some y := b.edge | return true
  if x.trigger != y.trigger then return false
  -- If both branches have exit sets, leaving the parallel conflicts with
  -- any other exit. A targetless writer can still win alongside such an exit.
  if let (some u, some v) := (x.target, y.target) then
    unless a.region.any (within · u) && b.region.any (within · v) do return false
  return x.trigger == .always || events.any fun event =>
    x.event.any (matchesEvent · event) && y.event.any (matchesEvent · event)

private abbrev Writers := Dict (List Writer)

private def addWriter (parallel : String) (events : List String) (previous : Writers)
    (path : String) (writer : Writer) (actions : Actions) : Check Writers := do
  let mut locations := []
  for patch in actions.assign do
    let o ← record patch (path ++ "/assign")
    for (key, _) in J.sorted o do locations := key :: locations
  -- Address expressions can alias and edits can shift other positions.
  -- Reserve the whole root even when a leaf appears statically distinct.
  for op in actions.mutate?.getD #[] do
    locations := op.target.root :: locations
    if let some src := op.source? then locations := src.root :: locations
  if let some spawn := actions.spawn? then locations := ("slot:" ++ spawn.child) :: locations
  if let some slot := actions.stop? then locations := ("slot:" ++ slot) :: locations
  let mut writers := previous
  for key in locations.reverse do
    -- Read the pre-action map: repeated assignments and stop/spawn replacement
    -- are sequential; only compare this writer against other actions.
    let earlier := previous.getD key []
    if earlier.any (concurrent · writer events) then
      invalid .shape path s!"Ambiguous parallel write to {key} under {parallel}"
    writers := writers.insert key (writer :: earlier)
  return writers

/-- Check a normalized graph in export order, after target and descriptor
    resolution. Pointers are relative to this definition's own `/machine`. -/
def checkParallel (graph : Graph) (pointers : Dict String) (events : Json) : Check Unit := do
  let names := (← record events "/machine/events").keys
  let nodes := Std.TreeMap.ofList (graph.nodes.toList.map fun n => (n.id, n))
  for parallel in graph.nodes do
    let some regions := parallel.regions? | continue
    for region in regions do
      let some node := nodes.get? region
        | invalid .reference (pointers.getD parallel.id "" ++ "/regions") "Unknown region"
      unless node.initial.isSome || node.regions?.isSome do
        invalid .shape (pointers.getD region "") "Expected a composite region"
    let regionOf := fun id => regions.find? (within · id)
    let mut writers : Writers := {}
    for n in graph.nodes do
      let some region := regionOf n.id | continue
      for (key, action) in [("entry", n.entry?), ("exit", n.exit?)] do
        if let some a := action then
          writers ← addWriter parallel.id names writers (J.pointer (pointers.getD n.id "") key)
            ⟨some region, none⟩ a
    for e in graph.transitions do
      let region := regionOf e.source
      let path := pointers.getD e.id ""
      -- This restriction also applies to timer and completion branches.
      if let (some r, some target) := (region, e.target) then
        if within parallel.id target && target != parallel.id && !within r target then
          invalid .reference (path ++ "/target") "Cannot jump between parallel regions"
      unless e.trigger == .on || e.trigger == .always do continue
      if region.isSome || (regions.size > 1 && within e.source parallel.id) then
        writers ← addWriter parallel.id names writers path ⟨region, some e⟩ e.toActions

end Reprise.Compiler
