import Reprise.Core

open Lean
namespace Reprise.Core

/-- Pure adapter for the private v1 initialize and step requests. Decode trusted
    artifacts only; malformed input or recorded data gets a normal Decision. -/
def handleRequest (request : Json) : Except String Decision := do
  unless (← J.counter request "v") == 1 do throw "unsupported request version"
  match ← J.field request "op" (α := String) with
  | "initialize" =>
    J.members request ["v", "op", "definition", "input"]
    return «initialize» (← J.field request "definition") (← request.getObjVal? "input")
  | "step" =>
    J.members request ["v", "op", "definition", "snapshot", "recorded"]
    return step (← J.field request "definition") (← J.field request "snapshot") (← request.getObjVal? "recorded")
  | _ => throw "unsupported turn operation"

end Reprise.Core
