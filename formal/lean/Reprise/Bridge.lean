import Reprise.Compiler
import Reprise.Core.Request
import Reprise.Local

open Lean
namespace Reprise.Bridge

private def compileArgs (request : Json) : Except String (Json × Option Json) := do
  unless (← J.counter request "v") == 1 do throw "unsupported request version"
  J.members request ["v", "op", "machine"] ["bindings"]
  return (← request.getObjVal? "machine", J.field? request "bindings")

/-- Only envelope, artifact decoding and system errors fail the exchange.
    Source diagnostics and refused turns are ordinary results. -/
def dispatch (request : Json) : IO (Except String Json) := do
  match J.field? request "op" with
  | some (.str "compile") =>
    match compileArgs request with
    | .error e => return .error e
    | .ok (machine, bindings) =>
      try
        return .ok (toJson (← Compiler.compile machine bindings))
      catch _ =>
        return .error "could not compute definition fingerprint"
  | some (.str "initialize") | some (.str "step") =>
    return (Core.handleRequest request).map toJson
  | _ => return .error "missing or unsupported operation"

def respondWith (session : Option (IO.Ref Local.Session)) (line : String) : IO String := do
  let reply ← match Json.parse line with
    | .ok request => match session, J.field? request "op" with
      | some s, some (.str "local") => Local.dispatch s request
      | _, _ => dispatch request
    | .error _ => pure (.error "invalid JSON")
  let body := match reply with
    | .ok result => ("result", result)
    | .error message => ("error", Json.str message)
  return (Json.mkObj [("v", toJson 1), body]).compress

def respond := respondWith none

end Reprise.Bridge
