import Native

/-! Test-only scheduling. The listener uses the normal owner lock and policy,
never the offline approval fixture. Only the parent process has the pipe. -/
open Reprise.Host

private def pump (workers : Workers.Service) : IO Unit := do
  let input ← IO.getStdin
  repeat
    match ← input.getLine with
    | "" => return
    | "step\n" => workers.step
    | _ => Store.invalid

def main (args : List String) : IO Unit := do
  let [state] := args | Store.invalid
  Native.withHost state (workers := {manual := true}) fun s a workers => do
    let task ← IO.asTask (pump workers) (prio := .dedicated)
    Public.serve s a Native.listening
    MonadExcept.ofExcept (← IO.wait task)
