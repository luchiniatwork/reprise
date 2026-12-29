import Reprise.Core

open Lean Reprise

/- Private test driver. Decode trusted compiler output once per batch. Every
   history starts at genesis. There are no checkpoint inputs or dispatchers. -/
private def history (d : Definition) (j : Json) : Except String (Array Decision) := do
  J.members j ["input", "recorded"]
  let mut head := Core.initialize d (← j.getObjVal? "input")
  let mut decisions := #[head]
  for envelope in ← J.arr (← j.getObjVal? "recorded") do
    let some snapshot := head.snapshot | throw "Attempt after failed initialization"
    let next := Core.step d snapshot envelope
    decisions := decisions.push next
    if next.outcome == .accepted then head := next
  return decisions

def main : IO Unit := do
  let j ← IO.ofExcept (Json.parse (← (← IO.getStdin).readToEnd))
  IO.ofExcept (J.members j ["definition", "runs"])
  let d : Definition ← IO.ofExcept (J.field j "definition")
  let runs ← IO.ofExcept (j.getObjVal? "runs" >>= J.arr)
  for run in runs do
    let decisions ← IO.ofExcept (history d run)
    IO.println (toJson decisions).compress
