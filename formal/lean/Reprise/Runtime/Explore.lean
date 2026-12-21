import Reprise.Runtime.Journal

open Lean
namespace Reprise.Runtime

structure Search where
  samples : Array Json
  maxDepth : Nat
  maxStates : Nat
  maxSteps : Nat

structure Node where
  path : Array Nat
  decision : Decision
  deriving ToJson

structure Edge where
  «from» : Nat
  sample : Nat
  to : Option Nat
  decision : Decision
  deriving ToJson

structure Exploration where
  samples : Array Json
  nodes : Array Node
  edges : Array Edge
  limits : Array String
  deriving ToJson

def readSearch (value : Json) : Result Search := do
  checkData value
  unless keys value ["samples", "maxDepth", "maxStates", "maxSteps"] do
    throw (.invalid "Missing or unsupported search option")
  let invalidSamples := Error.invalid "Supply hypothetical samples without a timeline"
  let .arr samples := field value "samples" | throw invalidSamples
  unless samples.all (fun s => keys s ["recorded"] ["worker"]) do throw invalidSamples
  let invalidBounds := Error.invalid "Invalid exploration bounds"
  let .ok depth := J.counter value "maxDepth" | throw invalidBounds
  let .ok states := J.serial value "maxStates" | throw invalidBounds
  let .ok steps := J.counter value "maxSteps" | throw invalidBounds
  return ⟨samples, depth, states, steps⟩

def stateKey (decision : Decision) : Result String := do
  let some s := decision.snapshot | throw (.invalid "Exploration requires a checkpoint")
  let .obj o := toJson s | throw (.invalid "Invalid snapshot")
  canonical (.obj (o.erase "revision"))

/-- FIFO over the growing node array, in sample order. Inspect at most
    maxStates nodes, including those reached on the final allowed attempt. -/
def explore (definition : Definition) (start : Decision) (search : Search) :
    Result Exploration := do
  let samples := search.samples
  let mut nodes : Array Node := #[⟨#[], start⟩]
  let mut edges : Array Edge := #[]
  let mut seen : Dict Nat := Std.TreeMap.empty.insert (← stateKey start) 0
  for i in [:search.maxStates] do
    let some node := nodes[i]? | break
    if node.path.size == search.maxDepth then
      return ⟨samples, nodes, edges, if samples.isEmpty then #[] else #["maxDepth"]⟩
    for h : sample in [:samples.size] do
      if edges.size == search.maxSteps then return ⟨samples, nodes, edges, #["maxSteps"]⟩
      let cause := (Json.mkObj [("timeline", "hypothetical")]).mergeObj samples[sample]
      let entry ← decide definition node.decision "hypothetical" (node.path.size + 1) cause
      let edge : Edge := ⟨i, sample, none, entry.decision⟩
      if entry.decision.outcome != .accepted then
        edges := edges.push edge
        continue
      let key ← stateKey entry.decision
      if let some known := seen.get? key then
        edges := edges.push { edge with to := some known }
      else
        if nodes.size == search.maxStates then
          return ⟨samples, nodes, edges.push edge, #["maxStates"]⟩
        edges := edges.push { edge with to := some nodes.size }
        seen := seen.insert key nodes.size
        nodes := nodes.push ⟨node.path.push sample, entry.decision⟩
  return ⟨samples, nodes, edges, #[]⟩

def Journal.explore (j : Journal) (value : Json) : Result Exploration := do
  let some start := j.head? | throw (.invalid "Exploration requires a checkpoint")
  Runtime.explore j.definition start (← readSearch value)

end Reprise.Runtime
