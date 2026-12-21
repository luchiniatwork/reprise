import Std.Sync.Channel

namespace Reprise.Sqlite

/-- Constructor order and payloads are shared with sqlite.c. -/
inductive Value where
  | null
  | integer (n : Int64)
  | text (s : String)
  | blob (bytes : ByteArray)
  deriving BEq

abbrev Rows := Array (Array Value)

private opaque Handle : NonemptyType
/-- Borrow only during the submitted callback. Never send this to another task. -/
def Connection := Handle.type

@[extern "reprise_sqlite_runtime"] opaque runtime : IO String
@[extern "reprise_sqlite_open"] private opaque openDb (path : @& String) (reader : Bool) : IO Connection
@[extern "reprise_sqlite_close"] private opaque closeDb (db : @& Connection) : IO Unit
@[extern "reprise_sqlite_active"] private opaque active (db : @& Connection) : IO Bool
@[extern "reprise_sqlite_run"] private opaque run (db : @& Connection) (sql : @& String)
  (args : @& Array Value) (internal : Bool) : IO Rows

/-- One trusted statement. Bind all data. Use RETURNING for conditional writes. -/
def Connection.query (db : Connection) (sql : String) (args : Array Value := #[]) : IO Rows :=
  run db sql args false

private def configure (db : Connection) (reader : Bool) : IO Unit := do
  let pragma := fun sql => run db sql #[] true
  let journal := if reader then "PRAGMA journal_mode" else "PRAGMA journal_mode=WAL"
  unless (← pragma journal) == #[#[.text "wal"]] do throw <| IO.userError "SQLite requires WAL"
  discard <| pragma "PRAGMA synchronous=FULL"
  unless (← pragma "PRAGMA synchronous") == #[#[.integer 2]] do
    throw <| IO.userError "SQLite requires synchronous FULL"
  discard <| pragma "PRAGMA foreign_keys=ON"
  unless (← pragma "PRAGMA foreign_keys") == #[#[.integer 1]] do
    throw <| IO.userError "SQLite requires foreign keys"

private def transaction (db : Connection) (reader : Bool) (body : Connection → IO α) : IO α := do
  let control := fun sql => discard <| run db sql #[] true
  -- Never continue an earlier transaction, even after a rollback error.
  control (if reader then "BEGIN" else "BEGIN IMMEDIATE")
  try
    let result ← body db
    control "COMMIT"
    return result
  catch err =>
    -- Some SQLite errors already rolled back. Propagate commit failures too;
    -- the caller must reconcile an uncertain outcome against durable records.
    if ← active db then control "ROLLBACK"
    throw err

private abbrev Job := Connection → BaseIO Unit

/-- One FIFO, one dedicated task, one connection. Use one writer per database. -/
structure Worker where
  private queue : Std.CloseableChannel Job
  private task : Task (Except IO.Error Unit)
  private reader : Bool

private def serve (path : String) (reader : Bool) (queue : Std.CloseableChannel Job)
    (ready : IO.Promise (Except IO.Error Unit)) : IO Unit := do
  try
    let db ← openDb path reader
    try
      configure db reader
      ready.resolve (.ok ())
      while let some job ← queue.sync.recv do job db
    finally
      closeDb db
  catch err =>
    ready.resolve (.error err)
    throw err

/-- Call during startup. Start the writer before opening independent readers. -/
def Worker.start (path : String) (reader := false) (capacity := 64) : IO Worker := do
  if capacity == 0 then throw <| IO.userError "SQLite requires positive queue capacity"
  let queue ← Std.CloseableChannel.new (some capacity)
  let ready ← IO.Promise.new
  let task ← IO.asTask (prio := .dedicated) (serve path reader queue ready)
  if let .error err ← IO.wait ready.result! then
    discard <| IO.wait task
    throw err
  return ⟨queue, task, reader⟩

/-- Nonblocking admission. Full/closed queues throw before admission. The task
resolves only after commit or error handling. Disconnect does not cancel work. -/
def Worker.submit (w : Worker) (body : Connection → IO α) : IO (Task (Except IO.Error α)) := do
  let reply ← IO.Promise.new
  let reader := w.reader
  let accepted ← w.queue.trySend fun db => do
    reply.resolve (← (transaction db reader body).toBaseIO)
  unless accepted do throw <| IO.userError "SQLite queue full or closed"
  return reply.resultD (.error <| IO.userError "SQLite worker stopped")

/-- Stop accepting jobs, drain, join and report close failures. -/
def Worker.stop (w : Worker) : IO Unit := do
  discard <| w.queue.close.toBaseIO
  MonadExcept.ofExcept (← IO.wait w.task)

end Reprise.Sqlite
