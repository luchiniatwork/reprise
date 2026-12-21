import Reprise.Compiler.Nodes

open Lean
namespace Reprise.Compiler

private def resolve (value : Json) (path : String) (node : Node) (symbols : Symbols) :
    Check String := do
  let .str target := value | invalid .reference path "Expected a target"
  let id := if target.startsWith "#" then symbols.aliases.get? (target.drop 1).toString
    else some (relative node.parent target)
  if let some key := id then
    if symbols.nodes.contains key then return key
  invalid .reference path s!"Unknown target {target}"

private def historyMode (value : Json) (path : String) (target : Option String)
    (symbols : Symbols) : Check History := do
  if let some node := target.bind symbols.nodes.get? then
    if node.initial.isSome || node.regions?.isSome then
      if value == .str "deep" then return .deep
      if value == .str "shallow" then return .shallow
  invalid .shape path "Expected deep or shallow history on a composite target"

private structure Group where
  node : Node
  trigger : Trigger
  scopes : Scopes
  event : Option String := none

private def completion : Trigger → Bool
  | .onDone | .onError | .childDone | .complete => true
  | _ => false

private def branch (value : Json) (path : String) (group : Group) (index : Nat)
    (symbols : Symbols) : Check Edge := do
  let ⟨node, trigger, scopes, event⟩ := group
  let raw ← record value path
  let keys := actionKeys ++ ["history"] ++ (if trigger == .after then ["delay"] else [])
  members raw path (["guard", "deny", "target"] ++ keys)
  if completion trigger then
    if raw.contains "guard" then invalid .shape (path ++ "/guard") "Completion must be unguarded"
    unless raw.contains "target" do invalid .shape (path ++ "/target") "Completion needs a target"
  let deny := raw.contains "deny"
  if deny then
    unless trigger == .on && raw.get? "deny" == some (.bool true) do
      invalid .shape (path ++ "/deny") "Only events can use deny:true"
    for key in "target" :: keys do
      if raw.contains key then
        invalid .shape (J.pointer path key) "A denial cannot have actions or a target"
  else unless raw.contains "target" || actionKeys.any raw.contains do
    invalid .shape path "Expected a target or action"
  let toActions ← actions raw path scopes symbols.events symbols.slots
  let guard ← (raw.get? "guard").mapM fun v =>
    checkGuard v (path ++ "/guard") scopes symbols.nodes.contains
  let target ← (raw.get? "target").mapM fun v => resolve v (path ++ "/target") node symbols
  let history? ← (raw.get? "history").mapM fun v =>
    historyMode v (path ++ "/history") target symbols
  let delay? ← if trigger == .after then do
      let .ok n := J.positive (raw.getD "delay" .null)
        | invalid .type (path ++ "/delay") "Expected a positive delay"
      pure (some n)
    else pure none
  let .str kind := toJson trigger | invalid .shape path "Invalid trigger"
  let descriptor := event.map (":" ++ ·) |>.getD ""
  let id := s!"{node.id}:{kind}{descriptor}:{index}"
  return { toActions, id, source := node.id, trigger, event, guard, target, deny, history?, delay? }

abbrev LocatedEdges := Array (Edge × String)

private def branches (value : Json) (path : String) (group : Group) (symbols : Symbols) :
    Check LocatedEdges := do
  if completion group.trigger && value matches .arr _ then
    invalid .shape path "Expected one completion branch"
  if group.trigger == .after then
    let _ ← list value path true
  let count := match value with
    | .arr xs => xs.size
    | _ => 1
  alternatives value path fun item loc i => do
    let edge ← branch item loc group i symbols
    if group.trigger != .after && edge.guard.isNone && i + 1 < count then
      invalid .shape loc "An unguarded branch must be last"
    return (edge, loc)

private def lifecycle (entry : Entry) (key : String) (symbols : Symbols) :
    Check (Option Actions) :=
  (entry.raw.get? key).mapM fun v => do
    let path := J.pointer entry.path key
    let raw ← record v path
    members raw path actionKeys
    if raw.isEmpty then invalid .shape path "Expected at least one action"
    actions raw path symbols.scopes symbols.events symbols.slots

/-- Complete node actions and emit transitions in contract order. All state,
    slot and worker symbols are already known, including forward references. -/
def transitions (entry : Entry) (symbols : Symbols) : Check (Node × LocatedEdges) := do
  let ⟨node, path, raw, invoke⟩ := entry
  let scopes := symbols.scopes
  let groups ← readMap (raw.getD "on" emptyObject) (path ++ "/on") fun event value loc => do
    let payload ← eventScope symbols.events event loc
    branches value loc ⟨node, .on, scopes.insert "event" payload, some event⟩ symbols
  let mut edges := groups.toArray.flatMap Prod.snd
  if let some v := raw.get? "always" then
    edges := edges ++ (← branches v (path ++ "/always") { node, trigger := .always, scopes } symbols)
  if let (some data, some inv) := (invoke, node.invoke) then
    let some worker := symbols.invocations.get? inv.id
      | invalid .binding (path ++ "/invoke/src") "Unknown worker"
    for (key, trigger, scope) in [("onDone", Trigger.onDone, "result"), ("onError", .onError, "error")] do
      let localScopes := scopes.insert scope (worker.getObjValD scope)
      edges := edges ++ (← branches (data.getD key .null) (path ++ "/invoke/" ++ key)
        { node, trigger, scopes := localScopes } symbols)
  let entry? ← lifecycle entry "entry" symbols
  let exit? ← lifecycle entry "exit" symbols
  if node.child?.isSome then
    if let some v := invoke.bind (·.get? "onDone") then
      edges := edges ++ (← branches v (path ++ "/invoke/onDone") { node, trigger := .childDone, scopes } symbols)
  if let some v := raw.get? "onDone" then
    edges := edges ++ (← branches v (path ++ "/onDone") { node, trigger := .complete, scopes } symbols)
  if let some v := raw.get? "after" then
    edges := edges ++ (← branches v (path ++ "/after") { node, trigger := .after, scopes } symbols)
  return ({ node with entry?, exit? }, edges)

end Reprise.Compiler
