import Reprise.Recovery.Execution

open Lean Reprise
open Reprise.Recovery.Execution

private def checkPlan (p : Recovery.Plan) : IO Unit := do
  let accept := fun id fp now => Recovery.accepts id fp "hash" now 100 p
  let .ready steps := p.result | do
    if accept p.identity "hash" 99 then throw (IO.userError "accepted blocked plan")
    return
  unless accept p.identity "hash" 99 && !accept p.identity "hash" 100 &&
      !accept p.identity "stale" 99 && !accept (p.identity ++ "!") "hash" 99 do
    throw (IO.userError "accepted stale plan or rejected fresh plan")
  let #[release,mail] := steps | return
  let schedule := steps.toList
  let released := json% {kind:"done",result:{},receipt:$(release.request)}
  let refused := json% {kind:"error",error:{code:"REFUSED"}}
  let absent := json% {kind:"absent"}
  let unknown := json% {kind:"unknown"}
  let wrong := json% {kind:"done",result:{},receipt:{reservationId:"not-R7"}}
  let original := Runtime.field (toJson mail.request) "inReplyTo"
  let duplicate := json% {kind:"done",result:{},receipt:{messageId:$(original)}}
  let sent := json% {kind:"done",result:{},receipt:{messageId:"distinct"}}
  unless next true "released" schedule [released] == .correct &&
      next true "released" schedule [wrong] == .review &&
      next true "released" [release,{mail with after := #[]}] [released] == .review &&
      next true "fenced" schedule [released] == .review &&
      next true "corrected" schedule [released,duplicate] == .review &&
      next true "corrected" schedule [released,refused] == .review &&
      next false "released" schedule [released] == .review &&
      next false "corrected" schedule [released,sent] == .review &&
      next true "needsReview" schedule [released] == .idle &&
      next true "corrected" schedule [released,sent] == .resume do
    throw (IO.userError "unsafe release or resume")
  let prior := remember (remember none refused) unknown
  unless assess mail 1 false false true none refused == .review "refused" &&
      assess mail 1 false true true none refused == .lookup &&
      assess mail 2 true false true prior sent == .review "conflict" &&
      assess mail 2 true false true prior absent == .review "conflict" &&
      assess mail 2 true false true prior refused == .review "refused" &&
      assess mail 2 true false false none sent == .review "forwardChanged" &&
      assess mail 2 true false true none absent == .retry &&
      assess mail 4 true false true none absent == .review "noSafeRetry" &&
      assess mail 2 true false true none unknown == .review "ambiguousLookup" do
    throw (IO.userError "unsafe reconciliation")

/-- Test driver only. Independently compile the shipped chart and replay each
private cut. Never deserialize an expected plan or a client-supplied definition. -/
def main : IO Unit := do
  let registry ← Host.Resident.Registry.load "../../examples"
  let input ← (← IO.getStdin).readToEnd
  let cases ← IO.ofExcept (Json.parse input >>= J.arr)
  for data in cases do
    let cut : Recovery.Cut ← IO.ofExcept (fromJson? data)
    unless toJson cut == data do throw (IO.userError "Cut did not round-trip")
    let first ← IO.ofExcept (Recovery.planRewind registry cut)
    let again ← IO.ofExcept (Recovery.planRewind registry cut)
    unless toJson first == toJson again do throw (IO.userError "Unstable plan")
    checkPlan first
    IO.println (toJson first).compress
