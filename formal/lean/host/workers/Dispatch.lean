/- Ordinary dispatch only. Recovery leases never live in the forward work table. -/
import Simulated

open Lean Reprise.Sqlite
namespace Reprise.Host.Workers
open Store (Root invalid num nat encode decode exec audit conditional)

structure Engine where
  host : Commit.Service
  provider : Worker
  settings : Settings

def Engine.write (e : Engine) (f : Connection → IO α) : IO α := do
  match ← e.host.db.write f with
  | .ok x => return x
  | .error .retry => Store.lost
  | .error (.unavailable err) => throw err
  | .error (.unknownCommit _) => throw (IO.userError "Recheck durable worker state")

/-- Find the original invocation even for a stop. No routing by slot or name. -/
private def loadJob (db : Connection) (r : Root) (key : String) : IO Job := do
  let #[#[.text original,.text src,.text adapter,request,.text kind,epoch,rev,a,i]] ← db.query
    "SELECT v.effect,o.src,o.adapter,o.request,o.kind,o.epoch,o.revision,o.actor,o.ordinal
     FROM outbox o JOIN outbox v USING(tenant,environment,ref,epoch,actor,invocation,generation)
     WHERE o.tenant=? AND o.environment=? AND o.ref=? AND o.effect=? AND v.kind='invoke'
       AND v.src=o.src AND v.adapter=o.adapter AND v.request=o.request AND v.timeline=o.timeline"
    (r.params.push (.text key)) | invalid
  unless key == (← Store.effectId r (← nat epoch) (← nat rev) (← nat a) (← nat i)) do invalid
  return ⟨r,key,original,src,adapter,← decode request,kind == "stop"⟩

private def current (db : Connection) (j : Job) (head : Store.Head) : IO Bool := do
  let #[#[.text timeline,epoch,data]] ← db.query "SELECT timeline,epoch,intent FROM outbox
    WHERE effect=?" #[.text j.original] | invalid
  let .invoke actor w ← (decode data : IO Intent) | invalid
  unless head.stamp.epoch == (← nat epoch) && head.timeline == timeline &&
    w.src == j.src && toJson w.request == j.request do return false
  let pending := (head.snapshot.actor? actor).any (·.pending.contains w)
  return pending != j.stop

private structure Lease where
  job : Job
  token : String
  lookup : Bool
  attempt : Nat

private def acquire (e : Engine) (r : Root) (key : String) : IO (Option Lease) := do
  let j ← e.host.db.read fun db => loadJob db r key
  unless ← e.settings.enabled r j.src do return none
  e.settings.hook "beforeClaim" r key
  let result ← e.write fun db => do
    if ← Store.fenced db r then return none
    let #[#[.text status,n]] ← db.query "SELECT status,attempts FROM work WHERE effect=?" #[.text key]
      | invalid
    unless status == "pending" || status == "lookup" do return none
    let some head ← Store.head? db j.root | invalid
    if !j.supported || !(← current db j head) then
      exec db "UPDATE work SET status='paused' WHERE effect=?" #[.text key]
      audit db r "worker" "review" (toJson key) "unsupported-or-stale"
      return none
    -- Don't start new calls ahead of a due cancellation or failed wake.
    -- Reconciliation and stops are still safe while the root is blocked.
    if !j.stop && status == "pending" then
      let clock := Commit.Clock.live head.clock.tickMs e.settings.nowMs
      if (← clock.due head).isSome || (← Commit.failedAdvance db r head.stamp) then return none
    let token := s!"worker/{(← nat n)+1}"
    let lookup := status == "lookup"
    let attempt ← Store.claim db r key token ((← e.settings.nowMs) + e.settings.leaseMs) lookup
    return some (Lease.mk j token lookup attempt)
  if result.isSome then e.settings.hook "afterClaim" r key
  return result

private def owns (e : Engine) (db : Connection) (l : Lease) : IO Bool := do
  if ← Store.fenced db l.job.root then return false
  let rows ← db.query "SELECT 1 FROM work WHERE effect=? AND status='claimed' AND claim=? AND expires_ms>?"
    #[.text l.job.effect,.text l.token,← num (← e.settings.nowMs)]
  return !rows.isEmpty

def resultEvent := "result/1"

private def evidence (j : Job) (event : String) (outcome : Json) : Json :=
  json% {effect:$(j.original),adapter:$(j.adapter),request:$(j.request),event:$(event),outcome:$(outcome)}

private def review (db : Connection) (j : Job) (fact : Json) : IO Unit := do
  let rows ← db.query "SELECT 1 FROM audit WHERE tenant=? AND environment=? AND ref=?
    AND principal='worker' AND action='conflict' AND cause=? LIMIT 1"
    (j.root.params.push (← encode fact))
  if rows.isEmpty then audit db j.root "worker" "conflict" fact "review"

private def save (db : Connection) (j : Job) (event : String) (outcome : Json) : IO Bool := do
  let fact := evidence j event outcome
  let rows ← db.query "SELECT evidence FROM inbox WHERE effect=? AND provider_event=?"
    #[.text j.original,.text event]
  if !rows.isEmpty && rows != #[#[← encode fact]] then
    review db j fact
    return false
  Store.enqueue db j.root j.original event outcome fact

/-- Simulated callbacks must agree with the independent durable provider.
    Conflicts are private, durable review evidence, not additional actor input. -/
def Engine.callback (e : Engine) (r : Root) (key event : String) (outcome : Json) : IO Bool := do
  let j ← e.host.db.read fun db => loadJob db r key
  if j.stop then invalid
  let answer ← Simulated.call e.provider j true .normal
  e.write fun db => do
    if let .receipt result := answer then
      if event == resultEvent && result == outcome then return ← save db j event outcome
    review db j (evidence j event outcome)
    return false

private def settle (e : Engine) (l : Lease) (answer : Simulated.Answer) : IO Unit := do
  let j := l.job
  let hook := fun point => e.settings.hook point j.root j.effect
  hook "beforeEnqueue"
  let saved ← e.write fun db => do
    -- A lost lease cannot finish or re-arm work. Independent truth survives:
    -- the next lookup (including a stop's lookup) will retrieve it.
    unless ← owns e db l do
      if ← Store.fenced db j.root then
        if let .receipt result := answer then discard <| save db j resultEvent result
      return false
    let finish := Store.finishClaim db j.root j.effect l.token
    let log := audit db j.root "worker" "settle" (json% {effect:$(j.effect),attempt:$(l.attempt)})
    match answer with
    | .receipt result =>
      finish (if j.stop then "complete" else "paused")
      discard <| save db j resultEvent result
      log (if j.stop then "sealed-with-result" else "receipt")
    | .sealed =>
      finish (if j.stop then "complete" else "paused")
      log (if j.stop then "sealed" else "review")
    | .ambiguous =>
      if j.stop then finish (if l.lookup then "paused" else "lookup")
      else
        finish "paused"
        discard <| save db j s!"unknown/{l.attempt}" (json% {kind:"unknown"})
      log (if l.lookup then "review" else "unknown")
    | .absent =>
      -- Only the idempotent simulated ledger may assert safe same-key retry.
      unless l.lookup do invalid
      let retry := l.attempt < 4
      finish (if retry then "pending" else "paused")
      log (if retry then "safe-retry" else "review")
    hook "enqueueStaged"
    return true
  if saved then hook "afterEnqueue"

def Engine.dispatch (e : Engine) (r : Root) (key : String) : IO Unit := do
  let some l ← acquire e r key | return
  let j := l.job
  let mode ← e.settings.simulate j.src l.lookup
  e.settings.hook (if l.lookup then "beforeLookup" else "beforeDispatch") r key
  unless ← e.host.db.read (fun db => owns e db l) do return
  -- No host transaction, stripe, or transport task is held here.
  let answer ← try Simulated.call e.provider j l.lookup mode
    catch _ => pure Simulated.Answer.ambiguous
  e.settings.hook "afterProvider" r key
  settle e l answer

/-- Explicit trusted review action: never requeue directly for dispatch. -/
def Engine.requestLookup (e : Engine) (r : Root) (key : String) : IO Unit :=
  e.write fun db => do
    Store.requireOrdinary db r
    conditional db "UPDATE work SET status='lookup' WHERE effect=? AND status='paused'
      AND NOT EXISTS (SELECT 1 FROM inbox WHERE effect=work.effect AND consumed_position IS NULL)
      AND effect IN (SELECT effect FROM outbox WHERE tenant=? AND environment=? AND ref=?) RETURNING 1"
      (#[.text key] ++ r.params)
    audit db r "worker" "review" (toJson key) "lookup"

/-- One row per recovery class per sweep. Never bulk-expire or assume that
    an expired dispatch failed. Unknown after lookup requires manual review. -/
def Engine.recover (e : Engine) : IO Unit := e.write fun db => do
  exec db "UPDATE work SET status='lookup',claim=NULL,expires_ms=NULL WHERE effect=(
    SELECT effect FROM work JOIN unfenced_outbox USING(effect)
    WHERE status='claimed' AND expires_ms<=? ORDER BY expires_ms LIMIT 1)"
    #[← num (← e.settings.nowMs)]
  exec db "UPDATE work SET status='lookup' WHERE effect=(
    SELECT i.effect FROM inbox i JOIN work w USING(effect) JOIN unfenced_outbox o USING(effect)
      JOIN journal j ON j.tenant=o.tenant AND j.environment=o.environment AND j.ref=o.ref
        AND j.position=i.consumed_position
    WHERE i.reconciliation='review' AND j.outcome='unknown' AND w.status='paused'
      AND NOT EXISTS (SELECT 1 FROM inbox WHERE effect=i.effect AND seq>i.seq)
      AND NOT EXISTS (SELECT 1 FROM claims WHERE effect=i.effect AND attempt=w.attempts AND mode='lookup')
    ORDER BY i.seq LIMIT 1)"
  exec db "UPDATE inbox SET reconciliation='resolved' WHERE seq=(
    SELECT i.seq FROM inbox i JOIN unfenced_outbox o USING(effect)
      JOIN journal j ON j.tenant=o.tenant AND j.environment=o.environment AND j.ref=o.ref
        AND j.position=i.consumed_position
    WHERE i.reconciliation='review' AND j.outcome='unknown'
      AND EXISTS (SELECT 1 FROM inbox WHERE effect=i.effect AND reconciliation='applied')
    ORDER BY i.seq LIMIT 1)"

end Reprise.Host.Workers
