import Reprise.Core.Ingress

open Lean
namespace Reprise.Core

def within (root path : String) : Bool := root == path || path.startsWith (root ++ ".")

/-- Exact, longest dotted prefix first, then universal. -/
def descriptors (type : String) : List String := Id.run do
  let mut keys := ["*"]
  let mut name := ""
  for segment in type.splitOn "." do
    if !name.isEmpty then
      keys := (name ++ ".*") :: keys
      name := name ++ "."
    name := name ++ segment
  return type :: keys

structure Selection where
  edges : Array Edge := #[]
  denied : Bool := false
  trace : Array Trace := #[]
  failed : Bool := false
  deriving BEq

def Selection.miss (s : Selection) : Outcome :=
  if s.failed then .failed .type else if s.denied then .denied else .unhandled

structure GuardLog where
  trace : Array Trace := #[]
  failed : Bool := false

/-- Derived indexes; not part of a checkpoint. -/
structure Chart where
  definition : Definition
  nodes : Dict Node
  groups : Dict (Array Edge)
  rank : Dict Nat
  depth : Dict Nat
  deriving Inhabited

namespace Chart

private def groupKey (source : String) (trigger : Trigger) (event : Option String) : String :=
  let key := match trigger with
    | .on => "on" | .always => "always" | .after => "after" | .complete => "complete"
    | .onDone => "onDone" | .onError => "onError" | .childDone => "childDone"
  source ++ ":" ++ key ++ (event.map (":" ++ ·)).getD ""

def build (d : Definition) : Chart := Id.run do
  let mut nodes : Dict Node := {}
  let mut groups : Dict (Array Edge) := {}
  let mut children : Dict (Array String) := {}
  let mut depth : Dict Nat := {}
  for node in d.graph.nodes do
    nodes := nodes.insert node.id node
    -- The empty string is the machine itself, never a compiled node ID.
    let parent := node.parent.getD ""
    children := children.insert parent ((children.getD parent #[]).push node.id)
    depth := depth.insert node.id (depth.getD parent 0 + 1)
  let mut rank : Dict Nat := {}
  let mut stack := (children.getD "" #[]).toList
  -- Each compiled node belongs to exactly one sibling list, so the DFS
  -- worklist visits at most graph.nodes.size entries.
  for _ in [:d.graph.nodes.size] do
    let id :: rest := stack | break
    rank := rank.insert id rank.size
    let regions := (nodes.get? id).bind (·.regions?)
    stack := (regions.getD (children.getD id #[])).toList ++ rest
  for edge in d.graph.transitions do
    let key := groupKey edge.source edge.trigger edge.event
    groups := groups.insert key ((groups.getD key #[]).push edge)
  return ⟨d, nodes, groups, rank, depth⟩

def group (chart : Chart) (source : String) (trigger : Trigger) (event : Option String := none) : Array Edge :=
  chart.groups.getD (groupKey source trigger event) #[]

private def before (chart : Chart) (deepest : Bool) (a b : String) : Bool :=
  let da := chart.depth.getD a 0
  let db := chart.depth.getD b 0
  if da == db then chart.rank.getD a 0 ≤ chart.rank.getD b 0
  else if deepest then da > db else da < db

def order (chart : Chart) (ids : Array String) (deepest := false) : Array String :=
  (ids.toList.mergeSort (chart.before deepest)).toArray

def path (chart : Chart) (id : String) : List String := Id.run do
  let mut current := id
  let mut result := []
  for _ in [:chart.depth.getD id 0] do
    result := current :: result
    let some parent := (chart.nodes.get? current).bind (·.parent) | break
    current := parent
  return result

def active (chart : Chart) (leaves : Array String) : Array String := Id.run do
  let mut paths : Dict Unit := {}
  for leaf in leaves do
    for id in chart.path leaf do paths := paths.insert id ()
  return chart.order paths.keys.toArray

/-- No evaluation: a guarded denial could miss, but an unguarded one blocks fallback. -/
private def offers (chart : Chart) (leaf : String) (keys : List String) : Bool := Id.run do
  for id in (chart.path leaf).reverse do
    for key in keys do
      for edge in chart.group id .on (some key) do
        if !edge.deny then return true
        if edge.guard.isNone then return false
  return false

def eventTypes (chart : Chart) (leaves : Array String) : Array String := Id.run do
  let .ok events := J.obj chart.definition.public.events | return #[]
  let mut result := #[]
  for (type, _) in J.sorted events do
    let keys := descriptors type
    if leaves.any (fun leaf => chart.offers leaf keys) then result := result.push type
  return result

def project (chart : Chart) (actor : Actor) (revision : Nat) : Except Failure Projection := do
  let d := chart.definition
  let paths := chart.active actor.value
  let mut tags : Dict Unit := {}
  for path in paths do
    let some node := chart.nodes.get? path | throw .type
    for tag in node.tags do tags := tags.insert tag ()
  let view ← evaluate (toJson d.publicView) d.public.view (actorScopes actor)
  return ⟨revision, actor.status, actor.value, d.id, d.version, paths,
    (tags.keys.mergeSort J.utf16LE).toArray, view⟩

/-- First non-retained endpoints. Neither endpoint itself may be retained. -/
def boundary (chart : Chart) (source target : String) : String × String := Id.run do
  let fromPath := chart.path source
  let toPath := chart.path target
  let mut keep := 0
  for a in fromPath.dropLast, b in toPath.dropLast do
    if a != b then break
    keep := keep + 1
  return (fromPath[keep]?.getD source, toPath[keep]?.getD target)

def exiting (chart : Chart) (edges : Array Edge) (paths : Array String) : Array String :=
  let roots := edges.filterMap fun e => e.target.map fun t => (chart.boundary e.source t).1
  chart.order (paths.filter fun id => roots.any (within · id)) true

private def descend (chart : Chart) (root : String) (via : Array String) : Array String := Id.run do
  let mut route : Dict String := {}
  for id in via do
    let path := chart.path id
    for a in path, b in path.drop 1 do route := route.insert a b
  let mut result := #[]
  let mut stack := [root]
  -- Only visit children of the current node, never more than the whole tree.
  for _ in [:chart.nodes.size] do
    let id :: rest := stack | break
    stack := rest
    let some node := chart.nodes.get? id | continue
    if let some regions := node.regions? then
      stack := regions.toList ++ stack
    else if let some initial := node.initial then
      stack := route.getD id initial :: stack
    else result := result.push id
  return result

/-- Call with pre-exit leaves and history including this step's captures. -/
def leaves (chart : Chart) (actor : Actor) (edges : Array Edge) (exited : Array String) : Array String := Id.run do
  let mut result := actor.value.filter (!exited.contains ·)
  if edges.isEmpty then result := result ++ chart.descend chart.definition.initial #[]
  for edge in edges do
    let some target := edge.target | continue
    let via := match edge.history?, actor.history.get? target with
      | some .deep, some ids => ids
      | some .shallow, some ids => ids.filterMap fun id => (chart.path id)[chart.depth.getD target 0]?
      | _, _ => #[target]
    result := result ++ chart.descend (chart.boundary edge.source target).2 via
  return (result.toList.mergeSort fun a b => chart.rank.getD a 0 ≤ chart.rank.getD b 0).toArray

def completed (chart : Chart) (paths : Array String) : Array String := Id.run do
  let mut complete : Dict Unit := {}
  for id in chart.order paths true do
    let some node := chart.nodes.get? id | continue
    if node.final then
      if let some parent := node.parent then complete := complete.insert parent ()
    if let some regions := node.regions? then
      if regions.all complete.contains then complete := complete.insert id ()
  return chart.order complete.keys.toArray true

private def testGuard (model : Model) (edge : Edge) (actor : Actor) (event : Option Fields)
    (paths : Array String) (log : GuardLog) : Bool × GuardLog := Id.run do
  if log.failed then return (false, log)
  let some g := edge.guard | return (true, log)
  let scopes := match event with
    | some fields => (actorScopes actor).insert "event" fields
    | none => actorScopes actor
  let pass ← if let some plan := J.field? g "selector" then do
      let some (.bool b) := Selectors.run plan scopes model | return (false, {log with failed := true})
      pure b
    else pure (passes g scopes paths)
  return (pass, { log with trace := log.trace.push (.guard actor.incarnation edge.id pass) })

def enabled (chart : Chart) (edge : Edge) (actor : Actor) (event : Option Fields := none) : Bool × GuardLog :=
  testGuard chart.definition.model edge actor event (chart.active actor.value) {}

/-- A targetless candidate consumes no exit set, even when another winner exits its source. -/
def winners (chart : Chart) (candidates : Array Edge) : Array Edge := Id.run do
  let sorted := candidates.toList.mergeSort fun a b => chart.before true a.source b.source
  let mut exits := #[]
  let mut edges := #[]
  for edge in sorted do
    if let some target := edge.target then
      let root := (chart.boundary edge.source target).1
      if exits.any (fun other => within other root || within root other) then continue
      exits := exits.push root
    edges := edges.push edge
  return edges

/-- Selection traces tests and denials in leaf visitation order, not winner order.
    Append `take` only in the caller, after charging for each individual winner. -/
def select (chart : Chart) (actor : Actor) (event : Option Fields := none) : Selection := Id.run do
  if event.isNone && actor.value.all (fun leaf =>
      (chart.path leaf).all fun id => (chart.group id .always).isEmpty) then return {}
  let paths := chart.active actor.value
  let keys := match event with
    | some fields => (descriptors ((eventType? fields).getD "")).map some
    | none => [none]
  let trigger : Trigger := if event.isSome then .on else .always
  let mut visited : Dict Bool := {}
  let mut candidates := #[]
  let mut denied := false
  let mut log : GuardLog := {}
  for leaf in actor.value do
    for id in (chart.path leaf).reverse do
      if let some matched := visited.get? id then
        if matched then break
        continue
      let mut found := none
      for key in keys do
        for edge in chart.group id trigger key do
          let (pass, tested) := testGuard chart.definition.model edge actor event paths log
          log := tested
          if pass then
            found := some edge
            break
        if found.isSome then break
      visited := visited.insert id found.isSome
      let some edge := found | continue
      if edge.deny then
        denied := true
        log := { log with trace := log.trace.push (.deny actor.incarnation edge.id) }
      else candidates := candidates.push edge
      break
  if log.failed then return { failed := true, trace := log.trace }
  return ⟨chart.winners candidates, denied, log.trace, false⟩

end Chart
end Reprise.Core
