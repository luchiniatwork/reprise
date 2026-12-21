import Transport
import Std.Data.HashMap

open Reprise.Transport

-- Probe-only markers, not v1 JSON or durable decisions. No data is reflected.
private def large := String.ofList (List.replicate 131072 'x')

private def logMarker (s : String) : IO Unit := do
  IO.println s
  (← IO.getStdout).flush

private structure Session where
  outbox : Outbox := default
  expired : Bool := false
  oversize : Bool := false
  deriving Inhabited

def main : IO Unit := do
  let peers ← IO.mkRef (∅ : Std.HashMap Peer Session)
  let handler : Handler := {
    listening := fun port => logMarker s!"listening {port}"
    authenticate := fun _ token => pure (token == "probe-only".toUTF8)
    post := fun _ bytes => do
      if bytes == "oversize".toUTF8 then return ⟨200, large ++ "x"⟩
      return ⟨200, "{\"bytes\":" ++ toString bytes.size ++ "}"⟩
    opened := fun id => peers.modify (·.insert id {})
    message := fun id bytes => do
      let session := (← peers.get)[id]!
      if bytes == "burst".toUTF8 then
        let mut q := session.outbox
        for _ in [:7] do
          let some added := q.push? large | throw <| IO.userError "early overflow"
          q := added
        if (q.push? "x").isSome then throw <| IO.userError "missed overflow"
        return some 1013
      if bytes == "expire".toUTF8 then
        peers.modify (·.insert id { session with expired := true })
      else if bytes == "oversize".toUTF8 then
        peers.modify (·.insert id { session with oversize := true })
      else
        let frame := if bytes == "large".toUTF8 then large else toString bytes.size
        let some outbox := session.outbox.push? frame | do
          logMarker "queue full"
          return some 1013 -- no subscription to reset in this probe
        peers.modify (·.insert id { session with outbox })
      return none
    next := fun id => do
      let session := (← peers.get)[id]!
      if session.expired then return .idle -- no further disclosures; heartbeat closes
      if session.oversize then return .text (large ++ "x")
      let some (frame, outbox) := session.outbox.pop? | return .idle
      peers.modify (·.insert id { session with outbox })
      return .text frame
    heartbeat := fun id => return !(← peers.get)[id]!.expired
    closed := fun id => peers.modify (·.erase id)
  }
  -- Exercise C++ exception unwinding through the linked runtime before bind.
  let refused ← try
    serve handler "null"
    pure false
  catch _ => pure true
  unless refused do throw <| IO.userError "invalid origin accepted"
  serve handler "https://inspector.example:9443" (heartbeatMs := 500)
  unless (← peers.get).isEmpty do throw <| IO.userError "sessions not released"
  logMarker "stopped"
