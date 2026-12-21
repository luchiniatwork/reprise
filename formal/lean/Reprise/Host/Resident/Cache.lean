import Reprise.Host.Resident.Decision
import Std.Sync.Mutex

namespace Reprise.Host.Resident

/-- Fixed-size direct-mapped cache. A collision is a miss or an eviction,
never authority to use another root's tree. No lock spans IO or a decision. -/
structure Cache where
  private mk ::
  private slots : Array (Std.Mutex (Option Head))

def Cache.new (capacity := 256) : IO Cache := do
  if capacity == 0 then throw <| IO.userError "Empty head cache"
  return ⟨← (Array.range capacity).mapM fun _ => Std.Mutex.new none⟩

private def Cache.slot (cache : Cache) (root : Root) : IO (Std.Mutex (Option Head)) := do
  let some slot := cache.slots[(hash root).toNat % cache.slots.size]?
    | throw <| IO.userError "Missing cache slot"
  return slot

/-- Always use fresh authoritative metadata, never a client's expected head.
A stale cached entry is dropped even if only the attempt position changed. -/
def Cache.lookup (cache : Cache) (root : Root) (timeline : String) (stamp : Stamp) : IO (Option Head) := do
  (← cache.slot root).atomically do
    let some head ← get | return none
    if head.root != root then return none
    if head.stamp == stamp && head.timeline == timeline then return some head
    set (none : Option Head)
    return none

/-- Explicit eviction, including on lost conditions or uncertain commit. -/
def Cache.invalidate (cache : Cache) (root : Root) : IO Unit := do
  (← cache.slot root).atomically do
    if let some head ← get then
      if head.root == root then set (none : Option Head)

private def supersedes (next prior : Head) : Bool :=
  if next.stamp.epoch != prior.stamp.epoch then next.stamp.epoch > prior.stamp.epoch
  else if next.timeline != prior.timeline then false
  else if next.stamp.position == prior.stamp.position then next.stamp == prior.stamp
  else next.stamp.position > prior.stamp.position && next.stamp.revision ≥ prior.stamp.revision

/-- Call inside the root job after a successful conditional commit, or after
restoring an authoritative read. The confirmed stamp must come from that cut.
Returns the evicted root, if any. The cache is not the commit authority. -/
def Cache.installCommitted (cache : Cache) (head : Head) (confirmed : Stamp) : IO (Option Root) := do
  unless head.stamp == confirmed do throw <| IO.userError "Unconfirmed head"
  (← cache.slot head.root).atomically do
    let old ← get
    if let some prior := old then
      if prior.root == head.root && !supersedes head prior then
        throw <| IO.userError "Stale installation"
    set (some head)
    return (old.filter (·.root != head.root)).map (·.root)

end Reprise.Host.Resident
