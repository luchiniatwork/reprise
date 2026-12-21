import Reprise.Runtime.Archive
import Reprise.Runtime.Explore

open Lean
namespace Reprise.Runtime

/-- Reuse one handle to subscribe the same callback more than once (Set semantics). -/
structure Listener where
  private mk ::
  private handle : IO.Ref (Projection → IO Unit)

def newListener (callback : Projection → IO Unit) : IO Listener := do
  return ⟨← IO.mkRef callback⟩

/-- A synchronous local writer. Use one thread for a connected family, as for
    the TypeScript event loop. No adapters, dispatch, clocks or background work. -/
structure LocalActor where
  private mk ::
  timeline : String
  sandbox : Bool
  private journal : IO.Ref Journal
  private family : IO.Ref (Dict Unit)
  private listeners : IO.Ref (Array Listener)
  private writing : IO.Ref Bool

private def openWriter (j : Journal) (family : IO.Ref (Dict Unit)) : IO LocalActor := do
  return ⟨j.writer, j.lineage.size > 1, ← IO.mkRef j, family, ← IO.mkRef #[], ← IO.mkRef false⟩

private def openFamily (j : Journal) : IO LocalActor := do
  let names := j.lineage.foldl (fun acc part => acc.insert part.timeline ()) ({} : Dict Unit)
  openWriter j (← IO.mkRef names)

def createActor (options : Json) : Action LocalActor := do
  openFamily (← createJournal options)

def importJournal (value : Json) : Action LocalActor := do
  openFamily (← restore value)

namespace LocalActor

def inspect (a : LocalActor) : IO Journal := a.journal.get

def getSnapshot (a : LocalActor) : IO (Option Projection) := do
  return (← a.inspect).head?.bind (·.projection)

def «at» (a : LocalActor) (revision : Json) : Action Checkpoint := do
  checked ((← a.inspect).at revision)

def replay (a : LocalActor) (interval : Json := Json.mkObj []) : Action Replay := do
  checked ((← a.inspect).replay interval)

def «export» (a : LocalActor) : Action Json := do
  (← a.inspect).archive

def fork (a : LocalActor) (revision fresh : Json) : Action LocalActor := do
  let branch ← checked ((← a.inspect).fork revision fresh (← a.family.get))
  a.family.modify (·.insert branch.writer ())
  openWriter branch a.family

def explore (a : LocalActor) (value : Json) : Action Exploration := do
  checked ((← a.inspect).explore value)

def subscribe (a : LocalActor) (listener : Listener) : IO (IO Unit) := do
  let current ← a.listeners.get
  unless ← current.anyM (fun other => listener.handle.ptrEq other.handle) do
    a.listeners.set (current.push listener)
  return do
    let keep ← (← a.listeners.get).filterM fun other => do
      return !(← listener.handle.ptrEq other.handle)
    a.listeners.set keep

private def notify (a : LocalActor) (projection : Projection) : IO Unit := do
  -- Read once. Subscribing or unsubscribing during delivery affects the next turn only.
  for listener in ← a.listeners.get do
    try (← listener.handle.get) projection
    catch _ => pure ()

def record (a : LocalActor) (cause : Json) : Action Entry := do
  if ← a.writing.swap true then throw (.invalid "Reentrant writes are not allowed")
  try
    let result ← a.journal.modifyGet fun j =>
      match j.append cause with
      | .error err => (Except.error err, j)
      | .ok (entry, next) => (.ok entry, next)
    let entry ← checked result
    if entry.decision.outcome == .accepted then
      if let some projection := entry.decision.projection then a.notify projection
    return entry
  finally
    a.writing.set false

/-- Only public ingress. No payload, even a valid worker reply, can select
    anything but a root event through this wrapper. -/
def send (a : LocalActor) (event : Json) : Action Entry := a.record (eventCause a.timeline event)

def advance (a : LocalActor) (tick : Json) : Action Entry := a.record (advanceCause a.timeline tick)

def resolve (a : LocalActor) (effect outcome : Json) : Action Entry := do
  a.record (← checked (workerCause effect outcome))

end LocalActor
end Reprise.Runtime
