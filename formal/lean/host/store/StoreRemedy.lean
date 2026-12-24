import StoreWork
import Reprise.Recovery.Execution

open Lean Reprise.Sqlite
namespace Reprise.Host.Store
open Reprise.Recovery.Execution
open Reprise.Runtime (field)

/-- One step of the approved schedule, not a pending kernel invocation. -/
structure Remedy where
  ordinal : Nat
  effect : String
  step : Recovery.Step
  status : String := "pending"
  attempts : Nat := 0
  expires : Nat := 0
  lookup : Bool := false
  terminal : Option Json := none
  reason : Option String := none
  observation : Json := .null

def Remedy.new (r : Root) (revision ordinal : Nat) (step : Recovery.Step) : IO Remedy := do
  return {ordinal, effect := ← effectId r 1 revision 0 0, step}

def Remedy.token (m : Remedy) := s!"remedy/{m.attempts}"
def Remedy.mode (m : Remedy) := if m.lookup then "lookup" else "dispatch"
def Remedy.answer (m : Remedy) := field m.observation "outcome"

def Remedy.lease (m : Remedy) (expiry : Nat) : Remedy :=
  {m with status := "claimed", attempts := m.attempts+1, expires := expiry, lookup := m.status == "lookup"}

/-- Used both when recording a provider observation and when reconstructing
its disposition from the immutable attempt history on disk. -/
def Remedy.observe (m : Remedy) (expired fresh : Bool) (outcome : Json) : Remedy :=
  let verdict := assess m.step m.attempts m.lookup expired fresh m.terminal outcome
  let reason := match verdict with | .review why => some why | _ => none
  let terminal := if [.str "done",.str "error"].contains (field outcome "kind") then some outcome else m.terminal
  let observation := json% {effect:$(m.effect),forward:$(m.step.effect),adapter:$(m.step.src),
    request:$(m.step.request),attempt:$(m.attempts),mode:$(m.mode),expiresMs:$(m.expires),
    expired:$(expired),fresh:$(fresh),outcome:$(outcome)}
  {m with status := verdict.status, reason, terminal, observation}

/-- Reconstruct every claim and fact. Never treat an asserted 'complete'
column or an uncorrelated success as authorization for the next call. -/
def readRemedy (db : Connection) (expected : Remedy) (row : Params) : IO Remedy := do
  let #[ordinal,.text key,.text forward,.text adapter,request,.text status,n,claim,expiry,outcome] := row
    | invalid
  unless (← nat ordinal) == expected.ordinal && key == expected.effect && forward == expected.step.effect &&
      adapter == expected.step.src && request == (← encode expected.step.request) do invalid
  let rows ← db.query "SELECT c.attempt,c.claim,c.expires_ms,c.mode,f.provider_event,f.evidence
    FROM remedy_claims c LEFT JOIN remedy_facts f USING(effect,attempt)
    WHERE c.effect=? ORDER BY c.attempt" #[.text key]
  unless !rows.isEmpty && rows.size == (← nat n) do invalid
  let mut m := expected
  for values in rows do
    let #[attempt,.text token,expires,.text mode,event,data] := values | invalid
    unless m.status == "pending" || m.status == "lookup" do invalid
    m := m.lease (← nat expires)
    unless (← nat attempt) == m.attempts && token == m.token && mode == m.mode && m.expires > 0 do invalid
    if event == .null && data == .null then continue
    let evidence : Json ← decode data
    let .bool expired := field evidence "expired" | invalid
    let .bool fresh := field evidence "fresh" | invalid
    m := m.observe expired fresh (field evidence "outcome")
    unless event == .text m.token && data == (← encode m.observation) do invalid
  let leased := status == "claimed"
  let result ← if status == "complete" || status == "review" then encode m.answer else pure Value.null
  let leaseExpiry ← if leased then num m.expires else pure Value.null
  unless status == m.status && outcome == result && claim == (if leased then .text m.token else .null) &&
      expiry == leaseExpiry do invalid
  return m

end Reprise.Host.Store
