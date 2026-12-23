/- Enqueue stays live during recovery. Mutation of ordinary work does not. -/
import StoreBase

open Lean Reprise.Sqlite
namespace Reprise.Host.Store

/-- Stable provider key. No separator conventions or process-local row IDs. -/
def effectId (root : Root) (epoch revision actor ordinal : Nat) : IO String :=
  canonical (.arr #[root.tenant,root.environment,root.ref,epoch,revision,actor,ordinal])

private def addIntent (db : Connection) (root : Root) (h : Head) (ordinal : Nat)
    (intent : Intent) (adapterFor : String → String) : IO Unit := do
  let epoch ← num h.stamp.epoch
  let (actor,id,generation,kind,src,adapter,request) ← match intent with
    | .invoke actor w => pure (actor,w.id,w.generation,"invoke",w.src,adapterFor w.src,← encode w.request)
    | .stop actor id g => do
      let #[#[.text effect,.text src,.text adapter,request]] ← db.query "SELECT effect,src,adapter,request
        FROM outbox WHERE tenant=? AND environment=? AND ref=? AND epoch=? AND actor=?
        AND invocation=? AND generation=? AND kind='invoke'"
        (root.params ++ #[epoch,← num actor,.text id,← num g]) | invalid
      exec db "UPDATE work SET status='stopped',claim=NULL,expires_ms=NULL WHERE effect=?"
        #[.text effect]
      pure (actor,id,g,"stop",src,adapter,request)
  if adapter.isEmpty then invalid
  let effect ← effectId root h.stamp.epoch h.stamp.revision actor ordinal
  exec db "INSERT INTO outbox VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    (#[.text effect] ++ root.params ++ #[epoch,← num h.stamp.revision,← num actor,← num ordinal,
      .text h.timeline,.text id,← num generation,.text kind,.text src,.text adapter,request,← encode intent])
  exec db "INSERT INTO work(effect,status) VALUES(?,'pending')" #[.text effect]

/-- Derive the durable side tables from the kernel output, never client data. -/
def replaceWork (db : Connection) (root : Root) (prior : Option Head) (h : Head)
    (intents : Array Intent) (adapterFor : String → String) : IO Unit := do
  requireOrdinary db root
  for i in [:intents.size], intent in intents do addIntent db root h i intent adapterFor
  if let some old := prior then
    for effect in Runtime.pending old.snapshot old.timeline do
      let w := effect.work
      if !((h.snapshot.actor? effect.actor).any (·.pending.contains w)) then
        -- Stops already fenced the original; a consumed outcome has no stop intent.
        exec db "UPDATE work SET status='complete',claim=NULL,expires_ms=NULL WHERE status!='stopped'
          AND effect IN (SELECT effect FROM outbox WHERE tenant=? AND environment=? AND ref=?
          AND epoch=? AND actor=? AND invocation=? AND generation=? AND kind='invoke')"
          (root.params ++ #[← num old.stamp.epoch,← num effect.actor,.text w.id,← num w.generation])
  exec db "DELETE FROM timers WHERE tenant=? AND environment=? AND ref=?" root.params
  for timer in h.snapshot.timers do
    exec db "INSERT INTO timers VALUES(?,?,?,?,?,?)"
      (root.params ++ #[← num timer.occurrence,← num timer.deadline,← encode timer])

def timers (db : Connection) (root : Root) : IO (Array Timer) := do
  let rows ← db.query "SELECT timer FROM timers WHERE tenant=? AND environment=? AND ref=?
    ORDER BY deadline,occurrence" root.params
  rows.mapM fun row => do
    let #[timer] := row | invalid
    decode timer

/-- Transition pending → dispatch claim or lookup → lookup claim. Expired claims
    must be fenced to lookup, never automatically made dispatchable again. -/
def claim (db : Connection) (root : Root) (effect token : String) (expiresMs : Nat)
    (lookup := false) : IO Nat := do
  requireOrdinary db root
  let expiry ← num expiresMs
  let #[#[n]] ← db.query "UPDATE work SET status='claimed',attempts=attempts+1,claim=?,expires_ms=?
    WHERE effect=? AND status=? AND effect IN (SELECT effect FROM outbox
    WHERE tenant=? AND environment=? AND ref=?) RETURNING attempts"
    (#[.text token,expiry,.text effect,.text (if lookup then "lookup" else "pending")] ++ root.params) | lost
  exec db "INSERT INTO claims VALUES(?,?,?,?,?)"
    #[.text effect,n,.text token,expiry,.text (if lookup then "lookup" else "dispatch")]
  nat n

def expireClaims (db : Connection) (nowMs : Nat) : IO Unit := do
  exec db "UPDATE work SET status='lookup',claim=NULL,expires_ms=NULL
    WHERE status='claimed' AND expires_ms<=? AND effect IN (SELECT effect FROM unfenced_outbox)" #[← num nowMs]

def finishClaim (db : Connection) (root : Root) (effect token status : String) : IO Unit := do
  requireOrdinary db root
  unless ["paused","lookup","complete","pending"].contains status do invalid
  conditional db "UPDATE work SET status=?,claim=NULL,expires_ms=NULL WHERE effect=?
    AND claim=? AND status='claimed' AND effect IN (SELECT effect FROM outbox
    WHERE tenant=? AND environment=? AND ref=?) RETURNING 1"
    (#[.text status,.text effect,.text token] ++ root.params)

structure Input where
  seq : Nat
  cause : Json
  effect : String
  providerEvent : String
  evidence : Json

/-- Build the correlated cause only from the durable invocation. Accept late
    facts even after stop. A byte-different duplicate is not a replacement. -/
def enqueue (db : Connection) (root : Root) (effect event : String) (outcome evidence : Json) : IO Bool := do
  let #[#[.text timeline,data]] ← db.query "SELECT timeline,intent FROM outbox WHERE tenant=?
    AND environment=? AND ref=? AND effect=? AND kind='invoke'" (root.params.push (.text effect)) | invalid
  let .invoke actor w ← (decode data : IO Intent) | invalid
  let .ok cause := Runtime.workerCause (toJson (Runtime.Effect.mk timeline actor w)) outcome | invalid
  let args := #[Value.text effect,.text event,← encode evidence,← encode cause]
  let inserted ← db.query "INSERT INTO inbox(effect,provider_event,evidence,cause,reconciliation)
    VALUES(?,?,?,?,'pending') ON CONFLICT(effect,provider_event) DO NOTHING RETURNING 1" args
  if inserted.isEmpty then
    unless (← db.query "SELECT 1 FROM inbox WHERE effect=? AND provider_event=?
      AND evidence=? AND cause=?" args) == #[#[.integer 1]] do invalid
    return false
  if ← fenced db root then return true -- evidence only, no lease mutation
  -- Fence the existing lease. Do not dispatch again while an outcome awaits settlement.
  exec db "UPDATE work SET status='paused',claim=NULL,expires_ms=NULL
    WHERE effect=? AND status NOT IN ('stopped','complete')" #[.text effect]
  return true

def inputs (db : Connection) (root : Root) (count := 100) : IO (Array Input) := do
  let rows ← db.query "SELECT seq,cause,effect,provider_event,evidence FROM inbox JOIN outbox USING(effect)
    WHERE tenant=? AND environment=? AND ref=? AND consumed_position IS NULL ORDER BY seq LIMIT ?"
    (root.params.push (← num count))
  rows.mapM fun row => do
    let #[seq,cause,.text effect,.text event,evidence] := row | invalid
    return ⟨← nat seq,← decode cause,effect,event,← decode evidence⟩

/-- Consumption belongs to the decision transaction. Stale/unknown facts remain
    available for reconciliation. They cannot complete a replacement. -/
def consume (db : Connection) (root : Root) (epoch seq : Nat) (entry : Runtime.Entry) : IO Unit := do
  requireOrdinary db root
  let applied := entry.decision.outcome == .accepted
  conditional db "UPDATE inbox SET consumed_position=?,reconciliation=? WHERE seq=? AND cause=?
    AND consumed_position IS NULL AND effect IN (SELECT effect FROM outbox
    WHERE tenant=? AND environment=? AND ref=? AND epoch=? AND timeline=?) RETURNING 1"
    (#[← num entry.position,.text (if applied then "applied" else "review"),← num seq,
      ← encode entry.cause] ++ root.params ++ #[← num epoch,.text entry.timeline])

end Reprise.Host.Store
