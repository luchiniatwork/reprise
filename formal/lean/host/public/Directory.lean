import Authority

open Lean Reprise.Sqlite
namespace Reprise.Host.Public

structure Context where
  service : Commit.Service
  auth : Authority

def itemJson (x : Store.Item) : Json :=
  let p := x.projection
  json% {"ref":$(x.ref),"epoch":$(toString x.epoch),"revision":$(toString p.revision),
    "machine":$(p.machine),"version":$(p.version),"status":$(p.status),
    "value":$(p.value),"paths":$(p.paths),"tags":$(p.tags),"view":$(p.view)}

def itemsJson (items : Array Store.Item) : Json := .arr (items.map itemJson)

def audience (i : Identity) (j : Json) : Store.Audience :=
  let p := i.principal
  let direct := str j "op" == "subscribe"
  ⟨p.scope,p.id,p.generation,"1",str j "op",Runtime.field j (if direct then "ref" else "filter"),
   if direct then 1 else limit j⟩

def Context.record (c : Context) (i : Identity) (j : Json) (outcome : String) : IO Unit := do
  let p := i.principal
  let cause := json% {"commandId":$(str j "commandId"),"event":$(str (Runtime.field j "event") "type"),
    "family":$(str (Runtime.field j "filter") "machine")}
  let .ok () ← c.service.db.write fun db =>
    Store.audit db ⟨p.scope,str j "ref"⟩ p.id ("public:" ++ str j "op") cause outcome
    | Store.invalid

/-- Hard lifetime admission cap, not an eviction policy. No forgotten receipts
    or hidden pruning of feed history. The count and insert share a writer. -/
def Context.save (c : Context) (i : Identity) (j : Json) (cursor : Store.Cursor) : IO (Option String) := do
  let a := audience i j
  let token := (if a.operation == "find" then "p_" else "f_") ++ (← nonce)
  let .ok result ← c.service.db.write fun db => do
    let #[#[n]] ← db.query "SELECT count(*) FROM cursors" | Store.invalid
    if (← Store.nat n) ≥ 100000 then return none
    unless ← c.auth.live i do Store.invalid
    Store.saveCursor db token a cursor
    return some token
    | Store.invalid
  return result

def matchesFilter (f : Store.Filter) (p : Projection) : Bool :=
  p.machine == f.machine && f.version.all (· == p.version) &&
    f.state.all p.paths.contains && f.tag.all p.tags.contains &&
    f.dimension.all (fun (k,v) => p.view.get? k == some (.str v))

/-- One reader cut. Continue past invisible candidates, never silently truncate
    at a private scan boundary. Fail closed on scan budget exhaustion. -/
def window (db : Connection) (i : Identity) (f : Store.Filter)
    (count : Nat) (cut : Option Nat := none) (start := "") : IO (Array Store.Item) := do
  let mut rows := #[]
  let mut last := start
  for _ in [:128] do
    let batch ← match cut with
      | none => Store.candidates db i.principal.scope f last 64
      | some n => Store.scanAt db i.principal.scope n last 64
    for x in batch do
      last := x.ref
      if i.visible x && matchesFilter f x.projection then
        rows := rows.push x
        if rows.size == count then return rows
    if batch.size < 64 then return rows
  Store.invalid

def current? (db : Connection) (i : Identity) (ref : String) : IO (Option Store.Item) := do
  let some row ← Store.item? db ⟨i.principal.scope,ref⟩ | return none
  return if i.visible row then some row else none

/-- In schema 1 scoped feed sequences start at 1 and have no retention gaps.
    A missing historical row invalidates reconstruction even before the cut. -/
def intact (db : Connection) (s : Store.Scope) (high : Nat) : IO Bool := do
  let #[#[n]] ← db.query "SELECT count(*) FROM feed WHERE tenant=? AND environment=?"
    s.params | Store.invalid
  return (← Store.nat n) == high

private def find (c : Context) (i : Identity) (j : Json) : IO Store.Reply := do
  let some f := filter? (Runtime.field j "filter") | Store.invalid
  unless i.discover f do return forbidden
  let a := audience i j
  let token := str j "page"
  let result ← c.service.db.read fun db => do
    let high ← Store.highWater db a.scope
    if token.isEmpty then
      return some (high,← window db i f (a.windowSize+1))
    let some page ← Store.cursor? db token a | return none
    if page.cut > high || !(← intact db a.scope high) then return none
    return some (page.cut,← window db i f (a.windowSize+1) (some page.cut) page.afterRef)
  let some (cut,rows) := result | return failure 400 "invalidPage"
  let items := rows.take a.windowSize
  let mut next := Json.null
  if rows.size > a.windowSize then
    let some last := items.back? | Store.invalid
    let some t ← c.save i j ⟨cut,last.ref⟩ | return Commit.unavailable
    next := .str t
  return ⟨200,json% {"v":1,"op":"page","items":$(itemsJson items),"next":$(next)}⟩

private def execute (c : Context) (i : Identity) (j : Json) : IO Store.Reply := do
  unless ← c.auth.live i do return unauthenticated
  match str j "op" with
  | "get" =>
    let some x ← c.service.db.read (current? · i (str j "ref")) | return missing
    return ⟨200,json% {"v":1,"op":"actor","item":$(itemJson x)}⟩
  | "find" => find c i j
  | "create" | "send" =>
    let some t ← c.service.submit i.principal j | return Commit.unavailable
    let .ok reply ← IO.wait t | return Commit.unknownCommit
    return reply
  | _ => Store.invalid

/-- Run on an application task, never on the socket thread. -/
def Context.post (c : Context) (i : Identity) (bytes : ByteArray) : IO Store.Reply := do
  let decoded := decodeRequest bytes
  if let .error err := decoded then
    c.record i (json% {"op":"malformed"}) "invalid"
    return err
  let .ok j := decoded | Store.invalid
  try
    let reply ← execute c i j
    let label := if reply.status == 200 then str reply.response "outcome" else str reply.response "code"
    c.record i j (if label.isEmpty then "ok" else label)
    return reply
  catch _ =>
    return if ["create","send"].contains (str j "op") then Commit.unknownCommit else Commit.unavailable

end Reprise.Host.Public
