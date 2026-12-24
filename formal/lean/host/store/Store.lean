/- Conditional host writes. Recovery has its own boundary, never a kernel turn. -/
import StoreRecovery

open Lean Reprise.Sqlite
namespace Reprise.Host.Store

/-- A private, already decided candidate. Only initialization supplies genesis. -/
structure Genesis where
  artifact : Artifact
  clock : Clock

structure Bundle where
  root : Root
  expected : Option Stamp
  entry : Runtime.Entry
  genesis : Option Genesis := none
  inbox : Option Nat := none
  adapterFor : String → String := id
  /-- Optional resident predecessor. The writer compares its entire canonical
      row instead of parsing it again. This never replaces the stamp CAS. -/
  prior : Option Head := none

structure Written where
  stamp : Stamp
  change : Option Nat

private def insertRecord (db : Connection) (root : Root) (stamp : Stamp) (kind outcome : String)
    (evidence : Json) : IO Unit := do
  exec db "INSERT INTO journal VALUES(?,?,?,?,?,?,?,?)" (root.params ++
    #[← num stamp.position,← num stamp.revision,.text kind,.text outcome,← encode evidence])

private def installHead (db : Connection) (root : Root) (old : Option Stamp) (h : Head) : IO Unit := do
  let stamp ← h.stamp.params
  let data := #[Value.text h.timeline,← encode h.snapshot,← encode h.projection]
  match old with
  | none =>
    conditional db "INSERT INTO heads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant,environment,ref) DO NOTHING RETURNING 1"
      (root.params ++ stamp ++ data ++ #[← num h.clock.originMs,← num h.clock.tickMs])
  | some expected =>
    conditional db "UPDATE heads SET epoch=?,revision=?,position=?,profile=?,fingerprint=?,
      timeline=?,snapshot=?,projection=? WHERE tenant=? AND environment=? AND ref=?
      AND epoch=? AND revision=? AND position=? AND profile=? AND fingerprint=? RETURNING 1"
      (stamp ++ data ++ root.params ++ (← expected.params))

private def validate (db : Connection) (root : Root) (b : Bundle) (prior : Option Head) : IO Head := do
  let e := b.entry
  let some s := e.decision.snapshot | invalid
  let some p := e.decision.projection | invalid
  unless Runtime.settled e.decision && !e.timeline.isEmpty && e.revision == some s.revision &&
      p.revision == s.revision && s.profile == Reprise.profile do invalid
  let accepted := e.decision.outcome == .accepted
  match prior, b.genesis with
  | none, some g =>
    let d := g.artifact.definition
    unless accepted && e.position == 0 && s.revision == 0 && s.time == 0 && b.inbox.isNone &&
        Runtime.field e.cause "kind" == .str "initialize" && s.fingerprint == d.fingerprint &&
        p.machine == d.id && p.version == d.version do invalid
    register db root.toScope g.artifact
    return ⟨⟨1,0,0,d.profile,d.fingerprint⟩,e.timeline,s,p,g.clock⟩
  | some h, none =>
    let stamp := h.stamp
    unless stamp.position + 1 == e.position && e.timeline == h.timeline &&
        s.revision == stamp.revision + (if accepted then 1 else 0) &&
        s.profile == stamp.profile && s.fingerprint == stamp.fingerprint &&
        p.machine == h.projection.machine && p.version == h.projection.version &&
        (Runtime.checkIngress e.cause).isOk do invalid
    unless accepted || (e.decision.intents.isEmpty && s == h.snapshot && p == h.projection) do invalid
    return ⟨{stamp with position := e.position, revision := s.revision},e.timeline,s,p,h.clock⟩
  | _, _ => invalid

/-- Trusted turns, including advances and inbox deliveries. Public commands must
    use `applyCommand` so the receipt is checked first and saved in this transaction. -/
def commit (db : Connection) (root : Root) (principal action : String) (b : Bundle) : IO Written := do
  unless b.root == root do invalid
  requireOrdinary db root
  let prior ← match b.prior with
    | none => head? db root
    | some h => do
      conditional db "SELECT 1 FROM heads WHERE tenant=? AND environment=? AND ref=?
        AND epoch=? AND revision=? AND position=? AND profile=? AND fingerprint=?
        AND timeline=? AND snapshot=? AND projection=? AND origin_ms=? AND tick_ms=?"
        (root.params ++ (← h.stamp.params) ++ #[.text h.timeline,← encode h.snapshot,
          ← encode h.projection,← num h.clock.originMs,← num h.clock.tickMs])
      pure (some h)
  unless prior.map (·.stamp) == b.expected do lost
  let h ← validate db root b prior
  let e := b.entry
  let accepted := e.decision.outcome == .accepted
  if accepted then installHead db root b.expected h
  else
    let some expected := b.expected | invalid
    conditional db "UPDATE heads SET position=? WHERE tenant=? AND environment=? AND ref=?
      AND epoch=? AND revision=? AND position=? AND profile=? AND fingerprint=? RETURNING 1"
      (#[← num e.position] ++ root.params ++ (← expected.params))
  insertRecord db root h.stamp "entry" e.decision.outcome.name (toJson e)
  audit db root principal action e.cause e.decision.outcome.name
  if let some seq := b.inbox then consume db root h.stamp.epoch seq e
  if !accepted then return ⟨h.stamp,none⟩
  replaceWork db root prior h e.decision.intents b.adapterFor
  let seq ← indexChange db root h.stamp.epoch (prior.map (·.projection)) h.projection
  return ⟨h.stamp,some seq⟩

/-- The request is the *whole*, strictly validated wire object. Do not pass a
    reconstructed event or derive the principal from the request. -/
structure Command where
  principal : String
  request : Json

structure Reply where
  status : Nat
  response : Json
  deriving BEq

structure Result where
  reply : Reply
  written : Option Written := none

private def Command.key (c : Command) (root : Root) : IO Params := do
  let .str id := Runtime.field c.request "commandId" | invalid
  unless Runtime.field c.request "ref" == .str root.ref do invalid
  return root.params ++ #[.text c.principal,.text id]

/-- Authorize before even reading this private result. No existence/head check. -/
def receipt? (db : Connection) (root : Root) (c : Command) : IO (Option Reply) := do
  match ← db.query "SELECT request,status,response FROM receipts WHERE tenant=? AND environment=?
    AND ref=? AND principal=? AND command_id=?" (← c.key root) with
  | #[] => return none
  | #[#[request,status,response]] =>
    if request != (← encode c.request) then
      return some ⟨409,json% {"v":1,"op":"error","code":"idReused"}⟩
    return some ⟨← nat status,← decode response⟩
  | _ => invalid

private def save (db : Connection) (root : Root) (c : Command) (r : Reply) : IO Unit := do
  conditional db "INSERT INTO receipts VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(tenant,environment,ref,principal,command_id) DO NOTHING RETURNING 1"
    ((← c.key root) ++ #[← encode c.request,← num r.status,← encode r.response])

private def commandReply (c : Command) (s : Stamp) (outcome : Outcome) : IO Reply := do
  let accepted := outcome == .accepted
  unless accepted || ["denied","failed","unhandled"].contains outcome.name do invalid
  let response := json% {"v":1,"op":"receipt","commandId":$(Runtime.field c.request "commandId"),
    "epoch":$(toString s.epoch),"revision":$(toString s.revision),
    "outcome":$(if accepted then "committed" else "rejected")}
  return ⟨200,if accepted then response else response.mergeObj (json% {"reason":$(outcome.name)})⟩

/-- Call only for an authorized request, after any separate due advance. `build`
    runs only on a fresh key and matching public head. It may supply a previously
    computed bundle; its full expected stamp is independently checked by commit. -/
def applyCommand (db : Connection) (root : Root) (c : Command)
    (build : Option Stamp → IO Bundle) : IO Result := do
  if let some r ← receipt? db root c then return {reply := r}
  requireOrdinary db root
  let .str op := Runtime.field c.request "op" | invalid
  let expected ← stamp? db root
  let conflict := fun code response => do
    let r : Reply := ⟨409,response⟩
    save db root c r
    audit db root c.principal op c.request code
    return Result.mk r none
  match op, expected with
  | "create", some _ => return ← conflict "exists" (json% {"v":1,"op":"error","code":"exists"})
  | "send", none => return {reply := ⟨404,json% {"v":1,"op":"error","code":"notFound"}⟩}
  | "send", some s =>
    if Runtime.field c.request "epoch" != .str (toString s.epoch) ||
        Runtime.field c.request "expectedRevision" != .str (toString s.revision) then
      return ← conflict "conflict" (json% {"v":1,"op":"error","code":"conflict",
        "epoch":$(toString s.epoch),"revision":$(toString s.revision)})
  | "create", none => pure ()
  | _,_ => invalid
  let b ← build expected
  unless b.expected == expected do lost
  if b.inbox.isSome then invalid
  if op == "send" then
    unless b.entry.cause == Runtime.eventCause b.entry.timeline (Runtime.field c.request "event") do invalid
  else
    let some g := b.genesis | invalid
    unless Runtime.field c.request "version" == .str g.artifact.definition.version &&
        Runtime.field b.entry.cause "input" == Runtime.field c.request "input" do invalid
  let w ← commit db root c.principal op b
  let reply ← commandReply c w.stamp b.entry.decision.outcome
  save db root c reply
  return ⟨reply,some w⟩

private def idleOrder (s : Snapshot) (p : Projection) (version leaf : String) : Bool :=
  s.time == 0 && s.timers.isEmpty && s.mail.isEmpty && s.actors.size == 1 &&
  (s.actor? 0).any (fun a => a.pending.isEmpty && a.queue.isEmpty && a.value == #[leaf]) &&
  p.machine == "Order" && p.version == version && p.value == #[leaf]

/-- The caller supplies the server-pinned v1 stamp and trusted v2 initialization
    rebased to revision 1. This record is deliberately not a Runtime.Entry. -/
def migrateOrder (db : Connection) (root : Root) (principal : String) (expected : Stamp)
    (target : Artifact) (mapped : Decision) : IO Written := do
  requireOrdinary db root
  let some old ← head? db root | lost
  unless old.stamp == expected do lost
  let some s := mapped.snapshot | invalid
  let some p := mapped.projection | invalid
  let some source := old.snapshot.actor? 0 | invalid
  let some dest := s.actor? 0 | invalid
  let d := target.definition
  unless expected.epoch == 1 && expected.revision == 0 && expected.profile == Reprise.profile &&
      idleOrder old.snapshot old.projection "1" "pending" && idleOrder s p "2" "open.awaitingPayment" &&
      mapped.outcome == .accepted && mapped.intents.isEmpty && s.profile == d.profile &&
      d.id == "Order" && d.version == "2" && s.fingerprint == d.fingerprint &&
      s.revision == 1 && p.revision == 1 && source.input == dest.input &&
      old.projection.view == p.view do invalid
  register db root.toScope target
  let stamp := {expected with revision := 1, position := expected.position+1, fingerprint := d.fingerprint}
  let h := {old with stamp, snapshot := s, projection := p}
  let evidence := json% {"kind":"order-1-to-2","input":$(toJson source.input),
    "before":$(toJson old),"after":$(toJson h)}
  installHead db root (some expected) h
  insertRecord db root stamp "order-1-to-2" "accepted" evidence
  audit db root principal "order-1-to-2" (toJson source.input) "accepted"
  let seq ← indexChange db root stamp.epoch (some old.projection) p
  return ⟨stamp,some seq⟩

/-- First recovery boundary only. The caller authorizes, supplies the hash of
the sealed offer and samples the live clock again before returning to COMMIT.
The plan itself always comes from the writer cut, never the caller. -/
def appendBoundary (db : Connection) (reg : Resident.Registry) (r : Root) (a : Approval)
    (id identity digest : String) (now : Nat) : IO Result := do
  let c : Command := ⟨a.principal,a.request id⟩
  if let some reply ← receipt? db r c then return {reply}
  let some h ← head? db r | invalid
  unless a.matches r h do invalid
  checkSource db r h
  let .ok plan := Recovery.planRewind reg (← readEvidence db reg r) | invalid
  unless Recovery.accepts identity a.fingerprint digest now a.expiresMs plan do invalid
  let b ← fenceBoundary reg h
  let s := b.after.stamp
  let reply : Reply := ⟨200,a.response id⟩
  save db r c reply
  installHead db r (some a.source) b.after
  insertRecord db r s "booking-recovery" "accepted" (b.evidence a id now)
  conditional db "INSERT INTO recovery VALUES(?,?,?,?,?,?,?,?,'fenced',?,?,?,NULL)
    ON CONFLICT(tenant,environment,ref) DO NOTHING RETURNING 1"
    (r.params ++ #[.text a.principal,.text id,← encode a,.text plan.identity,← num now,
      ← num s.epoch,← num s.revision,← num s.position])
  audit db r a.principal "approveRewind" c.request b.phase
  let seq ← indexChange db r s.epoch (some b.prior) b.visible
  return ⟨reply,some ⟨s,some seq⟩⟩

/-- Recovery steps publish under the same CAS as acceptance. Check the
staged ledger and boundary again before allowing any part to commit. -/
private def publishRecovery (db : Connection) (reg : Resident.Registry) (r : Root)
    (run : Run) (b : Boundary) (reason : Option String := none) : IO Written := do
  let prior := run.boundary
  let old := prior.after.stamp
  let s := b.after.stamp
  unless b.before == prior.after && b.prior == prior.visible do invalid
  installHead db r (some old) b.after
  insertRecord db r s "booking-recovery" "accepted" (b.evidence run.approval run.commandId run.acceptedMs)
  conditional db "UPDATE recovery SET phase=?,epoch=?,revision=?,position=?,reason=?
    WHERE tenant=? AND environment=? AND ref=? AND phase=? AND epoch=? AND revision=? AND position=?
    AND identity=? RETURNING 1" (#[.text b.phase,← num s.epoch,← num s.revision,← num s.position,
      (reason.map Value.text).getD .null] ++ r.params ++ #[.text prior.phase,← num old.epoch,
      ← num old.revision,← num old.position,.text run.identity])
  audit db r "worker" "booking-recovery" b.facts b.phase
  let seq ← indexChange db r s.epoch (some b.prior) b.visible
  discard (loadRecovery db reg r)
  return ⟨s,some seq⟩

private def recordObservation (db : Connection) (m : Remedy) : IO Unit := do
  let result ← if m.status == "complete" || m.status == "review" then encode m.answer else pure Value.null
  conditional db "UPDATE remedies SET status=?,claim=NULL,expires_ms=NULL,outcome=?
    WHERE effect=? AND status='claimed' AND claim=? AND expires_ms=? AND attempts=? RETURNING 1"
    #[.text m.status,result,.text m.effect,.text m.token,← num m.expires,← num m.attempts]
  exec db "INSERT INTO remedy_facts(effect,attempt,provider_event,evidence) VALUES(?,?,?,?)"
    #[.text m.effect,← num m.attempts,.text m.token,← encode m.observation]

/-- Only the single local recovery scanner can hold this lease. Expiry
changes settlement to lookup even when the provider returned a receipt. -/
def ownsRemedy (run : Run) (lease : Remedy) : Bool :=
  run.active.any fun m => m.status == "claimed" && m.effect == lease.effect &&
    m.token == lease.token && m.expires == lease.expires && m.mode == lease.mode &&
    toJson m.step == toJson lease.step

def finishRemedy (db : Connection) (reg : Resident.Registry) (r : Root) (lease : Remedy)
    (answer : Json) (now : Nat) : IO (Option Written) := do
  let run ← loadRecovery db reg r
  let some current := run.active | lost
  unless ownsRemedy run lease && run.action != .idle do lost
  let m := current.observe (current.expires <= now) run.fresh answer
  recordObservation db m
  if let some reason := m.reason then
    let b ← reviewBoundary reg run.boundary reason (some m)
    return some (← publishRecovery db reg r run b (some reason))
  if m.status == "complete" then
    let b ← confirmedBoundary reg run.boundary m
    return some (← publishRecovery db reg r run b)
  return none

/-- One scanner turn: review, resume, or durably claim the next step. Never
call the provider here. An abandoned claim must go through lookup. -/
def prepareRemedy (db : Connection) (reg : Resident.Registry) (r : Root) (now leaseMs : Nat) :
    IO (Option Remedy × Option Written) := do
  let run ← loadRecovery db reg r
  match run.action with
  | .idle => return (none,none)
  | .review =>
    if run.fresh then invalid
    let why := "forwardChanged"
    -- A restart can find both an abandoned call and changed forward
    -- evidence. Close the lease without claiming absence or replaying it.
    let mut active := run.active
    if let some m := active then
      if m.status == "claimed" then
        if m.expires > now then return (none,none)
        let closed := m.observe true false (json% {kind:"unknown"})
        recordObservation db closed
        active := some closed
    let b ← reviewBoundary reg run.boundary why active
    return (none,some (← publishRecovery db reg r run b (some why)))
  | .resume =>
    let b ← resumeBoundary reg run.boundary run.original run.steps
    return (none,some (← publishRecovery db reg r run b))
  | .release | .correct => pure ()
  let mut m ← match run.active with
    | some current => pure current
    | none => do
      let n := run.confirmed.size
      let some step := run.steps[n]? | invalid
      let m ← Remedy.new r run.boundary.after.stamp.revision n step
      exec db "INSERT INTO remedies(tenant,environment,ref,ordinal,effect,forward_effect,adapter,request,status)
        VALUES(?,?,?,?,?,?,?,?,'pending')" (r.params ++ #[← num n,.text m.effect,.text step.effect,
          .text step.src,← encode step.request])
      pure m
  if m.status == "claimed" then
    if m.expires > now then return (none,none)
    m := m.observe true true (json% {kind:"unknown"})
    recordObservation db m
  unless m.status == "pending" || m.status == "lookup" do invalid
  let lease := m.lease (now + leaseMs)
  let expiry ← num lease.expires
  conditional db "UPDATE remedies SET status='claimed',attempts=attempts+1,claim=?,expires_ms=?
    WHERE effect=? AND status=? AND attempts=? RETURNING 1"
    #[.text lease.token,expiry,.text m.effect,.text m.status,← num m.attempts]
  exec db "INSERT INTO remedy_claims VALUES(?,?,?,?,?)"
    #[.text m.effect,← num lease.attempts,.text lease.token,expiry,.text lease.mode]
  return (some lease,none)

end Reprise.Host.Store
