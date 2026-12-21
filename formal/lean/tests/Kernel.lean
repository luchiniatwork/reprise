import Lean.Data.Json.Elab
import Reprise.Compiler
import Reprise.Proofs.Kernel

open Lean Reprise

/-- Witness for step_excess_winners. Guard checks are free and all 101 must
precede the first take. The 101st take would exceed the shared budget. -/
def main : IO Unit := do
  let regions := (List.range 101).map fun i => s!"r{i}"
  let branch := json% {
    initial: "idle",
    states: {idle: {on: {GO: {guard: true, target: "next"}}}, next: {}}
  }
  let parallel := Json.mkObj [
    ("type", "parallel"), ("regions", toJson regions),
    ("states", Json.mkObj (regions.map (·, branch)))]
  let machine := Json.mkObj [
    ("format", "statechart/1"), ("id", "Budget"), ("version", "1"),
    ("events", json% {GO: {}}), ("initial", "p"), ("states", Json.mkObj [("p", parallel)])]
  let .ok d ← Reprise.Compiler.compile machine | throw (IO.userError "compile failed")
  let initial := Reprise.Core.initialize d (json% {})
  let some s := initial.snapshot | throw (IO.userError "initialization failed")
  let x := json% {kind: "event", event: {type: "GO"}}
  let ids := regions.map fun r => s!"p.{r}.idle:on:GO:0"
  let tests := ids.map fun k => Trace.guard 0 k true
  let takes := (ids.take 100).map (Trace.take 0)
  let expected : Decision := {
    outcome := .failed .limit, snapshot := some s, projection := initial.projection
    trace := (tests ++ takes).toArray, intents := #[] }
  unless Reprise.Core.step d s x == expected do
    throw (IO.userError "expected entire rollback with ordered guard trace and exactly 100 takes")
  IO.println "Kernel budget witness passed"
