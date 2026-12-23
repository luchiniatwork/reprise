import StoreFeed
import StoreWork
import Reprise.Recovery

open Lean Reprise.Sqlite
namespace Reprise.Host.Store
open Reprise.Runtime (field)

private def claims (db : Connection) (key : String) : IO (Array Recovery.Claim) := do
  let rows ← db.query "SELECT attempt,claim,expires_ms,mode FROM claims WHERE effect=? ORDER BY attempt"
    #[.text key]
  rows.mapM fun row => do
    let #[n,.text token,expiry,.text mode] := row | invalid
    return ⟨← nat n,token,← nat expiry,mode⟩

private def facts (db : Connection) (key : String) : IO (Array Recovery.Fact) := do
  let rows ← db.query "SELECT seq,provider_event,cause,evidence,consumed_position,reconciliation
    FROM inbox WHERE effect=? ORDER BY seq" #[.text key]
  rows.mapM fun row => do
    let #[seq,.text event,cause,evidence,pos,.text disposition] := row | invalid
    let consumed ← if pos == .null then pure none else some <$> nat pos
    return ⟨← nat seq,event,← decode cause,← decode evidence,consumed,disposition⟩

private def captures (db : Connection) (r : Root) : IO (Array Recovery.Work) := do
  -- A missing work row must not silently remove an intent from the cut.
  let rows ← db.query "SELECT effect,epoch,revision,actor,ordinal,timeline,invocation,generation,kind,
    src,adapter,request,intent,status,attempts,claim,expires_ms FROM outbox LEFT JOIN work USING(effect)
    WHERE tenant=? AND environment=? AND ref=? ORDER BY revision,actor,ordinal" r.params
  rows.mapM fun row => do
    let #[.text key,e,rev,a,i,.text timeline,.text id,g,.text "invoke",.text src,.text adapter,
      request,data,.text status,n,claim,expiry] := row | invalid
    let intent : Json ← decode data
    let .ok (.invoke actor w) := (fromJson? intent : Except String Intent) | invalid
    unless actor == (← nat a) && id == w.id && (← nat g) == w.generation && src == w.src &&
        request == (← encode w.request) && key == (← effectId r (← nat e) (← nat rev) actor (← nat i)) do
      invalid
    let token ← match claim with
      | .null => pure none
      | .text t => pure (some t)
      | _ => invalid
    let expires ← if expiry == .null then pure none else some <$> nat expiry
    return ⟨key,timeline,adapter,intent,status,← nat n,token,expires,← claims db key,← facts db key⟩

private def conflicts (db : Connection) (r : Root) : IO (Array Json) := do
  let rows ← db.query "SELECT seq,cause,outcome FROM audit WHERE tenant=? AND environment=? AND ref=?
    AND principal='worker' AND action='conflict' ORDER BY seq" r.params
  rows.mapM fun row => do
    let #[seq,cause,.text outcome] := row | invalid
    let evidence : Json ← decode cause
    return json% {seq:$(← nat seq),cause:$(evidence),outcome:$(outcome)}

private def checkArtifact (db : Connection) (reg : Resident.Registry) (r : Root) (s : Stamp) : IO Unit := do
  let some pin := reg.pin? "booking" "1" | invalid
  let a ← IO.ofExcept (reg.resolve pin)
  let d := a.definition
  unless pin.profile == s.profile && pin.fingerprint == s.fingerprint do invalid
  let rows ← db.query "SELECT machine,version,authored,bindings,artifact FROM definitions
    WHERE tenant=? AND environment=? AND profile=? AND fingerprint=?"
    (r.toScope.params ++ #[.text s.profile,.text s.fingerprint])
  unless rows == #[#[.text d.id,.text d.version,← encode a.machine,← encode d.bindings,← encode d]] do invalid

/-- One borrowed SQLite transaction. Never plan on a cache entry, a first page,
or a view excluding leased, unconsumed or conflicting work. -/
def readEvidence (db : Connection) (reg : Resident.Registry) (r : Root) : IO Recovery.Cut := do
  let some h ← head? db r | invalid
  checkArtifact db reg r h.stamp
  unless (← timers db r).isEmpty do invalid
  let records ← history db r 0 maxSafe
  unless records.size == h.stamp.position + 1 do invalid
  let mut entries := #[]
  let mut boundaries := #[]
  for i in [:records.size], recd in records do
    unless recd.position == i do invalid
    let j := recd.evidence
    if recd.kind == "entry" then
      unless field j "position" == toJson i && field j "revision" == toJson recd.revision &&
          field (field j "decision") "outcome" == .str recd.outcome do invalid
      entries := entries.push j
    else
      unless recd.kind == "booking-recovery" && recd.outcome == "accepted" &&
          field (field (field j "after") "stamp") "revision" == toJson recd.revision do invalid
      boundaries := boundaries.push j
  let prior ← db.query "SELECT 1 FROM recovery WHERE tenant=? AND environment=? AND ref=?" r.params
  unless prior.isEmpty == boundaries.isEmpty do invalid
  return ⟨r.tenant,r.environment,r.ref,0,toJson h,entries,← captures db r,← conflicts db r,boundaries⟩

/-- The acceptance record is private. The principal and policy generation are
stable across sessions. The caller controls only the command ID. -/
structure Approval where
  tenant : String
  environment : String
  ref : String
  principal : String
  generation : String
  source : Stamp
  timeline : String
  target : Nat
  targetPosition : Nat
  policy : String
  fingerprint : String
  expiresMs : Nat
  deriving BEq, ToJson, FromJson

def Approval.request (a : Approval) (id : String) : Json :=
  (toJson a).mergeObj (json% {op:"approveRewind",commandId:$(id)})

def Approval.response (a : Approval) (id : String) : Json :=
  json% {commandId:$(id),phase:"fenced",epoch:$(a.source.epoch),revision:$(a.source.revision+1)}

def Approval.matches (a : Approval) (r : Root) (h : Head) : Bool :=
  a.tenant == r.tenant && a.environment == r.environment && a.ref == r.ref &&
  !a.principal.isEmpty && !a.generation.isEmpty && a.source == h.stamp && a.source.epoch == 1 &&
  a.timeline == h.timeline && h.timeline == r.ref && a.target == 0 && a.targetPosition == 0 &&
  a.policy == "booking-rewind/1" && a.expiresMs <= maxSafe

/-- A boundary retains a genuine core checkpoint AND a separate public item. -/
structure Boundary where
  before : Head
  after : Head
  prior : Projection
  visible : Projection
  phase : String
  facts : Json
  deriving ToJson

def Boundary.evidence (b : Boundary) (a : Approval) (id : String) (accepted : Nat) : Json :=
  (toJson b).mergeObj (json% {kind:"booking-recovery",cause:$(a.request id),acceptedMs:$(accepted)})

def Boundary.decision (b : Boundary) : Decision :=
  {outcome := .accepted, snapshot := some b.after.snapshot, projection := some b.after.projection}

def fenceBoundary (reg : Resident.Registry) (h : Head) : IO Boundary := do
  let some pin := reg.pin? "booking" "1" | invalid
  let d := (← IO.ofExcept (reg.resolve pin)).definition
  let s := h.stamp
  let stamp := {s with revision := s.revision+1, position := s.position+1}
  let snapshot := {h.snapshot with revision := stamp.revision}
  let some start := Core.compatible? d snapshot | invalid
  let .ok projection := Core.project start snapshot | invalid
  let visible := {projection with value := #["recovering"], paths := #["recovering"], tags := #["fenced"]}
  return ⟨h,{h with stamp,snapshot,projection},h.projection,visible,"fenced",.null⟩

def checkSource (db : Connection) (r : Root) (h : Head) : IO Unit := do
  let p := h.projection
  unless h.stamp.position + 4 <= maxSafe && (← highWater db r.toScope) + 4 <= maxSafe &&
      (← item? db r) == some ⟨r.ref,h.stamp.epoch,p⟩ do invalid
  let #[#[count]] ← db.query "SELECT count(*) FROM feed WHERE tenant=? AND environment=? AND ref=?"
    r.params | invalid
  unless (← nat count) == h.stamp.revision + 1 do invalid
  let rows ← db.query "SELECT epoch,revision,projection FROM feed WHERE tenant=? AND environment=?
    AND ref=? ORDER BY seq DESC LIMIT 1" r.params
  unless rows == #[#[← num h.stamp.epoch,← num h.stamp.revision,← encode p]] do invalid

/-- Re-read this under the writer at each recovery transition. A changed
forward fact must not hide the committed fence or authorize continuation. -/
structure Run where
  approval : Approval
  commandId : String
  acceptedMs : Nat
  identity : String
  original : Recovery.Cut
  steps : Array Recovery.Step
  boundary : Boundary
  fresh : Bool

/-- Replay the immutable approved prefix and independently verify the current
host boundary. Compare live forward evidence, not recovery's own ledger. -/
def loadRecovery (db : Connection) (reg : Resident.Registry) (r : Root) : IO Run := do
  let #[#[.text principal,.text id,data,.text identity,ms,.text phase,e,rev,pos,.null]] ← db.query
    "SELECT principal,command_id,approval,identity,accepted_ms,phase,epoch,revision,position,reason
      FROM recovery WHERE tenant=? AND environment=? AND ref=?" r.params | invalid
  let a : Approval ← decode data
  let accepted ← nat ms
  let .ok j := Json.parse identity | invalid
  let .ok original := (fromJson? (field j "cut") : Except String Recovery.Cut) | invalid
  let .ok source := (fromJson? original.head : Except String Head) | invalid
  let .ok plan := Recovery.planRewind reg original | invalid
  let .ready steps := plan.result | invalid
  unless a.principal == principal && (← encode a) == data && a.matches r source &&
      original.tenant == r.tenant && original.environment == r.environment && original.ref == r.ref &&
      identity == plan.identity && accepted < a.expiresMs do invalid
  let b ← fenceBoundary reg source
  let current ← readEvidence db reg r
  let s := b.after.stamp
  unless phase == b.phase && (← nat e) == s.epoch && (← nat rev) == s.revision && (← nat pos) == s.position &&
      current.head == toJson b.after && current.boundaries == #[b.evidence a id accepted] &&
      current.entries == original.entries do invalid
  let replies ← db.query "SELECT request,status,response FROM receipts WHERE tenant=? AND environment=?
    AND ref=? AND principal=? AND command_id=?" (r.params ++ #[.text principal,.text id])
  unless replies == #[#[← encode (a.request id),.integer 200,← encode (a.response id)]] do invalid
  unless (← item? db r) == some ⟨r.ref,s.epoch,b.visible⟩ do invalid
  let fresh := toJson current.effects == toJson original.effects && current.conflicts == original.conflicts
  return ⟨a,id,accepted,identity,original,steps,b,fresh⟩

end Reprise.Host.Store
