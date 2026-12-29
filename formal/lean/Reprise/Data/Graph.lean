import Reprise.Data.Model

open Lean
namespace Reprise
open J

-- Compiled expression syntax is data. The compiler checks scopes and types.
private def expressions (j : Json) : Read Json := do
  let _ : Fields ← fromJson? j
  return j

private def objectField (j : Json) (key : String) : Read Json := do
  let v ← j.getObjVal? key
  let _ ← obj v
  return v

structure Child where
  child : String
  input : Json
  deriving Inhabited, BEq, ToJson

instance : FromJson Child where
  fromJson? j := do
    members j ["child", "input"]
    return ⟨← field j "child", ← expressions (← field j "input")⟩

structure SendTo where
  to : String
  event : String
  payload : Json
  deriving Inhabited, BEq, ToJson

instance : FromJson SendTo where
  fromJson? j := do
    members j ["to", "event", "payload"]
    return ⟨← field j "to", ← field j "event", ← expressions (← field j "payload")⟩

/-- A closed path with an optional collection slot (key, index or member).
    Operands are compiled under the action's scopes, never text to reparse. -/
structure WritePath where
  root : String
  path : Array Json
  slot? : Option Json := none
  deriving Inhabited, BEq, ToJson

instance : FromJson WritePath where
  fromJson? j := do
    members j ["root", "path"] ["slot"]
    let path ← arr (← field j "path")
    unless path.size ≤ J.depthLimit do throw "oversized write path"
    for step in path do
      let _ ← obj step
    let slot ← (field? j "slot").mapM fun v => do
      let _ ← obj v
      return v
    return ⟨← field j "root", path, slot⟩

structure Mutation where
  op : String
  target : WritePath
  source? : Option WritePath := none
  value? : Option Json := none
  deriving Inhabited, BEq, ToJson

instance : FromJson Mutation where
  fromJson? j := do
    let op : String ← field j "op"
    let keys ← match op with
      | "move" => pure ["source"]
      | "set" | "insert" => pure ["value"]
      | "remove" => pure []
      | _ => throw "unknown mutation"
    members j (["op", "target"] ++ keys)
    return ⟨op, ← field j "target", ← optional j "source", field? j "value"⟩

structure Actions where
  assign : Array Json := #[]
  raise : Array String := #[]
  stop? : Option String := none
  spawn? : Option Child := none
  sendTo? : Option (Array SendTo) := none
  mutate? : Option (Array Mutation) := none
  deriving Inhabited, BEq, ToJson

private def actionKeys := ["assign", "raise"]
private def actionOptions := ["stop", "spawn", "sendTo", "mutate"]
private def readActions (j : Json) : Read Actions := do
  let assign ← arr (← field j "assign")
  -- Assignment RHSs may be operator trees; requests still use scalar syntax.
  for patch in assign do
    let _ ← obj patch
  let mutations : Option (Array Mutation) ← optional j "mutate"
  if mutations.any (fun xs => xs.isEmpty || xs.size > vectorLimit) then throw "invalid mutation count"
  return ⟨assign, ← field j "raise", ← optional j "stop",
    ← optional j "spawn", ← optional j "sendTo", mutations⟩

instance : FromJson Actions where
  fromJson? j := do
    members j actionKeys actionOptions
    readActions j

structure Invoke where
  id : String
  src : String
  input : Json
  deriving Inhabited, BEq, ToJson

instance : FromJson Invoke where
  fromJson? j := do
    members j ["id", "src", "input"]
    return ⟨← field j "id", ← field j "src", ← expressions (← field j "input")⟩

structure Node where
  id : String
  alias : Option String := none
  parent : Option String := none
  initial : Option String := none
  final : Bool := false
  tags : Array String := #[]
  invoke : Option Invoke := none
  regions? : Option (Array String) := none
  entry? : Option Actions := none
  exit? : Option Actions := none
  child? : Option Child := none
  deriving Inhabited, BEq, ToJson

instance : FromJson Node where
  fromJson? j := do
    members j ["id", "alias", "parent", "initial", "final", "tags", "invoke"]
      ["regions", "entry", "exit", "child"]
    return ⟨← field j "id", ← field j "alias", ← field j "parent", ← field j "initial",
      ← field j "final", ← field j "tags", ← field j "invoke", ← optional j "regions",
      ← optional j "entry", ← optional j "exit", ← optional j "child"⟩

inductive Trigger where
  | on | always | onDone | onError | childDone | complete | after
  deriving Inhabited, BEq, Repr, ToJson

instance : FromJson Trigger := ⟨enumValue [.on, .always, .onDone, .onError, .childDone, .complete, .after]⟩

inductive History where
  | deep | shallow
  deriving Inhabited, BEq, Repr, ToJson

instance : FromJson History := ⟨enumValue [.deep, .shallow]⟩

structure Edge extends Actions where
  id : String
  source : String
  trigger : Trigger
  event : Option String := none
  guard : Option Json := none
  target : Option String := none
  deny : Bool := false
  history? : Option History := none
  delay? : Option Nat := none
  deriving Inhabited, BEq, ToJson

instance : FromJson Edge where
  fromJson? j := do
    members j (actionKeys ++ ["id", "source", "trigger", "event", "guard", "target", "deny"])
      (actionOptions ++ ["history", "delay"])
    let delay ← (field? j "delay").mapM positive
    let g : Option Json ← field j "guard"
    unless g matches none | some (.bool _) | some (.obj _) do throw "expected guard"
    return ⟨← readActions j, ← field j "id", ← field j "source", ← field j "trigger",
      ← field j "event", g, ← field j "target", ← field j "deny", ← optional j "history", delay⟩

structure Graph where
  nodes : Array Node
  transitions : Array Edge
  deriving Inhabited, BEq, ToJson

instance : FromJson Graph where
  fromJson? j := do
    members j ["nodes", "transitions"]
    return ⟨← field j "nodes", ← field j "transitions"⟩

structure PublicContract where
  machine : String
  version : String
  events : Json
  view : Json
  indexes : Array String
  paths : Array String
  tags : Array String
  deriving Inhabited, BEq, ToJson

instance : FromJson PublicContract where
  fromJson? j := do
    members j ["machine", "version", "events", "view", "indexes", "paths", "tags"]
    return ⟨← field j "machine", ← field j "version", ← objectField j "events",
      ← objectField j "view", ← field j "indexes", ← field j "paths", ← field j "tags"⟩

structure Definition where
  profile : String := Reprise.profile
  fingerprint : String
  id : String
  version : String
  input : Json
  context : Fields
  contextSchema : Json
  initial : String
  bindings : Json
  publicView : Dict String
  «public» : PublicContract
  graph : Graph
  children : List (String × Definition) := []
  sourceMap : Dict String
  recovery : Json
  model : Model := {}
  deriving Inhabited

def Definition.child? (d : Definition) (slot : String) : Option Definition := d.children.lookup slot

def Definition.node? (d : Definition) (path : String) : Option Node :=
  d.graph.nodes.find? (·.id == path)

def Definition.edge? (d : Definition) (id : String) : Option Edge :=
  d.graph.transitions.find? (·.id == id)

private def encodeDefinition (d : Definition) : Json :=
  Json.mkObj ([
    ("profile", Json.str d.profile), ("fingerprint", d.fingerprint), ("id", d.id), ("version", d.version),
    ("input", d.input), ("context", toJson d.context), ("contextSchema", d.contextSchema),
    ("initial", d.initial), ("bindings", d.bindings), ("publicView", toJson d.publicView),
    ("public", toJson d.public), ("graph", toJson d.graph),
    ("children", Json.mkObj (d.children.map fun p => (p.1, encodeDefinition p.2))),
    ("sourceMap", toJson d.sourceMap), ("recovery", d.recovery)] ++
    (if d.model.schemas == Json.mkObj [] then [] else [("schemas", d.model.schemas)]) ++
    (if d.model.catalogs == Json.mkObj [] then [] else [("catalogs", d.model.catalogs)]))
termination_by sizeOf d
decreasing_by
  have := List.sizeOf_lt_of_mem ‹_›
  cases d
  simp_all only [Definition.mk.sizeOf_spec]
  grind

instance : ToJson Definition := ⟨encodeDefinition⟩

private def readDefinition : Nat → Json → Read Definition
  | 0, _ => throw "too many definition levels"
  | fuel + 1, j => do
    members j ["profile", "fingerprint", "id", "version", "input", "context", "contextSchema",
      "initial", "bindings", "publicView", "public", "graph", "children", "sourceMap", "recovery"]
      ["schemas", "catalogs"]
    let catalogs := (field? j "catalogs").getD (Json.mkObj [])
    let model ← (Model.build ((field? j "schemas").getD (Json.mkObj [])) catalogs).mapError
      (fun ds => (toJson ds).compress)
    unless catalogs == model.catalogs do throw "Noncanonical catalog"
    let schema ← objectField j "contextSchema"
    let context ← J.readContext (← field j "context")
    unless model.validContext schema context do throw "Invalid or noncanonical context"
    let children ← (sorted (← obj (← field j "children"))).mapM fun (slot, child) => do
      return (slot, ← readDefinition fuel child)
    let bindings ← field j "bindings"
    members bindings ["format", "workers"]
    unless (← field bindings "format" : String) == "bindings/1" do throw "wrong bindings format"
    let _ ← objectField bindings "workers"
    let recovery ← field j "recovery"
    members recovery ["policies", "landing", "order"]
    let _ ← objectField recovery "policies"
    let _ ← objectField recovery "landing"
    let _ : Array String ← field recovery "order"
    return ⟨← field j "profile", ← field j "fingerprint", ← field j "id", ← field j "version",
      ← objectField j "input",
      context, schema, ← field j "initial", bindings,
      ← field j "publicView", ← field j "public", ← field j "graph", children,
      ← field j "sourceMap", recovery, model⟩

instance : FromJson Definition := ⟨readDefinition treeLimit⟩

inductive CompileResult where
  | ok (definition : Definition)
  | errors (diagnostics : Array Diagnostic)

instance : ToJson CompileResult where
  toJson
    | .ok d => Json.mkObj [("ok", true), ("definition", toJson d)]
    | .errors ds => Json.mkObj [("ok", false), ("diagnostics", toJson ds)]

instance : FromJson CompileResult where
  fromJson? j := do
    if (← field j "ok" : Bool) then
      members j ["ok", "definition"]
      return .ok (← field j "definition")
    else
      members j ["ok", "diagnostics"]
      return .errors (← field j "diagnostics")

end Reprise
