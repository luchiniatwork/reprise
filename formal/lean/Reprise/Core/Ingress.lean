import Reprise.Core.Evaluate

open Lean
namespace Reprise.Core

def isName (s : String) : Bool :=
  match s.toList with
  | [] => false
  | c :: rest => (c.isAlpha || c == '_') &&
    rest.all (fun x => x.isAlphanum || x == '_' || x == '-') &&
    !["__proto__", "prototype", "constructor"].contains s

/-- JSON records already have only own data properties; arrays are not records. -/
def exact (j : Json) (keys : List String) : Bool := (J.members j keys).isOk

def readFields (value : Json) : Option Fields := do
  let entries ← (J.obj value).toOption
  let mut fields : Fields := {}
  for (key, item) in entries do
    guard (isName key)
    fields := fields.insert key (← (fromJson? item).toOption)
  return fields

def matchesSchema (payload : Fields) (schema : Json) : Bool := Id.run do
  let .ok specs := J.obj schema | return false
  if payload.size != specs.size then return false
  for (key, spec) in specs do
    let .str type := spec | return false
    let some value := payload.get? key | return false
    unless fits value type do return false
  return true

def readInput (value schema : Json) : Option Fields := do
  let payload ← readFields value
  guard (matchesSchema payload schema)
  return payload

def eventType? (event : Fields) : Option String := do
  let .str type ← event.get? "type" | none
  return type

def workerSchema? (d : Definition) (src field : String) : Option Json := do
  let workers ← J.field? d.bindings "workers"
  J.field? (← J.field? workers src) field

/-- The actor is selected before correlation; generations alone never suffice. -/
def correlates (id : String) (generation : Nat) (pending : Invocation) : Bool :=
  id == pending.id && generation == pending.generation

def correlate? (pending : Array Invocation) (id : String) (generation : Nat) : Option Invocation :=
  pending.find? (correlates id generation)

/-- Shaped but not yet correlated or checked against a particular worker. -/
inductive WorkerReply where
  | unknown
  | done (result receipt : Fields)
  | error (error : Fields)
  deriving BEq

inductive Envelope where
  | event (event : Fields)
  | worker (id : String) (generation : Nat) (reply : WorkerReply)
  deriving BEq

inductive Delivery where
  | event (event : Fields)
  | done (id : String) (generation : Nat) (result receipt : Fields)
  | error (id : String) (generation : Nat) (error : Fields)
  deriving BEq

/-- Parse an actor envelope. In particular, malformed records are not stale. -/
def parseEnvelope (value : Json) : Option Envelope := do
  let .str kind ← J.field? value "kind" | none
  if kind == "event" then
    guard (exact value ["kind", "event"])
    let event ← readFields (← J.field? value "event")
    let _ ← eventType? event
    return .event event
  let .str id ← J.field? value "id" | none
  guard (isName id)
  let generation ← (J.serial value "generation").toOption
  let keys := ["kind", "id", "generation"]
  let payload := fun key => J.field? value key >>= readFields
  let reply ← match kind with
    | "unknown" => do
      guard (exact value keys)
      pure WorkerReply.unknown
    | "done" => do
      guard (exact value (keys ++ ["result", "receipt"]))
      pure (.done (← payload "result") (← payload "receipt"))
    | "error" => do
      guard (exact value (keys ++ ["error"]))
      pure (.error (← payload "error"))
    | _ => none
  return .worker id generation reply

/-- Worker-specific checks are reachable only with a pending match. -/
def resolveWorker (d : Definition) (pending : Array Invocation) (id : String) (generation : Nat)
    (reply : WorkerReply) : Except Outcome Delivery :=
  match correlate? pending id generation with
  | none => .error .stale
  | some p =>
    let valid := fun field payload => (workerSchema? d p.src field).any (matchesSchema payload)
    match reply with
    | .unknown => .error .unknown
    | .done result receipt =>
      if valid "result" result && valid "receipt" receipt then .ok (.done id generation result receipt)
      else .error .invalid
    | .error error =>
      if valid "error" error then .ok (.error id generation error) else .error .invalid

def readRecorded (value : Json) (d : Definition) (pending : Array Invocation) : Except Outcome Delivery :=
  match parseEnvelope value with
  | none => .error .invalid
  | some (.worker id generation reply) => resolveWorker d pending id generation reply
  | some (.event event) => do
    let some type := eventType? event | throw .invalid
    let some schema := J.field? d.public.events type | throw .invalid
    unless !type.isEmpty && matchesSchema (event.erase "type") schema do throw .invalid
    return .event event

inductive Route where
  | advance (to : Nat)
  | recorded (actor : Actor) (envelope : Json)
  deriving BEq

/-- One outer wrapper at most. A removed child is stale even when its inner
    payload is malformed. Pass the raw inner value directly to `readRecorded`. -/
def readOuter (value : Json) (snapshot : Snapshot) : Except Outcome Route := do
  match J.field? value "kind" with
  | some (.str "advance") =>
    unless exact value ["kind", "to"] do throw .invalid
    let .ok to := J.counter value "to" | throw .invalid
    if to < snapshot.time then throw .invalid
    return .advance to
  | some (.str "deliver") =>
    unless exact value ["kind", "actor", "recorded"] do throw .invalid
    let .ok id := J.serial value "actor" | throw .invalid
    let some inner := J.field? value "recorded" | throw .invalid
    let some actor := snapshot.actor? id | throw .stale
    return .recorded actor inner
  | _ =>
    let some root := snapshot.actor? 0 | throw .invalid
    return .recorded root value

end Reprise.Core
