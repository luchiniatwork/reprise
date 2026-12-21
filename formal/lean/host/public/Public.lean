import Transport
import Feeds
import Std.Data.HashMap

open Lean Reprise.Transport
namespace Reprise.Host.Public

private abbrev Job (α : Type) := Task (Except IO.Error α)
private abbrev Pool := IO.Ref (List (Task Unit))

-- Only the socket thread admits jobs. Disconnected peers leave their jobs
-- accounted for until resolution. Never cancel a submitted command.
private def start (pool : Pool) (action : IO α) : IO (Option (Job α)) := do
  let active ← (← pool.get).filterM fun t => return !(← IO.hasFinished t)
  if active.length ≥ 16 then return none
  let job ← IO.asTask action (prio := .dedicated)
  pool.set (job.map (fun _ => ()) (sync := true) :: active)
  return some job

private structure Session where
  identity : Identity
  post : Option (Job Store.Reply) := none
  controls : List Json := []
  subs : List Subscription := []
  pending : Option (Job (Option Batch)) := none
  turn : Bool := false

private def response (r : Store.Reply) : Response := ⟨r.status.toUInt32,r.response.compress⟩
private def deferred : Response := ⟨0,""⟩

private def next (c : Context) (pool : Pool) (session : Session) :
    IO (Session × Delivery) := do
  let i := session.identity
  unless ← c.auth.live i do return (session,.close 1008)
  if let some t := session.pending then
    unless ← IO.hasFinished t do return (session,.idle)
    match t.get with
    | .error _ => return (session,.close 1013)
    | .ok none => return (session,.close 1008)
    | .ok (some batch) =>
      let updated := {session with pending := none, subs := batch.subs}
      let some data := batch.message | return (updated,.idle)
      if data.utf8ByteSize > 131072 then return (updated,.close 1013)
      return (updated,.text data)
  if session.controls.isEmpty && session.subs.isEmpty then return (session,.idle)
  let control := if session.turn && !session.subs.isEmpty then none else session.controls.head?
  let some task ← start pool (c.feed i session.subs control) | return (session,.close 1013)
  let waiting := if control.isSome then session.controls.drop 1 else session.controls
  return ({session with pending := some task, controls := waiting, turn := control.isSome},.idle)

/-- Call drain *after* Transport.serve returns and before stopping Commit.Service.
    Only the single transport thread may use the handler. -/
structure Listener where
  handler : Handler
  drain : IO Unit

def listener (s : Commit.Service) (a : Authority) (listening : UInt16 → IO Unit) : IO Listener := do
  let c : Context := ⟨s,a⟩
  let peers ← IO.mkRef (∅ : Std.HashMap Peer Session)
  let pool : Pool ← IO.mkRef []
  let lookup := fun (id : Peer) => do
    let some session := (← peers.get)[id]? | Store.invalid
    return session
  let save := fun (id : Peer) session => peers.modify (·.insert id session)
  let handler : Handler := {
    listening
    authenticate := fun id bytes => do
      let some identity ← a.authenticate bytes | return false
      save id { identity }
      return true
    post := fun id bytes => do
      let session ← lookup id
      let some task ← start pool (c.post session.identity bytes) | return response Commit.unavailable
      save id { session with post := some task }
      return deferred
    pollPost := fun id => do
      let session ← lookup id
      let some task := session.post | return response Commit.unknownCommit
      unless ← IO.hasFinished task do return deferred
      let .ok reply := task.get | return response Commit.unknownCommit
      -- Rights are immutable for this exact server-issued session. A reload,
      -- expiry or revocation invalidates even already computed results.
      unless ← a.live session.identity do return response unauthenticated
      return response reply
    opened := fun _ => pure ()
    message := fun id bytes => do
      let session ← lookup id
      unless ← a.live session.identity do return some 1008
      let some j := strict? bytes | return some 1008
      unless valid j true do return some 1008
      if session.controls.length ≥ 32 then return some 1013
      save id { session with controls := session.controls ++ [j] }
      return none
    next := fun id => do
      let (session,delivery) ← next c pool (← lookup id)
      save id session
      return delivery
    heartbeat := fun id => do a.live (← lookup id).identity
    closed := fun id => peers.modify (·.erase id)
  }
  let drain := do
    peers.set ∅
    for t in (← pool.get) do discard (IO.wait t)
    pool.set []
  return ⟨handler,drain⟩

def serve (s : Commit.Service) (a : Authority) (listening : UInt16 → IO Unit)
    (origin : String := "") (port : UInt16 := 0) : IO Unit := do
  let app ← listener s a listening
  try Transport.serve app.handler origin port
  finally app.drain

end Reprise.Host.Public
