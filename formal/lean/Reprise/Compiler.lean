import Reprise.Compiler.Fingerprint
import Reprise.Compiler.Graph
import Reprise.Compiler.Policies

open Lean
namespace Reprise.Compiler

private structure Declarations where
  raw : J.Object
  id : String
  version : String
  input : Json
  events : Json
  context : Fields
  contextSchema : Json
  publicView : Dict String
  view : Json
  indexes : Array String
  scopes : Scopes

private def declarations (machine : Json) : Check Declarations := do
  let raw ← record machine "/machine"
  unless raw.get? "format" == some (.str "statechart/1") do
    invalid (if raw.contains "format" then .unsupported else .shape)
      "/machine/format" "Expected statechart/1"
  let required := ["id", "version", "initial", "states"]
  members raw "/machine" (required ++ ["format", "input", "events", "context", "contextSchema",
    "publicView", "indexes", "recovery", "children", "selectors"]) required
  let id ← name (raw.getD "id" .null) "/machine/id"
  let ver ← version (raw.getD "version" .null) "/machine/version"
  let input ← schema (raw.getD "input" emptyObject) "/machine/input"
  let events := raw.getD "events" emptyObject
  let _ ← readMap events "/machine/events" fun event value loc => do
    unless (event.splitOn ".").all isName do invalid .shape loc "Expected a dotted event name"
    let payload ← schema value loc
    if (J.field? payload "type").isSome then
      invalid .shape (loc ++ "/type") "Reserved event envelope field"
  if raw.contains "context" != raw.contains "contextSchema" then
    let key := if raw.contains "context" then "contextSchema" else "context"
    invalid .shape ("/machine/" ++ key) "Declare context and contextSchema together"
  let contextSchema ← schema (raw.getD "contextSchema" emptyObject) "/machine/contextSchema" true
  let data ← fields (raw.getD "context" emptyObject) "/machine/context" contextSchema .context {}
  let .ok context := J.readContext data
    | invalid .type "/machine/context" "Expected a context record"
  let selectors := raw.getD "selectors" emptyObject
  let _ ← record selectors "/machine/selectors"
  let scopes : Scopes := Std.TreeMap.ofList [("input", input), ("context", contextSchema), ("selectors", selectors)]
  let refs ← readMap (raw.getD "publicView" emptyObject) "/machine/publicView" fun k v loc => do
    let _ ← name (.str k) loc
    let .str ref := v | invalid .reference loc "Expected a field reference"
    let t ← reference ref loc scopes
    if t == "integers" then invalid .type loc "Cannot project a private vector"
    return (ref, t)
  let publicView := Std.TreeMap.ofList (refs.map fun (k, ref, _) => (k, ref))
  let view := Json.mkObj (refs.map fun (k, _, t) => (k, .str t))
  let indexes ← distinct (raw.getD "indexes" (.arr #[])) "/machine/indexes"
  let _ ← checked indexes fun key i => do
    unless publicView.contains key do
      invalid .reference s!"/machine/indexes/{i}" "Index must be a public field"
  return {
    raw, id, version := ver, input, events, context, contextSchema, publicView, view, indexes, scopes }

private def contract (d : Declarations) (graph : Graph) : PublicContract := Id.run do
  let mut tags : Dict Unit := {}
  for node in graph.nodes do
    for tag in node.tags do tags := tags.insert tag ()
  return ⟨d.id, d.version, d.events, d.view, d.indexes, graph.nodes.map (·.id), tags.keys.toArray⟩

-- Only schema information crosses the child boundary during validation.
-- Defer *all* digest IO until the entire definition tree has passed checks.
private structure Prepared where
  info : ChildContract
  finish : IO Definition

private def canonicalSource (machine bindings : Json) : Check String :=
  let value := Json.mkObj [("machine", machine), ("bindings", bindings), ("profile", .str profile)]
  (J.canonical value).mapError fun path => #[⟨.type, path, "Expected a safe integer"⟩]

private def prepare (bindings : Json) : Nat → Json → String → Option Json → Check Prepared
  | 0, _, _, _ => invalid .shape "/machine" "Too many nested child definitions"
  | fuel + 1, machine, json, parent => do
    let d ← declarations machine
    let sources ← record (d.raw.getD "children" emptyObject) "/machine/children"
    let mut contracts := {}
    let mut pending := #[]
    for (key, value) in J.sorted sources do
      let loc := J.pointer "/machine/children" key
      let _ ← name (.str key) loc
      let childJson ← canonicalSource value bindings
      let child ← (prepare bindings fuel value childJson (some d.events)).mapError fun ds =>
        ds.map fun diag => { diag with path := loc ++ (diag.path.drop "/machine".length).toString }
      contracts := contracts.insert key child.info
      pending := pending.push (key, child.finish)
    let g ← compileGraph d.raw bindings d.scopes d.events { children := contracts, parent }
    Selector.checkUses (d.raw.getD "selectors" emptyObject) g.graph
    let idle := quiescentLeaves g.graph parent.isSome
    let rules ← recovery (d.raw.getD "recovery" emptyObject) bindings g.invocations idle
    let pub := contract d g.graph
    let finish : IO Definition := do
      let children ← pending.toList.mapM fun (key, complete) => do return (key, ← complete)
      return {
        fingerprint := ← fingerprint json, id := d.id, version := d.version,
        input := d.input, context := d.context, contextSchema := d.contextSchema,
        initial := g.initial, bindings, publicView := d.publicView, «public» := pub,
        graph := g.graph, children, sourceMap := g.sourceMap, recovery := rules }
    return ⟨⟨d.input, d.events⟩, finish⟩

private def validate (machine bindings : Json) : Check Prepared := do
  -- Check even undeclared members before checking either source language.
  let json ← canonicalSource machine bindings
  prepare (← manifest bindings) treeLimit machine json none

/-- Compile parsed JSON values. Omission selects the empty manifest; explicit
    null does not. Only system digest failures can escape as IO errors. -/
def compile (machine : Json) (bindings : Option Json := none) : IO CompileResult := do
  match validate machine (bindings.getD emptyBindings) with
  | .error ds => return .errors (sortDiagnostics ds)
  | .ok result => return .ok (← result.finish)

end Reprise.Compiler
