import Reprise.Data.Json

open Lean
namespace Reprise
open J

structure Invocation where
  id : String
  generation : Nat
  src : String
  request : Fields
  deriving BEq, Inhabited, ToJson

private def invocationKeys := ["id", "generation", "src", "request"]
private def readInvocation (j : Json) : Read Invocation := do
  return ⟨← field j "id", ← serial j "generation", ← field j "src", ← field j "request"⟩

instance : FromJson Invocation where
  fromJson? j := do
    members j invocationKeys
    readInvocation j

inductive Intent where
  | invoke (actor : Nat) (pending : Invocation)
  | stop (actor : Nat) (id : String) (generation : Nat)
  deriving BEq, Inhabited

def J.tagged (kind : String) (actor : Nat) (fields : Pairs := []) : Json :=
  Json.mkObj (("kind", .str kind) :: ("actor", toJson actor) :: fields)

instance : ToJson Intent where
  toJson
    | .invoke a p => (tagged "invoke" a).mergeObj (toJson p)
    | .stop a id g => tagged "stop" a [("id", id), ("generation", g)]

instance : FromJson Intent where
  fromJson? j := do
    let a ← counter j "actor"
    match ← j.getObjVal? "kind" >>= Json.getStr? with
    | "invoke" =>
      members j ("kind" :: "actor" :: invocationKeys)
      return .invoke a (← readInvocation j)
    | "stop" =>
      members j ["kind", "actor", "id", "generation"]
      return .stop a (← field j "id") (← serial j "generation")
    | _ => throw "unknown intent"

structure Timer where
  actor : Nat
  node : String
  transition : String
  occurrence : Nat
  deadline : Nat
  deriving BEq, Inhabited, Repr, ToJson

instance : FromJson Timer where
  fromJson? j := do
    members j ["actor", "node", "transition", "occurrence", "deadline"]
    return ⟨← counter j "actor", ← field j "node", ← field j "transition",
      ← serial j "occurrence", ← counter j "deadline"⟩

inductive Message where
  | start (actor : Nat)
  | finish (actor : Nat)
  | message (actor sender : Nat) (event : Fields)
  deriving BEq, Inhabited

instance : ToJson Message where
  toJson
    | .start a => tagged "start" a
    | .finish a => tagged "finish" a
    | .message a sender e => tagged "message" a [("from", sender), ("event", toJson e)]

instance : FromJson Message where
  fromJson? j := do
    let a ← counter j "actor"
    match ← j.getObjVal? "kind" >>= Json.getStr? with
    | "start" => members j ["kind", "actor"]; return .start a
    | "finish" => members j ["kind", "actor"]; return .finish a
    | "message" =>
      members j ["kind", "actor", "from", "event"]
      let e : Fields ← field j "event"
      unless e.get? "type" matches some (.str _) do throw "missing event name"
      return .message a (← counter j "from") e
    | _ => throw "unknown message"

inductive QueueItem where
  | raise (event : String)
  | complete (node : String)
  deriving BEq, Inhabited, Repr

instance : ToJson QueueItem where
  toJson
    | .raise e => Json.mkObj [("kind", "raise"), ("event", e)]
    | .complete n => Json.mkObj [("kind", "complete"), ("node", n)]

instance : FromJson QueueItem where
  fromJson? j := do
    match ← j.getObjVal? "kind" >>= Json.getStr? with
    | "raise" => members j ["kind", "event"]; return .raise (← field j "event")
    | "complete" => members j ["kind", "node"]; return .complete (← field j "node")
    | _ => throw "unknown queue item"

inductive Status where
  | active | done
  deriving BEq, Inhabited, Repr, ToJson

instance : FromJson Status := ⟨enumValue [.active, .done]⟩

structure Actor where
  incarnation : Nat := 0
  parent : Option Nat := none
  slot : Option String := none
  owner : Option String := none
  fingerprint : String
  status : Status := .active
  value : Array String := #[]
  input : Fields
  context : Fields
  history : Dict (Array String) := {}
  pending : Array Invocation := #[]
  queue : Array QueueItem := #[]
  deriving BEq, Inhabited, ToJson

def J.nullableCounter (j : Json) (key : String) : Read (Option Nat) := do
  let v ← j.getObjVal? key
  if v.isNull then return none
  some <$> safeNat v

instance : FromJson Actor where
  fromJson? j := do
    members j ["incarnation", "parent", "slot", "owner", "fingerprint", "status", "value",
      "input", "context", "history", "pending", "queue"]
    return ⟨← counter j "incarnation", ← nullableCounter j "parent", ← field j "slot",
      ← field j "owner", ← field j "fingerprint", ← field j "status", ← field j "value",
      ← field j "input", ← J.readContext (← field j "context"), ← field j "history", ← field j "pending",
      ← field j "queue"⟩

structure Snapshot where
  profile : String := Reprise.profile
  fingerprint : String
  revision : Nat := 0
  time : Nat := 0
  generation : Nat := 0
  occurrence : Nat := 0
  incarnation : Nat := 0
  actors : Array Actor
  timers : Array Timer := #[]
  mail : Array Message := #[]
  deriving BEq, Inhabited, ToJson

def Snapshot.actor? (s : Snapshot) (id : Nat) : Option Actor :=
  s.actors.find? (·.incarnation == id)

instance : FromJson Snapshot where
  fromJson? j := do
    members j ["profile", "fingerprint", "revision", "time", "generation", "occurrence",
      "incarnation", "actors", "timers", "mail"]
    let actors : Array Actor ← field j "actors"
    if actors.isEmpty || actors.size > treeLimit then throw "invalid tree size"
    return ⟨← field j "profile", ← field j "fingerprint", ← counter j "revision", ← counter j "time",
      ← counter j "generation", ← counter j "occurrence", ← counter j "incarnation",
      actors, ← field j "timers", ← field j "mail"⟩

structure Projection where
  revision : Nat
  status : Status
  value : Array String
  machine : String
  version : String
  paths : Array String
  tags : Array String
  view : Fields
  deriving BEq, Inhabited, ToJson

instance : FromJson Projection where
  fromJson? j := do
    members j ["revision", "status", "value", "machine", "version", "paths", "tags", "view"]
    return ⟨← counter j "revision", ← field j "status", ← field j "value", ← field j "machine",
      ← field j "version", ← field j "paths", ← field j "tags", ← field j "view"⟩

end Reprise
