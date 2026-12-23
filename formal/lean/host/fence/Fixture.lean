import Workers

/-! Disposable in-process Booking fixture. No network grants or command parser. -/
open Lean (Json toJson)
namespace Reprise.Host.FenceFixture
open Store (invalid)

def root (id : String) : Store.Root := ⟨⟨"t","test"⟩,"booking/" ++ id⟩
def booking := root "b42"
def reserved := root "reserved"
def operator : Commit.Principal := ⟨booking.toScope,"operator","session","generation-1"⟩

def wait (job : Commit.Admission α) : IO α := do
  let some t := job | invalid
  MonadExcept.ofExcept (← IO.wait t)

def check (ok : Bool) (label : String) : IO Unit := unless ok do throw (IO.userError label)

def start (dir : String) (clock : IO Nat) (live : IO Bool := pure true)
    (tests : Commit.TestHooks := {}) : IO Commit.Service := do
  let policy : Commit.Policy := {
    check := fun _ _ _ => return if ← live then .granted else .forbidden
    observe := fun _ _ _ => live }
  Commit.Service.start (dir ++ "/actors.sqlite") "examples" policy {
    clock := .live 1000 clock, tests, adapterFor := Workers.adapterFor
    rewind := fun p r => do return (← live) && p.id == operator.id && r.toScope == operator.scope }

def manual (s : Commit.Service) (dir : String) (clock : IO Nat) (settings : Workers.Settings := {}) :
    IO Workers.Service :=
  Workers.start s (dir ++ "/provider.sqlite") {settings with manual := true, nowMs := clock}

def command (s : Commit.Service) (request : Json) : IO Store.Reply := do
  wait (← s.submit operator request)

def create (r : Store.Root) : Json := json% {v:1,op:"create",ref:$(r.ref),version:"1",commandId:"start",
  input:{showId:"S9",customerId:"C7"}}

def send (r : Store.Root) (revision : Nat) (id : String) (event : Json) : Json :=
  json% {v:1,op:"send",ref:$(r.ref),epoch:"1",expectedRevision:$(toString revision),commandId:$(id),event:$(event)}

def confirm (r : Store.Root) := send r 2 "confirm" (json% {type:"CONFIRM"})

def committed (s : Commit.Service) (request : Json) : IO Unit := do
  let reply ← command s request
  check (Runtime.field reply.response "outcome" == .str "committed") "expected committed event"

def reserve (s : Commit.Service) (r : Store.Root) : IO Unit := do
  committed s (create r)
  committed s (send r 0 "reserve" (json% {type:"RESERVE",seatId:"A1"}))

/-- With no competing work, drive the actual simulator to r4 (or r2). -/
def stage (s : Commit.Service) (w : Workers.Service) (r : Store.Root) (mail := true) : IO Unit := do
  reserve s r
  w.step
  if mail then
    committed s (confirm r)
    w.step
  let some h ← s.db.read (Store.head? · r) | invalid
  check (h.stamp.revision == (if mail then 4 else 2)) "fixture did not settle"

def offer (s : Commit.Service) (r : Store.Root) : IO Commit.Offer := do
  let .ready o ← wait (← s.previewRewind operator r) | throw (IO.userError "expected ready preview")
  return o

def approve (s : Commit.Service) (r : Store.Root) (o : Commit.Offer) (id := "rewind") : IO Store.Reply := do
  wait (← s.approveRewind operator r id o)

def fence (s : Commit.Service) (r : Store.Root) : IO Unit := do
  let o ← offer s r
  let reply ← approve s r o
  check (reply == ⟨200,o.approval.response "rewind"⟩) "fence failed"

/-- 4.3 handoff. Ready to stop and reopen; the last operation does not pump. -/
def seed (s : Commit.Service) (w : Workers.Service) : IO Unit := do
  stage s w booking
  stage s w reserved false
  fence s booking
  fence s reserved

end Reprise.Host.FenceFixture
