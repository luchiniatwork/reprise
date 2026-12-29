import Reprise.Core.Tree.Draft
import Reprise.Core.Mutations

namespace Reprise.Core.Tree

private def child? (parent : Nat) (slot : String) : TreeM (Option Actor) := do
  return (← get).snapshot.actors.find? fun a => a.parent == some parent && a.slot == some slot

private def start (parent : Nat) (spec : Child) (owner : Option String) (scopes : Scopes) : TreeM Unit := do
  let slot := spec.child
  if (← child? parent slot).isSome then throw .type
  if (← get).snapshot.actors.size >= treeLimit then throw .limit
  let some machine := (← chart parent).definition.child? slot | throw .type
  let input ← checked (evaluate spec.input machine.input scopes)
  let incarnation ← increment (← get).snapshot.incarnation
  let a := { freshActor machine input with incarnation, parent := some parent, owner, slot := some slot }
  modifySnapshot fun s => { s with incarnation, actors := s.actors.push a }
  modify fun d => { d with charts := d.charts.insert incarnation (Chart.build machine) }
  emit (if owner.isSome then .invokeChild parent incarnation slot else .spawn parent incarnation slot)
  enqueue (.start incarnation)

private def schedule (id : Nat) (edge : Edge) : TreeM Unit := do
  let some delay := edge.delay? | throw .type
  let deadline := (← get).snapshot.time + delay
  if deadline > maxSafe then throw .overflow
  let occurrence ← increment (← get).snapshot.occurrence
  let timer : Timer := ⟨id, edge.source, edge.id, occurrence, deadline⟩
  emit (.schedule id edge.id occurrence deadline)
  modifySnapshot fun s =>
    -- The new occurrence is greater than every existing one, including ties.
    let i := s.timers.findIdx (·.deadline > deadline)
    { s with occurrence, timers := (s.timers.extract 0 i).push timer ++ s.timers.extract i }

private def cancel (id : Nat) (node : Option String := none) : TreeM Unit := do
  let mut kept := #[]
  for t in (← get).snapshot.timers do
    if t.actor == id && node.all (· == t.node) then
      emit (.cancel id t.transition t.occurrence t.deadline)
    else
      kept := kept.push t
  modifySnapshot fun s => { s with timers := kept }

private def stopWorker (id : Nat) (p : Invocation) : TreeM Unit :=
  modify fun d => { d with intents := d.intents.push (.stop id p.id p.generation) }

private def children (id : Nat) : TreeM (Array Actor) := do
  return (← get).snapshot.actors.filter (·.parent == some id)

/-- Postorder, siblings in allocation order. Every descent visits a distinct
    actor, so the tree size limit also bounds the recursion depth. -/
private def stop : Nat → Actor → TreeM Unit
  | 0, _ => throw .limit
  | depth + 1, a => do
    let id := a.incarnation
    for child in ← children id do stop depth child
    cancel id
    for pending in a.pending do stopWorker id pending
    let some parent := a.parent | throw .type
    let some slot := a.slot | throw .type
    emit (.stopChild parent id slot)
    remove id

def stopDescendants (id : Nat) : TreeM Unit := do
  for child in ← children id do stop treeLimit child

private def stopSlot (id : Nat) (slot : String) : TreeM Unit := do
  if let some a ← child? id slot then stop treeLimit a

private def send (a : Actor) (spec : SendTo) (scopes : Scopes) : TreeM Unit := do
  let id := a.incarnation
  let target ← if spec.to == "$parent" then pure a.parent
    else (·.map (·.incarnation)) <$> child? id spec.to
  emit (.send id target spec.event)
  let some recipient := target | return ← emit (.drop id)
  let some schema := J.field? (← chart recipient).definition.public.events spec.event | throw .type
  let payload ← checked (evaluate spec.payload schema scopes)
  enqueue (.message recipient id (payload.insert "type" (.str spec.event)))

def act (id : Nat) (actions : Actions) (extra : Scopes := {}) : TreeM Unit := do
  let a ← actor id
  let d := (← chart id).definition
  let context ← checked (writeActions actions d (actorScopes a extra))
  updateActor id fun current =>
    { current with context, queue := current.queue ++ actions.raise.map QueueItem.raise }
  let scopes := actorScopes { a with context } extra
  if let some slot := actions.stop? then stopSlot id slot
  if let some spec := actions.spawn? then start id spec none scopes
  for spec in actions.sendTo?.getD #[] do send a spec scopes

def exit (id : Nat) (node : Node) : TreeM Unit := do
  emit (.exit id node.id)
  if let some actions := node.exit? then act id actions
  if let some worker := node.invoke then
    if let some p := (← actor id).pending.find? (·.id == worker.id) then
      stopWorker id p
      consumeWorker id p.generation
  if let some spec := node.child? then stopSlot id spec.child
  cancel id (some node.id)

def request (id : Nat) (worker : Invoke) (schema : Lean.Json) (scopes : Scopes) : TreeM Fields :=
  ⟨fun s =>
    let (result, reads) := evaluateObserved worker.input schema scopes {} (if id == 0 then some worker else none)
    ((checked result).run s, reads)⟩

def invoke (id : Nat) (machine : Definition) (worker : Invoke) (scopes : Scopes) : TreeM Unit := do
  let some schema := workerSchema? machine worker.src "request" | throw .type
  let request ← request id worker schema scopes
  let generation ← increment (← get).snapshot.generation
  let pending : Invocation := ⟨worker.id, generation, worker.src, request⟩
  modifySnapshot fun s => { s with generation }
  updateActor id fun a => { a with pending := a.pending.push pending }
  modify fun d => { d with intents := d.intents.push (.invoke id pending) }

def enter (id : Nat) (node : Node) : TreeM Unit := do
  let c ← chart id
  emit (.enter id node.id)
  if let some actions := node.entry? then act id actions
  let scopes := actorScopes (← actor id)
  if let some worker := node.invoke then invoke id c.definition worker scopes
  if let some spec := node.child? then start id spec (some node.id) scopes
  for edge in c.group node.id .after do schedule id edge

end Reprise.Core.Tree
