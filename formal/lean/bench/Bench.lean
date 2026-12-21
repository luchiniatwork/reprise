import Reprise.Bridge
import Reprise.Runtime.Journal

open Lean Reprise

namespace Bench

structure Input where
  machine : Json
  bindings : Json
  input : Json
  timeline : String
  causes : Array Json
  revision : Nat
  sources : Array String
  requests : Array String
  deriving FromJson

structure Prepared where
  data : Input
  journal : Runtime.Journal
  recorded : Array Json
  interval : Json

def checked [ToString ε] (result : Except ε α) : IO α :=
  match result with
  | .ok a => pure a
  | .error e => throw (IO.userError (toString e))

def compile (data : Input) : IO Definition := do
  let .ok d ← Compiler.compile data.machine data.bindings
    | throw (IO.userError "Compilation failed")
  return d

def prepare (data : Input) : IO Prepared := do
  let d ← compile data
  let mut j ← checked (Runtime.Journal.start d data.machine data.input data.timeline)
  for cause in data.causes do
    let (_, next) ← checked (j.append cause)
    j := next
  let point ← checked (j.checkpoint data.revision)
  let recorded ← data.causes.mapM fun c => checked (c.getObjVal? "recorded")
  return ⟨data, j, recorded, json% {"from": $(toJson point)}⟩

-- Drive the typed kernel from its own last accepted snapshot, not the journal.
def history (p : Prepared) : Except String (Array Decision) := do
  let d := p.journal.definition
  let first := Core.initialize d p.data.input
  let mut results := #[first]
  let mut head := first
  for recorded in p.recorded do
    let some s := head.snapshot | throw "Missing snapshot"
    let next := Core.step d s recorded
    if next.outcome == .accepted then head := next
    results := results.push next
  return results

def preflight (p : Prepared) : IO Json := do
  let j := p.journal
  let bad := (Runtime.field p.interval "from").mergeObj (json% {"position": -1})
  let .error (.divergence _) := j.replay (json% {"from": $(bad)})
    | throw (IO.userError "Expected checkpoint divergence")
  let hashes ← p.data.sources.mapM Compiler.fingerprint
  let replies ← p.data.requests.mapM Bridge.respond
  let decisions ← checked (history p)
  let genesis ← checked j.replay
  let suffix ← checked (j.replay p.interval)
  return json% {"journal": $(toJson j), "decisions": $(toJson decisions),
    "genesis": $(toJson genesis), "suffix": $(toJson suffix), "hashes": $(toJson hashes),
    "replies": $(toJson replies)}

structure Settings where
  warmup : Nat
  samples : Nat
  repeats : Nat
  deriving FromJson

-- Keep IO and its result observable on every iteration. The callback reads its
-- input from a ref inside the loop, even for a completely pure kernel.
@[noinline] def measure (cfg : Settings) (action : IO Nat) : IO Json := do
  let mut samples := #[]
  for i in [:cfg.warmup + cfg.samples] do
    let mut total := 0
    let start ← IO.monoNanosNow
    for _ in [:cfg.repeats] do
      total := total + (← action)
    let elapsed := (← IO.monoNanosNow) - start
    if i ≥ cfg.warmup then samples := samples.push (elapsed, total)
  return toJson samples

def score (d : Decision) : Nat :=
  1 + (d.snapshot.map (·.revision)).getD 0 + d.trace.size + d.intents.size

def timings (p : Prepared) (cfg : Settings) : IO Json := do
  let ref ← IO.mkRef p
  let hashes ← measure cfg do
    let mut count := 0
    for s in (← ref.get).data.sources do
      count := count + (← Compiler.fingerprint s).length
    return count
  let compilation ← measure cfg do
    let d ← compile (← ref.get).data
    return d.fingerprint.length + d.graph.nodes.size
  let kernel ← measure cfg do
    let decisions ← checked (history (← ref.get))
    return decisions.foldl (fun n d => n + score d) 0
  let replay (suffix : Bool) := measure cfg do
    let value ← ref.get
    let r ← checked (value.journal.replay (if suffix then value.interval else json% {}))
    let some c := r.checkpoint | throw (IO.userError "Missing final checkpoint")
    return r.entries.size + score c.decision
  let genesis ← replay false
  let suffix ← replay true
  -- Separate boundary probe: captured lines, not another threaded kernel.
  let wire ← measure cfg do
    let mut count := 0
    for request in (← ref.get).data.requests do
      count := count + (← Bridge.respond request).utf8ByteSize
    return count
  return json% {"hash": $(hashes), "compile": $(compilation), "kernel": $(kernel),
    "genesis": $(genesis), "suffix": $(suffix), "wire": $(wire)}

end Bench

def main : IO Unit := do
  let arg ← Bench.checked (Json.parse (← (← IO.getStdin).getLine))
  let p ← Bench.prepare (← Bench.checked (J.field arg "flow"))
  let result ← match J.field? arg "settings" with
    | none => Bench.preflight p
    | some settings => Bench.timings p (← Bench.checked (fromJson? settings))
  IO.println result.compress
