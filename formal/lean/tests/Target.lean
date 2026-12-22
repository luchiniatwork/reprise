import Reprise.Proofs.Verification.Requests
import Reprise.Proofs.Verification.Target

/-! Test-only stdin consumer: compare the TypeScript monitor and complete
core decisions with Rule.scan on every chronological prefix. -/
open Lean Reprise Reprise.Verification

private def summary (d : Definition) (history : List Attempt) (r : Rule) : Json :=
  let report := (r.scan d history).2
  json% {observations: $(report.observations), triggers: $(report.triggers),
    firstFailure: $(report.firstFailure)}

private def check (item : Json) : IO Unit := do
  let target := item.getObjValD "target"
  let (d, _) ← Target.read target
  unless toJson (← IO.ofExcept (Target.sites d)) == item.getObjValD "sites" do
    throw (IO.userError "request site inference mismatch")
  let companion := target.getObjValD "companion"
  let rules ← IO.ofExcept do
    let properties ← (companion.getObjValD "properties").getArr?
    properties.mapM Target.rule
  unless toJson (rules.map Target.translated) == item.getObjValD "translated" do
    throw (IO.userError "rule translation mismatch")
  let inputs ← IO.ofExcept (item.getObjValD "inputs").getArr?
  let init :: steps := inputs.toList | throw (IO.userError "no initialization")
  let some (history, _) := run d init steps | throw (IO.userError "no kernel history")
  let expected ← IO.ofExcept (item.getObjValD "entries").getArr?
  unless history.length == expected.size do throw (IO.userError "history length mismatch")
  let mut past := []
  for a in history.reverse, entry in expected, i in [:expected.size] do
    past := a :: past
    unless toJson a.decision == entry.getObjValD "decision" do
      throw (IO.userError s!"kernel decision mismatch at p{i}")
    unless toJson (rules.map (summary d past)) == entry.getObjValD "results" do
      throw (IO.userError s!"monitor mismatch at p{i}")

def main : IO Unit := do
  let data ← IO.ofExcept (Json.parse (← (← IO.getStdin).readToEnd) >>= Json.getArr?)
  for item in data do check item
  IO.println s!"Target differential checks: {data.size} histories, all decisions and prefix reports passed"
