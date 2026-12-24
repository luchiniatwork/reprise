import Fixture
import Directory

/-! Private, stopped, disposable pairs only. No socket, client grants,
request decoder or provider control in the host binary. -/
open Lean (Json toJson)
open Reprise Reprise.Host Reprise.Host.FenceFixture
open Store (invalid)

private def load (s : Commit.Service) := s.db.read (Store.loadRecovery · s.registry booking)

private def state (s : Commit.Service) : IO Commit.Loaded := do
  s.evict booking
  let some h ← s.db.read (Commit.load · s.registry s.cache booking) | invalid
  return h

/-- Read through the original accepted position, not the host boundaries.
No worker service or simulator connection exists in this process. -/
private def replay (s : Commit.Service) : IO Unit := do
  let run ← load s
  let source := run.approval.source
  let a ← s.db.read (Store.artifact · booking.toScope source.profile source.fingerprint)
  let j : Runtime.Journal := ⟨a.authored,a.definition,#[⟨booking.ref,-1⟩],#[],#[]⟩
  let records ← s.db.read (Store.history · booking 0 (source.position+1))
  let mut prior := none
  for i in [:records.size], recd in records do
    let .ok entry := j.verify prior i recd.evidence | invalid
    if entry.decision.outcome == .accepted then prior := some entry.decision
  let some d := prior | invalid
  let some p := d.projection | invalid
  check (toJson d.snapshot == Runtime.field run.original.head "snapshot" &&
    p.revision == source.revision && p.value == #[if run.steps.size == 1 then "reserved" else "confirmed"])
    "changed replay"
  IO.println (Public.itemJson ⟨booking.ref,1,p⟩).compress

-- Distinct late provider event against a completed capture, not a new command.
private def late (s : Commit.Service) : IO Unit := do
  let key ← Store.effectId booking 1 1 0 0
  let .ok true ← s.db.write (fun db => do
    let #[#[data]] ← db.query "SELECT evidence FROM inbox WHERE effect=? AND provider_event='result/1'"
      #[.text key] | invalid
    let ev : Json ← Store.decode data
    Store.enqueue db booking key "late/2" (Runtime.field ev "outcome")
      (ev.mergeObj (json% {event:"late/2"}))) | invalid

private def retry (s : Commit.Service) : IO Unit := do
  let some o ← wait (← s.acceptedOffer operator booking) | invalid
  check ((← approve s booking o) == ⟨200,o.approval.response "rewind"⟩) "changed approval retry"
  if o.steps.size == 2 then
    let original ← command s (confirm booking)
    check (original.status == 200 && Runtime.field original.response "revision" == .str "3")
      "changed command retry"
  let .blocked b ← wait (← s.previewRewind operator booking) | invalid
  check (b.code == .priorRecovery) "second run"
  let run ← load s
  if run.boundary.phase != "resumed" then
    let event := send booking run.boundary.after.stamp.revision "admit" (json% {type:"ADMIT"})
    check ((← command s event) == Commit.unavailable) "ordinary write crossed fence"

private def reuse (s : Commit.Service) (w : Workers.Service) : IO Unit := do
  let old := send booking 8 "stale" (json% {type:"RESERVE",seatId:"A2"})
  check (Runtime.field (← command s old).response "code" == .str "conflict") "accepted old epoch"
  let event := fun id e => (send booking 8 id e).mergeObj (json% {epoch:"2"})
  let refused ← command s (event "ignore" (json% {type:"ADMIT"}))
  check (Runtime.field refused.response "outcome" == .str "rejected") "draft accepted ADMIT"
  check ((← state s).row.stamp.position == 9) "cold refusal lost"
  committed s (event "again" (json% {type:"RESERVE",seatId:"A2"}))
  late s
  w.step
  let h ← state s
  check (h.row.stamp.revision == 9 && h.row.snapshot.generation == 3) "old fact completed replacement"
  w.step
  let h ← state s
  check (h.row.stamp.epoch == 2 && h.row.stamp.revision == 10 && h.visible.value == #["reserved"])
    "new reservation failed"
  retry s

private def gates (s : Commit.Service) : IO Unit := do
  let run ← load s
  let #[release,mail] := run.steps | invalid
  let wrong := json% {kind:"done",result:{},receipt:{reservationId:"other"}}
  let same := json% {kind:"done",result:{},receipt:{messageId:"M8"}}
  let ok := json% {kind:"done",result:{},receipt:{reservationId:"R7"}}
  let gate := Recovery.Execution.next true "released" run.steps.toList
  check (gate [] == .review && gate [wrong] == .review && gate [ok] == .correct &&
    !Recovery.Execution.success mail same && !Recovery.Execution.success release same &&
    Recovery.Execution.next false "fenced" run.steps.toList [] == .review) "unsafe prerequisite"

private def background (s : Commit.Service) (dir : String) (clock : IO Nat) : IO Unit := do
  let resumed : IO.Promise Unit ← IO.Promise.new
  let w ← Workers.start s (dir ++ "/provider.sqlite") {
    nowMs := clock
    hook := fun point _ _ => do if point == "afterResume" then resumed.resolve () }
  try
    let some () ← IO.wait resumed.result? | invalid
  finally w.stop
  check ((← w.errors) == 0) "background worker error"

private def exercise (s : Commit.Service) (dir op point : String) (clock : IO.Ref Nat) : IO Unit := do
  let settings : Workers.Settings := {
    leaseMs := 100
    simulate := fun src lookup => pure <| match op with
      | "refuse" => if src == "mail.correct@1" then .refused else .normal
      | "refuse-release" => if src == "inventory.release@1" then .refused else .normal
      | "lost" => if lookup then .normal else .lostReply
      | "unavailable" => .unavailable
      | _ => .normal
    hook := fun name _ _ => do
      if point != name then return
      match op with
      | "inject" => late s
      | "expire" => clock.modify (· + 100)
      | "interrupt" => throw (IO.userError "interrupted")
      | "barrier" =>
        IO.println ("blocked " ++ name)
        (← IO.getStdout).flush
        let never : IO.Promise Unit ← IO.Promise.new
        discard <| IO.wait never.result?
        never.resolve ()
        invalid
      | _ => pure () }
  let w ← manual s dir clock.get settings
  try
    match op with
    | "seed" | "reserved" => stage s w booking (op == "seed")
    | "reuse" => reuse s w
    | "interrupt" =>
      let .error (.userError "interrupted") ← w.step.toBaseIO | invalid
    | "step" | "refuse" | "refuse-release" | "lost" | "unavailable" | "inject" | "expire" | "barrier" => w.step
    | _ => invalid
  finally w.stop

def main (args : List String) : IO Unit := do
  let dir :: op :: rest := args | invalid
  let some now := (rest.head?.getD "90000").toNat? | invalid
  let point := rest[1]?.getD ""
  let clock ← IO.mkRef now
  let s ← start dir clock.get
  try
    match op with
    | "fence" => fence s booking
    | "background" => background s dir clock.get
    | "replay" => replay s; return
    | "retry" => retry s
    | "gates" => gates s
    | "late" => late s
    | _ => exercise s dir op point clock
    let h ← state s
    IO.println (Public.itemJson ⟨booking.ref,h.row.stamp.epoch,h.visible⟩).compress
  finally s.stop
