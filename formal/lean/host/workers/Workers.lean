/- Only unfenced forward work participates in ordinary dispatch and delivery. -/
import Remedies

open Lean Reprise.Sqlite
namespace Reprise.Host.Workers
open Store (Root invalid num nat)

/-- A private cursor only affects fairness, never eligibility. Each lap fixes
    its upper bound so continuous inserts cannot starve older blocked rows. -/
private structure Cursor where
  last : Nat := 0
  stop : Nat := 0

private abbrev Scan := IO.Ref Cursor

private def next? (e : Engine) (scan : Scan) (high query : String) : IO (Option (Root × Store.Params)) := do
  let old ← scan.get
  let (cut,rows) ← e.host.db.read fun db => do
    if old.last < old.stop then
      let rows ← db.query query #[← num old.last,← num old.stop]
      if !rows.isEmpty then return (old.stop,rows)
    let #[#[last]] ← db.query high | invalid
    return (← nat last,← db.query query #[.integer 0,last])
  if rows.isEmpty then
    scan.set {}
    return none
  let #[row] := rows | invalid
  let some n := row[0]? | invalid
  scan.set ⟨← nat n,cut⟩
  let #[_,.text t,.text env,.text ref] := row.extract 0 4 | invalid
  return some (⟨⟨t,env⟩,ref⟩,row.extract 4 row.size)

private def blocked (db : Connection) (r : Root) : IO Bool := do
  if ← Store.fenced db r then return true
  let some s ← Store.stamp? db r | invalid
  Commit.failedAdvance db r s

private def submit (e : Engine) (r : Root) (op : Commit.Trusted) : IO Bool := do
  let some task ← e.host.trusted r op | return false
  match ← IO.wait task with
  | .ok (.recorded ..) => return true
  | .ok .idle | .ok .unavailable => return false
  | _ => throw (IO.userError "Recheck durable trusted input")

private def wake (e : Engine) (scan : Scan) : IO Unit := do
  let some (r,#[origin,tick,deadline]) ← next? e scan
    "SELECT coalesce(max(rowid),0) FROM heads"
    "SELECT h.rowid,h.tenant,h.environment,h.ref,h.origin_ms,h.tick_ms,t.deadline
      FROM heads h JOIN timers t USING(tenant,environment,ref)
      WHERE h.rowid>? AND h.rowid<=? ORDER BY h.rowid,t.deadline,t.occurrence LIMIT 1" | return
  let now ← e.settings.nowMs
  if now > maxSafe then invalid
  if (now - (← nat origin)) / (← nat tick) < (← nat deadline) then return
  if ← e.host.db.read (blocked · r) then return
  e.settings.hook "beforeWake" r ""
  if ← submit e r .wake then e.settings.hook "afterWake" r ""

private def dispatch (e : Engine) (scan : Scan) : IO Unit := do
  e.recover
  let some (r,#[.text key]) ← next? e scan
    "SELECT coalesce(max(rowid),0) FROM work"
    "SELECT w.rowid,o.tenant,o.environment,o.ref,w.effect FROM work w JOIN unfenced_outbox o USING(effect)
      WHERE w.rowid>? AND w.rowid<=? AND w.status IN ('pending','lookup') ORDER BY w.rowid LIMIT 1"
    | return
  e.dispatch r key

private def recovery (e : Engine) (scan : Scan) : IO Unit := do
  let some (r,_) ← next? e scan
    "SELECT coalesce(max(rowid),0) FROM recovery"
    "SELECT rowid,tenant,environment,ref FROM recovery
      WHERE rowid>? AND rowid<=? AND phase IN ('fenced','released','corrected')
      ORDER BY rowid LIMIT 1" | return
  e.advanceRecovery r

private def deliver (e : Engine) (scan : Scan) : IO Unit := do
  let some (r,#[n,.text key,.text src,epoch,timeline]) ← next? e scan
    "SELECT coalesce(max(seq),0) FROM inbox"
    "SELECT i.seq,o.tenant,o.environment,o.ref,i.seq,i.effect,o.src,o.epoch,o.timeline
      FROM inbox i JOIN unfenced_outbox o USING(effect)
      WHERE i.seq>? AND i.seq<=? AND i.consumed_position IS NULL AND i.reconciliation='pending'
      ORDER BY i.seq LIMIT 1" | return
  let eligible ← e.host.db.read fun db => do
    if ← Store.fenced db r then return some false
    let #[#[currentEpoch,currentTimeline]] ← db.query
      "SELECT epoch,timeline FROM heads WHERE tenant=? AND environment=? AND ref=?" r.params | invalid
    if currentEpoch != epoch || currentTimeline != timeline then return none
    -- Keep FIFO per root even on wrap, blocked admission, restart and pauses.
    let first ← db.query "SELECT seq FROM inbox JOIN outbox USING(effect) WHERE tenant=?
      AND environment=? AND ref=? AND consumed_position IS NULL AND reconciliation='pending'
      ORDER BY seq LIMIT 1" r.params
    return some (first == #[#[n]] && !(← blocked db r))
  let some ready := eligible | do
    e.write fun db => do
      Store.requireOrdinary db r
      Store.conditional db "UPDATE inbox SET reconciliation='review' WHERE seq=?
        AND consumed_position IS NULL AND reconciliation='pending' AND effect IN (
          SELECT o.effect FROM outbox o JOIN heads h USING(tenant,environment,ref)
          WHERE o.effect=? AND (o.epoch!=h.epoch OR o.timeline!=h.timeline)) RETURNING 1" #[n,.text key]
      Store.audit db r "worker" "review" (toJson key) "foreign"
    return
  unless ready && (← e.settings.enabled r src) do return
  e.settings.hook "beforeDeliver" r key
  if ← submit e r (.deliver (← nat n)) then e.settings.hook "afterDeliver" r key

private structure Pump where
  engine : Engine
  timers : Scan
  work : Scan
  inputs : Scan
  runs : Scan
  closed : Std.Mutex Bool
  failures : Std.Mutex Nat

private def Pump.run (p : Pump) (jobs : List (IO Unit)) : IO Unit := do
  repeat
    for job in jobs do
      if ← p.closed.atomically get then return
      try job
      catch _ =>
        -- No speculative retry. Leave claims and inputs for the next durable scan.
        p.failures.atomically (modify (· + 1))
    IO.sleep p.engine.settings.pollMs.toUInt32

structure Service where
  private mk ::
  private pump : Pump
  private gate : Std.Mutex Unit
  private tasks : List (Task (Except IO.Error Unit))

/-- Start once after Commit.Service. Supply a separate, paired provider file. -/
def start (s : Commit.Service) (ledger : String) (settings : Settings := {}) : IO Service := do
  if settings.pollMs < 1 || settings.pollMs > 1000 || settings.leaseMs == 0 ||
     (← settings.nowMs) + settings.leaseMs > maxSafe then invalid
  let fresh ← s.db.read fun db => do
    return (← db.query "SELECT 1 FROM claims UNION ALL SELECT 1 FROM remedy_claims LIMIT 1").isEmpty
  let provider ← Simulated.start ledger fresh
  let p : Pump := ⟨⟨s,provider,settings⟩,← IO.mkRef {},← IO.mkRef {},← IO.mkRef {},
    ← IO.mkRef {},← Std.Mutex.new false,← Std.Mutex.new 0⟩
  let gate ← Std.Mutex.new ()
  if settings.manual then return ⟨p,gate,[]⟩
  let d ← IO.asTask (prio := .dedicated) (p.run [dispatch p.engine p.work,recovery p.engine p.runs])
  let t ← IO.asTask (prio := .dedicated) (p.run [wake p.engine p.timers,deliver p.engine p.inputs])
  return ⟨p,gate,[d,t]⟩

private def Service.use (w : Service) (f : Pump → IO α) : IO α := w.gate.atomically do
  if ← w.pump.closed.atomically get then throw (IO.userError "Workers closed")
  f w.pump

/-- Manual mode only. At most one timer root, one forward effect, one input and one recovery action. -/
def Service.step (w : Service) : IO Unit := w.use fun p => do
  unless p.engine.settings.manual do invalid
  wake p.engine p.timers
  dispatch p.engine p.work
  deliver p.engine p.inputs
  recovery p.engine p.runs

def Service.callback (w : Service) (r : Root) (key event : String) (outcome : Json) : IO Bool :=
  w.use fun p => p.engine.callback r key event outcome

def Service.requestLookup (w : Service) (r : Root) (key : String) : IO Unit :=
  w.use fun p => p.engine.requestLookup r key

def Service.errors (w : Service) : BaseIO Nat := w.pump.failures.atomically get

def Service.close (w : Service) : BaseIO Unit := w.pump.closed.atomically (set true)

/-- Join outstanding calls before closing the provider. Keep Commit alive. -/
def Service.stop (w : Service) : IO Unit := do
  w.close
  for task in w.tasks do MonadExcept.ofExcept (← IO.wait task)
  w.gate.atomically w.pump.engine.provider.stop

end Reprise.Host.Workers
