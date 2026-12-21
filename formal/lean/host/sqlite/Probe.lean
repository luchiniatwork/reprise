-- Standalone native probe. check.sh builds the imported module outside Lake.
import Sqlite

open Reprise.Sqlite

private def check (ok : Bool) (msg : String) : IO Unit := do
  unless ok do throw <| IO.userError msg

private def join (task : Task (Except IO.Error α)) : IO α := do
  MonadExcept.ofExcept (← IO.wait task)

private def execute (w : Worker) (job : Connection → IO α) : IO α := do
  join (← w.submit job)

private def expectError (action : IO α) (fragment : String) : IO Unit := do
  match ← action.toBaseIO with
  | .error e => check (e.toString.contains fragment) s!"expected {fragment}, got {e}"
  | .ok _ => throw <| IO.userError s!"expected error: {fragment}"

private def text : String := "a' OR 1=1; --" ++ String.singleton '\x00' ++ "雪🍋"
private def bytes := ByteArray.mk #[0, 255, 128, 1, 0]
private def evidence : Array Value :=
  #[.integer (-9223372036854775808), .integer 9223372036854775807, .text text,
    .blob bytes, .null, .blob ByteArray.empty, .text ""]

private def seed (db : Connection) : IO Unit := do
  discard <| db.query "CREATE TABLE probe(k INTEGER PRIMARY KEY, epoch INTEGER, rev INTEGER, fp TEXT, pos INTEGER)"
  discard <| db.query "INSERT INTO probe VALUES(1,1,2,'pin',7)"
  discard <| db.query "CREATE TABLE data(lo INTEGER, hi INTEGER, s TEXT, b BLOB, absent TEXT, empty BLOB, blank TEXT)"
  discard <| db.query "INSERT INTO data VALUES(?,?,?,?,?,?,?)" evidence
  discard <| db.query "CREATE TABLE child(k REFERENCES probe(k) DEFERRABLE INITIALLY DEFERRED)"

private def verify (db : Connection) (rev : Int64) : IO Unit := do
  check ((← db.query "SELECT rev FROM probe") == #[#[.integer rev]]) "unexpected revision"
  check ((← db.query "SELECT * FROM data WHERE s=?" #[.text text]) == #[evidence]) "evidence changed"
  check ((← db.query "SELECT count(*) FROM data") == #[#[.integer 1]]) "leaked data"
  check ((← db.query "SELECT * FROM child").isEmpty) "failed COMMIT not rolled back"

private def cas (db : Connection) (epoch rev pos : Int64) (fp : String) : IO Rows :=
  db.query "UPDATE probe SET rev=rev+1,pos=pos+1 WHERE k=1 AND epoch=? AND rev=? AND pos=? AND fp=? RETURNING rev"
    #[.integer epoch, .integer rev, .integer pos, .text fp]

private def failures (w : Worker) : IO Unit := do
  -- A failed statement, a thrown callback and a deferred COMMIT failure.
  expectError (execute w fun db => do
    discard <| db.query "DELETE FROM data"
    db.query "INSERT INTO probe(k) VALUES (1)") "(1555)"
  expectError (execute w fun db => do
    discard <| db.query "DELETE FROM data"
    throw (α := Unit) <| IO.userError "callback failed") "callback failed"
  expectError (execute w fun db => do
    discard <| db.query "DELETE FROM data"
    db.query "INSERT INTO child VALUES(99)") "(787)"
  -- A callback cannot commit its own writes or continue after auto-rollback.
  expectError (execute w fun db => db.query "COMMIT") "(23)"
  expectError (execute w fun db => do
    expectError (db.query "INSERT OR ROLLBACK INTO probe(k) VALUES(1)") "(1555)"
    db.query "DELETE FROM data") "inactive"
  for sql in ["SELECT ?", "SELECT 1; DELETE FROM data", "SELECT 1.25", "SELECT CAST(x'ff' AS TEXT)",
      "SELECT 1" ++ String.singleton '\x00', "no such SQL"] do
    expectError (execute w fun db => db.query sql) "SQLite statement"
  let escaped ← execute w fun db => pure db
  expectError (escaped.query "SELECT 1") "owner"
  execute w fun db => verify db 2

private def isolation (w reader : Worker) : IO Unit := do
  let entered ← IO.Promise.new (α := Unit)
  let release ← IO.Promise.new (α := Unit)
  let first ← w.submit fun db => do
    check ((← cas db 1 2 7 "pin") == #[#[.integer 3]]) "CAS should win"
    entered.resolve ()
    IO.wait release.result!
  try
    IO.wait entered.result!
    -- One slot is free while the writer is paused. No second job can run yet.
    let second ← w.submit fun db => do
      discard <| db.query "INSERT INTO data(s) VALUES('speculative')"
      for (epoch, rev, pos, fp) in [(1, 2, 7, "pin"), (2, 3, 8, "pin"), (1, 3, 7, "pin"),
                                    (1, 2, 8, "pin"), (1, 3, 8, "other")] do
        check ((← cas db epoch rev pos fp).isEmpty) "stale CAS won"
      throw (α := Unit) <| IO.userError "lost condition"
    expectError (w.submit fun _ => pure ()) "queue full"
    -- Simulated network work on the ordinary task pool, with one pool thread.
    let pulse ← IO.asTask (pure 42 : IO Nat)
    check ((← join pulse) == 42) "pool blocked"
    execute reader fun db => do
      verify db 2
      release.resolve ()
      join first
      verify db 2 -- the pinned snapshot survives a concurrent commit
    expectError (join second) "lost condition"
    execute reader fun db => verify db 3
    expectError (execute reader fun db => db.query "DELETE FROM data") "(8)"
  finally
    release.resolve ()

private def create (path : String) : IO Unit := do
  expectError (Worker.start (path ++ "/missing")) "open"
  expectError (Worker.start ":memory:") "requires WAL"
  let w ← Worker.start path (capacity := 1)
  let last ← try
    execute w seed
    check (← System.FilePath.pathExists (path ++ "-wal")) "missing WAL file"
    failures w
    let reader ← Worker.start path (reader := true)
    try isolation w reader finally reader.stop
    w.submit fun db => verify db 3
  finally
    w.stop
  join last -- shutdown drains admitted jobs
  expectError (w.submit fun _ => pure ()) "closed"
  IO.println "WAL/FULL, bindings, rollback, serialized CAS and independent reader: passed"

def main (args : List String) : IO Unit := do
  IO.println (← runtime)
  match args with
  | ["create", path] => create path
  | ["reopen", path] =>
    let reader ← Worker.start path (reader := true)
    try execute reader fun db => verify db 3 finally reader.stop
    IO.println "fresh-process read-only reopen: passed"
  | _ => throw <| IO.userError "expected create|reopen and a disposable file path"
