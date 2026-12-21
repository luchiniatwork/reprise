import Native
import Reprise.Runtime

open Lean Reprise Reprise.Host Reprise.Host.Commit
open Reprise.Runtime (field)
open Store (invalid)

namespace Parity

structure Command where
  request : Json
  response : Json
  deriving FromJson

structure Flow where
  name : String
  timeline : String
  input : Json
  causes : Array Json
  revision : Nat
  journal : Json
  genesis : Json
  suffix : Json
  commands : Array (Option Command)
  deriving FromJson

def check (ok : Bool) (why : String) : IO Unit := unless ok do throw (IO.userError why)

def checked (result : Runtime.Result α) : IO α := IO.ofExcept (result.mapError toString)

def awaitJob (job : Admission α) : IO α := do
  let some task := job | throw (IO.userError "unexpected overload")
  MonadExcept.ofExcept (← IO.wait task)

def Flow.root (f : Flow) (p : Principal) : Store.Root := ⟨p.scope,f.timeline⟩

def Flow.entries (f : Flow) : IO (Array Json) := IO.ofExcept (J.field f.journal "entries")

def Flow.pin (f : Flow) (reg : Resident.Registry) : IO Resident.Pin := do
  let d := field f.journal "definition"
  let some pin := reg.pin? (Public.family f.timeline) (Public.str d "version") | invalid
  let a ← IO.ofExcept (reg.resolve pin)
  check (toJson a.definition == d && a.machine == field f.journal "machine" &&
    a.definition.bindings == field f.journal "bindings") (f.name ++ " registry")
  return pin

def submit (s : Service) (p : Principal) (j : Json) : IO Json := do
  let .ok req := Public.decodeRequest j.compress.toUTF8 | invalid
  let reply ← awaitJob (← s.submit p req)
  check (reply.status == 200) s!"{Public.str j "ref"} {Public.str j "commandId"}: {reply.status}"
  return reply.response

-- The local script provides a provider fact, not an inbox sequence or a
-- replacement effect. Look up the ORIGINAL invoke, including stale generation 1.
private def enqueue (s : Service) (r : Store.Root) (pos : Nat) (cause : Json) : IO Nat := do
  let i ← checked (Runtime.checkIngress cause)
  let some worker := i.worker | invalid
  let .obj obj := i.envelope | invalid
  let outcome := Json.obj ((obj.erase "id").erase "generation")
  let .ok seq ← s.db.write fun db => do
    let #[#[.text effect]] ← db.query "SELECT effect FROM outbox WHERE tenant=? AND environment=?
      AND ref=? AND epoch=1 AND kind='invoke' AND timeline=? AND actor=? AND invocation=?
      AND generation=? AND src=? AND request=?" (r.params ++ #[.text i.timeline,
      ← Store.num (← IO.ofExcept (J.safeNat i.actor)), .text (Public.str i.envelope "id"),
      ← Store.num (← IO.ofExcept (J.counter i.envelope "generation")), .text (Public.str worker "src"),
      ← Store.encode (field worker "request")]) | invalid
    unless ← Store.enqueue db r effect s!"recorded-{pos}" outcome outcome do invalid
    let #[row] ← Store.inputs db r | invalid
    unless row.cause == cause do invalid
    return row.seq
    | throw (IO.userError s!"{r.ref} inbox position {pos}")
  return seq

def internal (s : Service) (r : Store.Root) (pos : Nat) (cause : Json) : IO (Store.Stamp × String) := do
  let recorded := field cause "recorded"
  let op ← if Public.str recorded "kind" == "advance" then
      pure (Trusted.advance (← IO.ofExcept (J.counter recorded "to")))
    else pure (Trusted.deliver (← enqueue s r pos cause))
  let .recorded stamp outcome ← awaitJob (← s.trusted r op)
    | throw (IO.userError s!"{r.ref} trusted position {pos}")
  return (stamp,outcome.name)

-- Used after every history, including timed and socket runs, outside timing.
-- Do not use the final head as a substitute for complete per-position checks.
def readJournal (s : Service) (p : Principal) (f : Flow) : IO Runtime.Journal := do
  let r := f.root p
  let expected ← f.entries
  let pin ← f.pin s.registry
  s.db.read fun db => do
    let some row ← Store.head? db r | invalid
    let a ← Store.artifact db r.toScope row.stamp.profile row.stamp.fingerprint
    let records ← Store.history db r
    let mut j : Runtime.Journal := ⟨a.authored,a.definition,#[⟨row.timeline,-1⟩],#[],#[]⟩
    check (records.size == expected.size && records.size == f.commands.size) (f.name ++ " length")
    for pos in [:records.size], recd in records, want in expected, cmd in f.commands do
      let msg := s!"{f.name} position {pos} r{recd.revision}"
      check (recd.kind == "entry" && recd.position == pos && recd.evidence == want) (msg ++ " evidence")
      let e ← checked (j.verify j.head? pos recd.evidence)
      check (some recd.revision == e.revision && recd.outcome == e.decision.outcome.name) msg
      if let some c := cmd then
        let some saved ← Store.receipt? db r ⟨p.id,c.request⟩ | invalid
        check (saved.status == 200 && saved.response == c.response) (msg ++ " saved receipt")
      j := j.push e
    check (toJson j == f.journal) (f.name ++ " complete journal and definitions")
    let some head := j.head? | invalid
    check (row.stamp == storeStamp ⟨pin,1,j.positions.size-1,j.entries.size-1⟩ &&
      head.snapshot == some row.snapshot && head.projection == some row.projection &&
      row.clock.originMs == 0 && row.clock.tickMs == 1) (f.name ++ " head")
    let changes := (← Store.changes db r.toScope 0).filter (·.item.ref == r.ref)
    let accepted := j.entries.filter (·.decision.outcome == .accepted)
    check (changes.map (·.item.projection) == accepted.filterMap (·.decision.projection)) (f.name ++ " feed")
    let batches ← db.query "SELECT intent FROM outbox WHERE tenant=? AND environment=? AND ref=?
      ORDER BY revision,ordinal" r.params
    let intents ← (accepted.flatMap (·.decision.intents)).mapM fun intent => do return #[← Store.encode intent]
    check (batches == intents && (← Store.timers db r) == row.snapshot.timers) (f.name ++ " work")
    let facts ← db.query "SELECT cause,evidence,consumed_position,reconciliation FROM inbox
      JOIN outbox USING(effect) WHERE tenant=? AND environment=? AND ref=? ORDER BY seq" r.params
    let replies := j.entries.filter fun e => (J.field? e.cause "worker").isSome
    check (facts.size == replies.size) (f.name ++ " inbox count")
    for fact in facts, e in replies do
      let .obj obj := (← checked (Runtime.checkIngress e.cause)).envelope | invalid
      let status := if e.decision.outcome == .accepted then "applied" else "review"
      check (fact == #[← Store.encode e.cause,← Store.encode (Json.obj ((obj.erase "id").erase "generation")),
          ← Store.num e.position,.text status]) s!"{f.name} inbox position {e.position}"
    check ((← db.query "SELECT 1 FROM claims LIMIT 1").isEmpty) "unexpected dispatch"
    return j

private def sandbox (source : Runtime.LocalActor) (j : Runtime.Journal) (f : Flow) : IO Unit := do
  -- Fork Booking earlier than its replay cut so inventory is still pending.
  let rev := if f.name == "booking" then 1 else f.revision
  let point ← checked (j.checkpoint rev)
  let branch ← checked (← (source.fork (toJson rev) (.str ("sandbox/" ++ f.name))).run)
  let inherited ← checked (← (branch.at (toJson rev)).run)
  let start := point.position + 1
  check (branch.sandbox && branch.timeline != source.timeline && inherited.decision == point.decision &&
    toJson (← branch.inspect).entries == toJson (j.entries.extract 0 start) &&
    inherited.pending.size == point.pending.size) (f.name ++ " sandbox prefix")
  if f.name != "order" then check (!point.pending.isEmpty) (f.name ++ " pending")
  for original in point.pending, work in inherited.pending do
    check (work.timeline == branch.timeline && work.timeline != original.timeline &&
      work.actor == original.actor && work.work == original.work) "inherited capture"
    let stale ← checked (← (branch.resolve (toJson original) (json% {kind:"unknown"})).run)
    check (stale.decision.outcome == .stale && stale.revision == some rev &&
      stale.decision.intents.isEmpty && stale.decision.snapshot == point.decision.snapshot) "foreign work"
  -- Simulate the discarded suffix with only its namespace changed. No new
  -- production calls, even when the sandbox itself emits fresh intents.
  for e in j.entries.extract start j.entries.size do
    let cause := e.cause.mergeObj (json% {timeline:$(branch.timeline)})
    let actual ← checked (← (branch.record cause).run)
    check (actual.decision == e.decision) s!"{f.name} sandbox at source position {e.position}"
  discard <| checked (← branch.replay.run)

-- No DB, service, worker or provider capability in this function. The live
-- source listener is a tripwire; LocalActor catches listener errors, so count too.
def offline (j : Runtime.Journal) (f : Flow) : IO Unit := do
  let fromPoint ← checked (j.checkpoint f.revision)
  let interval := json% {"from":$(toJson fromPoint)}
  check (toJson (← checked j.replay) == f.genesis && toJson (← checked (j.replay interval)) == f.suffix)
    (f.name ++ " checked replays")
  let bad := {fromPoint with position := fromPoint.position + 1}
  let .error (.divergence _) := j.replay (json% {"from":$(toJson bad)}) | invalid
  let archive ← checked (← j.archive.run)
  let source ← checked (← (Runtime.importJournal archive).run)
  let calls ← IO.mkRef 0
  let unsub ← source.subscribe (← Runtime.newListener fun _ => do
    calls.modify (· + 1)
    throw (IO.userError "live source dispatch during replay/fork"))
  try
    check (toJson (← checked (← (source.replay interval).run)) == f.suffix) "imported replay"
    sandbox source j f
    if f.name == "booking" then
      -- Receipt-only edit leaves the private decision unchanged. Require
      -- divergence specifically at the cause digest, not a generic error.
      let some last := j.entries[4]? | invalid
      let record := (field last.cause "recorded").mergeObj (json% {receipt:{messageId:"M9"}})
      let changed := {last with cause := last.cause.mergeObj (json% {recorded:$(record)})}
      let tampered := archive.mergeObj (json% {entries:$(toJson (j.entries.set! 4 changed))})
      let .error (.divergence d) ← (Runtime.restore tampered).run | invalid
      check (d.position == 4 && d.path == "/causeDigest") "mail evidence"
    check ((← calls.get) == 0 && toJson (← source.inspect) == f.journal) "live source changed"
  finally unsub

-- This is a host journal boundary, not an extra reprise-local/1 cause.
def migration (s : Service) (p : Principal) : IO Unit := do
  let r : Store.Root := ⟨p.scope,"order/legacy"⟩
  let input := json% {customerId:"C7"}
  discard <| submit s p (json% {v:1,op:"create",ref:$(r.ref),version:"1",commandId:"legacy",input:$(input)})
  let some before ← s.db.read (Store.head? · r) | invalid
  let (_,mapped) ← orderBoundary s.registry r before
  let .recorded stamp .accepted ← awaitJob (← s.trusted r .migrateOrder) | invalid
  check (stamp == storeStamp mapped.stamp) "migration stamp"
  s.evict r
  -- Cold load recomputes v1 genesis, the complete mapping and both checkpoints.
  let some cut ← s.db.read fun db => load db s.registry s.cache r | invalid
  check (cut.head.accepted == mapped.accepted) "migration checkpoint"
  let .invalid ← awaitJob (← s.trusted r .migrateOrder) | invalid
  let pay := json% {type:"PAYMENT_RECEIVED"}
  discard <| submit s p (json% {v:1,op:"send",ref:$(r.ref),epoch:"1",expectedRevision:"1",commandId:"pay",event:$(pay)})
  let replayed ← IO.ofExcept (mapped.send pay)
  s.db.read fun db => do
    let #[_,boundary,next] ← Store.history db r | invalid
    for row in [before,cut.row] do
      let a ← Store.artifact db r.toScope row.stamp.profile row.stamp.fingerprint
      let some pin := s.registry.pin? "Order" a.definition.version | invalid
      let live ← IO.ofExcept (s.registry.resolve pin)
      check (a.authored == live.machine && toJson a.definition == toJson live.definition) "migration pins"
    check (boundary.kind == "order-1-to-2" && next.kind == "entry" && next.evidence == toJson replayed.entry)
      "migration suffix"

end Parity
