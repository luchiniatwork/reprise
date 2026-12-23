/- Directory and feed store the public host projection, not the private head. -/
import StoreBase

open Lean Reprise.Sqlite
namespace Reprise.Host.Store

structure Item where
  ref : String
  epoch : Nat
  projection : Projection
  deriving BEq

structure Change where
  seq : Nat
  before : Option Projection
  item : Item

/-- Sequence numbers belong to one scope. No feed pruning in schema 2. -/
def highWater (db : Connection) (s : Scope) : IO Nat := do
  let #[#[n]] ← db.query "SELECT coalesce(max(seq),0) FROM feed WHERE tenant=? AND environment=?"
    s.params | invalid
  nat n

def changes (db : Connection) (s : Scope) (after : Nat) (count := 100) : IO (Array Change) := do
  let rows ← db.query "SELECT seq,before_projection,ref,epoch,projection FROM feed
    WHERE tenant=? AND environment=? AND seq>? ORDER BY seq LIMIT ?"
    (s.params ++ #[← num after,← num count])
  rows.mapM fun row => do
    let #[seq,prior,.text ref,epoch,p] := row | invalid
    let before ← if prior == .null then pure none else some <$> decode prior
    return ⟨← nat seq,before,⟨ref,← nat epoch,← decode p⟩⟩

private def readItems (rows : Rows) : IO (Array Item) := rows.mapM fun row => do
  let #[.text ref,epoch,p] := row | invalid
  return ⟨ref,← nat epoch,← decode p⟩

def item? (db : Connection) (root : Root) : IO (Option Item) := do
  let items ← readItems (← db.query "SELECT ref,epoch,projection FROM directory
    WHERE tenant=? AND environment=? AND ref=?" root.params)
  return items[0]?

/-- Keyset scan of the entire historical directory, not just rows in the last
    window. Apply filter and authorization across batches before limiting. -/
def scanAt (db : Connection) (s : Scope) (cut : Nat) (afterRef := "") (count := 100) : IO (Array Item) := do
  if cut > (← highWater db s) then invalid
  readItems (← db.query "SELECT f.ref,f.epoch,f.projection FROM feed f
    WHERE f.tenant=? AND f.environment=? AND f.ref>? AND f.seq=(SELECT max(g.seq) FROM feed g
      WHERE g.tenant=f.tenant AND g.environment=f.environment AND g.ref=f.ref AND g.seq<=?)
    ORDER BY f.ref LIMIT ?" (s.params ++ #[.text afterRef,← num cut,← num count]))

structure Filter where
  machine : String
  version : Option String := none
  state : Option String := none
  tag : Option String := none
  dimension : Option (String × String) := none

/-- Current indexed candidates in the reader's cut. `count` is a scan batch,
    NOT the protocol limit: continue after hidden rows until the window fills. -/
def candidates (db : Connection) (s : Scope) (f : Filter) (afterRef := "") (count := 100) :
    IO (Array Item) := do
  let mut sql := "SELECT ref,epoch,projection FROM directory WHERE tenant=? AND environment=?
    AND machine=? AND ref>?"
  let mut args := s.params ++ #[.text f.machine,.text afterRef]
  if let some v := f.version then
    sql := sql ++ " AND version=?"
    args := args.push (.text v)
  let fields := [f.state.map ("state", ·), f.tag.map ("tag", ·),
    f.dimension.map (fun (key,value) => ("view." ++ key,value))]
  for (field,value) in fields.filterMap id do
    sql := sql ++ " AND ref IN (SELECT ref FROM dimensions WHERE tenant=? AND environment=?
      AND machine=? AND field=? AND value=?)"
    args := args ++ s.params ++ #[.text f.machine,.text field,.text value]
  readItems (← db.query (sql ++ " ORDER BY ref LIMIT ?") (args.push (← num count)))

/-- Only called for a newly accepted decision or verified host boundary. -/
def indexChange (db : Connection) (root : Root) (epoch : Nat) (before : Option Projection)
    (p : Projection) : IO Nat := do
  let e ← num epoch
  let data ← encode p
  if ← fenced db root then
    -- Only the checked recovery boundary at the current phase may publish.
    let #[#[record]] ← db.query "SELECT j.evidence FROM recovery r JOIN journal j
      USING(tenant,environment,ref,position,revision) WHERE tenant=? AND environment=? AND ref=?
      AND r.epoch=? AND r.revision=? AND j.kind='booking-recovery' AND j.outcome='accepted'"
      (root.params ++ #[e,← num p.revision]) | invalid
    let j ← decode record
    unless Runtime.field j "prior" == toJson before && Runtime.field j "visible" == toJson p do invalid
  exec db "INSERT INTO directory VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant,environment,ref)
    DO UPDATE SET machine=excluded.machine,version=excluded.version,epoch=excluded.epoch,
    projection=excluded.projection" (root.params ++ #[.text p.machine,.text p.version,e,data])
  exec db "DELETE FROM dimensions WHERE tenant=? AND environment=? AND ref=?" root.params
  let add := fun field value => exec db "INSERT INTO dimensions VALUES(?,?,?,?,?,?)"
    (root.params ++ #[.text p.machine,.text field,.text value])
  for path in p.paths do add "state" path
  for tag in p.tags do add "tag" tag
  -- v1 has exactly two indexed view dimensions, both non-null strings.
  let key := match p.machine with
    | "booking" => some "showId"
    | "Order" => some "customerId"
    | _ => none
  if let some k := key then
    let some (.str value) := p.view.get? k | invalid
    add ("view." ++ k) value
  let seq := (← highWater db root.toScope) + 1
  let prior ← match before with | some b => encode b | none => pure Value.null
  exec db "INSERT INTO feed VALUES(?,?,?,?,?,?,?,?)" (root.toScope.params ++
    #[← num seq,.text root.ref,e,← num p.revision,prior,data])
  return seq

structure Audience where
  scope : Scope
  principal : String
  policy : String
  view : String
  operation : String
  target : Json
  windowSize : Nat

private def Audience.params (a : Audience) : IO Params := do
  return a.scope.params ++ #[.text a.principal,.text a.policy,.text a.view,.text a.operation,
    ← encode a.target,← num a.windowSize]

structure Cursor where
  cut : Nat
  afterRef : String := ""
  deriving BEq

/-- The caller supplies a fresh, unguessable handle. Never update or rebind it. -/
def saveCursor (db : Connection) (token : String) (a : Audience) (c : Cursor) : IO Unit := do
  unless token.startsWith (if a.operation == "find" then "p_" else "f_") &&
      c.cut <= (← highWater db a.scope) do invalid
  exec db "INSERT INTO cursors VALUES(?,?,?,?,?,?,?,?,?,?,?)"
    (#[.text token] ++ (← a.params) ++ #[← num c.cut,.text c.afterRef])

def cursor? (db : Connection) (token : String) (a : Audience) : IO (Option Cursor) := do
  match ← db.query "SELECT cut,after_ref FROM cursors WHERE token=? AND tenant=? AND environment=?
    AND principal=? AND policy=? AND view=? AND operation=? AND target=? AND window_size=?"
    (#[.text token] ++ (← a.params)) with
  | #[] => return none
  | #[#[cut,.text ref]] => return some ⟨← nat cut,ref⟩
  | _ => invalid

end Reprise.Host.Store
