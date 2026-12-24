import Fixture
import Directory

open Lean (Json toJson)
open Reprise Reprise.Host Reprise.Sqlite
open Reprise.Host.FenceFixture
open Store (invalid)

private def query (s : Commit.Service) (sql : String) (args : Store.Params := #[]) : IO Rows :=
  s.db.read (·.query sql args)

private def loaded (s : Commit.Service) (r : Store.Root) : IO Store.Run :=
  s.db.read (Store.loadRecovery · s.registry r)

private def stamp (s : Commit.Service) (r : Store.Root) : IO Store.Stamp := do
  let some h ← s.db.read (Store.stamp? · r) | invalid
  return h

private def blocked (s : Commit.Service) (r : Store.Root) (code : Recovery.Code) : IO Unit := do
  let .blocked b ← wait (← s.previewRewind operator r) | throw (IO.userError "expected blocked preview")
  check (b.code == code) "wrong blocking reason"

private def rewindExample : IO Json := do
  IO.ofExcept (Json.parse (← IO.FS.readFile "examples/booking.rewind.json"))

private def verifySeed (s : Commit.Service) : IO Unit := do
  let expected ← rewindExample
  for (r,rev,key) in [(booking,5,"confirmed"),(reserved,3,"reserved")] do
    let run ← loaded s r
    let b := run.boundary
    check (run.fresh && run.commandId == "rewind" && b.phase == "fenced" &&
      b.after.stamp.revision == rev && b.after.stamp.position == rev && b.after.stamp.epoch == 1 &&
      b.after.projection.value == b.before.projection.value && b.visible.value == #["recovering"] &&
      b.visible.tags == #["fenced"] && run.approval.fingerprint == (← Compiler.fingerprint run.identity))
      "incorrect durable recovery"
    if r == booking then
      check (toJson (Recovery.Result.ready run.steps) == Runtime.field expected key) "original R7/M8 captures"
      check (Public.itemJson ⟨r.ref,1,b.visible⟩ == Runtime.field expected "fence") "public progress"
    else check (run.steps.map (·.src) == #["inventory.release@1"]) "reserved recovery must skip correction"
    let rows ← query s "SELECT revision,before_projection,projection FROM feed
      WHERE tenant=? AND environment=? AND ref=? ORDER BY seq DESC" r.params
    check (rows.size == rev+1 && rows[0]? == some #[← Store.num rev,← Store.encode b.prior,
      ← Store.encode b.visible]) "missing, duplicated or mis-chained feed row"
    -- Replay the real prefix through the last ordinary turn, never a worker call.
    let a ← s.db.read (Store.artifact · r.toScope b.before.stamp.profile b.before.stamp.fingerprint)
    let j : Runtime.Journal := ⟨a.authored,a.definition,#[⟨r.ref,-1⟩],#[],#[]⟩
    let mut prior := none
    for i in [:run.original.entries.size], entry in run.original.entries do
      let .ok e := j.verify prior i entry | invalid
      if e.decision.outcome == .accepted then prior := some e.decision
    check (prior.bind (·.snapshot) == some b.before.snapshot) "changed forward checkpoint"
    s.evict r
    let some cold ← s.db.read (Commit.load · s.registry s.cache r) | invalid
    check (cold.row == b.after && cold.head.accepted == b.decision && cold.visible == b.visible)
      "frozen head restore"
    blocked s r .priorRecovery
  check ((← query s "SELECT count(*) FROM audit WHERE action='approveRewind'") == #[#[.integer 2]])
    "missing approval audit"
  for table in ["remedies","remedy_claims","remedy_facts"] do
    check (← query s ("SELECT 1 FROM " ++ table)).isEmpty "premature recovery dispatch"

private def seedProcess (dir : String) : IO Unit := do
  let lost ← IO.mkRef false
  let hooks : Commit.TestHooks := {afterCommit := fun r action => do
    if r == booking && action == "approveRewind" then lost.set true; invalid}
  let s ← start dir (pure 1000) (pure true) hooks
  try
    let w ← manual s dir (pure 1000)
    try seed s w finally w.stop
    check (← lost.get) "missed lost reply"
    verifySeed s
  finally s.stop

/-- Distinct event on a real completed effect. Keep the original provider
capture and result. Ordinary simulation callbacks admit only result/1. -/
private def enqueueLate (s : Commit.Service) (r : Store.Root) : IO Nat := do
  let key ← Store.effectId r 1 1 0 0
  let .ok seq ← s.db.write (fun db => do
    let #[#[data]] ← db.query "SELECT evidence FROM inbox WHERE effect=? AND provider_event='result/1'"
      #[.text key] | invalid
    let ev : Json ← Store.decode data
    let late := ev.mergeObj (json% {event:"late/2"})
    unless ← Store.enqueue db r key "late/2" (Runtime.field ev "outcome") late do invalid
    let #[fact] ← Store.inputs db r | invalid
    return fact.seq) | invalid
  return seq

-- Exercise the acceptance cut in isolation. The execution suite separately
-- enables the real recovery scanner against the same seed.
private def forwardOnly : Workers.Settings :=
  {enabled := fun _ src => pure (src != "inventory.release@1" && src != "mail.correct@1")}

private def reopen (dir : String) : IO Unit := do
  let live ← IO.mkRef true
  let s ← start dir (pure 90000) live.get
  try
    let w ← manual s dir (pure 90000) forwardOnly
    try
      verifySeed s
      let some o ← wait (← s.acceptedOffer operator booking) | invalid
      let retry := approve s booking o
      let saved : Store.Reply := ⟨200,o.approval.response "rewind"⟩
      check ((← retry) == saved) "expiry after durable acceptance"
      let renewed := {operator with session := "new"}
      check ((← wait (← s.approveRewind renewed booking "rewind" o)) == saved) "renewed session"
      check ((← approve s booking o "another") == Commit.unavailable) "second approval"
      for p in [{operator with id := "other"},{operator with generation := "changed"},
          {operator with scope := ⟨"other","test"⟩}] do
        check ((← wait (← s.approveRewind p booking "rewind" o)) == Commit.unavailable) "authority mismatch"
        check (← wait (← s.acceptedOffer p booking)).isNone "disclosed saved plan"
      live.set false
      check ((← retry) == Commit.unavailable && (← command s (confirm booking)).status == 403)
        "revoked saved result"
      live.set true
      let c ← command s (confirm booking)
      check (c.status == 200 && Runtime.field c.response "revision" == .str "3") "saved command"
      let conflict ← command s (send booking 5 "rewind" (json% {type:"ADMIT"}))
      check (Runtime.field conflict.response "code" == .str "idReused") "shared command key"
      let fresh := (create booking).mergeObj (json% {commandId:"new-create"})
      for request in [fresh,send booking 5 "admit" (json% {type:"ADMIT"}),
          send booking 4 "stale" (json% {type:"ADMIT"})] do
        check ((← command s request) == Commit.unavailable) "fresh command bypass"
      check (← query s "SELECT 1 FROM receipts WHERE command_id IN ('admit','stale','new-create')").isEmpty
        "reserved a fenced key"
      let key ← Store.effectId booking 1 1 0 0
      let .error .retry ← s.db.write (Store.claim · booking key "blocked" 100000) | invalid
      let .error _ ← (w.requestLookup booking key).toBaseIO | invalid
      let .error .retry ← s.db.write (fun db => Store.applyCommand db booking ⟨operator.id,fresh⟩
        (fun _ => invalid)) | invalid
      let seq ← enqueueLate s booking
      for op in [Commit.Trusted.wake,.advance 10,.deliver seq,.migrateOrder] do
        let .unavailable ← wait (← s.trusted booking op) | throw (IO.userError "trusted bypass")
      let outcome := json% {kind:"done",result:{reservationId:"R7"},receipt:{reservationId:"R7"}}
      check (!(← w.callback booking key Workers.resultEvent outcome)) "duplicate callback"
      check (!(← w.callback booking key Workers.resultEvent (json% {kind:"unknown"}))) "conflicting callback"
      w.step
      let run ← loaded s booking
      let current ← s.db.read (Store.readEvidence · s.registry booking)
      check (!run.fresh && current.conflicts.size == 1 && (← s.db.read (Store.inputs · booking)).size == 1 &&
        (← stamp s booking).revision == 5 && (← retry).status == 200) "lost buffered evidence or approval"
      stage s w (root "other") false
      check ((← stamp s reserved).revision == 3) "unrelated work moved recovery"
      -- Fault injection: a scan or direct claim must not depend on forward
      -- work already being complete. No attempt may be made on this key.
      let .ok () ← s.db.write (Store.exec · "UPDATE work SET status='pending' WHERE effect=?"
        #[.text key]) | invalid
      let .error .retry ← s.db.write (Store.claim · booking key "blocked" 100000) | invalid
      w.step
      check ((← query s "SELECT status,attempts FROM work WHERE effect=?" #[.text key]) ==
        #[#[.text "pending",.integer 1]]) "worker mutated fenced forward work"
    finally w.stop
    let ledger ← Worker.start (dir ++ "/provider.sqlite") true
    try
      let .ok rows ← IO.wait (← ledger.submit (·.query "SELECT count(*) FROM simulation_v1")) | invalid
      check (rows == #[#[.integer 4]]) "unexpected provider calls"
    finally ledger.stop
  finally s.stop

private def verifyBuffer (dir : String) : IO Unit := do
  let s ← start dir (pure 100000)
  try
    let run ← loaded s booking
    check (!run.fresh && (← s.db.read (Store.fenced · booking)) &&
      (← s.db.read (Store.inputs · booking)).size == 1) "buffer lost on reopen"
    -- A damaged phase must not be mistaken for a verified cold boundary.
    let .ok () ← s.db.write (Store.exec · "UPDATE recovery SET phase='released' WHERE tenant=?
      AND environment=? AND ref=?" booking.params) | invalid
    s.evict booking
    let .error _ ← (s.db.read (Commit.load · s.registry s.cache booking)).toBaseIO | invalid
  finally s.stop

private def races (dir : String) : IO Unit := do
  IO.FS.createDir dir
  let clock ← IO.mkRef 1000
  let live ← IO.mkRef true
  let between ← IO.mkRef (pure () : IO Unit)
  let before ← IO.mkRef (pure () : IO Unit)
  let hooks : Commit.TestHooks := {
    prepared := fun _ op => do if op == "approveRewind" then (← between.get)
    beforeCommit := fun _ op => do if op == "approveRewind" then (← before.get) }
  let s ← start dir clock.get live.get hooks
  try
    let w ← manual s dir clock.get forwardOnly
    try
      stage s w booking
      let o ← offer s booking
      committed s (send booking 4 "gate" (json% {type:"ADMIT"}))
      check ((← approve s booking o) == Commit.unavailable) "gate won the race"
      blocked s booking .pending
      w.step
      blocked s booking .boundary
      let r := root "positions"
      stage s w r false
      let old ← offer s r
      for n in [:101] do
        let refused ← command s (send r 2 s!"ignored{n}" (json% {type:"ADMIT"}))
        check (Runtime.field refused.response "outcome" == .str "rejected") "expected unhandled"
      check ((← approve s r old) == Commit.unavailable) "position-only change"
      let o ← offer s r
      check (o.approval.source.position == 103) "truncated evidence"
      check ((← approve s r o "reserve").status == 409) "approval key reuse"
      check ((← approve s booking o) == Commit.unavailable) "foreign root"
      before.set (live.set false)
      check ((← approve s r o) == Commit.unavailable) "revoked during write"
      live.set true
      before.set (clock.set o.approval.expiresMs)
      check ((← approve s r o) == Commit.unavailable) "expiry during write"
      before.set (pure ())
      check ((← approve s r o) == Commit.unavailable) "expired preview"
      check ((← stamp s r) == o.approval.source && (← query s "SELECT 1 FROM recovery").isEmpty &&
        (← query s "SELECT 1 FROM receipts WHERE command_id='rewind'").isEmpty) "partial fence"
      fence s r
      let run ← loaded s r
      check (run.original.entries.size == 104 && run.boundary.after.stamp.position == 104)
        "missing refused turns"
      -- Both cuts are ready and have identical steps, but a changed attempt
      -- capture in this disposable store must invalidate the old identity.
      let changed := root "changed"
      stage s w changed false
      let old ← offer s changed
      let key ← Store.effectId changed 1 1 0 0
      between.set do
        let .ok () ← s.db.write (Store.exec · "UPDATE claims SET expires_ms=expires_ms+1 WHERE effect=?"
          #[.text key]) | invalid
      check ((← approve s changed old) == Commit.unavailable) "different ready identity"
      between.set (pure ())
      let next ← offer s changed
      check (next.identity != old.identity && next.approval.source == old.approval.source &&
        toJson next.steps == toJson old.steps) "evidence-only fixture"
      let conflict := root "conflict"
      stage s w conflict false
      let o ← offer s conflict
      let key ← Store.effectId conflict 1 1 0 0
      between.set (discard (w.callback conflict key Workers.resultEvent (json% {kind:"unknown"})))
      check ((← approve s conflict o) == Commit.unavailable && (← stamp s conflict) == o.approval.source)
        "conflict-only change"
      between.set (pure ())
      blocked s conflict .review
      let late := root "late"
      stage s w late false
      let o ← offer s late
      between.set (discard (enqueueLate s late))
      check ((← approve s late o) == Commit.unavailable && (← stamp s late) == o.approval.source)
        "pending input without head change"
      between.set (pure ())
      blocked s late .review
      check ((← query s "SELECT ref FROM recovery") == #[#[.text r.ref]]) "stale plan installed"
    finally w.stop
  finally s.stop

private def lateSuccess (dir : String) : IO Unit := do
  IO.FS.createDir dir
  let s ← start dir (pure 1000)
  try
    reserve s booking
    let w ← manual s dir (pure 1000) {simulate := fun _ _ => pure .lostReply}
    try
      w.step
      blocked s booking .unknown
      let before ← stamp s booking
      let key ← Store.effectId booking 1 1 0 0
      let r7 := json% {kind:"done",result:{reservationId:"R7"},receipt:{reservationId:"R7"}}
      check (← w.callback booking key Workers.resultEvent r7) "missing real late success"
      check ((← stamp s booking) == before) "callback consumed too early"
      blocked s booking .unknown
      w.step
      blocked s booking .review
      w.step
      fence s booking
      let run ← loaded s booking
      check (run.steps.size == 1 && run.original.entries.size == 4) "unknown not reconciled"
    finally w.stop
  finally s.stop

def main (args : List String) : IO Unit := do
  let [mode,dir] := args | invalid
  match mode with
  | "seed" => seedProcess dir
  | "reopen" =>
    reopen dir
    verifyBuffer dir
    races (dir ++ "/races")
    lateSuccess (dir ++ "/late")
  | _ => invalid
  IO.println s!"Booking fence {mode} passed"
