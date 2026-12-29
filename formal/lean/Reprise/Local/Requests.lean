import Reprise.Local.Properties

/-! Private speculative observations, deliberately separate from settled rules.
    Reuse the proof target's site order and the ordinary wrapper/decision path. -/
open Lean
namespace Reprise.Local
open Reprise.Runtime Verification

/-- Replay using the issuer at each retained position, never the fork's latest
    namespace. Inputs, not recorded checkpoints, drive the next execution. -/
def reads (j : Journal) : Result (Array Reads) := do
  let mut prior := none
  let mut logs := #[]
  for expected in j.entries, position in [:j.entries.size] do
    let cause := expected.cause
    let (actual, log) ← observedDecide j.definition prior (← j.issuer position) position cause
    compareEvidence position cause "" (toJson expected) (toJson actual) (prior.bind (·.snapshot))
    if actual.decision.outcome == .accepted then prior := some actual.decision
    logs := logs.push log
  return logs

private structure Failure where
  position : Nat
  reads : Reads
  sampleIndexes : Array Nat
  suffix : List Decision
  deriving ToJson

private structure Count where
  triggers : Nat := 0
  failure : Option Failure := none
  deriving ToJson

-- Worker IDs are unique across root nodes; child invocations never emit reads.
private def count (sites : Array Requests.Site) (counts : Option (Array Count))
    (e : Entry) (log : Reads) (path : Array Nat) (suffix : List Decision) : Option (Array Count) := do
  let mut totals ← counts
  for r in log do
    let i ← sites.findIdx? fun site => site.worker == r.worker && site.src == r.src && site.field == r.field
    if h : i < totals.size then
      let c := totals[i]
      let failure := if r.fault.isSome && c.failure.isNone then
          some ⟨e.position, log, path, suffix.reverse⟩ else c.failure
      totals := totals.set i ⟨c.triggers + 1, failure⟩
    else none
  return totals

def requests (j : Journal) (options : Json) : Result Json := do
  let search ← readSearch options
  let .ok sites := Target.sites j.definition | throw (.invalid "Invalid request schema")
  let mut counts := some (Array.replicate sites.size ({} : Count))
  for e in j.entries, log in ← reads j do counts := count sites counts e log #[] []
  let mut domain := stats ⟨#[], #[], #[], #[]⟩
  if let some start := j.head? then
    let (graph, totals) ← walkAttempts j.definition start search (j.entries.size - 1)
      ([] : List Decision) (fun _ => "") counts fun totals prior e log path =>
        let suffix := e.decision :: prior
        (count sites totals e log path suffix, suffix)
    counts := totals
    domain := stats graph
  let some results := counts | throw (.invalid "Unexpected request field")
  return json% {sites: $(sites), results: $(results), stats: $(domain)}

end Reprise.Local
