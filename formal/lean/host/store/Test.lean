/- Run with check.sh: seed and reopen are separate processes on a disposable schema 2 store. -/
import Store
import Reprise.Core

open Lean hiding Command
open Reprise Reprise.Sqlite Reprise.Host.Store

private def check (ok : Bool) (label : String) : IO Unit := do
  unless ok do throw (IO.userError label)

private def write (d : Database) (f : Connection → IO α) : IO α := do
  match ← d.write f with
  | .ok x => return x
  | .error .retry => throw (IO.userError "Unexpected lost condition")
  | .error (.unavailable e) | .error (.unknownCommit e) => throw e

private def file (path : String) : IO Json := do
  IO.ofExcept (Json.parse (← IO.FS.readFile ("examples/" ++ path ++ ".json")))

private def scope : Scope := ⟨"t'1","dev"⟩
private def root : Root := ⟨scope,"proof/p"⟩
private def order : Root := ⟨scope,"order/o"⟩
-- Exercise the private store without changing the shipped public registry.
private def inventory : Root := ⟨⟨"inventory-tests","dev"⟩,"inventory/i"⟩
private def other : Root := {root with environment := "prod"}
private def clock : Clock := ⟨1000,10⟩
private def create : Command := ⟨"p", json% {"v":1,"op":"create","ref":"proof/p","commandId":"c",
  "version":"1","input":{"issue":"issue"}}⟩
private def reject : Command := ⟨"p", json% {"v":1,"op":"send","ref":"proof/p","commandId":"r",
  "epoch":"1","expectedRevision":"0","event":{"type":"REVIEW","approved":false}}⟩
private def collision : Command := ⟨"q",create.request⟩
private def conflict : Command := ⟨"q",reject.request⟩
private def audience : Audience := ⟨scope,"p","g1","1","watch",json% {"machine":"Order"},50⟩

private def init (name : String) (r : Root) (input : Json) : IO (Runtime.Journal × Bundle) := do
  let machine ← file (name ++ ".machine")
  let options := json% {"timeline":$(r.ref),"machine":$(machine),"input":$(input)}
  let opts ← if name == "proof" then do
      let bindings ← file "proof.bindings"
      pure (options.mergeObj (json% {"bindings":$(bindings)}))
    else pure options
  let .ok j ← (Runtime.createJournal opts).run | invalid
  let some e := j.entries[0]? | invalid
  return (j,{
    root := r, expected := none, entry := e, genesis := some ⟨⟨machine,j.definition⟩,clock⟩,
    adapterFor := fun _ => "renderer-2026"})

private def append (j : Runtime.Journal) (s : Stamp) (cause : Json) (seq : Option Nat := none) :
    IO (Runtime.Journal × Bundle) := do
  let .ok (e,next) := j.append cause | invalid
  return (next,{root, expected := some s, entry := e, inbox := seq})

private def noBuild (_ : Option Stamp) : IO Bundle := throw (IO.userError "Unexpected decision")

private def terminal (d : Database) (c : Command) (code : String) : IO Unit := do
  let r ← write d fun db => applyCommand db root c noBuild
  check (r.written.isNone && r.reply.status == 409 && Runtime.field r.reply.response "code" == .str code) code

private def count (db : Connection) (table : String) (n : Nat) : IO Unit := do
  check ((← db.query ("SELECT count(*) FROM " ++ table)) == #[#[← num n]]) table

private def testOrder (d : Database) : IO Unit := do
  let input := json% {"customerId":"C7"}
  let (_,v1) ← init "protocol/v1/order" order input
  let (_,v2) ← init "order" order input
  let some g := v2.genesis | invalid
  let dec := v2.entry.decision
  let mapped := {dec with
    snapshot := dec.snapshot.map (fun s => {s with revision := 1}),
    projection := dec.projection.map (fun p => {p with revision := 1})}
  let w ← write d fun db => commit db order "host" "seed" v1
  let some cut := w.change | invalid
  let filter : Filter := {machine := "Order", tag := some "open", dimension := some ("customerId","C7")}
  let v2Filter := {filter with version := some "2", state := some "open"}
  let migrate := fun db => migrateOrder db order "host" w.stamp g.artifact mapped
  -- Keep a real reader transaction open while the independent writer commits.
  let ready ← IO.Promise.new
  let release ← IO.Promise.new
  let reader ← d.submitRead fun db => do
    let mark ← try highWater db scope finally ready.resolve ()
    let before ← candidates db scope filter
    discard (IO.wait release.result!)
    check (mark == cut && (← highWater db scope) == cut && before.size == 1 &&
      (← candidates db scope filter) == before && (← candidates db scope v2Filter).isEmpty) "WAL cut"
  discard (IO.wait ready.result!)
  try discard (write d migrate) finally release.resolve ()
  MonadExcept.ofExcept (← IO.wait reader)
  let .error .retry ← d.write migrate | invalid
  write d fun db => do
    let #[item] ← candidates db scope v2Filter | invalid
    check (item.projection.value == #["open.awaitingPayment"]) "indexed state and tag"
    let #[change] ← changes db scope cut | invalid
    check (change.item == item && change.before.any (·.version == "1")) "migration feed"
    saveCursor db "f_fixture" audience ⟨cut,""⟩

private def late := json% {"kind":"done","result":{},"receipt":{"proofId":"late"}}
private def done := json% {"kind":"done","result":{},"receipt":{"proofId":"P8"}}
private def fact := json% {"provider":"A","receipt":{"proofId":"P8"}}

private def seed (d : Database) : IO Unit := do
  let (j,b) ← init "proof" root (Runtime.field create.request "input")
  let install := fun db => applyCommand db root create (fun _ => pure b)
  let .error (.unavailable _) ← d.write (fun db => do
    discard (install db)
    exec db "INSERT INTO store_version VALUES(1,1)") | invalid
  d.read fun db => do
    for t in ["definitions","heads","journal","receipts","audit","directory","dimensions","feed",
        "outbox","work","timers"] do count db t 0
  let .error (.unavailable _) ← d.write (fun db => commit db other "host" "seed" b) | invalid
  let some w := (← write d install).written | invalid
  terminal d collision "exists"
  terminal d {create with request := create.request.mergeObj (json% {"input":{"issue":"new"}})} "idReused"
  let (j,denial) ← append j w.stamp (Runtime.eventCause j.writer (Runtime.field reject.request "event"))
  let denied ← write d fun db => applyCommand db root reject (fun _ => pure denial)
  let some refused := denied.written | invalid
  check (refused.stamp.position == 1 && refused.stamp.revision == 0 && refused.change.isNone &&
    Runtime.field denied.reply.response "reason" == .str "denied") "denial"
  for stale in [w.stamp,{refused.stamp with profile := "wrong"},{refused.stamp with epoch := 2},
      {refused.stamp with fingerprint := "wrong"}] do
    let .error .retry ← d.write (fun db => do
      audit db root "p" "test" .null "must rollback"
      commit db root "host" "test" {denial with expected := some stale}) | invalid
  let first ← effectId root 1 0 1 0
  let second ← effectId root 1 1 2 1
  d.read fun db => do
    count db "audit" 3
    count db "outbox" 1
    count db "feed" 1
    check ((← head? db other).isNone && (← receipt? db other create).isNone &&
      (← highWater db other.toScope) == 0) "wrong scope"
  let .error .retry ← d.write (fun db => claim db other first "wrong" 10) | invalid
  discard (write d fun db => claim db root first "lease" 10)
  write d fun db => expireClaims db 10
  let .error .retry ← d.write (fun db => claim db root first "redispatch" 20) | invalid
  discard (write d fun db => claim db root first "provider-lookup" 20 true)
  let (j,advance) ← append j refused.stamp (Runtime.advanceCause j.writer (toJson 5))
  let advanced ← write d fun db => commit db root "host" "advance" advance
  terminal d conflict "conflict"
  write d fun db => do
    check (← enqueue db root first "e1" late late) "late evidence"
    check (!(← enqueue db root first "e1" late late)) "duplicate evidence"
    check (← enqueue db root second "e1" done fact) "distinct effect"
  let #[a,z] ← d.read (fun db => inputs db root) | invalid
  let (j,stale) ← append j advanced.stamp a.cause a.seq
  let w ← write d fun db => commit db root "host" "delivery" stale
  check (stale.entry.decision.outcome == .stale && w.change.isNone) "late stopped delivery"
  let (_,success) ← append j w.stamp z.cause z.seq
  let .error .retry ← d.write (fun db => do
    discard (commit db root "host" "delivery" success)
    commit db root "host" "delivery" success) | invalid
  d.read fun db => do
    check ((← inputs db root).size == 1 && (← stamp? db root) == some w.stamp &&
      (← highWater db scope) == 2) "lost condition rollback after consumption"
  discard (write d fun db => commit db root "host" "delivery" success)
  testOrder d
  let (_,opening) ← init "inventory" inventory (Json.mkObj [])
  discard (write d fun db => commit db inventory "host" "seed" opening)
  -- Deferred FK failure happens at COMMIT, never during the callback.
  let .error (.unknownCommit _) ← d.write (fun db => do
    exec db "CREATE TABLE fault(id INTEGER REFERENCES store_version DEFERRABLE INITIALLY DEFERRED)"
    exec db "INSERT INTO fault VALUES(2)") | invalid

private def reopen (d : Database) : IO Unit := do
  let result ← write d fun db => applyCommand db root create noBuild
  check (result.written.isNone && Runtime.field result.reply.response "revision" == .str "0") "saved init"
  let refused ← write d fun db => applyCommand db root reject noBuild
  check (refused.written.isNone && Runtime.field refused.reply.response "reason" == .str "denied") "saved refusal"
  terminal d collision "exists"
  terminal d conflict "conflict"
  d.read fun db => do
    let some saved ← head? db inventory | invalid
    let retained ← artifact db inventory.toScope saved.stamp.profile saved.stamp.fingerprint
    let .ok (some tile) := retained.definition.model.lookup? "tiles" (.str "a") | invalid
    check (J.field? tile "title" == some (.str "Amber inlay") &&
      !(toJson saved.snapshot).compress.contains "Amber inlay") "catalog retention"
    let next := Core.step retained.definition saved.snapshot
      (json% {kind:"event",event:{type:"SAVE",points:4}})
    let some current := next.snapshot.bind (·.actor? 0) | invalid
    check (next.outcome == .accepted && current.context.get? "bonus" == some (.int 5) &&
      current.context.get? "players" == current.context.get? "saved") "typed context after restart"
    let some h ← head? db root | invalid
    let a ← artifact db scope h.stamp.profile h.stamp.fingerprint
    check (h.stamp.position == 4 && h.stamp.revision == 2 && h.clock == clock &&
      h.snapshot.timers == (← timers db root) && h.snapshot.timers.any (·.deadline == 10)) "restored timer"
    let rows ← history db root
    check (rows.map (·.outcome) == #["accepted","denied","accepted","stale","accepted"]) "attempts"
    let mut previous := none
    for row in rows do
      let cause := Runtime.field row.evidence "cause"
      let .ok e := Runtime.decide a.definition previous h.timeline row.position cause | invalid
      check ((← encode e) == (← encode row.evidence)) "replay evidence"
      if e.decision.outcome == .accepted then previous := some e.decision
    check ((previous.bind (·.snapshot)) == some h.snapshot) "restored snapshot"
    let #[#[.text "review"],#[.text "applied"]] ← db.query "SELECT reconciliation FROM inbox ORDER BY seq" | invalid
    let #[#[evidence,cause]] ← db.query "SELECT evidence,cause FROM inbox WHERE reconciliation='applied'" | invalid
    let some last := rows.back? | invalid
    check (evidence == (← encode fact) && cause == (← encode (Runtime.field last.evidence "cause"))) "evidence"
    count db "outbox" 3
    count db "claims" 2
    count db "receipts" 4
    check ((← db.query "SELECT kind,adapter,status FROM outbox JOIN work USING(effect) ORDER BY revision,ordinal") ==
      #[#[.text "invoke",.text "renderer-2026",.text "stopped"],
        #[.text "stop",.text "renderer-2026",.text "pending"],
        #[.text "invoke",.text "layout.render@1",.text "complete"]]) "stop and replacement"
    let some c ← cursor? db "f_fixture" audience | invalid
    check ((← cursor? db "f_fixture" {audience with scope := other.toScope}).isNone &&
      (← cursor? db "f_fixture" {audience with policy := "g2"}).isNone) "cursor scope"
    let #[o] ← scanAt db scope c.cut "" 1 | invalid
    check (o.ref == order.ref && o.projection.version == "1") "historical page"
    let #[_,boundary] ← history db order | invalid
    check (boundary.kind == "order-1-to-2" && (J.field? boundary.evidence "before").isSome &&
      (J.field? boundary.evidence "after").isSome) "migration evidence"

private def race (d : Database) : IO Unit := do
  let (h,a) ← d.read fun db => do
    let some h ← head? db root | invalid
    return (h,← artifact db scope h.stamp.profile h.stamp.fingerprint)
  let event := json% {"type":"REVIEW","approved":true}
  let command := fun (id : String) => Command.mk "p" (json% {"v":1,"op":"send","ref":"proof/p",
    "commandId":$(id),"epoch":"1","expectedRevision":"2","event":$(event)})
  let cause := Runtime.eventCause h.timeline event
  let prior : Decision := {outcome := .accepted, snapshot := some h.snapshot, projection := some h.projection}
  let .ok entry := Runtime.decide a.definition prior h.timeline (h.stamp.position+1) cause | invalid
  let bundle : Bundle := {root, expected := some h.stamp, entry}
  let first ← d.submit fun db => applyCommand db root (command "a") (fun _ => pure bundle)
  let second ← d.submit fun db => applyCommand db root (command "b") (fun _ => pure bundle)
  let .ok winner ← IO.wait first | invalid
  let .ok loser ← IO.wait second | invalid
  check (winner.written.any (·.stamp.revision == 3) && loser.written.isNone &&
    Runtime.field loser.reply.response "code" == .str "conflict") "serialized command race"
  let replay ← write d fun db => applyCommand db root (command "a") noBuild
  check (replay.reply == winner.reply && replay.written.isNone) "same key after commit"
  d.read fun db => do
    check ((← history db root).size == 6 && (← timers db root).isEmpty) "exactly one new turn"

private def alter (path : String) (f : Connection → IO Unit) : IO Unit := do
  let w ← Worker.start path
  try MonadExcept.ofExcept (← IO.wait (← w.submit f)) finally w.stop

private def mustReject (path : String) : IO Unit := do
  if let .ok d ← (Database.start path).toBaseIO then
    d.stop
    throw (IO.userError "Accepted unsupported schema")

def main (args : List String) : IO Unit := do
  let [mode,path] := args | invalid
  let d ← Database.start path
  try
    if mode == "seed" then seed d else
      reopen d
      race d
  finally d.stop
  if mode == "reopen" then
    let .error (.unavailable _) ← d.write (fun _ => pure ()) | invalid
    alter path (fun db => exec db "UPDATE store_version SET version=1")
    mustReject path
    alter path fun db => do
      exec db "UPDATE store_version SET version=2"
      exec db "DROP INDEX dimension"
    mustReject path
  IO.println s!"Store {mode} passed"
