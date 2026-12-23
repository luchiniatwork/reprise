import Reprise.Recovery

open Lean Reprise

/-- Test driver only. Independently compile the shipped chart and replay each
private cut. Never deserialize an expected plan or a client-supplied definition. -/
def main : IO Unit := do
  let registry ← Host.Resident.Registry.load "../../examples"
  let input ← (← IO.getStdin).readToEnd
  let cases ← IO.ofExcept (Json.parse input >>= J.arr)
  for data in cases do
    let cut : Recovery.Cut ← IO.ofExcept (fromJson? data)
    unless toJson cut == data do throw (IO.userError "Cut did not round-trip")
    let first ← IO.ofExcept (Recovery.planRewind registry cut)
    let again ← IO.ofExcept (Recovery.planRewind registry cut)
    unless toJson first == toJson again do throw (IO.userError "Unstable plan")
    IO.println (toJson first).compress
