import Reprise.Data.Tree

open Lean
namespace Reprise
open J

inductive Trace where
  | enter (actor : Nat) (node : String)
  | exit (actor : Nat) (node : String)
  | guard (actor : Nat) (transition : String) (pass : Bool)
  | take (actor : Nat) (transition : String)
  | deny (actor : Nat) (transition : String)
  | dequeue (actor : Nat) (event : String)
  | complete (actor : Nat) (node : String)
  | schedule (actor : Nat) (transition : String) (occurrence deadline : Nat)
  | cancel (actor : Nat) (transition : String) (occurrence deadline : Nat)
  | fire (actor : Nat) (transition : String) (occurrence deadline : Nat)
  | spawn (actor child : Nat) (slot : String)
  | invokeChild (actor child : Nat) (slot : String)
  | stopChild (actor child : Nat) (slot : String)
  | start (actor : Nat)
  | finish (actor : Nat)
  | drop (actor : Nat)
  | send (actor : Nat) (to : Option Nat) (event : String)
  | message (actor sender : Nat) (event : String)
  deriving Inhabited, BEq, Repr

private def timerTrace (kind : String) (a : Nat) (t : String) (o d : Nat) : Json :=
  tagged kind a [("transition", t), ("occurrence", o), ("deadline", d)]

instance : ToJson Trace where
  toJson
    | .enter a n => tagged "enter" a [("node", n)]
    | .exit a n => tagged "exit" a [("node", n)]
    | .guard a t b => tagged "guard" a [("transition", t), ("pass", b)]
    | .take a t => tagged "take" a [("transition", t)]
    | .deny a t => tagged "deny" a [("transition", t)]
    | .dequeue a e => tagged "dequeue" a [("event", e)]
    | .complete a n => tagged "complete" a [("node", n)]
    | .schedule a t o d => timerTrace "schedule" a t o d
    | .cancel a t o d => timerTrace "cancel" a t o d
    | .fire a t o d => timerTrace "fire" a t o d
    | .spawn a c s => tagged "spawn" a [("child", c), ("slot", s)]
    | .invokeChild a c s => tagged "invokeChild" a [("child", c), ("slot", s)]
    | .stopChild a c s => tagged "stopChild" a [("child", c), ("slot", s)]
    | .start a => tagged "start" a
    | .finish a => tagged "finish" a
    | .drop a => tagged "drop" a
    | .send a to e => tagged "send" a [("to", toJson to), ("event", e)]
    | .message a sender e => tagged "message" a [("from", sender), ("event", e)]

instance : FromJson Trace where
  fromJson? j := do
    let a ← counter j "actor"
    let check := fun keys => members j ("kind" :: "actor" :: keys)
    let timer := fun (mk : Nat → String → Nat → Nat → Trace) => do
      check ["transition", "occurrence", "deadline"]
      return mk a (← field j "transition") (← serial j "occurrence") (← counter j "deadline")
    let child := fun (mk : Nat → Nat → String → Trace) => do
      check ["child", "slot"]
      return mk a (← serial j "child") (← field j "slot")
    match ← j.getObjVal? "kind" >>= Json.getStr? with
    | "enter" => check ["node"]; return .enter a (← field j "node")
    | "exit" => check ["node"]; return .exit a (← field j "node")
    | "guard" => check ["transition", "pass"]; return .guard a (← field j "transition") (← field j "pass")
    | "take" => check ["transition"]; return .take a (← field j "transition")
    | "deny" => check ["transition"]; return .deny a (← field j "transition")
    | "dequeue" => check ["event"]; return .dequeue a (← field j "event")
    | "complete" => check ["node"]; return .complete a (← field j "node")
    | "schedule" => timer .schedule
    | "cancel" => timer .cancel
    | "fire" => timer .fire
    | "spawn" => child .spawn
    | "invokeChild" => child .invokeChild
    | "stopChild" => child .stopChild
    | "start" => check []; return .start a
    | "finish" => check []; return .finish a
    | "drop" => check []; return .drop a
    | "send" => check ["to", "event"]; return .send a (← nullableCounter j "to") (← field j "event")
    | "message" => check ["from", "event"]; return .message a (← counter j "from") (← field j "event")
    | _ => throw "unknown trace kind"

inductive Failure where
  | limit | type | overflow
  deriving Inhabited, BEq, Repr, ToJson

instance : FromJson Failure := ⟨enumValue [.limit, .type, .overflow]⟩

inductive Outcome where
  | accepted | invalid | stale | unknown | unhandled | denied
  | failed (error : Failure)
  deriving Inhabited, BEq, Repr

def Outcome.name : Outcome → String
  | .accepted => "accepted"
  | .invalid => "invalid"
  | .stale => "stale"
  | .unknown => "unknown"
  | .unhandled => "unhandled"
  | .denied => "denied"
  | .failed _ => "failed"

def Outcome.error? : Outcome → Option Failure
  | .failed e => some e
  | _ => none

structure Decision where
  outcome : Outcome
  snapshot : Option Snapshot := none
  projection : Option Projection := none
  intents : Array Intent := #[]
  trace : Array Trace := #[]
  deriving BEq, Inhabited

instance : ToJson Decision where
  toJson d := Json.mkObj ([
    ("outcome", .str d.outcome.name), ("snapshot", toJson d.snapshot),
    ("projection", toJson d.projection), ("intents", toJson d.intents),
    ("trace", toJson d.trace)] ++ Json.opt "error" d.outcome.error?)

instance : FromJson Decision where
  fromJson? j := do
    let name : String ← field j "outcome"
    members j (["outcome", "snapshot", "projection", "intents", "trace"] ++
      if name == "failed" then ["error"] else [])
    let outcome : Outcome ← match name with
      | "accepted" => pure .accepted
      | "invalid" => pure .invalid
      | "stale" => pure .stale
      | "unknown" => pure .unknown
      | "unhandled" => pure .unhandled
      | "denied" => pure .denied
      | "failed" => Outcome.failed <$> field j "error"
      | _ => throw "unknown outcome"
    let d : Decision := ⟨outcome, ← field j "snapshot", ← field j "projection",
      ← field j "intents", ← field j "trace"⟩
    if outcome == .accepted then
      if d.snapshot.isNone || d.projection.isNone then throw "accepted without state"
    else if !d.intents.isEmpty then throw "refusal with intents"
    return d

end Reprise
