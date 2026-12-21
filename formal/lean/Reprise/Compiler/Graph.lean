import Reprise.Compiler.Transitions
import Reprise.Compiler.Parallel

open Lean
namespace Reprise.Compiler

private structure Forced where
  destination : String
  transition : String

/-- Collapse single-path initial descent bottom-up. Parallel nodes have no
    single initial leaf and hence stop the analysis. Then propagate the
    nearest first alternative top-down, including guarded shadows. -/
private def forcedEdges (graph : Graph) : Dict Forced := Id.run do
  let mut defaults : Dict String := {}
  for node in graph.nodes.reverse do
    if let some child := node.initial then
      defaults := defaults.insert node.id (defaults.getD child child)
  let mut nearest : Dict Edge := {}
  for edge in graph.transitions do
    if edge.trigger == .always && !nearest.contains edge.source then
      nearest := nearest.insert edge.source edge
  let mut forced := {}
  for node in graph.nodes do
    let some edge := nearest.get? node.id <|> node.parent.bind nearest.get? | continue
    nearest := nearest.insert node.id edge
    if node.initial.isSome || node.regions?.isSome || (node.final && node.parent.isNone) then continue
    if edge.guard.isSome || edge.history?.isSome then continue
    let target := edge.target.getD node.id
    forced := forced.insert node.id ⟨defaults.getD target target, edge.id⟩
  return forced

-- Every step consumes a previously unseen leaf. On a repeat in this walk,
-- only the suffix beginning at the repeated leaf belongs to the cycle.
private def cycleTransition (forced : Dict Forced) : Option String := Id.run do
  let mut seen : Dict Unit := {}
  let mut smallest : Option String := none
  for (start, _) in forced do
    if seen.contains start then continue
    let mut offsets : Dict Nat := {}
    let mut trail : Array String := #[]
    let mut cursor := start
    for _ in [:forced.size] do
      if seen.contains cursor then break
      let some edge := forced.get? cursor | break
      seen := seen.insert cursor ()
      offsets := offsets.insert cursor trail.size
      trail := trail.push edge.transition
      cursor := edge.destination
    if let some first := offsets.get? cursor then
      for id in trail.extract first trail.size do
        smallest := some (min (smallest.getD id) id)
  return smallest

structure CompiledGraph where
  initial : String
  graph : Graph
  sourceMap : Dict String
  invocations : Dict Json

def compileGraph (machine : J.Object) (bindings : Json) (scopes : Scopes)
    (events : Json) (relations : Slots) : Check CompiledGraph := do
  let (initial, entries, symbols) ← readTree machine bindings scopes events relations
  let compiled ← checked entries fun entry _ => transitions entry symbols
  let edges := compiled.flatMap Prod.snd
  let graph : Graph := ⟨compiled.map Prod.fst, edges.map Prod.fst⟩
  let mut pointers : Dict String := {}
  for entry in entries do pointers := pointers.insert entry.node.id entry.path
  for (edge, path) in edges do pointers := pointers.insert edge.id path
  checkParallel graph pointers events
  if let some id := cycleTransition (forcedEdges graph) then
    invalid .cycle (pointers.getD id "/machine/states") "Forced eventless cycle"
  return ⟨initial, graph, pointers, symbols.invocations⟩

end Reprise.Compiler
