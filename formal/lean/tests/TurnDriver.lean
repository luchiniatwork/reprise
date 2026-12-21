import Reprise.Core.Request

open Lean Reprise

-- Test-only JSON-lines transport for harness/run.mjs --compiled-input.
private def respond (line : String) : Json :=
  match Json.parse line >>= Reprise.Core.handleRequest with
  | .ok decision => Json.mkObj [("v", toJson 1), ("result", toJson decision)]
  | .error error => Json.mkObj [("v", toJson 1), ("error", toJson error)]

def main : IO Unit := do
  let stdin ← IO.getStdin
  let stdout ← IO.getStdout
  repeat
    let line ← stdin.getLine
    if line.isEmpty then break
    stdout.putStrLn (respond line).compress
    stdout.flush
