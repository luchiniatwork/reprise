import Parity

open Lean Reprise Reprise.Host Reprise.Host.Commit Parity
open Store (invalid)
namespace Measure

private def history (reg : Resident.Registry) (r : Resident.Root) (pin : Resident.Pin) (f : Flow) :
    Except String (Array Runtime.Entry) := do
  let first ← Resident.create reg r f.timeline pin f.input
  let some h := first.next | throw "resident initialization"
  let mut current := h
  let mut entries := #[first.entry]
  for cause in f.causes do
    let candidate ← current.decide cause
    let some next := candidate.next | throw "resident decision"
    current := next
    entries := entries.push candidate.entry
  return entries

-- Read a ref every iteration, accumulate an externally checked witness.
@[noinline] private def batch (repeats : Nat) (job : IO Nat) : IO (Nat × Nat) := do
  let mut total := 0
  let start ← IO.monoNanosNow
  for _ in [:repeats] do total := total + (← job)
  return ((← IO.monoNanosNow) - start,total)

private def encodeEntries (es : Array Runtime.Entry) : IO (Array String) :=
  es.mapM fun e => Store.canonical (toJson e)

private def pureBatches (s : Service) (f : Flow) (p : Principal) (n : Nat) : IO Json := do
  let pin ← f.pin s.registry
  let r := residentRoot (f.root p)
  let es ← IO.ofExcept (history s.registry r pin f)
  check (es.map toJson == (← f.entries)) (f.name ++ " resident history")
  for e in es, encoded in (← encodeEntries es) do
    check ((← IO.ofExcept (Json.parse encoded)) == toJson e) "entry encoding"
  let data ← IO.mkRef f
  let captured ← IO.mkRef es
  let mut rows := #[]
  for _ in [:n] do
    let resident ← batch 10 do
      let entries ← IO.ofExcept (history s.registry r pin (← data.get))
      return entries.foldl (fun count e =>
        count + 1 + e.revision.getD 0 + e.decision.intents.size + e.decision.trace.size) 0
    let encoding ← batch 10 do
      let strings ← encodeEntries (← captured.get)
      return strings.foldl (fun count str => count + str.utf8ByteSize) 0
    rows := rows.push (resident,encoding)
  return toJson rows

private def cached (s : Service) (r : Store.Root) (stamp : Resident.Stamp) (hit : Bool) : IO Unit := do
  let result ← s.cache.lookup (residentRoot r) r.ref stamp
  check (result.isSome == hit) "cache state"

-- No competing submitter. Hooks surround writer admission and the entire
-- conditional transaction, including COMMIT, not the later cache publication.
private structure Span where
  start : Nat := 0
  finish : Nat := 0

private def hooks (span : IO.Ref Span) : TestHooks := {
  prepared := fun _ _ => do span.set ⟨← IO.monoNanosNow,0⟩
  afterCommit := fun _ _ => do
    let finish ← IO.monoNanosNow
    span.modify fun x => {x with finish}
}

private def durable (s : Service) (f : Flow) (p : Principal) (cold : Bool) (span : IO.Ref Span) : IO Json := do
  let r := f.root p
  let pin ← f.pin s.registry
  let entries ← f.entries
  let mut rows := #[]
  let mut stamp : Resident.Stamp := ⟨pin,1,0,0⟩
  for pos in [:entries.size], e in entries, cmd in f.commands do
    if pos != 0 then
      if cold then s.evict r
      cached s r stamp (!cold)
    let rev ← IO.ofExcept (J.counter e "revision")
    stamp := ⟨pin,1,rev,pos⟩
    let outcome := Public.str (Runtime.field e "decision") "outcome"
    span.set {}
    let start ← IO.monoNanosNow
    let (elapsed,ok) ← match cmd with
      | some c => do
        let reply ← submit s p c.request
        pure ((← IO.monoNanosNow) - start,reply == c.response)
      | none => do
        let some cause := f.causes[pos-1]? | invalid
        let (actual,result) ← internal s r pos cause
        pure ((← IO.monoNanosNow) - start,actual == storeStamp stamp && result == outcome)
    let x ← span.get
    check (ok && x.finish > x.start && x.start >= start && x.finish <= start + elapsed)
      s!"{f.name} service position {pos}"
    rows := rows.push (elapsed,x.finish-x.start)
    cached s r stamp true
  -- Standalone cold read. No other job can touch this root.
  s.evict r
  let start ← IO.monoNanosNow
  let some final ← s.db.read fun db => load db s.registry s.cache r | invalid
  let restore := (← IO.monoNanosNow) - start
  cached s r stamp true
  let j ← readJournal s p f
  check (final.head.stamp == stamp && j.head? == some final.head.accepted) "restored head"
  return json% {turns:$(toJson rows),restore:$(restore)}

def measure (path : String) (a : Public.Authority) (ps : Array Principal) (flows : Array Flow)
    (cold : Bool) : IO Unit := do
  let span ← IO.mkRef ({} : Span)
  let s ← Service.start path "examples" a.policy {clock := .recorded,tests := hooks span}
  try
    let some p := ps[0]? | invalid
    for f in flows do
      let batches ← if cold then pure Json.null else pureBatches s f p ps.size
      let trials ← ps.mapM fun user => durable s f user cold span
      IO.println (json% {flow:$(f.name),batches:$(batches),trials:$(toJson trials)}).compress
  finally s.stop

private def signal (line : String) : IO Unit := do
  IO.println line
  (← IO.getStdout).flush

private def barrier : IO Unit := do
  unless (← (← IO.getStdin).getLine) == "next\n" do invalid

-- stdin only advances a fixed local script. No trusted network controls.
def socket (s : Service) (a : Public.Authority) (ps : Array Principal) (flows : Array Flow)
    (cold : Bool) : IO Unit := do
  let task ← IO.asTask (prio := .dedicated) do
    for f in flows do
      let pin ← f.pin s.registry
      let entries ← f.entries
      for p in ps do
        let r := f.root p
        for pos in [1:f.commands.size] do
          barrier
          let some prev := entries[pos-1]? | invalid
          let rev ← IO.ofExcept (J.counter prev "revision")
          let stamp : Resident.Stamp := ⟨pin,1,rev,pos-1⟩
          cached s r stamp true
          if cold then
            s.evict r
            cached s r stamp false
          let some cmd := f.commands[pos]? | invalid
          if cmd.isNone then
            let some cause := f.causes[pos-1]? | invalid
            discard <| internal s r pos cause
            signal "recorded"
          else signal "ready"
        barrier
        discard <| readJournal s p f
        signal "checked"
  Public.serve s a Native.listening
  MonadExcept.ofExcept (← IO.wait task)

-- Seed through authorized creates, then compare two passes in a new service
-- process. The first reads and immediately evicts. The second retains heads.
def memory (s : Service) (ps : Array Principal) (count : Nat) (seed : Bool) : IO Unit := do
  let some pin := s.registry.pin? "Proof" "1" | invalid
  let stamp : Resident.Stamp := ⟨pin,1,0,0⟩
  let mut roots := #[]
  for p in ps do
    for i in [:count] do
      let ref := s!"proof/m{i}"
      if seed then
        let reply ← submit s p (json% {v:1,op:"create",version:"1",input:{issue:"December"},
          ref:$(ref),commandId:"seed"})
        unless Public.str reply "outcome" == "committed" do invalid
      roots := roots.push (Store.Root.mk p.scope ref)
  if seed then return
  for retain in [false,true] do
    for r in roots do
      let some l ← s.db.read fun db => load db s.registry s.cache r | invalid
      check (l.head.stamp == stamp && l.row.snapshot.actors.size == 2) "active Proof root"
      if !retain then s.evict r
    let mut hits := 0
    for r in roots do
      if (← s.cache.lookup (residentRoot r) r.ref stamp).isSome then hits := hits + 1
    signal (toString hits)
    barrier

end Measure
