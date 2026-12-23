/- Cold recovery checks the host boundary before restoring a real business projection. -/
import Store
import Reprise.Host.Resident
import Reprise.Proofs.Host.Rules
import Std.Time.DateTime.Timestamp

open Lean Reprise.Sqlite
namespace Reprise.Host.Commit
open Store (invalid num decode)

def residentRoot (r : Store.Root) : Resident.Root := ⟨r.tenant,r.environment,r.ref⟩
def modelScope (r : Store.Root) : Proofs.Host.Scope := ⟨r.tenant,r.environment,r.ref⟩
def modelStamp (s : Store.Stamp) : Proofs.Host.Stamp :=
  ⟨⟨s.epoch,s.revision⟩,s.profile,s.fingerprint,s.position⟩
def storeStamp (s : Resident.Stamp) : Store.Stamp :=
  ⟨s.epoch,s.revision,s.position,s.pin.profile,s.pin.fingerprint⟩

structure Loaded where
  head : Resident.Head
  row : Store.Head
  fenceView : Option Projection := none

def Loaded.visible (l : Loaded) : Projection := l.fenceView.getD l.row.projection

def loaded (h : Resident.Head) (clock : Store.Clock) : IO Loaded := do
  let some s := h.accepted.snapshot | invalid
  let some p := h.accepted.projection | invalid
  return ⟨h,⟨storeStamp h.stamp,h.timeline,s,p,clock⟩,none⟩

def artifact (reg : Resident.Registry) (pin : Resident.Pin) : IO Store.Artifact := do
  let a ← IO.ofExcept (reg.resolve pin)
  return ⟨a.machine,a.definition⟩

/-- Recompute the only allowed mapping, also used to check a cold boundary.
    The v1 tree must still equal initialization. Refusals can change position. -/
def orderBoundary (reg : Resident.Registry) (r : Store.Root) (old : Store.Head) :
    IO (Store.Artifact × Resident.Head) := do
  let some v1 := reg.pin? "Order" "1" | invalid
  let some v2 := reg.pin? "Order" "2" | invalid
  let some actor := old.snapshot.actor? 0 | invalid
  let input := toJson actor.input
  let init := fun pin => Resident.create reg (residentRoot r) old.timeline pin input
  let some source := (← IO.ofExcept (init v1)).next | invalid
  unless old.stamp == {storeStamp source.stamp with position := old.stamp.position} &&
      source.accepted.snapshot == some old.snapshot && source.accepted.projection == some old.projection &&
      source.accepted.intents.isEmpty && old.projection.value == #["pending"] do invalid
  let d := (← IO.ofExcept (init v2)).entry.decision
  let mapped := {d with snapshot := d.snapshot.map (fun s => {s with revision := 1}),
                         projection := d.projection.map (fun p => {p with revision := 1})}
  let h ← IO.ofExcept (Resident.Head.restore reg (residentRoot r) old.timeline
    ⟨v2,1,1,old.stamp.position+1⟩ mapped)
  unless mapped.intents.isEmpty && mapped.projection.any (·.value == #["open.awaitingPayment"]) do invalid
  return (← artifact reg v2,h)

private def checkBoundary (db : Connection) (reg : Resident.Registry) (r : Store.Root) (row : Store.Head)
    (pos : Nat) (evidence : Json) : IO Decision := do
  let some v1 := reg.pin? "Order" "1" | invalid
  let input := Runtime.field evidence "input"
  let genesis ← IO.ofExcept (Resident.create reg (residentRoot r) row.timeline v1 input)
  let #[first] ← Store.history db r 0 1 | invalid
  unless first.kind == "entry" && first.evidence == toJson genesis.entry do invalid
  let some init := genesis.next | invalid
  let old := (← loaded init row.clock).row
  let before := {old with stamp := {old.stamp with position := pos-1}}
  let (_,mapped) ← orderBoundary reg r before
  let after := (← loaded mapped row.clock).row
  unless pos > 0 && evidence == (json% {"kind":"order-1-to-2","input":$(input),
      "before":$(toJson before),"after":$(toJson after)}) do invalid
  return mapped.accepted

private def checkEntry (row : Store.Head) (pos : Nat) (outcome : String) (j : Json) : IO Decision := do
  let d : Decision ← IO.ofExcept (fromJson? (Runtime.field j "decision"))
  let entry := Runtime.entryOf row.timeline pos (Runtime.field j "cause") d
  unless j == toJson entry && d.outcome.name == outcome && d.snapshot == some row.snapshot &&
      d.projection == some row.projection do invalid
  return d

/-- Two indexed lookups in one cut: the latest attempt and the unique accepted
    revision. In particular never infer an empty trace from heads.snapshot. -/
private def cold (db : Connection) (reg : Resident.Registry) (r : Store.Root) (row : Store.Head) :
    IO Decision := do
  let s := row.stamp
  let #[#[tip,rev,.text outcome]] ← db.query "SELECT position,revision,outcome FROM journal
    WHERE tenant=? AND environment=? AND ref=? ORDER BY position DESC LIMIT 1" r.params | invalid
  unless (← Store.nat tip) == s.position && (← Store.nat rev) == s.revision do invalid
  let #[#[pos,.text kind,data]] ← db.query "SELECT position,kind,evidence FROM journal
    WHERE tenant=? AND environment=? AND ref=? AND revision=? AND outcome='accepted'"
    (r.params.push rev) | invalid
  let p ← Store.nat pos
  unless s.revision <= p && p <= s.position && (p == s.position) == (outcome == "accepted") do invalid
  if p < s.position then
    let #[last] ← Store.history db r s.position 1 | invalid
    unless last.kind == "entry" do invalid
    discard <| checkEntry row s.position outcome last.evidence
  let j ← decode data
  let d ← if kind == "entry" then checkEntry row p "accepted" j
    else if kind == "order-1-to-2" then checkBoundary db reg r row p j
    else if kind == "booking-recovery" then pure (← Store.loadRecovery db reg r).boundary.decision
    else invalid
  unless d.snapshot == some row.snapshot && d.projection == some row.projection do invalid
  return d

/-- Called inside a root job and a single SQLite read transaction. -/
def load (db : Connection) (reg : Resident.Registry) (cache : Resident.Cache) (r : Store.Root) :
    IO (Option Loaded) := do
  let some s ← Store.stamp? db r | return none
  let some pin := reg.pins.find? (fun p => p.profile == s.profile && p.fingerprint == s.fingerprint)
    | invalid
  let #[#[.text timeline,origin,tick]] ← db.query "SELECT timeline,origin_ms,tick_ms FROM heads
    WHERE tenant=? AND environment=? AND ref=?" r.params | invalid
  let clock : Store.Clock := ⟨← Store.nat origin,← Store.nat tick⟩
  let stamp : Resident.Stamp := ⟨pin,s.epoch,s.revision,s.position⟩
  let root := residentRoot r
  let fenceView ← if ← Store.fenced db r then do
      let some item ← Store.item? db r | invalid
      unless item.epoch == s.epoch && item.projection.revision == s.revision do invalid
      pure (some item.projection)
    else pure none
  if let some h ← cache.lookup root timeline stamp then return some {← loaded h clock with fenceView}
  let some row ← Store.head? db r | invalid
  let h ← IO.ofExcept (Resident.Head.restore reg root timeline stamp (← cold db reg r row))
  discard <| cache.installCommitted h stamp
  return some ⟨h,row,fenceView⟩

/-- Do not let a clock rollback or a restart hide a failed advance from a
    fresh input. No scan over preceding attempts, even on a long refusal run. -/
def failedAdvance (db : Connection) (r : Store.Root) (s : Store.Stamp) : IO Bool := do
  if s.position == s.revision then return false
  match ← db.query "SELECT evidence FROM journal WHERE tenant=? AND environment=? AND ref=?
    AND position=? AND outcome='failed'" (r.params.push (← num s.position)) with
  | #[] => return false
  | #[#[data]] =>
    let cause := Runtime.field (← decode data) "cause"
    return Runtime.field (Runtime.field cause "recorded") "kind" == .str "advance"
  | _ => invalid

/-- Read one specific durable fact. Rebuild the entire capture from the original
    invoke, not from current work or from caller-supplied fields. -/
def fact? (db : Connection) (r : Store.Root) (seq : Nat) : IO (Option Proofs.Host.Fact) := do
  let rows ← db.query "SELECT effect,provider_event,evidence,cause,epoch,revision,actor,ordinal,
    timeline,invocation,generation,src,request,intent FROM inbox JOIN outbox USING(effect)
    WHERE tenant=? AND environment=? AND ref=? AND seq=? AND consumed_position IS NULL AND kind='invoke'"
    (r.params.push (← num seq))
  if rows.isEmpty then return none
  let #[#[.text key,.text event,evidence,data,e,rev,a,i,.text timeline,.text id,g,.text src,req,intent]] := rows
    | invalid
  let .invoke actor w ← (decode intent : IO Intent) | invalid
  let capture : Runtime.Effect := ⟨timeline,actor,w⟩
  let effect : Proofs.Host.EffectId := ⟨modelScope r,← Store.nat e,← Store.nat rev,actor,← Store.nat i⟩
  unless actor == (← Store.nat a) && w.id == id && w.generation == (← Store.nat g) &&
      w.src == src && (← Store.encode w.request) == req &&
      key == (← Store.effectId r effect.epoch effect.revision actor effect.ordinal) do invalid
  let cause ← decode data
  let .ok ingress := Runtime.checkIngress cause | invalid
  let .obj obj := ingress.envelope | invalid
  let outcome := Json.obj ((obj.erase "id").erase "generation")
  let .ok rebuilt := Runtime.workerCause (toJson capture) outcome | invalid
  unless cause == rebuilt do invalid
  return some ⟨⟨effect,event⟩,capture,outcome,← decode evidence⟩

end Reprise.Host.Commit
