/- Native host library. Build and link with host/commit/build.sh. -/
import CommitHead

open Lean Reprise.Sqlite
namespace Reprise.Host.Commit
open Store (invalid)

/-- Server-issued identity. Only `id` within `scope` participates in dedupe;
    `session` and `generation` let policy detect expiry and revocation. -/
structure Principal where
  scope : Store.Scope
  id : String
  session : String
  generation : String

inductive Access where
  | granted | expired | forbidden | hidden
  deriving BEq

/-- No DB, network or serializer waits in these callbacks. `check` authorizes
    the action AND payload (including proposed ownership and event grants).
    `observe` checks the entire current or proposed item. Both must be live. -/
structure Policy where
  check : Principal → Store.Root → Json → IO Access
  observe : Principal → Store.Root → Store.Item → IO Bool

def unixMs : IO Nat := do
  let n := (← Std.Time.Timestamp.now).toMillisecondsSinceUnixEpoch.val
  if n < 0 then invalid else return n.toNat

inductive Clock where
  | live (tickMs : Nat) (nowMs : IO Nat)
  | recorded

private def Clock.initial : Clock → IO Store.Clock
  | .recorded => pure ⟨0,1⟩
  | .live tick now => do return ⟨← now,tick⟩

/-- Read at admission to processing, not when the socket receives bytes.
    Existing roots always use their persisted scale and origin. -/
def Clock.due (clock : Clock) (row : Store.Head) : IO (Option Nat) := do
  let .live _ now := clock | return none
  let some timer := row.snapshot.timers[0]? | return none
  let ms ← now
  if ms > maxSafe || row.clock.tickMs == 0 then invalid
  let tick := (ms - row.clock.originMs) / row.clock.tickMs
  return if timer.deadline <= tick then some tick else none

/-- In-process test harness only. Throwing before COMMIT rolls back. Throwing
    after COMMIT loses confirmation. No hook or hook selection on the wire. -/
structure TestHooks where
  prepared : Store.Root → String → IO Unit := fun _ _ => pure ()
  beforeCommit : Store.Root → String → IO Unit := fun _ _ => pure ()
  afterCommit : Store.Root → String → IO Unit := fun _ _ => pure ()

structure Settings where
  stripes : Nat := 4
  capacity : Nat := 64
  slots : Nat := 256
  clock : Clock := .live 1000 unixMs
  adapterFor : String → String := id
  notify : Store.Root → Nat → IO Unit := fun _ _ => pure ()
  tests : TestHooks := {}
  /-- Private simulation only. Revalidate the live session and explicit root grant.
      Not implied by ordinary event grants. No public policy enables this. -/
  rewind : Principal → Store.Root → IO Bool := fun _ _ => pure false

structure Service where
  private mk ::
  db : Store.Database
  registry : Resident.Registry
  cache : Resident.Cache
  private serializer : Resident.Serializer
  private policy : Policy
  private settings : Settings

def Service.start (path : String) (examples : System.FilePath) (policy : Policy)
    (settings : Settings := {}) : IO Service := do
  if let .live tick _ := settings.clock then
    unless tick > 0 && tick <= maxSafe do invalid
  let registry ← Resident.Registry.load examples
  let cache ← Resident.Cache.new settings.slots
  let db ← Store.Database.start path
  try
    let jobs ← Resident.Serializer.start settings.stripes settings.capacity
    return ⟨db,registry,cache,jobs,policy,settings⟩
  catch e => db.stop; throw e

def Service.close (s : Service) : BaseIO Unit := s.serializer.close

def Service.stop (s : Service) : IO Unit := do
  s.serializer.stop
  s.db.stop

def Service.evict (s : Service) (r : Store.Root) : IO Unit := s.cache.invalidate (residentRoot r)

inductive Trusted where
  | deliver (seq : Nat)
  | advance (tick : Nat)
  | wake
  | migrateOrder

inductive Result where
  | recorded (stamp : Store.Stamp) (outcome : Outcome)
  | idle | invalid | unavailable | unknownCommit

private def failure (status : Nat) (code : String) : Store.Reply :=
  ⟨status,json% {"v":1,"op":"error","code":$(code)}⟩

def unavailable := failure 503 "unavailable"
def unknownCommit := failure 503 "unknownCommit"
private def bad := failure 400 "invalid"
private def missing := failure 404 "notFound"

private structure Client where
  principal : Principal
  command : Store.Command
  model : Proofs.Host.Command
  pin : Option Resident.Pin

private def decimal (j : Json) : Option Nat := do
  let .str s := j | none
  let n ← s.toNat?
  guard (n <= maxSafe && toString n == s)
  return n

private def bounded (j : Json) : Bool :=
  match J.obj j with
  | .ok obj => obj.toList.all fun (_,v) => match v with
    | .str s => !s.isEmpty && s.length <= 128
    | .bool _ => true
    | _ => false
  | _ => false

/-- Strict byte and v1 envelope validation is upstream. Do not reconstruct
    the JSON: the exact same value drives the key, authorization and step. -/
private def client? (s : Service) (r : Store.Root) (p : Principal) (j : Json) : Option Client := do
  let .str id := Runtime.field j "commandId" | none
  let machine ← (residentRoot r).machine?
  let common := ["v","op","ref","commandId"]
  guard (Runtime.field j "v" == toJson 1 && Runtime.field j "ref" == .str r.ref)
  let canonical ← (J.canonical j).toOption
  let make := fun expected pin => Client.mk p ⟨p.id,j⟩ ⟨⟨modelScope r,p.id,id⟩,canonical,expected⟩ pin
  match Runtime.field j "op" with
  | .str "create" =>
    guard (Runtime.keys j (common ++ ["version","input"]))
    let .str version := Runtime.field j "version" | none
    let pin ← s.registry.pin? machine version
    let a ← (s.registry.resolve pin).toOption
    let input := Runtime.field j "input"
    guard (bounded input && (Core.readInput input a.definition.input).isSome)
    return make none (some pin)
  | .str "send" =>
    guard (Runtime.keys j (common ++ ["epoch","expectedRevision","event"]))
    let epoch ← decimal (Runtime.field j "epoch")
    let revision ← decimal (Runtime.field j "expectedRevision")
    guard (epoch > 0 && bounded (Runtime.field j "event"))
    return make (some ⟨epoch,revision⟩) none
  | _ => none

private def denial (s : Service) (r : Store.Root) (c : Client) (rows : List Loaded) :
    IO (Option Store.Reply) := do
  match ← s.policy.check c.principal r c.command.request with
  | .expired => return some (failure 401 "unauthenticated")
  | .hidden => return some missing
  | .forbidden => return some (failure 403 "forbidden")
  | .granted =>
    for l in rows do
      let item : Store.Item := ⟨r.ref,l.row.stamp.epoch,l.visible⟩
      unless ← s.policy.observe c.principal r item do return some missing
    return none

private inductive Action where
  | command (c : Client)
  | trusted (t : Trusted)

private def Action.client : Action → Option Client
  | .command c => some c
  | _ => none

private structure Cut where
  prior : Option Loaded
  saved : Option Store.Reply := none
  fact : Option Proofs.Host.Fact := none
  blocked : Bool := false
  fenced : Bool := false

private def readCut (s : Service) (r : Store.Root) (a : Action) : IO Cut :=
  s.db.read fun db => do
    -- Key first, even on create, conflicts and uncertainty recovery.
    let saved ← match a.client with
      | some c => Store.receipt? db r c.command
      | none => pure none
    let prior ← load db s.registry s.cache r
    if prior.any (·.fenceView.isSome) then return {prior,saved,fenced := true}
    let fact ← match a with
      | .trusted (.deliver seq) => fact? db r seq
      | _ => pure none
    let blocked ← match prior, saved with
      | some l, none => failedAdvance db r l.row.stamp
      | _, _ => pure false
    return {prior,saved,fact,blocked}

private inductive Mutation where
  | publicCommand (command : Store.Command) (turn : Option Store.Bundle)
  | internal (turn : Store.Bundle)
  | boundary (target : Store.Artifact)

private structure Plan where
  name : String
  mutation : Mutation
  next : Option Loaded
  -- A due advance precedes the original input in a separate transaction.
  resume : Bool := false

private abbrev Answer := Sum Store.Reply Result
private abbrev Preparation := Sum Answer Plan

private def turn (s : Service) (r : Store.Root) (prior : Option Loaded) (name : String)
    (candidate : Resident.Candidate) (command : Option Store.Command := none)
    (genesis : Option Store.Genesis := none) (inbox : Option Nat := none) (resume := false) : IO Plan := do
  let some h := candidate.next | invalid
  let some clock := (prior.map (·.row.clock)).orElse fun _ => genesis.map (·.clock) | invalid
  let bundle : Store.Bundle := {
    root := r, expected := candidate.expected.map storeStamp,
    entry := candidate.entry, genesis, inbox, adapterFor := s.settings.adapterFor, prior := prior.map (·.row)}
  let m := match command with
    | some c => Mutation.publicCommand c (some bundle)
    | none => .internal bundle
  return ⟨name,m,some (← loaded h clock),resume⟩

private def prepareCommand (s : Service) (r : Store.Root) (c : Client) (prior : Option Loaded) :
    IO Preparation := do
  let current := prior.map fun l => (modelStamp l.row.stamp).toHead
  match Proofs.Host.route true c.model none current with
  | .respond .notFound => return .inl (.inl missing)
  | .reserve _ => return .inr ⟨"reserve",.publicCommand c.command none,none,false⟩
  | .create =>
    let some pin := c.pin | invalid
    let input := Runtime.field c.command.request "input"
    let b ← IO.ofExcept (Resident.create s.registry (residentRoot r) r.ref pin input)
    if b.next.isNone then return .inl (.inl bad)
    let g : Store.Genesis := ⟨← artifact s.registry pin,← s.settings.clock.initial⟩
    return .inr (← turn s r prior "create" b (some c.command) (some g))
  | .send =>
    let some l := prior | invalid
    let event := Runtime.field c.command.request "event"
    unless (Core.readRecorded (json% {"kind":"event","event":$(event)}) l.head.definition #[]).isOk do
      return .inl (.inl bad)
    let b ← IO.ofExcept (l.head.send event)
    return .inr (← turn s r prior "send" b (some c.command))
  | _ => invalid

private def prepareTrusted (s : Service) (r : Store.Root) (op : Trusted) (cut : Cut) : IO Preparation := do
  let some l := cut.prior | return .inl (.inr .invalid)
  match op with
  | .wake => return .inl (.inr .idle)
  | .advance tick =>
    if tick > maxSafe then return .inl (.inr .invalid)
    let b ← IO.ofExcept (l.head.advance tick)
    return .inr (← turn s r cut.prior "advance" b)
  | .deliver seq =>
    let some f := cut.fact | return .inl (.inr .idle)
    let epoch := f.id.effect.epoch
    if epoch != l.head.stamp.epoch || f.capture.timeline != l.head.timeline then
      return .inl (.inr .invalid)
    let b ← IO.ofExcept (l.head.worker (residentRoot r) epoch f.capture f.outcome)
    let work := Runtime.pending l.row.snapshot l.row.timeline
    unless Proofs.Host.correlated (modelScope r) epoch work f || b.entry.decision.outcome == .stale do
      return .inl (.inr .invalid)
    return .inr (← turn s r cut.prior "deliver" b (inbox := some seq))
  | .migrateOrder =>
    unless s.registry.pin? "Order" "1" == some l.head.stamp.pin && l.row.stamp.epoch == 1 &&
        l.row.stamp.revision == 0 do return .inl (.inr .invalid)
    let (target,h) ← orderBoundary s.registry r l.row
    return .inr ⟨"order-1-to-2",.boundary target,some (← loaded h l.row.clock),false⟩

private def prepare (s : Service) (r : Store.Root) (a : Action) (cut : Cut) : IO Preparation := do
  if let some reply := cut.saved then return .inl (.inl reply)
  -- Never allocate a new sequence from a truncated prefix, even on create
  -- or migration. Reads and authorized saved results need no new sequence.
  unless !cut.fenced && s.db.intact r.toScope do
    return .inl (if a.client.isSome then .inl unavailable else .inr .unavailable)
  if cut.blocked then
    match a with
    | .trusted (.advance tick) =>
      -- Only a successful live recovery may replace the failed tip. In
      -- recorded histories preserve every supplied attempt, even invalid ones.
      if let .live .. := s.settings.clock then
        let some l := cut.prior | invalid
        if tick < l.row.snapshot.time then return .inl (.inr .invalid)
    | .command _ => return .inl (.inl unavailable)
    | _ => return .inl (.inr .unavailable)
  let wake := match a with | .trusted .wake => true | _ => false
  if wake || a.client.isSome || cut.fact.isSome then
    if let some l := cut.prior then
      if let some tick ← s.settings.clock.due l.row then
        let b ← IO.ofExcept (l.head.advance tick)
        return .inr (← turn s r cut.prior "advance" b (resume := !wake))
  match a with
  | .command c => prepareCommand s r c cut.prior
  | .trusted op => prepareTrusted s r op cut

private def sameStamp (x y : Option Store.Stamp) : Bool :=
  match x,y with
  | some a,some b => Proofs.Host.current (modelStamp a) (modelStamp b)
  | none,none => true
  | _,_ => false

private def writePlan (db : Connection) (r : Store.Root) (a : Action) (cut : Cut) (plan : Plan) :
    IO (Answer × Option Store.Written) := do
  -- Check again even for a receipt-only reservation and for a due advance
  -- triggered by a client. BEGIN IMMEDIATE holds this cut through COMMIT.
  if let some c := a.client then
    if (← Store.receipt? db r c.command).isSome then Store.lost
  Store.requireOrdinary db r
  unless sameStamp (cut.prior.map (·.row.stamp)) (← Store.stamp? db r) do Store.lost
  match plan.mutation with
  | .publicCommand c b =>
    let result ← Store.applyCommand db r c fun _ => do
      let some bundle := b | Store.lost
      return bundle
    unless result.written.isSome == b.isSome do Store.lost
    return (.inl result.reply,result.written)
  | .internal b =>
    let w ← Store.commit db r "host" plan.name b
    return (.inr (.recorded w.stamp b.entry.decision.outcome),some w)
  | .boundary target =>
    let some l := cut.prior | invalid
    let some next := plan.next | invalid
    let w ← Store.migrateOrder db r "host" l.row.stamp target next.head.accepted
    return (.inr (.recorded w.stamp .accepted),some w)

private def transact (s : Service) (r : Store.Root) (a : Action) (cut : Cut) (plan : Plan) :
    IO (Except Store.Failure (Answer × Option Store.Written)) := do
  let hooks := s.settings.tests
  hooks.prepared r plan.name
  let check : IO Unit := do
    if let some c := a.client then
      if (← denial s r c (cut.prior.toList ++ plan.next.toList)).isSome then invalid
  let result ← s.db.write fun db => do
    check
    let out ← writePlan db r a cut plan
    hooks.beforeCommit r plan.name
    check
    return out
  if result.isOk then
    try hooks.afterCommit r plan.name
    catch e => return .error (.unknownCommit e)
  return result

private def failed (a : Action) (ambiguous : Bool) : Answer :=
  match a with
  | .command _ => .inl (if ambiguous then unknownCommit else unavailable)
  | .trusted _ => .inr (if ambiguous then .unknownCommit else .unavailable)

/-- A trusted request has no client key. An exact journal boundary can
    confirm it. Never resubmit an ambiguous explicit tick by guessing. -/
private def recoverInternal (s : Service) (r : Store.Root) (plan : Plan) : IO Result := do
  let some next := plan.next | return .unknownCommit
  s.db.read fun db => do
    let some l ← load db s.registry s.cache r | return .unknownCommit
    unless l.row == next.row do return .unknownCommit
    let #[last] ← Store.history db r l.row.stamp.position 1 | return .unknownCommit
    match plan.mutation with
    | .boundary _ =>
      if last.kind != "order-1-to-2" then return .unknownCommit
      return .recorded l.row.stamp .accepted
    | .internal b =>
      unless last.evidence == toJson b.entry do return .unknownCommit
      -- Distinct provider events may carry byte-identical outcomes.
      if let some seq := b.inbox then
        let rows ← db.query "SELECT 1 FROM inbox JOIN outbox USING(effect)
          WHERE tenant=? AND environment=? AND ref=? AND seq=? AND consumed_position=?"
          (r.params ++ #[← Store.num seq,← Store.num b.entry.position])
        unless rows == #[#[.integer 1]] do return .unknownCommit
      return .recorded l.row.stamp b.entry.decision.outcome
    | _ => return .unknownCommit

private def run (s : Service) (r : Store.Root) (a : Action) : IO Answer := do
  let uncertain ← IO.mkRef false
  try
    -- Bounded total attempts, including separate due transactions. Exhaustion
    -- blocks bypass; no polling or synthetic clock advance on a normal request.
    for _ in [:4] do
      if let some c := a.client then
        if let some d ← denial s r c [] then return .inl d
      let cut ← readCut s r a
      if let some c := a.client then
        if let some d ← denial s r c cut.prior.toList then return .inl d
      let prepared ← prepare s r a cut
      if let .inl answer := prepared then return answer
      let .inr plan := prepared | invalid
      match ← transact s r a cut plan with
      | .error .retry => s.evict r
      | .error (.unavailable _) =>
        s.evict r
        if let some c := a.client then
          if let some d ← denial s r c (cut.prior.toList ++ plan.next.toList) then return .inl d
        return failed a (← uncertain.get)
      | .error (.unknownCommit _) =>
        uncertain.set true
        s.evict r
        match plan.mutation with
        | .publicCommand .. => continue -- new authoritative cut and saved key first
        | _ =>
          let result ← recoverInternal s r plan
          if !plan.resume then return .inr result
          let .recorded _ .accepted := result | return failed a true
      | .ok (answer,written) =>
        uncertain.set true -- exceptions from here on cannot prove noncommit
        if let some w := written then
          let some next := plan.next | invalid
          unless next.row.stamp == w.stamp do invalid
          discard <| s.cache.installCommitted next.head next.head.stamp
          if let some change := w.change then
            -- A wake hint is not delivery. Even a failed hint cannot undo COMMIT.
            discard <| (s.settings.notify r change).toBaseIO
        if plan.resume then
          let .inr (.recorded _ .accepted) := answer | return failed a false
          uncertain.set false
          continue
        if let some c := a.client then
          if let some d ← denial s r c (plan.next.orElse fun _ => cut.prior).toList then return .inl d
        return answer
    return failed a (← uncertain.get)
  catch _ =>
    s.evict r
    return failed a (← uncertain.get)

abbrev Admission (α : Type) := Option (Task (Except IO.Error α))

/-- Only command entry point for HTTP. No database or task wait on the caller.
    A missing admission means known non-admission, not a rejected decision. -/
def Service.submit (s : Service) (p : Principal) (request : Json) : BaseIO (Admission Store.Reply) := do
  let .str ref := Runtime.field request "ref" | return some (Task.pure (.ok bad))
  let r : Store.Root := ⟨p.scope,ref⟩
  s.serializer.submit (residentRoot r) fun _ => do
    let some c := client? s r p request | return bad
    let .inl answer ← run s r (.command c) | return unknownCommit
    return answer

/-- Internal producers only. Never decode a Trusted value from the wire. -/
def Service.trusted (s : Service) (r : Store.Root) (op : Trusted) : BaseIO (Admission Result) :=
  s.serializer.submit (residentRoot r) fun _ => do
    let .inr result ← run s r (.trusted op) | return .unknownCommit
    return result

/-- Private recovery jobs share the command stripe. Do not wait for another
root job or perform provider IO inside the callback. -/
def Service.recoveryJob (s : Service) (r : Store.Root) (job : IO α) : BaseIO (Admission α) :=
  s.serializer.submit (residentRoot r) fun _ => job

/-- Call only on confirmed boundary writes. Reload via the same verified cold
path as a restart; a failed notification cannot roll back a durable feed. -/
def Service.boundaryCommitted (s : Service) (r : Store.Root) (w : Store.Written) : IO Unit := do
  s.evict r
  let some l ← s.db.read (load · s.registry s.cache r) | invalid
  unless l.row.stamp == w.stamp do invalid
  let some seq := w.change | invalid
  discard <| (s.settings.notify r seq).toBaseIO

/-- Host-issued and private. No client decoder, expiry parameter or supplied steps. -/
structure Offer where
  private mk ::
  approval : Store.Approval
  identity : String
  steps : Array Recovery.Step

inductive Preview where
  | ready (offer : Offer)
  | blocked (block : Recovery.Block)
  | unavailable

private def granted (s : Service) (p : Principal) (r : Store.Root) : IO Bool := do
  unless p.scope == r.toScope && !p.id.isEmpty && !p.generation.isEmpty && !p.session.isEmpty &&
      (residentRoot r).machine? == some "booking" do return false
  s.settings.rewind p r

private def authorize (db : Connection) (s : Service) (p : Principal) (r : Store.Root) : IO Unit := do
  unless ← granted s p r do invalid
  let some item ← Store.item? db r | invalid
  unless ← s.policy.observe p r item do invalid

private def boundTo (a : Store.Approval) (p : Principal) (r : Store.Root) : Bool :=
  a.tenant == r.tenant && a.environment == r.environment && a.ref == r.ref &&
  a.principal == p.id && a.generation == p.generation

/-- Read only. Do not hold a SQLite transaction across the external hash helper. -/
def Service.previewRewind (s : Service) (p : Principal) (r : Store.Root) : BaseIO (Admission Preview) :=
  s.recoveryJob r do
    try
      let .live _ now := s.settings.clock | return .unavailable
      unless s.db.intact r.toScope do return .unavailable
      let (h,plan) ← s.db.read fun db => do
        authorize db s p r
        let some h ← Store.head? db r | invalid
        let .ok plan := Recovery.planRewind s.registry (← Store.readEvidence db s.registry r) | invalid
        if let .ready _ := plan.result then Store.checkSource db r h
        return (h,plan)
      let digest ← Compiler.fingerprint plan.identity
      let expires := (← now) + 60000
      if expires > maxSafe then return .unavailable
      s.db.read (authorize · s p r)
      match plan.result with
      | .blocked block => return .blocked block
      | .ready steps =>
        let a : Store.Approval := ⟨r.tenant,r.environment,r.ref,p.id,p.generation,h.stamp,h.timeline,
          0,0,"booking-rewind/1",digest,expires⟩
        return .ready ⟨a,plan.identity,steps⟩
    catch _ => return .unavailable

/-- Read back only this authority's already accepted offer after a process
restart. Not a fresh preview; no TTL extension or replacement run. -/
def Service.acceptedOffer (s : Service) (p : Principal) (r : Store.Root) : BaseIO (Admission (Option Offer)) :=
  s.recoveryJob r do
    try
      s.db.read fun db => do
        authorize db s p r
        let run ← Store.loadRecovery db s.registry r
        unless boundTo run.approval p r do return none
        authorize db s p r
        return some ⟨run.approval,run.identity,run.steps⟩
    catch _ => return none

/-- Authorize saved replies before new work, even after expiry, a changed head
or lost COMMIT confirmation. Never turn an ambiguous commit into a fresh run. -/
def Service.approveRewind (s : Service) (p : Principal) (r : Store.Root) (id : String) (offer : Offer) :
    BaseIO (Admission Store.Reply) := s.recoveryJob r do
  let a := offer.approval
  let command : Store.Command := ⟨p.id,a.request id⟩
  let check := fun db => do
    unless boundTo a p r do invalid
    authorize db s p r
  let saved := s.db.read fun db => do
    check db
    Store.receipt? db r command
  let hooks := s.settings.tests
  let uncertain ← IO.mkRef false
  try
    unless !id.isEmpty && id.length <= 64 do return unavailable
    let .live _ now := s.settings.clock | return unavailable
    if let some reply ← saved then return reply
    unless s.db.intact r.toScope do return unavailable
    let digest ← Compiler.fingerprint offer.identity
    for _ in [:2] do
      hooks.prepared r "approveRewind"
      let outcome ← s.db.write fun db => do
        check db
        let result ← Store.appendBoundary db s.registry r a id offer.identity digest (← now)
        hooks.beforeCommit r "approveRewind"
        check db
        if result.written.isSome && (← now) >= a.expiresMs then invalid
        return result
      match outcome with
      | .error .retry => s.evict r
      | .error (.unavailable _) => s.evict r; return unavailable
      | .error (.unknownCommit _) => uncertain.set true
      | .ok result =>
        uncertain.set true
        try
          hooks.afterCommit r "approveRewind"
          if let some w := result.written then s.boundaryCommitted r w
          s.db.read check
          return result.reply
        catch _ => pure ()
      if ← uncertain.get then
        s.evict r
        return (← saved).getD unknownCommit
    return unavailable
  catch _ =>
    s.evict r
    return if ← uncertain.get then unknownCommit else unavailable

end Reprise.Host.Commit
