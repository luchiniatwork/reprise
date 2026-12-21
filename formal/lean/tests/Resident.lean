import Lean.Data.Json.Elab
import Reprise.Runtime.Journal
import Reprise.Host.Resident

open Lean Reprise Reprise.Host.Resident

private def Except.isError (r : Except ε α) : Bool := !r.isOk

private def check (ok : Bool) (message : String) : IO Unit :=
  unless ok do throw <| IO.userError message

private def pin (registry : Registry) (machine version : String) : IO Pin := do
  let some p := registry.pin? machine version | throw <| IO.userError "Missing contract"
  return p

private def headOf (c : Candidate) : IO Head := do
  let some head := c.next | throw <| IO.userError "Missing candidate head"
  return head

private def effectOf (head : Head) : IO Runtime.Effect := do
  let some s := head.accepted.snapshot | throw <| IO.userError "Missing checkpoint"
  let some effect := (Runtime.pending s head.timeline)[0]? | throw <| IO.userError "Missing effect"
  return effect

private def checked (r : Runtime.Result α) : IO α := IO.ofExcept (r.mapError toString)

-- Only this oracle retains history. Compare every position, cause and decision,
-- including trailing refusals, and every candidate's accepted boundary.
private def replay (registry : Registry) (turns : Array Candidate) : IO Unit := do
  let some first := turns[0]? | throw <| IO.userError "No initialization"
  let head ← headOf first
  let a ← IO.ofExcept (registry.resolve head.stamp.pin)
  let input := Runtime.field first.entry.cause "input"
  let mut j ← checked (Runtime.Journal.start a.definition a.machine input head.timeline)
  let mut expected := none
  for i in [:turns.size] do
    let some turn := turns[i]? | throw <| IO.userError "Missing turn"
    if i > 0 then j := (← checked (j.append turn.entry.cause)).2
    let current ← headOf turn
    check (turn.expected == expected && current.stamp.position == i && current.stamp.epoch == 1 &&
      turn.entry.revision == some current.stamp.revision && j.head? == some current.accepted)
      "Incorrect conditional stamp or accepted decision"
    expected := some current.stamp
  let full ← checked j.replay
  check (toJson full.entries == toJson (turns.map (·.entry))) "Full replay mismatch"

private def reload (registry : Registry) (head : Head) : IO Head := do
  let bytes ← IO.ofExcept (J.canonical (toJson head.accepted))
  let decision ← IO.ofExcept (fromJson? (← IO.ofExcept (Json.parse bytes)))
  IO.ofExcept (Head.restore registry head.root head.timeline head.stamp decision)

private def booking : Root := ⟨"t", "dev", "booking/b42"⟩
private def reserve := json% { type: "RESERVE", seatId: "A1" }
private def confirm := json% { type: "CONFIRM" }
private def inventory := json% { kind: "done", result: {reservationId: "R7"}, receipt: {reservationId: "R7"} }

private def startBooking (registry : Registry) : IO Candidate := do
  IO.ofExcept (create registry booking booking.ref (← pin registry "booking" "1")
    (json% {showId: "S9", customerId: "C7"}))

private def testBooking (registry : Registry) : IO Unit := do
  let start ← startBooking registry
  let draft ← headOf start
  let ask ← IO.ofExcept (draft.send reserve)
  let reserving ← headOf ask
  let work ← effectOf reserving
  check ((reserving.worker { booking with tenant := "other" } 1 work inventory).isError &&
    (reserving.worker { booking with environment := "prod" } 1 work inventory).isError &&
    (reserving.worker { booking with ref := "booking/b43" } 1 work inventory).isError &&
    (reserving.worker booking 2 work inventory).isError) "Foreign effect accepted"
  let unknown ← IO.ofExcept (reserving.worker booking 1 work (json% {kind: "unknown"}))
  let pending ← reload registry (← headOf unknown)
  check (unknown.entry.decision.outcome == .unknown && pending.accepted == ask.entry.decision &&
    pending.stamp.revision == 1 && pending.stamp.position == 2) "Unknown lost pending work"
  let stale ← IO.ofExcept (pending.worker booking 1 { work with work := { work.work with request := {} } } inventory)
  let foreign ← IO.ofExcept ((← headOf stale).worker booking 1 { work with timeline := "other" } inventory)
  let refused ← IO.ofExcept ((← headOf foreign).send confirm)
  check (stale.entry.decision.outcome == .stale && foreign.entry.decision.outcome == .stale &&
    refused.entry.decision.outcome == .unhandled) "Correlation or refusal"
  let result ← IO.ofExcept ((← headOf refused).worker booking 1 work inventory)
  let reserved ← reload registry (← headOf result)
  let command ← IO.ofExcept (reserved.send confirm)
  let notifying ← headOf command
  let notice ← effectOf notifying
  let finish := fun (id : String) => notifying.worker booking 1 notice
    (json% {kind: "done", result: {}, receipt: {messageId: $(id)}})
  let sent ← IO.ofExcept (finish "M8")
  let other ← IO.ofExcept (finish "M9")
  check (sent.entry.revision == some 4 && sent.entry.decision == other.entry.decision &&
    sent.entry.cause != other.entry.cause) "Receipt-only evidence lost"
  replay registry #[start, ask, unknown, stale, foreign, refused, result, command, sent]
  let error ← IO.ofExcept (reserving.worker booking 1 work (json% {kind: "error", error: {code: "REFUSED"}}))
  let retry ← IO.ofExcept ((← headOf error).send reserve)
  let late ← IO.ofExcept ((← headOf retry).worker booking 1 work inventory)
  let replacement ← effectOf (← headOf late)
  let success ← IO.ofExcept ((← headOf late).worker booking 1 replacement inventory)
  check (late.entry.decision.outcome == .stale && replacement.work.generation == 2 &&
    success.entry.decision.outcome == .accepted) "Late reply completed a retry"
  replay registry #[start, ask, error, retry, late, success]

private def testProof (registry : Registry) : IO Unit := do
  let root : Root := ⟨"t", "dev", "proof/p1"⟩
  let start ← IO.ofExcept (create registry root root.ref (← pin registry "Proof" "1") (json% {issue: "I"}))
  let initial ← reload registry (← headOf start)
  let effect ← effectOf initial
  let tick ← IO.ofExcept (initial.advance 5)
  let replacement ← reload registry (← headOf tick)
  let late ← IO.ofExcept (replacement.worker root 1 effect
    (json% {kind: "done", result: {}, receipt: {proofId: "old"}}))
  let denied ← IO.ofExcept ((← headOf late).send (json% {type: "REVIEW", approved: false}))
  let failed ← IO.ofExcept ((← headOf denied).advance 10000)
  check (effect.actor == 1 && (← effectOf replacement).actor == 2 &&
    late.entry.decision.outcome == .stale && denied.entry.decision.outcome == .denied &&
    failed.entry.decision.outcome == .failed .limit && !failed.entry.decision.trace.isEmpty &&
    (← headOf failed).accepted == replacement.accepted) "Child replacement, denial or rollback"
  replay registry #[start, tick, late, denied, failed]
  let some s := initial.accepted.snapshot | throw <| IO.userError "Missing tree"
  let bad := fun (tree : Snapshot) => (Head.restore registry root root.ref initial.stamp
    { initial.accepted with snapshot := some tree }).isError
  check (bad { s with mail := #[.start 1] } &&
    bad { s with actors := s.actors.modify 1 fun a => { a with queue := #[.raise "X"] } } &&
    bad { s with actors := s.actors.modify 1 fun a => { a with fingerprint := "bad" } } &&
    bad { s with profile := "wrong" }) "Restored incompatible or unsettled tree"

private def testPins (registry : Registry) : IO Unit := do
  let root : Root := ⟨"t", "test", "order/o1"⟩
  let old ← pin registry "Order" "1"
  let current ← pin registry "Order" "2"
  let begin := fun p => create registry root root.ref p (json% {customerId: "C7"})
  check (registry.pins.length == 4 && (registry.resolve { old with machine := "booking" }).isError)
    "Wrong registry membership"
  let pending ← headOf (← IO.ofExcept (begin old))
  let payment := json% {type: "PAYMENT_RECEIVED"}
  check ((pending.send payment).isError && (pending.send inventory).isError &&
    (begin { old with profile := "other" }).isError && (begin { old with fingerprint := "bad" }).isError &&
    (begin { old with machine := "booking" }).isError && (begin { old with version := "2" }).isError &&
    (create registry booking root.ref old .null).isError) "Invalid pin or undeclared event"
  let invalid ← IO.ofExcept (create registry root root.ref current .null)
  check (invalid.next.isNone && invalid.entry.decision.outcome == .invalid) "Invalid create installed"
  let start ← IO.ofExcept (begin current)
  let paid ← IO.ofExcept ((← headOf start).send payment)
  let ready ← headOf paid
  let shipped ← IO.ofExcept (ready.send (json% {type: "DISPATCHED"}))
  replay registry #[start, paid, shipped]
  let restore := Head.restore registry root root.ref
  let stamp := ready.stamp
  let bad := fun st => (restore st ready.accepted).isError
  check (bad { stamp with epoch := 0 } && bad { stamp with epoch := maxSafe + 1 } &&
    bad { stamp with revision := 0 } && bad { stamp with position := 0 } &&
    bad { stamp with position := maxSafe + 1 } && bad { stamp with pin := old } &&
    (restore stamp { ready.accepted with projection := pending.accepted.projection }).isError &&
    (restore stamp { ready.accepted with outcome := .unknown }).isError) "Invalid durable cut"
  let full ← IO.ofExcept (restore { stamp with position := maxSafe } ready.accepted)
  check ((full.send payment).isError) "Unsafe journal position"

private def testCache (registry : Registry) : IO Unit := do
  let cache ← Cache.new 1
  let head ← headOf (← startBooking registry)
  let refusal ← IO.ofExcept (head.send confirm)
  let next ← headOf refusal
  let lookup := cache.lookup booking booking.ref
  discard <| cache.installCommitted head head.stamp
  check ((← lookup head.stamp).isSome && (← lookup next.stamp).isNone &&
    (← lookup head.stamp).isNone) "Stale position hit or not dropped"
  discard <| cache.installCommitted next next.stamp
  check ((← (cache.installCommitted head head.stamp).toBaseIO).isError &&
    (← (cache.installCommitted head next.stamp).toBaseIO).isError) "Stale installation"
  for stamp in #[{ next.stamp with epoch := 2 }, { next.stamp with revision := 1 },
      { next.stamp with pin := { next.stamp.pin with profile := "other" } },
      { next.stamp with pin := { next.stamp.pin with fingerprint := "bad" } }] do
    discard <| cache.installCommitted next next.stamp
    check (← lookup stamp).isNone "Stale metadata hit"
  discard <| cache.installCommitted next next.stamp
  let other := { booking with environment := "prod" }
  check (← cache.lookup other booking.ref next.stamp).isNone "Cross-scope hit"
  let there ← headOf (← IO.ofExcept (create registry other other.ref head.stamp.pin
    (json% {showId: "S2", customerId: "C8"})))
  check ((← cache.installCommitted there there.stamp) == some booking && (← lookup next.stamp).isNone)
    "Collision did not evict"
  cache.invalidate other
  check (← cache.lookup other other.ref there.stamp).isNone "Explicit eviction"

private def admit (s : Serializer) (root : Root) (body : Root → IO α) : IO (Task (Except IO.Error α)) := do
  let some task ← s.submit root body | throw <| IO.userError "Unexpected pressure"
  return task

-- Promise barriers, not sleeps. Keep a speculative command open while admitting
-- more jobs, then close admission before releasing the simulated commit.
private def testSerializer (registry : Registry) : IO Unit := do
  check ((← (Serializer.start 0 1).toBaseIO).isError && (← (Serializer.start 1 0).toBaseIO).isError)
    "Invalid queue limits"
  let cache ← Cache.new 1
  let draft ← headOf (← startBooking registry)
  discard <| cache.installCommitted draft draft.stamp
  let s ← Serializer.start 2 3
  let ready ← IO.Promise.new
  let commit ← IO.Promise.new
  let log ← Std.Mutex.new (#[] : Array Nat)
  let mark := fun (n : Nat) => log.atomically (m := IO) do modify (·.push n)
  try
    let first ← admit s booking fun root => do
      try
        let some head ← cache.lookup root root.ref draft.stamp | throw <| IO.userError "Cold draft"
        let next ← headOf (← IO.ofExcept (head.send reserve))
        mark 1
        ready.resolve (some next.stamp)
        IO.wait commit.result!
        discard <| cache.installCommitted next next.stamp
        mark 2
      finally
        ready.resolve none
    let some stamp ← IO.wait ready.result! | throw <| IO.userError "First job failed"
    let second ← admit s booking fun root => do
      let some head ← cache.lookup root root.ref stamp | throw <| IO.userError "Publication out of order"
      mark 3
      return head.stamp.revision
    let third ← admit s booking fun _ => do
      mark 4
      throw (α := Unit) <| IO.userError "Job error"
    -- Discarding a network reply must not cancel the job.
    discard <| admit s booking fun _ => mark 5
    check (← s.submit booking fun _ => mark 6).isNone "Accepted over capacity"
    let some other := (List.range 64).findSome? (fun i =>
      let key := { booking with tenant := toString i }
      if (hash key).toNat % 2 != (hash booking).toNat % 2 then some key else none)
      | throw <| IO.userError "Missing independent stripe"
    let independent ← admit s other fun root => pure (root == other)
    check (← MonadExcept.ofExcept (← IO.wait independent)) "Other stripe failed"
    check ((← cache.lookup booking booking.ref draft.stamp).isSome &&
      (← log.atomically (m := IO) get) == #[1]) "Speculation escaped or overlapped"
    s.close
    check (← s.submit other fun _ => mark 7).isNone "Closed serializer admitted work"
    commit.resolve ()
    s.stop
    check ((← IO.wait first).isOk && (← IO.wait second).toOption == some 1 &&
      (← IO.wait third).isError && (← log.atomically (m := IO) get) == #[1, 2, 3, 4, 5])
      "FIFO, exception isolation or drain failed"
  finally
    commit.resolve ()
    s.stop

def main : IO Unit := do
  let registry ← Registry.load "../../examples"
  testPins registry
  testBooking registry
  testProof registry
  testCache registry
  testSerializer registry
  IO.println "Resident checks passed"
