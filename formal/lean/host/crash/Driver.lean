/- Private test entry point. Only the parent process can select a barrier.
   No handler, trusted operation or fault selector is added to the wire. -/
import Native

open Lean Reprise.Host

private def say (line : String) : IO Unit := do
  IO.println line
  (← IO.getStdout).flush

private def booking : Store.Root := ⟨⟨"acme","test"⟩,"booking/b42"⟩

private def duplicates (w : Workers.Service) : IO Unit := do
  let key ← Store.effectId booking 1 1 0 0
  let receipt := json% {kind:"done",result:{reservationId:"R7"},receipt:{reservationId:"R7"}}
  let callback := fun answer => w.callback booking key Workers.resultEvent answer
  for _ in [:2] do
    if ← callback receipt then Store.invalid
    if ← callback (json% {kind:"unknown"}) then Store.invalid

private def controls (w : Workers.Service) (now : IO.Ref Nat) (armed : IO.Promise Unit) : IO Unit := do
  let input ← IO.getStdin
  repeat
    match ← input.getLine with
    | "arm\n" => armed.resolve ()
    | "step\n" => w.step
    | "due\n" => now.set 12000 -- origin 1000, tick 11
    | "review\n" => w.requestLookup booking (← Store.effectId booking 1 1 0 0)
    | "duplicates\n" => duplicates w
    | "end\n" => say "end"; return
    | _ => Store.invalid
    say "ok"

private def run (state point mode : String) (start : Nat) : IO Unit := do
  let armed ← IO.Promise.new
  let now ← IO.mkRef start
  let barrier := fun (name : String) => do
    if name == point && (← IO.hasFinished armed.result?) then
      say ("blocked " ++ name)
      -- Never release this callback. The harness must observe SIGKILL, not
      -- a rollback, exception, EOF or graceful shutdown from the driver.
      let never : IO.Promise Unit ← IO.Promise.new
      discard <| IO.wait never.result?
      never.resolve () -- keep the promise alive across the wait
      Store.invalid
  let tests : Commit.TestHooks := {
    prepared := fun _ name => barrier ("prepared." ++ name)
    beforeCommit := fun _ name => barrier ("beforeCommit." ++ name)
    afterCommit := fun _ name => barrier ("afterCommit." ++ name)
  }
  let settings : Workers.Settings := {
    manual := true, nowMs := now.get, leaseMs := 100
    hook := fun name _ _ => barrier name
    simulate := fun _ lookup => pure <| if mode == "ambiguous" then
      if lookup then .unavailable else .lostReply
      else .normal
  }
  Native.withHost state (workers := settings) (tests := tests) fun s a w => do
    let task ← IO.asTask (controls w now armed) (prio := .dedicated)
    Public.serve s a Native.listening
    MonadExcept.ofExcept (← IO.wait task)

def main (args : List String) : IO Unit := do
  let [state,point,mode,ms] := args | Store.invalid
  let some start := ms.toNat? | Store.invalid
  run state point mode start
