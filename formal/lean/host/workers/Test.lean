import Workers

open Lean (Json toJson)
open Reprise Reprise.Host Reprise.Sqlite
open Store (invalid num)

private def check (b : Bool) (name : String) : IO Unit :=
  unless b do throw (IO.userError name)

private def root (ref : String) (tenant := "t") : Store.Root := ⟨⟨tenant,"test"⟩,ref⟩
private def booking := root "booking/b42"
private def proof := root "proof/sleep"
private def policy : Commit.Policy := ⟨fun _ _ _ => pure .granted,fun _ _ _ => pure true⟩

private def host (dir : String) (clock : IO Nat) (tick := 10) : IO Commit.Service :=
  Commit.Service.start (dir ++ ".db") "examples" policy
    { clock := .live tick clock, adapterFor := Workers.adapterFor }

private def run (s : Commit.Service) (path : String) (settings : Workers.Settings)
    (f : Workers.Service → IO Unit) : IO Unit := do
  let w ← Workers.start s (path ++ ".provider") {settings with manual := true}
  try f w finally w.stop

private def send (s : Commit.Service) (r : Store.Root) (cmd : Json) : IO Unit := do
  let some task ← s.submit ⟨r.toScope,"user","session","g"⟩ cmd | invalid
  let reply ← MonadExcept.ofExcept (← IO.wait task)
  check (reply.status == 200 && Runtime.field reply.response "outcome" == .str "committed")
    s!"command {r.ref} {reply.response}"

private def create (s : Commit.Service) (r : Store.Root) : IO Unit := do
  let input := if r.ref.startsWith "proof/" then json% {issue:"N1"}
    else json% {showId:"S9",customerId:"C7"}
  send s r (json% {v:1,op:"create",ref:$(r.ref),commandId:"start",version:"1",input:$(input)})

private def event (s : Commit.Service) (r : Store.Root) (rev : Nat) (body : Json) : IO Unit :=
  send s r (json% {v:1,op:"send",ref:$(r.ref),commandId:$(s!"c{rev}"),epoch:"1",
    expectedRevision:$(toString rev),event:$(body)})

private def reserve (s : Commit.Service) (r : Store.Root) : IO Unit := do
  create s r
  event s r 0 (json% {type:"RESERVE",seatId:"A1"})

private def query (s : Commit.Service) (sql : String) (args : Store.Params := #[]) : IO Rows :=
  s.db.read (·.query sql args)

private def updateDB (s : Commit.Service) (sql : String) (args : Store.Params) : IO Unit := do
  let .ok () ← s.db.write (Store.exec · sql args) | invalid

private def head (s : Commit.Service) (r : Store.Root) : IO Store.Head := do
  let some h ← s.db.read (Store.head? · r) | invalid
  return h

private def atHead (s : Commit.Service) (r : Store.Root) (revision position : Nat) : IO Unit := do
  let stamp := (← head s r).stamp
  check (stamp.revision == revision && stamp.position == position)
    s!"{r.ref}: expected {revision}/{position}, got {stamp.revision}/{stamp.position}"

private def key (r : Store.Root) := Store.effectId r 1 1 0 0

private def status (s : Commit.Service) (k st : String) (attempts : Nat) : IO Unit := do
  let rows ← query s "SELECT status,attempts FROM work WHERE effect=?" #[.text k]
  check (rows == #[#[.text st,← num attempts]]) s!"work {k}: expected {st}/{attempts}"

private def steps (w : Workers.Service) (n : Nat) : IO Unit := do
  for _ in [:n] do w.step

private def stops := ["beforeClaim","afterClaim","beforeDispatch","afterProvider","beforeEnqueue",
  "enqueueStaged","afterEnqueue","beforeDeliver","afterDeliver"]

private def seed (dir : String) : IO Unit := do
  let settings : Workers.Settings := {nowMs := pure 1000,leaseMs := 100}
  let s ← host dir settings.nowMs
  try
    reserve s booking
    run s dir {settings with enabled := fun _ src => pure (src != "mail.confirm@1")} fun w => do
      w.step
      atHead s booking 2 2
      s.evict booking
      event s booking 2 (json% {type:"CONFIRM"})
      steps w 3
      atHead s booking 3 3
      status s (← Store.effectId booking 1 3 0 0) "pending" 0
    -- Leave one root at each distinct durable boundary. All are recovered
    -- together, by a different process without any in-memory cursor or lease.
    for point in stops do
      let r := root s!"booking/{point}"
      reserve s r
      let hit ← IO.mkRef false
      let hook := fun (name : String) (_ : Store.Root) (_ : String) => do
        if name == point then
          hit.set true
          throw (IO.userError "injected stop")
      run s dir {settings with hook,enabled := fun target _ => pure (target == r)} fun w => do
        let .error _ ← (steps w 24).toBaseIO | invalid
        check (← hit.get) s!"missed {point}"
      let k ← key r
      if point == "beforeClaim" then status s k "pending" 0
      else if ["afterEnqueue","beforeDeliver","afterDeliver"].contains point then
        status s k (if point == "afterDeliver" then "complete" else "paused") 1
      else
        status s k "claimed" 1
        check (← query s "SELECT 1 FROM inbox WHERE effect=?" #[.text k]).isEmpty "partial enqueue"
    -- Child provider success without actor receipt. Its timer will replace
    -- it on restart; the stop must reconcile rather than erase this success.
    create s proof
    run s dir {settings with
        enabled := fun r _ => pure (r == proof)
        hook := fun name _ _ => if name == "afterProvider" then invalid else pure ()} fun w => do
      let .error _ ← (steps w 24).toBaseIO | invalid
      status s (← Store.effectId proof 1 0 1 0) "claimed" 1
    create s (root "proof/idle")
  finally s.stop

private def r7 := json% {kind:"done",result:{reservationId:"R7"},receipt:{reservationId:"R7"}}

private def reopen (dir : String) : IO Unit := do
  -- A changed default scale must not rebase sleeping roots.
  let now ← IO.mkRef 1110
  let s ← host dir now.get 1000
  try
    run s dir {nowMs := now.get} fun w => do
      steps w 45
      atHead s booking 4 4
      let #[#[a],#[b]] ← query s "SELECT evidence FROM inbox JOIN outbox USING(effect)
        WHERE tenant=? AND environment=? AND ref=? ORDER BY seq" booking.params | invalid
      check (Runtime.field (← Store.decode a) "outcome" == r7 &&
        Runtime.field (← Store.decode b) "outcome" ==
          (json% {kind:"done",result:{},receipt:{messageId:"M8"}})) "booking receipts"
      event s booking 4 (json% {type:"ADMIT"})
      steps w 4
      atHead s booking 6 6
      check ((← head s booking).projection.value == #["admitted"]) "gate"
      for point in stops do
        let r := root s!"booking/{point}"
        atHead s r 2 2
        let k ← key r
        let count := if ["afterClaim","beforeDispatch"].contains point then 3
          else if ["afterProvider","beforeEnqueue","enqueueStaged"].contains point then 2 else 1
        status s k "complete" count
        if count > 1 then
          check ((← query s "SELECT mode FROM claims WHERE effect=? AND attempt=2" #[.text k])
            == #[#[.text "lookup"]]) "expired claim dispatched without lookup"
      let old ← Store.effectId proof 1 0 1 0
      status s old "stopped" 1
      check ((← query s "SELECT reconciliation FROM inbox WHERE effect=?" #[.text old])
        == #[#[.text "review"]]) "late success lost"
      for r in [proof,root "proof/idle"] do
        let h ← head s r
        check (h.snapshot.time == 11 && h.snapshot.incarnation == 3 &&
          h.snapshot.timers[0]?.any (·.deadline == 15)) "overdue re-entry"
        check ((← query s "SELECT status FROM outbox JOIN work USING(effect)
          WHERE tenant=? AND environment=? AND ref=? AND kind='stop'" r.params)
            == #[#[.text "complete"],#[.text "complete"]]) "stops not acknowledged"
        check (h.stamp.revision == 2) "replacement incorrectly advanced"
        event s r 2 (json% {type:"REVIEW",approved:true})
        check (← s.db.read (Store.timers · r)).isEmpty "cancelled timers"
      now.set 1250
      steps w 5
      atHead s proof 3 4
      atHead s (root "proof/idle") 3 3
      -- Same root ref in another scope is a distinct provider key.
      let other := root booking.ref "tenant2"
      reserve s other
      w.step
      atHead s other 2 2
      let k ← key booking
      check (k != (← key other)) "scope alias"
      let .error _ ← (w.callback other k Workers.resultEvent r7).toBaseIO | invalid
      check (!(← w.callback booking k Workers.resultEvent r7)) "duplicate callback"
      for _ in [:2] do
        check (!(← w.callback booking k Workers.resultEvent (json% {kind:"unknown"}))) "conflict"
      check ((← query s "SELECT outcome FROM audit WHERE action='conflict'") ==
        #[#[.text "review"]]) "conflicting evidence"
      w.step
      atHead s booking 6 6
      atHead s other 2 2
    let ledger ← Worker.start (dir ++ ".provider") true
    try
      let sameRef := root booking.ref "tenant2"
      let rows ← MonadExcept.ofExcept (← IO.wait (← ledger.submit fun db => do
        db.query "SELECT count(*) FROM simulation_v1 WHERE effect IN (?,?) AND outcome IS NOT NULL"
          #[.text (← key booking),.text (← key sameRef)]))
      check (rows == #[#[.integer 2]]) "shared provider keys"
    finally ledger.stop
    let .error _ ← (Workers.start s (dir ++ ".missing")).toBaseIO | invalid
  finally s.stop

private def ambiguity (dir : String) : IO Unit := do
  let clock ← IO.mkRef 1000
  let mode ← IO.mkRef Workers.Simulation.lostReply
  let s ← host dir clock.get
  let settings : Workers.Settings := {
    nowMs := clock.get, leaseMs := 10,
    simulate := fun _ _ => mode.get}
  try
    reserve s booking
    let k ← key booking
    run s dir settings fun w => do
      w.step
      atHead s booking 1 2
      status s k "paused" 1
      mode.set .unavailable
      steps w 6
      atHead s booking 1 3
      status s k "paused" 2
      mode.set .normal
      w.requestLookup booking k
      steps w 4
      atHead s booking 2 4
      status s k "complete" 3
      check ((← query s "SELECT reconciliation FROM inbox ORDER BY seq") ==
        #[#[.text "resolved"],#[.text "resolved"],#[.text "applied"]]) "unknown reconciliation"
      mode.set .refused
      event s booking 2 (json% {type:"CONFIRM"})
      w.step
      check ((← head s booking).projection.value == #["reserved"]) "confirmed no change"
      mode.set .normal
    let lost := root "booking/lost"
    reserve s lost
    run s dir {settings with
        hook := fun name _ _ => if name == "afterProvider" then clock.set 1020 else pure ()} fun w => do
      w.step
      atHead s lost 1 1
      status s (← key lost) "claimed" 1
      w.step
      atHead s lost 2 2
      status s (← key lost) "complete" 2
    -- Foreign epoch fixture: neither a pending dispatch nor an already
    -- enqueued success may cross a changed authority boundary.
    let foreign := root "booking/foreign"
    reserve s foreign
    run s dir {settings with
        hook := fun name _ _ => if name == "afterEnqueue" then invalid else pure ()} fun w => do
      let .error _ ← w.step.toBaseIO | invalid
    let stale := root "booking/stale"
    reserve s stale
    for r in [foreign,stale] do
      updateDB s "UPDATE heads SET epoch=2 WHERE tenant=? AND environment=? AND ref=?" r.params
    run s dir settings fun w => do
      steps w 5
      atHead s foreign 1 1
      atHead s stale 1 1
      status s (← key stale) "paused" 0
      check ((← query s "SELECT reconciliation,consumed_position FROM inbox WHERE effect=?"
        #[.text (← key foreign)]) == #[#[.text "review",.null]]) "foreign fact"
  finally s.stop

private def blocked (dir : String) : IO Unit := do
  let now ← IO.mkRef 0
  let s ← host dir now.get
  try
    create s proof
    now.set 50000
    reserve s booking
    run s dir {nowMs := now.get} fun w => do
      steps w 10
      atHead s proof 0 1
      status s (← Store.effectId proof 1 0 1 0) "pending" 0
      atHead s booking 2 2
      check ((← query s "SELECT outcome FROM journal WHERE tenant=? AND environment=?
        AND ref=? AND position=1" proof.params) == #[#[.text "failed"]]) "advance budget"
  finally s.stop

private def race (dir : String) : IO Unit := do
  let now ← IO.mkRef 0
  let s ← host dir now.get
  try
    create s proof
    let old ← Store.effectId proof 1 0 1 0
    let hook := fun (name : String) (r : Store.Root) (k : String) => do
      if name == "afterProvider" && k == old then
        now.set 50
        let some task ← s.trusted r .wake | invalid
        let .ok (.recorded _ .accepted) ← IO.wait task | invalid
    run s dir {nowMs := now.get, hook} fun w => do
      w.step
      atHead s proof 1 1
      status s old "stopped" 1
      check (← query s "SELECT 1 FROM inbox").isEmpty "lost token wrote inbox"
      steps w 6
      atHead s proof 2 3
      let rows ← query s "SELECT outcome FROM journal ORDER BY position"
      check (rows == #[#[.text "accepted"],#[.text "accepted"],#[.text "stale"],#[.text "accepted"]])
        "stopped success applied to replacement"
    -- A real terminal callback arrives after a lost dispatch response but
    -- before its unknown input was consumed. Both survive in sequence order.
    reserve s booking
    run s dir {
        nowMs := now.get, simulate := fun _ _ => pure .lostReply,
        hook := fun name _ _ => if name == "afterEnqueue" then invalid else pure ()} fun w => do
      let .error _ ← w.step.toBaseIO | invalid
      let k ← key booking
      check (← w.callback booking k Workers.resultEvent r7) "terminal callback"
      check (!(← w.callback booking k Workers.resultEvent r7)) "duplicate while pending"
    run s dir {nowMs := now.get} fun w => do
      w.step
      atHead s booking 1 2
      w.step
      atHead s booking 2 3
      status s (← key booking) "complete" 1
  finally s.stop

private def background (dir : String) : IO Unit := do
  let s ← host dir (pure 0)
  let started ← IO.Promise.new
  let release ← IO.Promise.new
  try
    reserve s booking
    let w ← Workers.start s (dir ++ ".provider") {
      nowMs := pure 0,pollMs := 5,
      hook := fun name _ _ => do
        if name == "beforeDispatch" then
          started.resolve ()
          IO.wait release.result!}
    try
      IO.wait started.result!
      -- Dispatch cannot be holding a host writer or root stripe.
      create s proof
      w.close
      release.resolve ()
    finally
      release.resolve ()
      w.stop
    check ((← w.errors) == 0) "background exception"
    let .error _ ← w.step.toBaseIO | invalid
    let consumed ← IO.Promise.new
    let restarted ← Workers.start s (dir ++ ".provider") {
      nowMs := pure 0,pollMs := 5,
      hook := fun name r _ => do
        if name == "afterDeliver" && r == proof then consumed.resolve ()}
    try
      IO.wait consumed.result!
      atHead s booking 2 2
      atHead s proof 1 1
      check ((← restarted.errors) == 0) "background recovery"
    finally restarted.stop
  finally s.stop

def main (args : List String) : IO Unit := do
  let [mode,dir] := args | invalid
  match mode with
  | "seed" => seed (dir ++ "/restart")
  | "reopen" =>
    reopen (dir ++ "/restart")
    ambiguity (dir ++ "/ambiguity")
    blocked (dir ++ "/blocked")
    race (dir ++ "/race")
    background (dir ++ "/background")
  | _ => invalid
  IO.println s!"workers {mode} passed"
