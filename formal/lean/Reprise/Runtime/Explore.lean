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
def walkAttempts (definition : Definition) (start : Decision) (search : Search)
    (position : Nat) (initial : α) (key : α → String) (totals : β)
    (observe : β → α → Entry → Reads → Array Nat → β × α) : Result (Exploration × β) := do
  let samples := search.samples
  let mut nodes : Array Node := #[⟨#[], start⟩]
  let mut cursors := #[initial]
  let mut counts := totals
  let mut edges : Array Edge := #[]
  -- A canonical JSON value never contains a raw LF.
  let mut seen : Dict Nat := Std.TreeMap.empty.insert ((← stateKey start) ++ "\n" ++ key initial) 0
  for i in [:search.maxStates] do
    let some node := nodes[i]? | break
    if node.path.size == search.maxDepth then
      return (⟨samples, nodes, edges, if samples.isEmpty then #[] else #["maxDepth"]⟩, counts)
    for h : sample in [:samples.size] do
      if edges.size == search.maxSteps then return (⟨samples, nodes, edges, #["maxSteps"]⟩, counts)
      let cause := (Json.mkObj [("timeline", "hypothetical")]).mergeObj samples[sample]
      let (entry, reads) ← observedDecide definition node.decision "hypothetical" (position + node.path.size + 1) cause
      let edge : Edge := ⟨i, sample, none, entry.decision⟩
      -- Observe the attempted edge before refusal, duplicate and budget checks.
      let some prior := cursors[i]? | throw (.invalid "Missing exploration cursor")
      let path := node.path.push sample
      let (next, cursor) := observe counts prior entry reads path
      counts := next
      if entry.decision.outcome != .accepted then
        edges := edges.push edge
        continue
      let identity := (← stateKey entry.decision) ++ "\n" ++ key cursor
      if let some known := seen.get? identity then
        edges := edges.push { edge with to := some known }
      else
        if nodes.size == search.maxStates then
          return (⟨samples, nodes, edges.push edge, #["maxStates"]⟩, counts)
        edges := edges.push { edge with to := some nodes.size }
        seen := seen.insert identity nodes.size
        nodes := nodes.push ⟨path, entry.decision⟩
        cursors := cursors.push cursor
  return (⟨samples, nodes, edges, #[]⟩, counts)

/-- Ordinary exploration and settled companions still visit only accepted successors. -/
def walk (definition : Definition) (start : Decision) (search : Search)
    (position : Nat) (initial : α) (key : α → String) (totals : β)
    (observe : β → α → Entry → Array Nat → β × α) : Result (Exploration × β) :=
  walkAttempts definition start search position initial key totals fun counts prior entry _ path =>
    if entry.decision.outcome == .accepted then observe counts prior entry path else (counts, prior)

def explore (definition : Definition) (start : Decision) (search : Search) : Result Exploration := do
  return (← walk definition start search 0 () (fun _ => "") () (fun _ _ _ _ => ((), ()))).1

def Journal.explore (j : Journal) (value : Json) : Result Exploration := do
  let some start := j.head? | throw (.invalid "Exploration requires a checkpoint")
  Runtime.explore j.definition start (← readSearch value)

end Reprise.Runtime
