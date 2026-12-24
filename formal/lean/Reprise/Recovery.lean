import Lean.Data.Json.Elab
import Reprise.Host.Resident.Registry
import Reprise.Runtime.Decision

/-! Private simulated Booking preview. The host supplies a complete, consistent
cut (specs/recovery.md). Nothing here can acquire a lease or call a worker. -/
open Lean
namespace Reprise.Recovery
open Reprise.Runtime (field)

structure Claim where
  attempt : Nat
  claim : String
  expiresMs : Nat
  mode : String
  deriving ToJson, FromJson

structure Fact where
  seq : Nat
  providerEvent : String
  cause : Json
  evidence : Json
  consumedPosition : Option Nat
  reconciliation : String
  deriving ToJson, FromJson

structure Work where
  effect : String
  timeline : String
  adapter : String
  intent : Json
  status : String
  attempts : Nat
  claim : Option String
  expiresMs : Option Nat
  claims : Array Claim
  facts : Array Fact
  deriving ToJson, FromJson

structure Cut where
  tenant : String
  environment : String
  ref : String
  target : Nat
  head : Json
  entries : Array Json
  effects : Array Work
  conflicts : Array Json
  boundaries : Array Json
  deriving ToJson, FromJson

structure Step where
  policy : String
  effect : String
  src : String
  request : Fields
  after : Array String
  residual : Option String
  deriving ToJson

inductive Code where
  | unsupported | priorRecovery | notLanding | pending | unknown | review | boundary
  deriving ToJson, BEq

structure Block where
  code : Code
  effect : Option String := none
  reason : Option String := none
  deriving ToJson

/-- A blocked preview cannot carry even a prefix of the schedule. -/
inductive Result where
  | ready (steps : Array Step)
  | blocked (block : Block)

instance : ToJson Result where
  toJson
    | .ready steps => json% {status:"ready",steps:$(steps),block:null}
    | .blocked b => json% {status:"blocked",steps:[],block:$(b)}

structure Plan where
  identity : String
  result : Result
  deriving ToJson

private abbrev Check := Except Block
private def review : Block := {code := .review}
private def unsupported : Block := {code := .unsupported}

private def idle (s : Snapshot) : Bool :=
  s.timers.isEmpty && s.mail.isEmpty && s.actors.size == 1 &&
  s.actors.all fun a => a.queue.isEmpty && a.pending.isEmpty && a.status == .active

/-- Replay every position. The accepted decision is not necessarily at the tip. -/
private def replay (d : Definition) (c : Cut) : Check (Array Runtime.Entry × Snapshot) := do
  if !c.boundaries.isEmpty then throw {code := .priorRecovery}
  let stamp := field c.head "stamp"
  let id := (c.ref.drop 8).toString
  unless !c.tenant.isEmpty && !c.environment.isEmpty && c.ref.startsWith "booking/" &&
      !id.isEmpty && id.length <= 64 && id.toList.all (fun ch => ch.isAlphanum || ch == '_' || ch == '-') &&
      c.target == 0 && field c.head "timeline" == .str c.ref &&
      field stamp "epoch" == toJson 1 && field stamp "profile" == .str d.profile &&
      field stamp "fingerprint" == .str d.fingerprint do throw unsupported
  let clock := field c.head "clock"
  unless c.conflicts.isEmpty && Core.exact c.head ["stamp", "timeline", "snapshot", "projection", "clock"] &&
      Core.exact clock ["originMs", "tickMs"] && (J.counter clock "originMs").isOk &&
      (J.serial clock "tickMs").isOk do throw review
  let mut head := none
  let mut entries := #[]
  for i in [:c.entries.size], expected in c.entries do
    let cause := field expected "cause"
    let .ok entry := Runtime.decide d head c.ref i cause | throw review
    unless toJson entry == expected do throw review
    let decision := entry.decision
    if i == 0 then
      let some target := decision.snapshot | throw review
      unless idle target && (target.actor? 0).any (·.value == #["draft"]) do throw unsupported
    else
      let .str kind := field (field cause "recorded") "kind" | throw unsupported
      unless field cause "timeline" == .str c.ref &&
          ["event", "done", "error", "unknown"].contains kind do throw unsupported
      unless [.accepted, .unhandled, .unknown].contains decision.outcome do throw review
    if decision.outcome == .accepted then head := some decision
    entries := entries.push entry
  let some last := head | throw review
  let some s := last.snapshot | throw review
  unless stamp == (json% {epoch:1, revision:$(s.revision), position:$(entries.size - 1),
      profile:$(d.profile), fingerprint:$(d.fingerprint)}) &&
      field c.head "snapshot" == toJson s && field c.head "projection" == toJson last.projection do
    throw review
  return (entries, s)

private def claimsValid (w : Work) : Bool := Id.run do
  if w.attempts != w.claims.size then return false
  let mut dispatch := true
  for i in [:w.claims.size], lease in w.claims do
    unless lease.attempt == i + 1 && lease.claim == s!"worker/{i+1}" && lease.expiresMs > 0 &&
        ((lease.mode == "dispatch" && dispatch) || (lease.mode == "lookup" && i > 0)) do return false
    dispatch := lease.mode == "lookup"
  return true

private structure Success where
  effect : String
  work : Invocation
  receipt : Fields

/-- Booking has one root and at most one outstanding invocation. Walk its
inbox in order, including every unknown preceding a terminal. Strictly increasing
positions plus coverage of every worker turn exclude reuse and omitted facts. -/
private structure Ledger where
  seq : Nat := 0
  position : Nat := 0
  consumed : Nat := 0
  successes : Dict Success := {}

private def inspectWork (d : Definition) (entries : Array Runtime.Entry) (w : Work)
    (capture : Runtime.Effect) (origin : Nat) (prior : Ledger) : Check Ledger := do
  let inv := capture.work
  let bad := {review with effect := some w.effect}
  unless claimsValid w && w.claim.isNone == w.expiresMs.isNone &&
      (w.status == "claimed") == w.claim.isSome do throw bad
  let mut ledger := prior
  let mut attempt := 0
  let mut terminal := false
  for f in w.facts do
    let some pos := f.consumedPosition | throw bad
    let some e := entries[pos]? | throw bad
    let outcome := field f.evidence "outcome"
    let .ok cause := Runtime.workerCause (toJson capture) outcome | throw bad
    let evidence := json% {effect:$(w.effect),adapter:$(w.adapter),request:$(inv.request),
      event:$(f.providerEvent),outcome:$(outcome)}
    unless !terminal && f.seq > ledger.seq && pos > max origin ledger.position &&
        f.evidence == evidence && f.cause == cause && e.cause == cause do throw bad
    ledger := {ledger with seq := f.seq, position := pos, consumed := ledger.consumed + 1}
    if e.decision.outcome == .unknown then
      let some n := (f.providerEvent.drop 8).toString.toNat? | throw bad
      unless f.providerEvent == s!"unknown/{n}" && n > attempt && n <= w.attempts do throw bad
      if f.reconciliation == "review" && w.status != "complete" then throw {bad with code := .unknown}
      unless f.reconciliation == "resolved" do throw bad
      attempt := n
      continue
    unless e.decision.outcome == .accepted && f.providerEvent == "result/1" &&
        f.reconciliation == "applied" do throw bad
    terminal := true
    if field outcome "kind" == .str "error" then continue
    let some receipt := Core.readFields (field outcome "receipt") | throw bad
    if inv.id == "reserve" && field outcome "result" != toJson receipt then throw bad
    let policy := field (field d.recovery "policies") inv.id
    if field policy "mode" == .str "boundary" then
      throw {code := .boundary, effect := some w.effect, reason := (field policy "reason").getStr?.toOption}
    if ledger.successes.contains inv.id then throw bad
    ledger := {ledger with successes := ledger.successes.insert inv.id ⟨w.effect, inv, receipt⟩}
  if !terminal then
    if w.status == "pending" then throw {bad with code := .pending}
    if ["claimed", "paused", "lookup"].contains w.status then throw {bad with code := .unknown}
    throw bad
  unless w.status == "complete" && w.attempts > 0 do throw bad
  return ledger

private def evidence (d : Definition) (c : Cut) (entries : Array Runtime.Entry) :
    Check (Dict Success) := do
  let mut ledger : Ledger := {}
  let mut effects := 0
  let mut deliveries := 0
  for e in entries do
    if (J.field? e.cause "worker").isSome then deliveries := deliveries + 1
    for ordinal in [:e.decision.intents.size], intent in e.decision.intents do
      let .invoke actor inv := intent | throw unsupported
      let some w := c.effects[effects]? | throw review
      let some rev := e.revision | throw review
      let .ok key := J.canonical (.arr #[c.tenant,c.environment,c.ref,1,rev,actor,ordinal]) | throw review
      unless w.effect == key && w.timeline == c.ref && w.adapter == inv.src &&
          w.intent == toJson intent do throw review
      ledger ← inspectWork d entries w ⟨c.ref,actor,inv⟩ e.position ledger
      effects := effects + 1
  unless effects == c.effects.size && deliveries == ledger.consumed do throw review
  return ledger.successes

private def schedule (d : Definition) (successes : Dict Success) : Check (Array Step) := do
  let .ok order := J.field (α := Array String) d.recovery "order" | throw unsupported
  let mut steps : Array Step := #[]
  for id in order do
    let some s := successes.get? id | continue
    let policy := field (field d.recovery "policies") id
    let .str src := field policy "with" | throw unsupported
    let some schema := Core.workerSchema? d src "request" | throw unsupported
    let scopes := Std.TreeMap.ofList [("request",s.work.request),("receipt",s.receipt)]
    let .ok request := Core.evaluate (field policy "input") schema scopes | throw review
    unless Core.matchesSchema request schema do throw review
    let .ok deps := J.optional (α := Array String) policy "after" | throw unsupported
    let mut after := #[]
    for dep in deps.getD #[] do
      let some step := steps.find? (·.policy == dep) | throw review
      after := after.push step.effect
    steps := steps.push ⟨id,s.effect,src,request,after,(field policy "residual").getStr?.toOption⟩
  unless !steps.isEmpty && steps.size == successes.size do throw review
  return steps

private def preview (d : Definition) (c : Cut) : Check (Array Step) := do
  let (entries, s) ← replay d c
  let successes ← evidence d c entries
  let some root := s.actor? 0 | throw review
  let #[leaf] := root.value | throw unsupported
  let landing := field (field d.recovery "landing") "draft"
  let .ok sources := J.field (α := Array String) landing "from" | throw unsupported
  unless idle s && field landing "restore" == .str "checkpoint" && sources.contains leaf do
    throw {code := .notLanding}
  schedule d successes

/-- Positive clearance of each gate capture, independent of landing and
policy order. No decision or later refusal can override a successful fact.
Run this after correlation so the planner retains its precise diagnostics. -/
def Work.gateClear (w : Work) : Bool :=
  w.adapter != "gate.admit@1" || (w.status == "complete" &&
    w.facts.any (fun f => f.reconciliation == "applied") &&
    w.facts.all fun f =>
      match field (field f.evidence "outcome") "kind" with
      | .str "error" => f.reconciliation == "applied"
      | .str "unknown" => f.reconciliation == "resolved"
      | _ => false)

/-- Canonical bytes, not a bearer credential. Keep this entire plan private.
The writer must rerun this function on an authoritative cut under its fence CAS. -/
def planRewind (registry : Host.Resident.Registry) (cut : Cut) : Except String Plan := do
  let some pin := registry.pin? "booking" "1" | throw "Missing Booking pin"
  let d := (← registry.resolve pin).definition
  let result := match preview d cut with
    | .ok steps => if cut.effects.all Work.gateClear then Result.ready steps else Result.blocked review
    | .error b => Result.blocked b
  let identity ← J.canonical (json% {planner:"booking-rewind/1",definition:$(d),cut:$(cut),result:$(result)})
  return ⟨identity, result⟩

/-- Final pure acceptance gate. The host binds the offer to its authority,
scope and source, hashes its private identity and samples trusted time. Only
the planner rerun on the writer's cut can supply the current result. -/
def accepts (identity fingerprint digest : String) (now expires : Nat) (current : Plan) : Bool :=
  match current.result with
  | .blocked _ => false
  | .ready _ => now < expires && fingerprint == digest && identity == current.identity

end Reprise.Recovery
