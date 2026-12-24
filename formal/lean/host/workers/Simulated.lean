/- Native-only simulation ledger. Build Commit first; see build.sh. -/
import Commit

open Lean Reprise.Sqlite
namespace Reprise.Host.Workers
open Store (Root invalid num nat encode decode exec)

/-- The adapter pin is the full versioned source, as in Commit.Settings. -/
def adapterFor (src : String) : String := src

inductive Simulation where
  | normal | refused | lostReply | unavailable
  deriving BEq

/-- All hooks are private test injection, never derived from a request. -/
structure Settings where
  nowMs : IO Nat := Commit.unixMs
  leaseMs : Nat := 30000
  pollMs : Nat := 50
  manual : Bool := false
  enabled : Root → String → IO Bool := fun _ _ => pure true
  simulate : String → Bool → IO Simulation := fun _ _ => pure .normal
  hook : String → Root → String → IO Unit := fun _ _ _ => pure ()

structure Job where
  root : Root
  effect : String
  original : String
  src : String
  adapter : String
  request : Json
  stop : Bool

def Job.supported (j : Job) : Bool :=
  j.adapter == adapterFor j.src &&
    ["inventory.reserve@1","mail.confirm@1","gate.admit@1","layout.render@1"].contains j.src

namespace Simulated

-- No actor data, credentials or production adapters. A stop seals the original
-- key, even if it arrives before dispatch. Never erase a prior success.
private def schema := "CREATE TABLE simulation_v1 (
  id INTEGER PRIMARY KEY, effect TEXT NOT NULL UNIQUE, adapter TEXT NOT NULL,
  request TEXT NOT NULL, outcome TEXT, stopped_by TEXT UNIQUE
) STRICT"

private def transact (w : Worker) (f : Connection → IO α) : IO α := do
  MonadExcept.ofExcept (← IO.wait (← w.submit f))

def start (path : String) (allowCreate : Bool) : IO Worker := do
  let w ← Worker.start path false 4
  try
    transact w fun db => do
      let rows ← db.query "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL"
      if rows.isEmpty && allowCreate then exec db schema
      else unless rows == #[#[.text schema]] do
        throw (IO.userError "Missing or incompatible simulation ledger")
    return w
  catch e => w.stop; throw e

private def terminal (j : Job) (id : Nat) (refused : Bool) : IO Json := do
  if refused then return json% {kind:"error",error:{code:"REFUSED"}}
  let label := fun (fixture : String) =>
    if j.root.ref == "booking/b42" then fixture else s!"{fixture}-{id}"
  match j.src with
  | "inventory.reserve@1" =>
    let r := json% {reservationId:$(label "R7")}
    return json% {kind:"done",result:$(r),receipt:$(r)}
  | "mail.confirm@1" => return json% {kind:"done",result:{},receipt:{messageId:$(label "M8")}}
  | "inventory.release@1" => return json% {kind:"done",result:{},receipt:$(j.request)}
  | "mail.correct@1" => return json% {kind:"done",result:{},receipt:{messageId:$(label "M9")}}
  | "gate.admit@1" => return json% {kind:"done",result:{},receipt:{admissionId:$(label "G9")}}
  | "layout.render@1" => return json% {kind:"done",result:{},receipt:{proofId:$(label "P1")}}
  | _ => invalid

inductive Answer where
  | receipt (outcome : Json)
  | absent
  | sealed
  | ambiguous

/-- A lookup cannot create a result. A key has at most one terminal observation,
    including confirmed refusal. Even lost replies commit before returning. -/
private def run (w : Worker) (j : Job) (lookup : Bool) (mode : Simulation) : IO Answer := do
  if mode == .unavailable then return .ambiguous
  let answer ← transact w fun db => do
    let key := #[Value.text j.original]
    let req ← encode j.request
    unless lookup do
      exec db "INSERT INTO simulation_v1(effect,adapter,request) VALUES(?,?,?)
        ON CONFLICT(effect) DO NOTHING" (key ++ #[.text j.adapter, req])
    let rows ← db.query "SELECT id,adapter,request,outcome,stopped_by FROM simulation_v1 WHERE effect=?" key
    if rows.isEmpty && lookup then return Answer.absent
    let #[#[id,.text adapter,request,outcome,stop]] := rows | invalid
    unless adapter == j.adapter && request == req do invalid
    if j.stop then
      if stop == .null && lookup then return .absent
      if stop == .null then
        exec db "UPDATE simulation_v1 SET stopped_by=? WHERE effect=?" #[.text j.effect,.text j.original]
      else unless stop == .text j.effect do invalid
    if outcome != .null then return .receipt (← decode outcome)
    if j.stop || stop != .null then return .sealed
    if lookup then invalid
    let result ← terminal j (← nat id) (mode == .refused)
    exec db "UPDATE simulation_v1 SET outcome=? WHERE effect=?" #[← encode result,.text j.original]
    return .receipt result
  return if mode == .lostReply then .ambiguous else answer

def call (w : Worker) (j : Job) (lookup : Bool) (mode : Simulation) : IO Answer := do
  unless j.supported do invalid
  run w j lookup mode

/-- A separate allowlist. The simulator indexes by original, so both keys
are the new remedy key, never the forward invocation it compensates. -/
def remedy (w : Worker) (r : Root) (m : Store.Remedy) (mode : Simulation) : IO Answer := do
  let src := m.step.src
  unless ["inventory.release@1","mail.correct@1"].contains src && m.effect != m.step.effect do invalid
  let j : Job := ⟨r,m.effect,m.effect,src,adapterFor src,toJson m.step.request,false⟩
  run w j m.lookup mode

end Simulated
end Reprise.Host.Workers
