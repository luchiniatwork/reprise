import Commit

open Lean (Json toJson)
open Reprise Reprise.Host Reprise.Host.Commit Reprise.Sqlite
open Store (invalid num encode decode)
open Proofs.Host (DB Fact)

private def check (ok : Bool) (why : String) : IO Unit := unless ok do throw (IO.userError why)

private def awaitJob (job : Admission α) : IO α := do
  let some task := job | throw (IO.userError "unexpected overload")
  MonadExcept.ofExcept (← IO.wait task)

private def user (r : Store.Root) : Principal := ⟨r.toScope,"p","session","g1"⟩
private def send (s : Service) (r : Store.Root) (j : Json) : IO Store.Reply := do
  awaitJob (← s.submit (user r) j)
private def trusted (s : Service) (r : Store.Root) (t : Trusted) : IO Commit.Result := do
  awaitJob (← s.trusted r t)

private def code (reply : Store.Reply) (status : Nat) (name : String) : IO Unit :=
  check (reply.status == status && Runtime.field reply.response "code" == .str name) name

private def write (s : Service) (f : Connection → IO α) : IO α := do
  let .ok out ← s.db.write f | throw (IO.userError "unexpected store failure")
  return out

private def create (r : Store.Root) (input : Json) (id := "create") : Json :=
  json% {v:1,op:"create",ref:$(r.ref),commandId:$(id),version:"1",input:$(input)}
private def event (r : Store.Root) (id : String) (rev : Nat) (payload : Json) : Json :=
  json% {v:1,op:"send",ref:$(r.ref),commandId:$(id),epoch:"1",expectedRevision:$(toString rev),event:$(payload)}

private def model (r : Store.Root) (request : Json) : IO Proofs.Host.Command := do
  let .str id := Runtime.field request "commandId" | invalid
  let revision := (Runtime.field request "expectedRevision").getStr?.toOption.bind String.toNat?
  return ⟨⟨modelScope r,"p",id⟩,← Store.canonical request,revision.map (fun n => ⟨1,n⟩)⟩

private def replyFor (id : String) (reply : Proofs.Host.Reply) : IO Store.Reply := do
  let receipt := fun (h : Proofs.Host.Head) (outcome : String) =>
    json% {v:1,op:"receipt",commandId:$(id),outcome:$(outcome),epoch:$(toString h.epoch),revision:$(toString h.revision)}
  match reply with
  | .committed h => return ⟨200,receipt h "committed"⟩
  | .rejected h reason => return ⟨200,(receipt h "rejected").mergeObj (json% {reason:$(reason)})⟩
  | .conflict h => return ⟨409,json% {v:1,op:"error",code:"conflict",epoch:$(toString h.epoch),revision:$(toString h.revision)}⟩
  | .exists => return ⟨409,json% {v:1,op:"error",code:"exists"}⟩
  | .idReused => return ⟨409,json% {v:1,op:"error",code:"idReused"}⟩
  | _ => invalid

private def keyOf (r : Store.Root) (f : Fact) : IO String :=
  let id := f.id.effect
  Store.effectId r id.epoch id.revision id.actor id.ordinal

/-- Compare complete materializations after each matched transaction, including
    refused attempts and retained provider evidence. No IO refinement claim. -/
private def verify (s : Service) (r : Store.Root) (m : DB) : IO Unit := s.db.read fun db => do
  let some l ← load db s.registry s.cache r | invalid
  check (Proofs.Host.current (modelStamp l.row.stamp) m.stamp && l.head.accepted == m.last) "stamp/last"
  let some item ← Store.item? db r | invalid
  check (some item.projection == m.last.projection && item.epoch == m.head.epoch) "directory"
  let records ← Store.history db r
  check (records.map (·.evidence) == m.journal.entries.map toJson) "full journal"
  let .ok replay := m.journal.replay | invalid
  check (records.map (·.evidence) == replay.entries.map toJson) "genesis replay"
  let changes := (← Store.changes db r.toScope 0).filter (·.item.ref == r.ref)
  check (changes.toList.map (·.item.projection) == m.feed && changes.all (·.item.epoch == 1)) "feed"
  for i in [:changes.size], c in changes do
    check (c.before == (if i == 0 then none else m.feed[i-1]?)) "prior feed projection"
  let actual ← db.query "SELECT effect,revision,ordinal,intent,status FROM outbox JOIN work USING(effect)
    WHERE tenant=? AND environment=? AND ref=? ORDER BY revision,ordinal" r.params
  let mut expected := #[]
  for (rev,batch) in m.outbox do
    for ordinal in [:batch.size], intent in batch do
      let actor := match intent with | .invoke a _ | .stop a .. => a
      let key ← Store.effectId r m.head.epoch rev actor ordinal
      let status := match intent with
        | .stop .. => "pending"
        | .invoke a w =>
          if m.work.any (fun e => e.actor == a && e.work == w) then
            if m.inbox.any (fun f => f.capture.work == w) then "paused" else "pending"
          else if m.outbox.any (fun (_,xs) => xs.contains (.stop a w.id w.generation)) then "stopped"
          else "complete"
      expected := expected.push #[Value.text key,← num rev,← num ordinal,← encode intent,.text status]
  check (expected == actual) "effect identity/batch/work"
  check (toJson (Runtime.pending l.row.snapshot l.row.timeline) == toJson m.work) "pending"
  check ((← Store.timers db r) == l.row.snapshot.timers) "timers"
  let inbox ← db.query "SELECT effect,provider_event,cause,evidence,consumed_position,reconciliation
    FROM inbox JOIN outbox USING(effect) WHERE tenant=? AND environment=? AND ref=? ORDER BY seq DESC" r.params
  check (inbox.size == m.inbox.length) "inbox size"
  for row in inbox, f in m.inbox do
    let .ok cause := Runtime.workerCause (toJson f.capture) f.outcome | invalid
    let consumed := decide (f.id ∈ m.consumed)
    let entry := m.journal.entries.find? (·.cause == cause)
    let pos ← if consumed then do
        let some e := entry | invalid
        num e.position
      else pure Value.null
    let status := if !consumed then "pending" else if entry.any (·.decision.outcome == .accepted) then "applied" else "review"
    check (row == #[.text (← keyOf r f),.text f.id.providerEvent,← encode cause,← encode f.evidence,pos,.text status]) "input and consumption"
  let saved ← db.query "SELECT principal,command_id,request,status,response FROM receipts
    WHERE tenant=? AND environment=? AND ref=?" r.params
  for row in saved do
    let #[.text p,.text id,.text request,status,response] := row | invalid
    let some result := m.saved ⟨m.scope,p,id⟩ | invalid
    let reply ← replyFor id result.reply
    check (request == result.canonical && status == (← num reply.status) && response == (← encode reply.response)) "saved reply"

private def install (s : Service) (r : Store.Root) (input : Json) (seed := true) : IO DB := do
  let some family := (residentRoot r).machine? | invalid
  let some pin := s.registry.pin? family "1" | invalid
  let art ← artifact s.registry pin
  let j := create r input
  let some m := DB.install (← model r j) art.definition art.authored input r.ref | invalid
  if seed then
    check ((← send s r j) == (← replyFor "create" (.committed m.head))) "create receipt"
    verify s r m
  return m

private def submit (s : Service) (r : Store.Root) (m : DB) (j : Json) : IO DB := do
  let c ← model r j
  let (next,reply) := m.submit true c (Runtime.field j "event")
  let expected ← replyFor c.key.commandId reply
  check ((← send s r j) == expected) "submit reply"
  let saved ← s.db.read (fun db => Store.receipt? db r ⟨c.key.principal,j⟩)
  check (saved == some expected) "result persisted"
  verify s r next
  return next

private def fact (m : DB) (name : String) (outcome : Json) (ordinal := 0) : IO Fact := do
  let some capture := m.work[0]? | invalid
  let key : Proofs.Host.EffectId := ⟨m.scope,m.head.epoch,m.head.revision,capture.actor,ordinal⟩
  return ⟨⟨key,name⟩,capture,outcome,json% {attempt:1,provider:"sim",outcome:$(outcome)}⟩

private def receive (s : Service) (r : Store.Root) (m : DB) (f : Fact) : IO (DB × Nat) := do
  let key ← keyOf r f
  let add := fun db => Store.enqueue db r key f.id.providerEvent f.outcome f.evidence
  check (← write s add) "new input"
  let received := m.receive f
  verify s r received
  check (!(← write s add)) "duplicate input"
  verify s r (received.receive f)
  let #[input] ← s.db.read (fun db => Store.inputs db r) | invalid
  return (received,input.seq)

private def drain (s : Service) (r : Store.Root) (m : DB) (seq : Nat) : IO DB := do
  let next := m.drain 0
  let .recorded stamp outcome ← trusted s r (.deliver seq) | throw (IO.userError "inbox not recorded")
  check (Proofs.Host.current (modelStamp stamp) next.stamp &&
    next.journal.entries.back?.any (·.decision.outcome == outcome)) "inbox result"
  verify s r next
  let .idle ← trusted s r (.deliver seq) | invalid
  verify s r (next.drain 0)
  return next

private def booking : Store.Root := ⟨⟨"t","test"⟩,"booking/b42"⟩
private def input := json% {showId:"S9",customerId:"C7"}
private def reserve := event booking "reserve" 0 (json% {type:"RESERVE",seatId:"A1"})
private def confirm (id : String) := event booking id 2 (json% {type:"CONFIRM"})
private def r7 := json% {kind:"done",result:{reservationId:"R7"},receipt:{reservationId:"R7"}}
private def m8 := json% {kind:"done",result:{},receipt:{messageId:"M8"}}

private def testBooking (s : Service) (hooks : IO.Ref TestHooks) (seed : Bool) : IO Unit := do
  let r := booking
  let start ← install s r input seed
  let one := (start.submit true (← model r reserve) (Runtime.field reserve "event")).1
  let f ← fact one "reservation" r7
  let two := (one.receive f).drain 0
  let (three,win) := two.submit true (← model r (confirm "phone")) (json% {type:"CONFIRM"})
  let (both,conflict) := three.submit true (← model r (confirm "laptop")) (json% {type:"CONFIRM"})
  if seed then
    discard (submit s r start reserve)
    let (inbox,seq) ← receive s r one f
    discard (drain s r inbox seq)
    s.evict r
    -- Hold the winner outside SQLite. Both admissions overlap; neither
    -- a dropped Task nor a lost COMMIT confirmation cancels the root job.
    let ready ← IO.Promise.new
    let release ← IO.Promise.new
    hooks.set {
      prepared := fun _ name => do
        if name == "send" then ready.resolve (); IO.wait release.result!
      afterCommit := fun _ name => do
        if name == "send" then throw (IO.userError "lost confirmation") }
    let some _ ← s.submit (user r) (confirm "phone") | invalid
    IO.wait ready.result!
    let job ← s.submit (user r) (confirm "laptop")
    let overflow ← s.trusted r .wake
    release.resolve ()
    check overflow.isNone "full admission"
    check ((← awaitJob job) == (← replyFor "laptop" conflict)) "race conflict"
    hooks.set {}
  verify s r both
  check (both.work.map (·.work.id) == #["notice"] && both.head.revision == 3) "single winner"
  s.evict r
  check ((← send s r (confirm "phone")) == (← replyFor "phone" win)) "retry at r3"
  verify s r both
  if !seed then
    let email ← fact both "mail" m8
    let (pending,seq) ← receive s r both email
    let .error (.unavailable _) ← s.db.write (fun db => do
      Store.enqueue db r (← keyOf r email) "mail" (json% {kind:"done",result:{},receipt:{messageId:"M9"}}) email.evidence) | invalid
    let four ← drain s r pending seq
    s.evict r
    discard (submit s r four (confirm "phone"))
    discard (submit s r four (confirm "laptop"))
    discard (submit s r four (event r "phone" 2 (json% {type:"ADMIT"})))
    discard (submit s r four (event r "phone" 4 (json% {type:"CONFIRM"})))
    discard (submit s r four (create r input "phone"))
    let collision ← submit s r four (create r input "exists")
    discard (submit s r collision (create r input "exists"))
    discard (submit s r collision (create r input))
    let late := {f with
      id := {f.id with providerEvent := "duplicate-success"},
      outcome := json% {kind:"done",result:{reservationId:"R7"},receipt:{reservationId:"late"}}}
    let (inbox,n) ← receive s r collision late
    let stale ← drain s r inbox n
    check (stale.last == four.last && stale.journal.entries.back?.any (·.decision.outcome == .stale)) "late booking success"

private def testProof (s : Service) (hooks : IO.Ref TestHooks) : IO Unit := do
  let r : Store.Root := ⟨booking.toScope,"proof/child"⟩
  let start ← install s r (json% {issue:"I"})
  let old ← fact start "late" (json% {kind:"done",result:{},receipt:{proofId:"old"}})
  let review := event r "deny" 0 (json% {type:"REVIEW",approved:false})
  let denied ← submit s r start review
  s.evict r
  discard (submit s r denied review)
  let (pending,seq) ← receive s r denied old
  hooks.set {afterCommit := fun _ _ => throw (IO.userError "ambiguous tick")}
  let .recorded _ .accepted ← trusted s r (.advance 5) | invalid
  hooks.set {}
  let replaced := pending.tick 5
  verify s r replaced
  let stale ← drain s r replaced seq
  check (stale.work.map (·.actor) == #[2] && stale.last == replaced.last) "stale child"
  s.evict r
  let .recorded _ .accepted ← trusted s r (.advance 5) | invalid
  let equal := stale.tick 5
  verify s r equal
  let .idle ← trusted s r .wake | invalid
  let .recorded _ .invalid ← trusted s r (.advance 4) | invalid
  verify s r (equal.tick 4)

private def testMigration (s : Service) : IO Unit := do
  let r : Store.Root := ⟨booking.toScope,"order/migrate"⟩
  let j := create r (json% {customerId:"C7"})
  let init ← send s r j
  let pay := json% {type:"PAYMENT_RECEIVED"}
  code (← send s r (event r "pay" 0 pay)) 400 "invalid"
  let .recorded stamp .accepted ← trusted s r .migrateOrder | invalid
  let .invalid ← trusted s r .migrateOrder | invalid
  s.evict r
  check ((← send s r j) == init && stamp.revision == 1) "migrated create retry"
  s.evict r
  let .invalid ← trusted s r (.advance (maxSafe+1)) | invalid
  check ((← send s r (event r "pay" 1 pay)).status == 200) "postmigration event"
  s.db.read fun db => do
    let #[first,boundary,paid] ← Store.history db r | invalid
    check (first.kind == "entry" && boundary.kind == "order-1-to-2" && paid.revision == 2) "migration journal"
    let some item ← Store.item? db r | invalid
    check (item.projection.value == #["open.readyToShip"]) "migration mapping"

private def testPolicy (s : Service) (hooks : IO.Ref TestHooks) (access : IO.Ref Access)
    (hidden : IO.Ref Bool) : IO Unit := do
  let r := booking
  let j := confirm "phone"
  access.set .expired
  code (← send s r j) 401 "unauthenticated"
  access.set .forbidden
  code (← send s r j) 403 "forbidden"
  access.set .granted
  hidden.set true
  code (← send s r j) 404 "notFound"
  code (← send s r (create r input "hidden")) 404 "notFound"
  hidden.set false
  let another := {(user r) with id := "other"}
  code (← awaitJob (← s.submit another j)) 409 "conflict"
  for scope in [Store.Scope.mk "other" "test",⟨"t","elsewhere"⟩] do
    let other := {r with toScope := scope}
    code (← send s other j) 404 "notFound"
    check ((← send s other (create other input "phone")).status == 200) "tenant/environment"
  let fresh := {r with ref := "booking/policy"}
  let req := create fresh input
  code (← send s fresh (create fresh (json% {showId:"x"}))) 400 "invalid"
  hooks.set {beforeCommit := fun _ _ => access.set .forbidden}
  code (← send s fresh req) 403 "forbidden"
  check ((← s.db.read (Store.stamp? · fresh)).isNone) "revoked before commit"
  access.set .granted
  hooks.set {afterCommit := fun _ _ => access.set .expired}
  code (← send s fresh req) 401 "unauthenticated"
  hooks.set {}
  access.set .granted
  check ((← send s fresh req).status == 200) "renewed retry"

private def testRollback (s : Service) (hooks : IO.Ref TestHooks) : IO Unit := do
  let r := {booking with ref := "booking/rollback"}
  let start ← install s r input
  let j := event r "reserve" 0 (Runtime.field reserve "event")
  code (← send s r (event r "reserve" 0 (json% {type:"RESERVE",seatId:false}))) 400 "invalid"
  hooks.set {beforeCommit := fun _ _ => throw (IO.userError "rollback")}
  code (← send s r j) 503 "unavailable"
  verify s r start
  let refusal := event r "refused" 0 (json% {type:"CONFIRM"})
  -- Competing durable attempt changes position only between load and CAS.
  let intervening := (start.submit true (← model r refusal) (Runtime.field refusal "event")).1
  hooks.set {prepared := fun _ _ => do
    hooks.set {afterCommit := fun _ _ => throw (IO.userError "lost reserve confirmation")}
    let some entry := intervening.journal.entries.back? | invalid
    discard <| write s fun db => do
      let some row ← Store.head? db r | invalid
      Store.applyCommand db r ⟨"p",refusal⟩ fun _ => pure {root := r,expected := some row.stamp,entry}}
  let next ← submit s r intervening j
  hooks.set {}
  check (next.stamp.position == 2 && next.head.revision == 1) "stale position retry"
  let unknown ← fact next "unknown" (json% {kind:"unknown"})
  let (pending,seq) ← receive s r next unknown
  let wrongScope := {r with environment := "other"}
  let .invalid ← trusted s wrongScope (.deliver seq) | invalid
  let waiting ← drain s r pending seq
  check (waiting.last == next.last && waiting.work.size == 1) "unknown keeps work"
  let (retry,n) ← receive s r waiting (← fact waiting "done" r7)
  hooks.set {afterCommit := fun _ _ => throw (IO.userError "lost delivery confirmation")}
  discard (drain s r retry n)
  hooks.set {}

private def testClock (path : String) (policy : Policy) : IO Unit := do
  let now ← IO.mkRef 1000
  let due := {booking with ref := "proof/still-due"}
  let recovery := {booking with ref := "proof/recovery"}
  let review := fun r n => event r "review" n (json% {type:"REVIEW",approved:true})
  let s ← Service.start path "examples" policy {clock := .live 10 now.get}
  let (pending,delivery,failedRecovery) ← try
    let r := {booking with ref := "proof/live"}
    let start ← install s r (json% {issue:"I"})
    let no := event r "no" 0 (json% {type:"REVIEW",approved:false})
    let denied ← submit s r start no
    now.set 1050
    discard (submit s r denied no) -- no advance before saved result
    let yes := event r "yes" 0 (json% {type:"REVIEW",approved:true})
    let conflict ← submit s r (denied.tick 5) yes
    now.set 100000
    code (← send s r (event r "blocked" 1 (json% {type:"REVIEW",approved:true}))) 503 "unavailable"
    let failed := conflict.tick 9900
    check (failed.last == conflict.last && failed.journal.entries.back?.any (·.decision.outcome == .failed .limit)) "failed tick"
    verify s r failed
    now.set 1000
    let child := {r with ref := "proof/live-child"}
    let init ← install s child (json% {issue:"I"})
    let f ← fact init "stale" (json% {kind:"done",result:{},receipt:{proofId:"late"}})
    let (pending,seq) ← receive s child init f
    now.set 1050
    discard (drain s child (pending.tick 5) seq)

    now.set 1000
    let initial ← install s due (json% {issue:"I"})
    let (waiting,n) ← receive s due initial (← fact initial "done"
      (json% {kind:"done",result:{},receipt:{proofId:"late"}}))
    let other ← install s recovery (json% {issue:"I"})
    now.set 1050
    let .recorded _ .accepted ← trusted s recovery .wake | invalid
    now.set 51000
    for root in [due,recovery] do
      let .recorded _ (.failed .limit) ← trusted s root .wake | invalid
    for _ in [:2] do
      code (← send s due (review due 0)) 503 "unavailable"
      let .unavailable ← trusted s due .wake | invalid
      let .unavailable ← trusted s due (.deliver n) | invalid
    let blocked := waiting.tick 5000
    discard (submit s due blocked (create due (json% {issue:"I"})))
    now.set 1050
    code (← send s recovery (review recovery 1)) 503 "unavailable"
    let .invalid ← trusted s recovery (.advance 4) | invalid
    s.evict recovery
    code (← send s recovery (review recovery 1)) 503 "unavailable"
    let failedRecovery := (other.tick 5).tick 5000
    verify s recovery failedRecovery
    pure (blocked,n,failedRecovery)
  finally s.stop
  -- A backwards wall clock and restart cannot bypass a failed advance.
  now.set 1000
  let again ← Service.start path "examples" policy {clock := .live 500 now.get}
  try
    let r := {booking with ref := "proof/live"}
    let req := event r "blocked" 1 (json% {type:"REVIEW",approved:true})
    code (← send again r req) 503 "unavailable"
    let .recorded _ .accepted ← trusted again r (.advance 10) | invalid
    now.set 1050
    for rev in [0,1] do code (← send again due (review due rev)) 503 "unavailable"
    let .unavailable ← trusted again due .wake | invalid
    let .unavailable ← trusted again due (.deliver delivery) | invalid
    verify again due pending
    let .recorded _ .accepted ← trusted again due (.advance 5) | invalid
    let settled ← drain again due (pending.tick 5) delivery
    discard (submit again due settled (review due 1))

    code (← send again recovery (review recovery 1)) 503 "unavailable"
    let .recorded _ (.failed .limit) ← trusted again recovery (.advance 5000) | invalid
    code (← send again recovery (review recovery 1)) 503 "unavailable"
    verify again recovery (failedRecovery.tick 5000)
    let .recorded _ .accepted ← trusted again recovery (.advance 10) | invalid
    discard (submit again recovery ((failedRecovery.tick 5000).tick 10) (review recovery 2))
    now.set 1150
    let .recorded stamp .accepted ← trusted again r .wake | invalid
    check (stamp.revision == 3) "persisted scale and origin"
  finally again.stop

private def testUncertainty (path : String) : IO Unit := do
  let offline ← IO.mkRef false
  let lose ← IO.mkRef false
  let log ← IO.mkRef (#[] : Array String)
  let policy : Policy := {
    check := fun _ _ _ => do
      if ← offline.get then throw (IO.userError "test policy offline")
      return .granted
    observe := fun _ _ _ => pure true }
  let tests : TestHooks := {
    beforeCommit := fun _ _ => log.modify (·.push "staged")
    afterCommit := fun _ _ => do
      log.modify (·.push "durable")
      if ← lose.get then
        offline.set true
        throw (IO.userError "test confirmation lost") }
  let notify := fun (_ : Store.Root) (n : Nat) => do
    log.modify (·.push s!"change {n}")
    throw (IO.userError "missed wake hint")
  let s ← Service.start path "examples" policy {clock := .recorded,tests,notify}
  try
    let start ← install s booking input
    check ((← log.get) == #["staged","durable","change 1"]) "publication order"
    lose.set true
    code (← send s booking reserve) 503 "unknownCommit"
    let some pin := s.registry.pin? "booking" "1" | invalid
    let key := residentRoot booking
    check ((← s.cache.lookup key booking.ref ⟨pin,1,1,1⟩).isNone) "no speculative publication"
    offline.set false
    let next ← submit s booking start reserve
    check (next.stamp.revision == 1 && (← log.get) == #["staged","durable","change 1","staged","durable"]) "no duplicate or speculative hint"
  finally s.stop

def main (args : List String) : IO Unit := do
  let [mode,path] := args | invalid
  let hooks ← IO.mkRef ({} : TestHooks)
  let access ← IO.mkRef Access.granted
  let hidden ← IO.mkRef false
  let policy : Policy := {check := fun _ _ _ => access.get,observe := fun _ _ _ => return !(← hidden.get)}
  let tests : TestHooks := {
    prepared := fun r op => do (← hooks.get).prepared r op
    beforeCommit := fun r op => do (← hooks.get).beforeCommit r op
    afterCommit := fun r op => do (← hooks.get).afterCommit r op }
  let s ← Service.start path "examples" policy {slots := 1,capacity := 1,clock := .recorded,tests}
  try
    testBooking s hooks (mode == "seed")
    if mode == "reopen" then
      testProof s hooks
      testMigration s
      testPolicy s hooks access hidden
      testRollback s hooks
    s.close
    check ((← s.submit (user booking) reserve).isNone) "closed admission"
  finally s.stop
  if mode == "reopen" then
    testClock (path ++ ".live") policy
    testUncertainty (path ++ ".uncertain")
  IO.println s!"Commit {mode}: checked SQLite, resident, and executable host rules"
