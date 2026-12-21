/- Private ordering only. Every command and subscription goes through Public. -/
import Native

open Reprise.Host

private def root : Store.Root := ⟨⟨"acme","test"⟩,"booking/b42"⟩

private def cached (s : Commit.Service) (revision : Nat) (expected : Bool) : IO Unit := do
  let some row ← s.db.read (Store.head? · root) | Store.invalid
  let some pin := s.registry.pin? "booking" "1" | Store.invalid
  let stamp : Resident.Stamp := ⟨pin,1,revision,revision⟩
  unless Commit.storeStamp stamp == row.stamp do Store.invalid
  let hit ← s.cache.lookup (Commit.residentRoot root) row.timeline stamp
  unless hit.isSome == expected do Store.invalid

private def evict (s : Commit.Service) (revision : Nat) : IO Unit := do
  cached s revision true
  s.evict root
  cached s revision false

private def say (line : String) : IO Unit := do
  IO.println line
  (← IO.getStdout).flush

private def expect (line : String) : IO Unit := do
  unless (← (← IO.getStdin).getLine) == line ++ "\n" do Store.invalid

private abbrev Gate := IO.Promise Unit

private def waitFor (gate : Gate) : IO Unit := do
  let some () ← IO.wait gate.result? | Store.invalid

private def race (state : String) : IO Unit := do
  let reserved : Gate ← IO.Promise.new
  let armed : Gate ← IO.Promise.new
  let both : Gate ← IO.Promise.new
  let committed : Gate ← IO.Promise.new
  let dropped : Gate ← IO.Promise.new
  let workers : Workers.Settings := {
    enabled := fun _ src => pure (src != "mail.confirm@1")
    hook := fun point _ _ => do
      if point == "afterDeliver" then reserved.resolve ()
  }
  let tests : Commit.TestHooks := {
    prepared := fun _ name => do
      if name == "send" && (← IO.hasFinished armed.result?) then waitFor both
    afterCommit := fun _ name => do
      if name == "send" && (← IO.hasFinished armed.result?) then
        committed.resolve ()
        waitFor dropped
  }
  let controls := fun (s : Commit.Service) => do
    waitFor reserved
    evict s 2
    say "cold"
    expect "arm"
    cached s 2 false -- discovery and both feeds did not warm it
    armed.resolve ()
    say "armed"
    waitFor committed
    -- Learn which HTTP connection to close without disclosing a reply.
    let #[#[.text winner]] ← s.db.read fun db => db.query
      "SELECT principal FROM receipts WHERE status=200 AND command_id IN ('phone-c','desk-c')"
      | Store.invalid
    unless ["phone","desk"].contains winner do Store.invalid
    say winner
    expect "dropped"
    dropped.resolve ()
    expect "evict"
    evict s 3
    say "evicted"
  Native.withHost state (workers := workers) (tests := tests) fun s a _ => do
    let task ← IO.asTask (controls s) (prio := .dedicated)
    let app ← Public.listener s a Native.listening
    -- Wait for two distinct HTTP peers to enter the real deferred handler
    -- before letting the first serialized CONFIRM enter the writer.
    let peers ← IO.mkRef ([] : List Reprise.Transport.Peer)
    let post := fun id bytes => do
      let reply ← app.handler.post id bytes
      if reply.status == 0 && (← IO.hasFinished armed.result?) then
        unless (← peers.get).contains id do peers.modify (id :: ·)
        if (← peers.get).length == 2 then both.resolve ()
      return reply
    try Reprise.Transport.serve {app.handler with post}
    finally app.drain
    MonadExcept.ofExcept (← IO.wait task)

private def resume (state : String) : IO Unit := do
  let mail : Gate ← IO.Promise.new
  let workers : Workers.Settings := {
    enabled := fun _ src => do return src != "mail.confirm@1" || (← IO.hasFinished mail.result?)
  }
  Native.withHost state (workers := workers) fun s a _ => do
    cached s 3 false
    let task ← IO.asTask (prio := .dedicated) do
      expect "mail"
      mail.resolve ()
    Public.serve s a Native.listening
    MonadExcept.ofExcept (← IO.wait task)

def main : List String → IO Unit
  | ["race",state] => race state
  | ["resume",state] => resume state
  | _ => Store.invalid
