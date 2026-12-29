import Reprise.Compiler.Actions

open Lean
namespace Reprise.Compiler

private structure Source where
  id : String
  parent : Option String
  path : String
  raw : J.Object

structure Entry where
  node : Node
  path : String
  raw : J.Object
  invoke : Option J.Object

structure Symbols where
  events : Json
  scopes : Scopes
  slots : Slots
  nodes : Dict Node := {}
  aliases : Dict String := {}
  invocations : Dict Json := {}

def relative (parent : Option String) (key : String) : String :=
  match parent with
  | none => key
  | some id => id ++ "." ++ key

private def readStates (raw : J.Object) (path : String) (parent : Option String)
    (parallel : Bool) : Check (Option String × Array Source) := do
  let loc := path ++ "/states"
  let states ← record (raw.getD "states" .null) loc
  if states.isEmpty then invalid .shape loc "Expected at least one state"
  let mut sources := #[]
  for (key, value) in J.enumerated states do
    let ptr := J.pointer loc key
    let _ ← name (.str key) ptr
    sources := sources.push ⟨relative parent key, parent, ptr, ← record value ptr⟩
  if parallel then return (none, sources)
  unless raw.contains "initial" do invalid .shape (path ++ "/initial") "Missing initial"
  if let some (.str key) := raw.get? "initial" then
    if states.contains key then return (some (relative parent key), sources)
  invalid .reference (path ++ "/initial") "Initial must name an immediate child"

private def readWorker (raw : J.Object) (path : String) (bindings : Json)
    (scopes : Scopes) : Check Invoke := do
  let keys := ["id", "src", "input", "onDone", "onError"]
  members raw path keys keys
  let src ← workerKey (raw.getD "src" .null) (path ++ "/src")
  let w ← worker bindings src (path ++ "/src")
  let id ← name (raw.getD "id" .null) (path ++ "/id")
  let input ← fields (raw.getD "input" .null) (path ++ "/input")
    (w.getObjValD "request") .request scopes
  return ⟨id, src, input⟩

private def readNode (source : Source) (bindings : Json) (scopes : Scopes)
    (slots : Slots) : Check (Entry × Array Source) := do
  let ⟨id, parent, path, raw⟩ := source
  let final := raw.get? "type" == some (.str "final")
  let parallel := raw.get? "type" == some (.str "parallel")
  if raw.contains "type" && !final && !parallel then
    invalid .unsupported (path ++ "/type") "Unsupported node type"
  let compound := parallel || raw.contains "initial" || raw.contains "states"
  let extra := if final then ["type"] else
    ["on", "always", "invoke", "after"] ++
    (if parallel then ["type", "regions", "states", "onDone"]
     else if compound then ["initial", "states", "onDone"] else [])
  members raw path (["id", "tags", "entry", "exit"] ++ extra)
  let (initial, children) ← if compound then readStates raw path (some id) parallel
    else pure (none, #[])
  let nodeAlias ← (raw.get? "id").mapM (name · (path ++ "/id"))
  let tags ← distinct (raw.getD "tags" (.arr #[])) (path ++ "/tags")
  for tag in tags, i in [:tags.size] do
    let _ ← name (.str tag) s!"{path}/tags/{i}"
  let mut node : Node := { id, parent, initial, «alias» := nodeAlias, final, tags }
  if parallel then
    let loc := path ++ "/regions"
    let regions ← distinct (raw.getD "regions" .null) loc true
    let states ← record (raw.getD "states" .null) (path ++ "/states")
    unless children.size == regions.size && regions.all states.contains do
      invalid .reference loc "List each region exactly once"
    node := { node with regions? := some (regions.map (relative (some id))) }
  let loc := path ++ "/invoke"
  let invoke ← (raw.get? "invoke").mapM (record · loc)
  if let some data := invoke then
    if data.contains "child" then
      node := { node with child? := some (← readChild data loc scopes slots false) }
    else
      if compound then invalid .shape loc "Workers require an ordinary leaf"
      node := { node with invoke := some (← readWorker data loc bindings scopes) }
  return (⟨node, path, raw, invoke⟩, children)

-- Bind aliases and worker IDs in absolute path order, not traversal order.
-- As with other sibling checks, never resolve references after duplicates.
private def bindNames (entries : Array Entry) (bindings : Json) (symbols : Symbols) :
    Check Symbols := do
  let mut syms := symbols
  let mut errors := #[]
  for entry in entries do
    let node := entry.node
    syms := { syms with nodes := syms.nodes.insert node.id node }
    if let some key := node.alias then
      if syms.aliases.contains key then
        errors := errors.push ⟨.duplicate, entry.path ++ "/id", "Duplicate alias"⟩
        continue
      syms := { syms with aliases := syms.aliases.insert key node.id }
    if let some inv := node.invoke then
      if syms.invocations.contains inv.id then
        errors := errors.push ⟨.duplicate, entry.path ++ "/invoke/id", "Duplicate invocation"⟩
        continue
      let w ← worker bindings inv.src (entry.path ++ "/invoke/src")
      syms := { syms with invocations := syms.invocations.insert inv.id w }
  unless errors.isEmpty do throw errors
  return syms

/-- Visit breadth first so that a child slot is reserved by its first owner.
    Each level consumes at least one JSON container. This bound does not
    impose the actor tree limit on state nesting. -/
def readTree (machine : J.Object) (bindings : Json) (scopes : Scopes) (events : Json)
    (relations : Slots) : Check (String × Array Entry × Symbols) := do
  let (some initial, roots) ← readStates machine "/machine" none false
    | invalid .shape "/machine/initial" "Missing initial"
  let mut slots := relations
  let mut pending := roots
  let mut entries := #[]
  for _ in [:J.depth (.obj machine)] do
    if pending.isEmpty then break
    let mut next := #[]
    for source in pending do
      let (entry, children) ← readNode source bindings scopes slots
      if let some child := entry.node.child? then
        slots := { slots with invoked := slots.invoked.insert child.child () }
      entries := entries.push entry
      next := next ++ children
    pending := next
  unless pending.isEmpty do invalid .shape "/machine/states" "Invalid state nesting"
  let ordered := entries.qsort fun a b => a.node.id < b.node.id
  return (initial, ordered, ← bindNames ordered bindings { scopes, events, slots })

end Reprise.Compiler
