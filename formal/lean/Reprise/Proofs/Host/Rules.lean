import Reprise.Runtime.Journal

/-! Pure decision gates and an executable, single-root transaction model. No IO,
    ambient authorization, dispatch, checkpoint codec or public ingress. -/
open Lean Reprise.Runtime
namespace Reprise.Proofs.Host

structure Scope where
  tenant : String
  environment : String
  ref : String
  deriving DecidableEq

structure Head where
  epoch : Nat := 1
  revision : Nat := 0
  deriving DecidableEq

structure Stamp extends Head where
  profile : String
  fingerprint : String
  position : Nat
  deriving DecidableEq

def current (observed authoritative : Stamp) : Bool := decide (observed = authoritative)

structure Key where
  scope : Scope
  principal : String
  commandId : String
  deriving DecidableEq

/-- The validated whole canonical request, not just the event. None means create. -/
structure Command where
  key : Key
  canonical : String
  expected : Option Head

inductive Reply where
  | committed (head : Head)
  | rejected (head : Head) (reason : String)
  | conflict (head : Head)
  | exists | idReused | notFound | forbidden | invalid | unavailable
  deriving DecidableEq

structure Saved where
  canonical : String
  reply : Reply

inductive Route where
  | respond (reply : Reply) -- do not write anything
  | reserve (reply : Reply) -- write only the command record
  | create | send
  deriving DecidableEq

/-- Call after validation. The lookup must be by the entire key, including
    principal. Supply a fresh authorization decision even on a cache hit. -/
def route (authorized : Bool) (c : Command) (saved : Option Saved) (head : Option Head) : Route :=
  if !authorized then .respond .forbidden else
  match saved with
  | some old => .respond (if old.canonical = c.canonical then old.reply else .idReused)
  | none => match c.expected, head with
    | none, none => .create
    | none, some _ => .reserve .exists
    | some _, none => .respond .notFound
    | some expected, some h => if expected = h then .send else .reserve (.conflict h)

structure EffectId where
  scope : Scope
  epoch : Nat
  revision : Nat
  actor : Nat
  ordinal : Nat
  deriving DecidableEq

structure EventId where
  effect : EffectId
  providerEvent : String
  deriving DecidableEq

/-- The event carries the original capture, never a fresh lookup by slot.
    The adapter authenticates the event and its binding to the immutable row. -/
structure Fact where
  id : EventId
  capture : Effect
  outcome : Json
  evidence : Json

def sameWork (a b : Effect) : Bool :=
  a.timeline == b.timeline && a.actor == b.actor && a.work.id == b.work.id &&
  a.work.generation == b.work.generation && a.work.src == b.work.src &&
  a.work.request == b.work.request

def correlated (scope : Scope) (epoch : Nat) (work : Array Effect) (f : Fact) : Bool :=
  decide (f.id.effect.scope = scope) && f.id.effect.epoch == epoch &&
  f.id.effect.actor == f.capture.actor && work.any (sameWork f.capture)

/-- One materialization of the database. `last` is the last accepted decision
    (not the latest attempt). Outbox and feed below are views of this same cut. -/
structure DB where
  scope : Scope
  head : Head
  journal : Runtime.Journal
  last : Decision
  saved : Key → Option Saved := fun _ => none
  inbox : List Fact := []
  consumed : List EventId := []

namespace DB

def stamp (s : DB) : Stamp :=
  ⟨s.head, s.journal.definition.profile, s.journal.definition.fingerprint, s.journal.entries.size - 1⟩

def work (s : DB) : Array Effect :=
  (s.last.snapshot.map (pending · s.journal.writer)).getD #[]

def change (e : Entry) : Option Projection :=
  if e.decision.outcome == .accepted then e.decision.projection else none

def feed (s : DB) : List Projection := s.journal.entries.toList.filterMap change

/-- Ordered durable intent batches. Index within a batch gives the ordinal.
    Dispatch, claims and acknowledgement at the provider are not modeled. -/
def outbox (s : DB) : List (Nat × Array Intent) :=
  s.journal.entries.toList.filterMap fun e =>
    if e.decision.outcome == .accepted && !e.decision.intents.isEmpty then
      some (e.revision.getD 0, e.decision.intents) else none

def memo (s : DB) (c : Command) (r : Reply) : DB :=
  { s with saved := fun k => if k = c.key then some ⟨c.canonical, r⟩ else s.saved k }

/-- Validate representability for the actual journal replay operation. -/
def candidate (d : Definition) (prev : Option Decision) (writer : String) (pos : Nat)
    (cause : Json) : Option Entry :=
  match Runtime.decide d prev writer pos cause with
  | .error _ => none
  | .ok e => if pos ≤ maxSafe && cause.getObj?.isOk && (Runtime.canonical (toJson e)).isOk
      then some e else none

def publishes (e : Entry) (rev : Nat) : Bool :=
  e.decision.outcome == .accepted && rev ≤ maxSafe &&
    e.decision.snapshot.map (·.revision) == some rev &&
    e.decision.projection.map (·.revision) == some rev

/-- After a successful absence check and a trusted, validated create. -/
def install (c : Command) (d : Definition) (machine input : Json) (writer : String) : Option DB := do
  guard c.expected.isNone
  let j : Runtime.Journal := ⟨machine, d, #[⟨writer, -1⟩], #[], #[]⟩
  let e ← candidate d none writer 0 (Json.mkObj [("kind", "initialize"), ("input", input)])
  guard (publishes e 0)
  let s : DB := { scope := c.key.scope, head := {}, journal := j.push e, last := e.decision }
  return s.memo c (.committed s.head)

def prepare (s : DB) (cause : Json) : Option Entry := do
  let e ← candidate s.journal.definition (some s.last) s.journal.writer s.journal.entries.size cause
  if e.decision.outcome == .accepted then guard (publishes e (s.head.revision + 1))
  return e

def record (s : DB) (e : Entry) : DB :=
  if e.decision.outcome == .accepted then
    { s with journal := s.journal.push e, last := e.decision,
             head := { s.head with revision := s.head.revision + 1 } }
  else { s with journal := s.journal.push e }

/-- A single serialized public transaction on a present root. The event is
    extracted by the trusted decoder from c.canonical, never supplied separately
    by a client. On a lost condition reload and repeat, not a new refusal. -/
def submit (s : DB) (authorized : Bool) (c : Command) (event : Json) : DB × Reply :=
  if c.key.scope ≠ s.scope then (s, .notFound) else
  match route authorized c (s.saved c.key) (some s.head) with
  | .respond r => (s, r)
  | .reserve r => (s.memo c r, r)
  | .create => (s, .unavailable)
  | .send =>
    match s.prepare (eventCause s.journal.writer event) with
    | none => (s, .unavailable)
    | some e =>
      let t := s.record e
      let finish := fun r => (t.memo c r, r)
      match e.decision.outcome with
      | .accepted => finish (.committed t.head)
      | .denied | .unhandled | .failed _ => finish (.rejected t.head e.decision.outcome.name)
      | _ => (s, .invalid)

def receive (s : DB) (f : Fact) : DB :=
  if s.inbox.any (fun g => decide (g.id = f.id)) then s else { s with inbox := f :: s.inbox }

def mark (s : DB) (f : Fact) : DB := { s with consumed := f.id :: s.consumed }

/-- Take an unconsumed durable input by index. A stale local decision can
    still be journaled. Never apply a would-be acceptance outside the fence.
    An event from another scope/epoch stays evidence only. -/
def applyFact (s : DB) (f : Fact) : DB :=
  if f.id.effect.scope ≠ s.scope ∨ f.id.effect.epoch ≠ s.head.epoch then s.mark f else
  match workerCause (toJson f.capture) f.outcome with
  | .error _ => s
  | .ok cause => match s.prepare cause with
    | none => s
    | some e =>
      if correlated s.scope s.head.epoch s.work f || e.decision.outcome == .stale
      then (s.record e).mark f else s.mark f

def drain (s : DB) (i : Nat) : DB :=
  match s.inbox[i]? with
  | none => s
  | some f => if f.id ∈ s.consumed then s else s.applyFact f

def tick (s : DB) (to : Nat) : DB :=
  match s.prepare (advanceCause s.journal.writer (toJson to)) with
  | none => s
  | some e => s.record e

end DB

/-- The environment chooses order and duplicates. A pre-commit crash, failed
    CAS or dropped request stutters. A post-commit crash or lost reply takes
    the actual transaction step; the reply is not an input to future steps. -/
inductive Step : DB → DB → Prop where
  | crash (s) : Step s s
  | client (s : DB) (authorized c event) : Step s (s.submit authorized c event).1
  | provider (s : DB) (f) : Step s (s.receive f)
  | restartInput (s : DB) (i) : Step s (s.drain i)
  | clock (s : DB) (to) : Step s (s.tick to)

inductive History (s : DB) : DB → Prop where
  | start : History s s
  | next {t u} : History s t → Step t u → History s u

end Reprise.Proofs.Host
