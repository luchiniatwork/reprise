/- Loopback HTTP and WebSocket host boundary. No actor or JSON semantics. -/
namespace Reprise.Transport

abbrev Peer := UInt64

structure Response where
  status : UInt32
  json : String

inductive Delivery where
  | idle
  | text (json : String)
  | close (code : UInt16)

/-- Runs serially on the calling thread. Store authenticated state by peer, never by
    client-supplied identifiers. `closed` also runs for failed handshakes and POSTs. -/
structure Handler where
  listening : UInt16 → IO Unit
  authenticate : Peer → ByteArray → IO Bool
  post : Peer → ByteArray → IO Response
  /-- Return status 0 from post to defer. Only one request per peer; poll until
      a nonzero status, deadline or closed. Never wait in either callback. -/
  pollPost : Peer → IO Response := fun _ => pure ⟨503, "{\"v\":1,\"op\":\"error\",\"code\":\"unknownCommit\"}"⟩
  opened : Peer → IO Unit
  /-- Return `some code` to close. Queue data only in bounded storage. -/
  message : Peer → ByteArray → IO (Option UInt16)
  /-- Pull at most one frame when writable. Reauthorize before returning data. -/
  next : Peer → IO Delivery
  /-- Return false on revocation or expiry. -/
  heartbeat : Peer → IO Bool
  closed : Peer → IO Unit

/-- Optional FIFO. Reserve a full message for the one in-flight native write.
    Also bound entry count to cap overhead for tiny messages. On failure the feed
    owner must reset the affected subscription or close with 1013. -/
structure Outbox where
  private front : List String := []
  private back : List String := []
  private count : Nat := 0
  private bytes : Nat := 0
  deriving Inhabited

def Outbox.push? (q : Outbox) (frame : String) : Option Outbox := do
  let size := frame.utf8ByteSize
  guard (size ≤ 131072 && q.count < 256 && q.bytes + size ≤ 917504)
  return { q with back := frame :: q.back, count := q.count + 1, bytes := q.bytes + size }

def Outbox.pop? (q : Outbox) : Option (String × Outbox) := do
  let (front, back) := if q.front.isEmpty then (q.back.reverse, []) else (q.front, q.back)
  let frame :: rest := front | none
  return (frame, ⟨rest, back, q.count - 1, q.bytes - frame.utf8ByteSize⟩)

-- Keep the C ABI local: one boxed IO closure, one scalar and one String in the result.
private abbrev Callback := UInt8 → Peer → ByteArray → IO Response

@[extern "reprise_transport_run"]
private opaque run (port : UInt16) (heartbeatMs : UInt32) (origin : @& String)
    (callback : @& Callback) : IO Unit

private def dispatch (h : Handler) : Callback := fun kind id bytes => do
  match kind with
  | 0 => h.listening id.toUInt16
  | 1 => return ⟨if ← h.authenticate id bytes then 200 else 401, ""⟩
  | 2 => return ← h.post id bytes
  | 3 => h.opened id
  | 4 => if let some code ← h.message id bytes then return ⟨code.toUInt32, ""⟩
  | 5 =>
    match ← h.next id with
    | .idle => pure ()
    | .text s => return ⟨200, s⟩
    | .close code => return ⟨code.toUInt32, ""⟩
  | 6 => if !(← h.heartbeat id) then return ⟨1008, ""⟩
  | 7 => h.closed id
  | 8 => return ← h.pollPost id
  | _ => throw <| IO.userError "unknown transport event"
  return ⟨0, ""⟩

/-- Bind 127.0.0.1 only. Port zero selects an ephemeral port. Empty origin disables
    browser access. Keep the default heartbeat outside accelerated tests. -/
def serve (handler : Handler) (origin : String := "") (port : UInt16 := 0)
    (heartbeatMs : UInt32 := 30000) : IO Unit :=
  run port heartbeatMs origin (dispatch handler)

end Reprise.Transport
