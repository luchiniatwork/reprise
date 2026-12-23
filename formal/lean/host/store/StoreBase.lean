/- Install schema 2 only in an empty store. Never migrate an existing catalog. -/
import Sqlite
import Reprise.Runtime
import Std.Sync.Mutex

open Lean Reprise.Sqlite
namespace Reprise.Host.Store

structure Scope where
  tenant : String
  environment : String
  deriving BEq, ToJson

structure Root extends Scope where
  ref : String
  deriving BEq, ToJson

structure Stamp where
  epoch : Nat
  revision : Nat
  position : Nat
  profile : String
  fingerprint : String
  deriving BEq, ToJson, FromJson

/-- Logical tick zero is the trusted Unix millisecond origin, not process start. -/
structure Clock where
  originMs : Nat
  tickMs : Nat
  deriving BEq, ToJson, FromJson

structure Head where
  stamp : Stamp
  timeline : String
  snapshot : Snapshot
  projection : Projection
  clock : Clock
  deriving BEq, ToJson, FromJson

structure Artifact where
  authored : Json
  definition : Definition

abbrev Params := Array Value

def Scope.params (s : Scope) : Params := #[.text s.tenant, .text s.environment]
def Root.params (r : Root) : Params := r.toScope.params.push (.text r.ref)

def invalid : IO α := throw (IO.userError "Invalid store data")
private def lostMessage := "Store condition lost"
def lost : IO α := throw (IO.userError lostMessage)

def num (n : Nat) : IO Value := do
  if n > maxSafe then invalid else return .integer (.ofInt n)

def nat : Value → IO Nat
  | .integer i => do
    if i < 0 || i.toInt.toNat > maxSafe then invalid else return i.toInt.toNat
  | _ => invalid

def canonical (j : Json) : IO String := do
  let .ok bytes := J.canonical j | invalid
  return bytes

def encode [ToJson α] (data : α) : IO Value := do return .text (← canonical (toJson data))

def decode [FromJson α] : Value → IO α
  | .text s => do
    let .ok a := Json.parse s >>= fromJson? | invalid
    return a
  | _ => invalid

def exec (db : Connection) (sql : String) (args : Params := #[]) : IO Unit :=
  discard (db.query sql args)

/-- Never return a normal value on a failed condition: that would commit prior writes. -/
def conditional (db : Connection) (sql : String) (args : Params) : IO Unit := do
  unless (← db.query sql args) == #[#[.integer 1]] do lost

private def schema := ((include_str "schema.sql").splitOn ";").map (·.trimAscii.toString)
  |>.filter (!·.isEmpty)

private def install (db : Connection) : IO Unit := do
  let objects := db.query "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid"
  if (← objects).isEmpty then
    for sql in schema do exec db sql
    exec db "INSERT INTO store_version VALUES(1,2)"
  unless (← objects) == (schema.map fun sql => #[Value.text sql]).toArray &&
      (← db.query "SELECT singleton,version FROM store_version") == #[#[.integer 1,.integer 2]] do
    throw (IO.userError "Unsupported Reprise database schema")

/-- One check under exclusive host ownership before opening admission. Each
    accepted journal entry (including migration) contributes exactly one row
    numbered from 1. max alone misses tail loss; count alone misses gaps. -/
private def damagedFeeds (db : Connection) : IO (Array Scope) := do
  let rows ← db.query "WITH committed AS (
      SELECT tenant,environment,count(*) AS expected FROM journal
      WHERE outcome='accepted' GROUP BY tenant,environment
    ), actual AS (
      SELECT tenant,environment,count(*) AS present,max(seq) AS high FROM feed
      GROUP BY tenant,environment
    )
    SELECT tenant,environment FROM committed FULL JOIN actual USING(tenant,environment)
    WHERE expected IS NOT present OR present IS NOT high"
  rows.mapM fun row => do
    let #[.text tenant,.text environment] := row | invalid
    return ⟨tenant,environment⟩

structure Database where
  private writer : Worker
  private readers : Array Worker
  private next : Std.Mutex Nat
  private damaged : Array Scope

def Database.intact (d : Database) (s : Scope) : Bool := !d.damaged.contains s

private def stopAll (workers : Array Worker) : IO Unit := do
  let mut failed := false
  for w in workers do
    if let .error _ ← w.stop.toBaseIO then failed := true
  if failed then throw (IO.userError "SQLite shutdown failed")

def Database.start (path : String) (readerCount := 2) (capacity := 64) : IO Database := do
  if readerCount == 0 || readerCount > 16 || capacity == 0 || capacity > 4096 then invalid
  let writer ← Worker.start path false capacity
  let readers ← IO.mkRef #[]
  try
    let damaged ← MonadExcept.ofExcept (← IO.wait (← writer.submit fun db => do
      install db
      damagedFeeds db))
    for _ in [:readerCount] do
      let w ← Worker.start path true capacity
      readers.modify (·.push w)
    return ⟨writer, ← readers.get, ← Std.Mutex.new 0, damaged⟩
  catch e =>
    stopAll ((← readers.get).push writer)
    throw e

def Database.stop (d : Database) : IO Unit := stopAll (d.readers.push d.writer)

def Database.submitRead (d : Database) (f : Connection → IO α) : IO (Task (Except IO.Error α)) := do
  let i ← d.next.atomically do
    let i ← get
    set ((i + 1) % d.readers.size)
    return i
  let some reader := d.readers[i]? | invalid
  reader.submit f

def Database.read (d : Database) (f : Connection → IO α) : IO α := do
  MonadExcept.ofExcept (← IO.wait (← d.submitRead f))

inductive Failure where
  | retry
  | unavailable (error : IO.Error)
  | unknownCommit (error : IO.Error)

/-- The flag changes only on normal return, immediately before Worker attempts COMMIT.
    A commit error (including failed confirmation) is conservatively ambiguous. -/
def Database.submit (d : Database) (f : Connection → IO α) : IO (Task (Except Failure α)) := do
  let committing ← IO.mkRef false
  try
    let t ← d.writer.submit fun db => do
      let a ← f db
      committing.set true
      return a
    BaseIO.mapTask (sync := true) (fun result => do
      match result with
      | .ok a => return .ok a
      | .error e =>
        if ← committing.get then return .error (.unknownCommit e)
        if let .userError message := e then
          if message == lostMessage then return .error .retry
        return .error (.unavailable e)) t
  catch e => return Task.pure (.error (.unavailable e))

def Database.write (d : Database) (f : Connection → IO α) : IO (Except Failure α) := do
  IO.wait (← d.submit f)

def Stamp.params (s : Stamp) : IO Params := do
  return #[← num s.epoch, ← num s.revision, ← num s.position, .text s.profile, .text s.fingerprint]

private def readStamp : Params → IO Stamp
  | #[e,r,p,.text profile,.text fp] => do return ⟨← nat e, ← nat r, ← nat p, profile, fp⟩
  | _ => invalid

/-- Durable pause, independent of the resident checkpoint and of any worker lease. -/
def fenced (db : Connection) (root : Root) : IO Bool := do
  return !(← db.query "SELECT 1 FROM recovery WHERE tenant=? AND environment=? AND ref=?
    AND phase!='resumed'" root.params).isEmpty

def requireOrdinary (db : Connection) (root : Root) : IO Unit := do
  if ← fenced db root then lost

def stamp? (db : Connection) (root : Root) : IO (Option Stamp) := do
  match ← db.query "SELECT epoch,revision,position,profile,fingerprint FROM heads
    WHERE tenant=? AND environment=? AND ref=?" root.params with
  | #[] => return none
  | #[row] => return some (← readStamp row)
  | _ => invalid

def head? (db : Connection) (root : Root) : IO (Option Head) := do
  match ← db.query "SELECT epoch,revision,position,profile,fingerprint,timeline,snapshot,projection,
    origin_ms,tick_ms FROM heads WHERE tenant=? AND environment=? AND ref=?" root.params with
  | #[] => return none
  | #[#[e,r,p,profile,fp,.text timeline,s,v,origin,tick]] =>
    let stamp ← readStamp #[e,r,p,profile,fp]
    let snapshot : Snapshot ← decode s
    let projection : Projection ← decode v
    unless snapshot.profile == stamp.profile && snapshot.fingerprint == stamp.fingerprint &&
        snapshot.revision == stamp.revision && projection.revision == stamp.revision &&
        snapshot.mail.isEmpty && snapshot.actors.all (·.queue.isEmpty) do invalid
    return some ⟨stamp, timeline, snapshot, projection, ⟨← nat origin, ← nat tick⟩⟩
  | _ => invalid

def artifact (db : Connection) (scope : Scope) (profile fingerprint : String) : IO Artifact := do
  let #[#[source,bindings,compiled]] ← db.query "SELECT authored,bindings,artifact FROM definitions
    WHERE tenant=? AND environment=? AND profile=? AND fingerprint=?"
    (scope.params ++ #[.text profile,.text fingerprint]) | invalid
  let d : Definition ← decode compiled
  unless d.profile == profile && d.fingerprint == fingerprint && (← encode d.bindings) == bindings do invalid
  return ⟨← decode source, d⟩

/-- Trusted compiler output only. Re-registration must match the complete artifact and sources. -/
def register (db : Connection) (scope : Scope) (a : Artifact) : IO Unit := do
  let d := a.definition
  unless d.profile == Reprise.profile do invalid
  let key := scope.params ++ #[.text d.profile,.text d.fingerprint]
  let data := #[Value.text d.id,.text d.version,← encode a.authored,← encode d.bindings,← encode d]
  exec db "INSERT INTO definitions VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(tenant,environment,profile,fingerprint) DO NOTHING" (key ++ data)
  unless (← db.query "SELECT machine,version,authored,bindings,artifact FROM definitions
    WHERE tenant=? AND environment=? AND profile=? AND fingerprint=?" key) == #[data] do invalid

structure Record where
  position : Nat
  revision : Nat
  kind : String
  outcome : String
  evidence : Json

def history (db : Connection) (root : Root) (first := 0) (count := 100) : IO (Array Record) := do
  let rows ← db.query "SELECT position,revision,kind,outcome,evidence FROM journal
    WHERE tenant=? AND environment=? AND ref=? AND position>=? ORDER BY position LIMIT ?"
    (root.params ++ #[← num first,← num count])
  rows.mapM fun row => do
    let #[p,r,.text kind,.text outcome,evidence] := row | invalid
    return ⟨← nat p,← nat r,kind,outcome,← decode evidence⟩

def audit (db : Connection) (root : Root) (principal action : String) (cause : Json)
    (outcome : String) : IO Unit := do
  exec db "INSERT INTO audit(tenant,environment,ref,principal,action,cause,outcome) VALUES(?,?,?,?,?,?,?)"
    (root.params ++ #[.text principal,.text action,← encode cause,.text outcome])

end Reprise.Host.Store
