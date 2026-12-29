import Reprise.Core

open Lean
namespace Reprise.Runtime

def format := "reprise-local/1"

structure Divergence where
  position : Nat
  cause : Json
  path : String
  recorded : Option Json
  computed : Option Json

/-- Missing evidence is absent, not JSON null. -/
instance : ToJson Divergence where
  toJson d := Json.mkObj ([("position", toJson d.position), ("cause", d.cause), ("path", d.path)] ++
    Json.opt "recorded" d.recorded ++ Json.opt "computed" d.computed)

inductive Error where
  | invalid (message : String)
  | divergence (evidence : Divergence)

instance : ToString Error where
  toString
    | .invalid message => message
    | .divergence d => s!"Replay diverged at position {d.position}: {d.path}"

abbrev Result := Except Error

def canonical (value : Json) : Result String :=
  (J.canonical value).mapError fun _ => .invalid "Expected a safe integer"

def checkData (value : Json) : Result Unit := discard (canonical value)

def keys (value : Json) (required : List String) (allowed : List String := []) : Bool :=
  (J.members value required allowed).isOk

def timelineId (value : Json) : Result String := do
  if let .str id := value then
    unless id.isEmpty do return id
  throw (.invalid "Expected a nonempty timeline ID")

def field (value : Json) (key : String) : Json := (J.field? value key).getD .null

structure Effect where
  timeline : String
  actor : Nat
  work : Invocation

instance : ToJson Effect where
  toJson e := (toJson e.work).mergeObj (Json.mkObj [("actor", e.actor), ("timeline", e.timeline)])

def pending (s : Snapshot) (timeline : String) : Array Effect :=
  s.actors.flatMap fun actor => actor.pending.map fun work => ⟨timeline, actor.incarnation, work⟩

/-- Keep even a malformed payload intact. Only an unsupported wrapper precludes recording. -/
structure Entry where
  position : Nat
  timeline : String
  revision : Option Nat
  cause : Json
  decision : Decision
  deriving ToJson

def eventCause (timeline : String) (event : Json) : Json :=
  Json.mkObj [("timeline", timeline), ("recorded", Json.mkObj [("kind", "event"), ("event", event)])]

def advanceCause (timeline : String) (tick : Json) : Json :=
  Json.mkObj [("timeline", timeline), ("recorded", Json.mkObj [("kind", "advance"), ("to", tick)])]

def workerCause (effect outcome : Json) : Result Json := do
  checkData effect
  checkData outcome
  unless keys effect ["timeline", "actor", "id", "generation", "src", "request"] do
    throw (.invalid "Invalid effect reference")
  unless [.str "done", .str "error", .str "unknown"].contains (field outcome "kind") &&
      (J.field? outcome "id").isNone && (J.field? outcome "generation").isNone do
    throw (.invalid "Invalid worker outcome wrapper")
  let actor := field effect "actor"
  let reply := outcome.mergeObj (Json.mkObj [("id", field effect "id"),
    ("generation", field effect "generation")])
  let recorded := if (J.safeNat actor).toOption == some 0 then reply
    else Json.mkObj [("kind", "deliver"), ("actor", actor), ("recorded", reply)]
  return Json.mkObj [("timeline", field effect "timeline"), ("recorded", recorded),
    ("worker", Json.mkObj [("src", field effect "src"), ("request", field effect "request")])]

structure Ingress where
  timeline : String
  recorded : Json
  actor : Json
  envelope : Json
  worker : Option Json

def checkIngress (cause : Json) : Result Ingress := do
  unless keys cause ["timeline", "recorded"] ["worker"] do throw (.invalid "Invalid ingress wrapper")
  let timeline ← timelineId (field cause "timeline")
  let recorded := field cause "recorded"
  let kind := field recorded "kind"
  let (actor, envelope) := if kind == .str "deliver" then
    (field recorded "actor", field recorded "recorded") else (toJson 0, recorded)
  unless envelope.getObj?.isOk do throw (.invalid "Missing recorded envelope")
  unless kind == .str "advance" ||
      [.str "event", .str "done", .str "error", .str "unknown"].contains (field envelope "kind") do
    throw (.invalid "Unsupported recorded envelope")
  return ⟨timeline, recorded, actor, envelope, J.field? cause "worker"⟩

/-- Only a matching identity is subject to the additional capture check. Core
    decides all other stale/invalid precedence, including malformed deliveries. -/
def disposition (s : Snapshot) (timeline : String) (i : Ingress) : Result (Option Outcome) := do
  if i.timeline != timeline then return some .stale
  let kind := field i.envelope "kind"
  if kind == .str "event" || kind == .str "advance" then
    return if i.worker.isSome then some .invalid else none
  let some worker := i.worker | return some .invalid
  let .str src := field worker "src" | return some .invalid
  let request := field worker "request"
  unless keys worker ["src", "request"] && request.getObj?.isOk do return some .invalid
  let some id := (J.safeNat i.actor).toOption | return none
  let some actor := s.actor? id | return none
  let generation := (J.counter i.envelope "generation").toOption
  let some work := actor.pending.find? (fun w =>
      .str w.id == field i.envelope "id" && some w.generation == generation) | return none
  if src != work.src || (← canonical request) != (← canonical (toJson work.request)) then
    return some .stale
  return none

abbrev Reads := Array Core.RequestRead

def observedStep (definition : Definition) (previous : Decision) (timeline : String) (cause : Json) :
    Result (Decision × Reads) := do
  let i ← checkIngress cause
  let some s := previous.snapshot | throw (.invalid "Missing checkpoint")
  match ← disposition s timeline i with
  | some outcome => return ({ previous with outcome, trace := #[], intents := #[] }, #[])
  | none => return Core.observeStep definition s i.recorded

def step (definition : Definition) (previous : Decision) (timeline : String) (cause : Json) :
    Result Decision := (observedStep definition previous timeline cause).map Prod.fst

def observedTurn (definition : Definition) (previous : Option Decision) (timeline : String)
    (position : Nat) (cause : Json) : Result (Decision × Reads) := do
  if position == 0 then
    unless keys cause ["kind", "input"] && field cause "kind" == .str "initialize" do
      throw (.invalid "Missing initialization")
    return Core.observeInitialize definition (field cause "input")
  let missing := Error.invalid s!"Unavailable ingress at position {position}"
  let some head := previous | throw missing
  unless head.outcome == .accepted && (J.field? cause "recorded").isSome do throw missing
  observedStep definition head timeline cause

def turn (definition : Definition) (previous : Option Decision) (timeline : String)
    (position : Nat) (cause : Json) : Result Decision :=
  (observedTurn definition previous timeline position cause).map Prod.fst

def settled (decision : Decision) : Bool :=
  match decision.snapshot with
  | none => true
  | some s => s.mail.isEmpty && s.actors.all (·.queue.isEmpty)

def entryOf (timeline : String) (position : Nat) (cause : Json) (decision : Decision) : Entry :=
  ⟨position, timeline, decision.snapshot.map (·.revision), cause, decision⟩

/-- Single pure transition boundary for appends, genesis, verification and BFS. -/
def observedDecide (definition : Definition) (previous : Option Decision) (timeline : String)
    (position : Nat) (cause : Json) : Result (Entry × Reads) := do
  checkData cause
  let (decision, reads) ← observedTurn definition previous timeline position cause
  unless settled decision do throw (.invalid "Unsettled decision")
  return (entryOf timeline position cause decision, reads)

def decide (definition : Definition) (previous : Option Decision) (timeline : String)
    (position : Nat) (cause : Json) : Result Entry :=
  (observedDecide definition previous timeline position cause).map Prod.fst

end Reprise.Runtime
