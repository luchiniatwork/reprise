import Reprise.Core.Tree

open Lean
namespace Reprise.Core.Turn

/-- A validated, correlated input. No state is consumed during ingress. -/
inductive Command where
  | advance (to : Nat)
  | deliver (actor : Nat) (delivery : Delivery)

def ingress (start : Draft) (recorded : Json) : Except Outcome Command := do
  match ← readOuter recorded start.snapshot with
  | .advance to => return .advance to
  | .recorded actor envelope =>
    let some chart := start.charts.get? actor.incarnation | throw .invalid
    let delivery ← readRecorded envelope chart.definition actor.pending
    return .deliver actor.incarnation delivery

def actions (id : Nat) (edges : Array Edge) (extra : Scopes) : TreeM Unit := do
  for edge in edges do Tree.act id edge.toActions extra

/-- Empty edges mean initial entry. Targetless winners alone do not disturb
    lifetimes or the queue of completions. -/
def react (id : Nat) (edges : Array Edge) (extra : Scopes := {}) : TreeM Unit := do
  for edge in edges do
    Tree.charge
    Tree.emit (.take id edge.id)
  if !edges.isEmpty && edges.all (·.target.isNone) then
    return ← actions id edges extra

  let chart ← Tree.chart id
  let leaves := (← Tree.actor id).value
  let before := chart.active leaves
  let exiting := chart.exiting edges before
  let retained := before.filter (!exiting.contains ·)
  -- Keeping the owner isn't enough: its finishing configuration must survive.
  let complete := chart.completed retained
  Tree.updateActor id fun a => { a with queue := a.queue.filter fun item =>
    match item with
    | .raise _ => true
    | .complete node => complete.contains node }
  for path in exiting do
    let some node := chart.nodes.get? path | throw .type
    if node.initial.isSome || node.regions?.isSome then
      Tree.updateActor id fun a => { a with history := a.history.insert path (leaves.filter (within path)) }
    Tree.exit id node
  actions id edges extra
  let value := chart.leaves (← Tree.actor id) edges exiting
  Tree.updateActor id fun a => { a with value }
  let active := chart.active value
  for path in active do
    if retained.contains path then continue
    let some node := chart.nodes.get? path | throw .type
    Tree.enter id node
  let some top := active[0]?.bind (chart.nodes.get? ·) | throw .type
  if top.final then
    Tree.updateActor id fun a => { a with status := .done, queue := #[] }
    Tree.stopDescendants id
    if (← Tree.actor id).parent.isSome then Tree.enqueue (.finish id)
  else
    let newly := (chart.completed active).filter (!complete.contains ·)
    Tree.updateActor id fun a => { a with queue := a.queue ++ newly.map QueueItem.complete }

private def select (id : Nat) (event : Option Fields := none) : TreeM Selection := do
  let selection := (← Tree.chart id).select (← Tree.actor id) event
  Tree.appendTrace selection.trace
  return selection

def dispatch (id : Nat) (event : Fields) : TreeM Outcome := do
  let selection ← select id (some event)
  if selection.edges.isEmpty then return selection.miss
  react id selection.edges (Std.TreeMap.ofList [("event", event)])
  return .accepted

/-- Each `true` has charged at least one unit on the *same* draft. Allow one
    more inspection for stability (including guards). Only `Tree.charge`
    authorizes individual operations, even within a batch of winners. -/
private def repeatCharged (tick : TreeM Bool) : TreeM Unit := do
  for _ in [:workLimit + 1] do
    unless ← tick do return
  throw .limit

def settle (id : Nat) : TreeM Unit := repeatCharged do
  if (← Tree.actor id).status == .done then return false
  let selection ← select id
  if selection.failed then throw .type
  if !selection.edges.isEmpty then
    react id selection.edges
    return true
  let some item ← Tree.popLocal id | return false
  match item with
  | .raise event =>
    Tree.emit (.dequeue id event)
    let result ← dispatch id (Std.TreeMap.ofList [("type", Scalar.str event)])
    if let .failed reason := result then throw reason
  | .complete node =>
    Tree.emit (.complete id node)
    let edges := (← Tree.chart id).group node .complete
    unless edges.isEmpty do react id edges
  return true

private def receive : Message → TreeM Unit
  | .start id => do
    if (← Tree.find? id).isNone then return ← Tree.emit (.drop id)
    Tree.emit (.start id)
    react id #[]
    settle id
  | .message id sender event => do
    let some actor ← Tree.find? id | return ← Tree.emit (.drop id)
    if actor.status == .done || (← Tree.find? sender).isNone then return ← Tree.emit (.drop id)
    let some name := eventType? event | throw .type
    Tree.emit (.message id sender name)
    let result ← dispatch id event
    if let .failed reason := result then throw reason
    if result == .accepted then settle id
  | .finish id => do
    let some actor ← Tree.find? id | return ← Tree.emit (.drop id)
    Tree.emit (.finish id)
    Tree.remove id
    let some owner := actor.owner | return
    let some parent := actor.parent | throw .type
    let edges := (← Tree.chart parent).group owner .childDone
    unless edges.isEmpty do
      react parent edges
      settle parent

def drain : TreeM Unit := repeatCharged do
  let some item ← Tree.popMail | return false
  receive item
  return true

/-- Reconsider the timer head only after the entire preceding reaction,
    including any cancel/re-entry and mail sent across actors. -/
def advance (to : Nat) : TreeM Unit := do
  repeatCharged do
    let some timer ← Tree.fireDue to | return false
    let id := timer.actor
    let chart ← Tree.chart id
    let some edge := chart.definition.edge? timer.transition | throw .type
    let (pass, trace) := chart.enabled edge (← Tree.actor id)
    Tree.appendTrace trace.trace
    if trace.failed then throw .type
    if pass then
      react id #[edge]
      settle id
      drain
    return true
  Tree.setTime to

private def worker (id : Nat) (name : String) (generation : Nat) (trigger : Trigger)
    (scope : String) (payload : Fields) : TreeM Unit := do
  let chart ← Tree.chart id
  let some owner := chart.definition.graph.nodes.find? (fun n => n.invoke.any (·.id == name))
    | throw .type
  let edges := chart.group owner.id trigger
  if edges.isEmpty then throw .type
  Tree.consumeWorker id generation
  react id edges (Std.TreeMap.ofList [(scope, payload)])

def execute : Command → TreeM Outcome
  | .advance to => do
    advance to
    return .accepted
  | .deliver id delivery => do
    match delivery with
    | .event event =>
      let outcome ← dispatch id event
      if outcome != .accepted then return outcome
    | .done name generation result _ => worker id name generation .onDone "result" result
    | .error name generation error => worker id name generation .onError "error" error
    settle id
    drain
    return .accepted

def start : TreeM Outcome := do
  react 0 #[]
  settle 0
  drain
  return .accepted

end Reprise.Core.Turn
