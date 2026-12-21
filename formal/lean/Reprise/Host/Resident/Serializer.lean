import Reprise.Host.Resident.Registry
import Std.Sync.Channel

namespace Reprise.Host.Resident

private abbrev Job := BaseIO Unit

private structure Stripe where
  queue : Std.CloseableChannel Job
  worker : Task Unit

/-- One process-wide serializer for commands, timers, worker inputs and
migrations. Hash collisions only serialize additional roots. -/
structure Serializer where
  private mk ::
  private stripes : Array Stripe

private def serve (queue : Std.CloseableChannel Job) : BaseIO Unit := do
  while let some job ← queue.sync.recv do job

/-- Fixed worker count; at most `capacity` waiting and one running per stripe. -/
def Serializer.start (stripes := 4) (capacity := 64) : IO Serializer := do
  if stripes == 0 || capacity == 0 then throw <| IO.userError "Invalid serializer limits"
  let mut workers := #[]
  for _ in [:stripes] do
    let queue ← Std.CloseableChannel.new (some capacity)
    let worker ← BaseIO.asTask (prio := .dedicated) (serve queue)
    workers := workers.push ⟨queue, worker⟩
  return ⟨workers⟩

/-- Nonblocking admission. `none` means full/closed, no work started. An
admitted job must finish load, decision, conditional commit and publication
(or invalidation) **before** returning. Do not wait on another root job.
Dropping the reply does not cancel the job. -/
def Serializer.submit (s : Serializer) (root : Root) (body : Root → IO α) :
    BaseIO (Option (Task (Except IO.Error α))) := do
  let some stripe := s.stripes[(hash root).toNat % s.stripes.size]? | return none
  let reply ← IO.Promise.new
  let accepted ← stripe.queue.trySend do
    reply.resolve (← (body root).toBaseIO)
  unless accepted do return none
  return some (reply.resultD (.error (IO.userError "Root worker stopped")))

/-- Stop admission without waiting on a running transaction. -/
def Serializer.close (s : Serializer) : BaseIO Unit := do
  for stripe in s.stripes do discard <| stripe.queue.close.toBaseIO

/-- Close, drain every admitted job and join workers before closing storage. -/
def Serializer.stop (s : Serializer) : BaseIO Unit := do
  s.close
  for stripe in s.stripes do IO.wait stripe.worker

end Reprise.Host.Resident
