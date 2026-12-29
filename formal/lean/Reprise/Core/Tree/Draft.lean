import Reprise.Core.Chart

namespace Reprise.Core

/-- Per-call working state. Only `snapshot` survives into the next call. -/
structure Draft where
  snapshot : Snapshot
  charts : Std.TreeMap Nat Chart
  trace : Array Trace := #[]
  intents : Array Intent := #[]
  spent : Nat := 0

/-- A write-only channel outside the draft. Neither continuations nor publication
    receive observations. Unlike state, the log survives an error unchanged. -/
structure TreeM (α : Type) where
  observe : Draft → EStateM.Result Failure Draft α × Array RequestRead

namespace TreeM

def run (op : TreeM α) (s : Draft) := (op.observe s).1

private def append (prior : Array RequestRead)
    (next : EStateM.Result Failure Draft α × Array RequestRead) :=
  (next.1, prior ++ next.2)

instance : Monad TreeM where
  pure x := ⟨fun s => (.ok x s, #[])⟩
  bind op f := ⟨fun s =>
    let first := op.observe s
    append first.2 (match first.1 with
      | .ok x t => (f x).observe t
      | .error e t => (.error e t, #[]))⟩

instance : MonadStateOf Draft TreeM where
  get := ⟨fun s => (.ok s s, #[])⟩
  set t := ⟨fun _ => (.ok () t, #[])⟩
  modifyGet f := ⟨fun s => let (x, t) := f s; (.ok x t, #[])⟩

instance : MonadExceptOf Failure TreeM where
  throw e := ⟨fun s => (.error e s, #[])⟩
  tryCatch op handle := ⟨fun s =>
    let first := op.observe s
    match first.1 with
    | .ok .. => first
    | .error e t => append first.2 ((handle e).observe t)⟩

end TreeM

namespace Tree

def freshActor (d : Definition) (input : Fields) : Actor :=
  { fingerprint := d.fingerprint, input, context := d.context }

def initial (d : Definition) (input : Fields) : Draft :=
  { snapshot := { fingerprint := d.fingerprint, actors := #[freshActor d input] }
    charts := Std.TreeMap.ofList [(0, Chart.build d)] }

/-- Rebuild ephemeral indexes after compatibility checks. Parents precede children,
    but removing actors can leave gaps in the incarnation sequence. -/
def resume (d : Definition) (snapshot : Snapshot) : Except Failure Draft := do
  let mut charts := Std.TreeMap.ofList [(0, Chart.build d)]
  for a in snapshot.actors do
    if a.incarnation == 0 then continue
    let some parent := a.parent.bind (charts.get? ·) | throw .type
    let some machine := a.slot.bind (parent.definition.child? ·) | throw .type
    charts := charts.insert a.incarnation (Chart.build machine)
  return { snapshot, charts }

/-- Failure retains attempted trace only, not tentative allocations, effects,
    queue mutations or clock progress. Observations are not part of either draft. -/
def unwind (start : Draft) : EStateM.Result Failure Draft α → EStateM.Result Failure Draft α
  | .ok value draft => .ok value draft
  | .error reason draft => .error reason { start with trace := draft.trace }

def attempt (start : Draft) (action : TreeM α) : EStateM.Result Failure Draft α :=
  unwind start (action.run start)

def checked (result : Except Failure α) : TreeM α :=
  match result with
  | .ok value => pure value
  | .error reason => throw reason

def increment (n : Nat) : TreeM Nat := do
  if n >= maxSafe then throw .overflow
  return n + 1

def charge : TreeM Unit := do
  if (← get).spent >= workLimit then throw .limit
  modify fun d => { d with spent := d.spent + 1 }

def emit (item : Trace) : TreeM Unit :=
  modify fun d => { d with trace := d.trace.push item }

def appendTrace (items : Array Trace) : TreeM Unit :=
  modify fun d => { d with trace := d.trace ++ items }

def modifySnapshot (f : Snapshot → Snapshot) : TreeM Unit :=
  modify fun d => { d with snapshot := f d.snapshot }

def find? (id : Nat) : TreeM (Option Actor) := do
  return (← get).snapshot.actor? id

def actor (id : Nat) : TreeM Actor := do
  let some a ← find? id | throw .type
  return a

def chart (id : Nat) : TreeM Chart := do
  let some c := (← get).charts.get? id | throw .type
  return c

def updateActor (id : Nat) (f : Actor → Actor) : TreeM Unit := do
  let some i := (← get).snapshot.actors.findIdx? (·.incarnation == id) | throw .type
  modifySnapshot fun s => { s with actors := s.actors.modify i f }

/-- Leave old mail in the FIFO. Processing a stale delivery still costs one unit. -/
def remove (id : Nat) : TreeM Unit := do
  modifySnapshot fun s => { s with actors := s.actors.filter (·.incarnation != id) }
  modify fun d => { d with charts := d.charts.erase id }

def enqueue (item : Message) : TreeM Unit :=
  modifySnapshot fun s => { s with mail := s.mail.push item }

def popMail : TreeM (Option Message) := do
  let some item := (← get).snapshot.mail[0]? | return none
  charge
  modifySnapshot fun s => { s with mail := s.mail.extract 1 }
  return some item

def popLocal (id : Nat) : TreeM (Option QueueItem) := do
  let some item := (← actor id).queue[0]? | return none
  charge
  updateActor id fun a => { a with queue := a.queue.extract 1 }
  return some item

/-- Only after correlation. A consumed worker must not get a stop on exit. -/
def consumeWorker (id generation : Nat) : TreeM Unit :=
  updateActor id fun a => { a with pending := a.pending.filter (·.generation != generation) }

def setTime (to : Nat) : TreeM Unit := do
  if to > maxSafe then throw .overflow
  modifySnapshot fun s => { s with time := to }

/-- Fire at most one occurrence: settling it can change the next deadline. -/
def fireDue (to : Nat) : TreeM (Option Timer) := do
  let some timer := (← get).snapshot.timers[0]? | return none
  if timer.deadline > to then return none
  charge
  modifySnapshot fun s => { s with timers := s.timers.extract 1, time := timer.deadline }
  emit (.fire timer.actor timer.transition timer.occurrence timer.deadline)
  return some timer

end Tree
end Reprise.Core
