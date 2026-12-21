import Reprise.Runtime

open Lean Reprise Reprise.Runtime

-- Test-only scenario runner. Only input operations/data cross the boundary.
private structure Session where
  actors : IO.Ref (Dict LocalActor)
  log : IO.Ref (Array Json)

private def Session.install (s : Session) (name : String) (a : LocalActor) : IO Json := do
  s.actors.modify (·.insert name a)
  return json% {"timeline": $(a.timeline), "sandbox": $(a.sandbox)}

private def failure : Runtime.Error → Json
  | .invalid message => json% {"error": $(message)}
  | .divergence d => json% {"divergence": $(toJson d)}

-- Set semantics, commit-before-notify, fixed iteration, callback failures and
-- reentrant writes. Reads, exploration and forks in a callback must not notify.
private def observe (s : Session) (a : LocalActor) : IO Unit := do
  let last ← newListener fun p => s.log.modify (·.push (json% ["late", $(p.revision)]))
  let off ← IO.mkRef (pure () : IO Unit)
  let first ← newListener fun p => do
    let j ← a.inspect
    let attempt ← (a.send (json% {"type":"CONFIRM"})).run
    let msg := match attempt with | .ok _ => "unexpected write" | .error e => toString e
    let read ← (a.replay).run
    let _ ← (a.fork (toJson p.revision) (.str s!"observed/{p.revision}")).run
    s.log.modify (·.push (json% ["first", $(toJson p), $(j.entries.size), $(msg), $(read.isOk)]))
    (← off.get)
    let _ ← a.subscribe last
    throw (IO.userError "observer failed")
  let second ← newListener fun p => s.log.modify (·.push (json% ["second", $(toJson p)]))
  let _ ← a.subscribe first
  let _ ← a.subscribe first
  off.set (← a.subscribe second)

/-- Recover correlations only from this writer's own earlier invoke intents. -/
private def portable (a : LocalActor) (recorded : Json) : Runtime.Action Entry := do
  let cause := json% {"timeline": $(a.timeline), "recorded": $(recorded)}
  let delivered := field recorded "kind" == .str "deliver"
  let envelope := if delivered then field recorded "recorded" else recorded
  let actor := if delivered then field recorded "actor" else toJson 0
  unless [.str "done", .str "error", .str "unknown"].contains (field envelope "kind") do
    return ← a.record cause
  let mut worker := json% {"src":"missing@1","request":{}}
  for entry in (← a.inspect).entries do
    for intent in entry.decision.intents do
      if let .invoke id work := intent then
        if actor == toJson id && field envelope "id" == .str work.id &&
            field envelope "generation" == toJson work.generation then
          worker := json% {"src": $(work.src), "request": $(toJson work.request)}
  a.record (cause.mergeObj (json% {"worker": $(worker)}))

private def command (s : Session) (cmd : Json) : Runtime.Action Json := do
  let op := (J.field (α := String) cmd "op").toOption.getD ""
  let name := (J.field (α := String) cmd "id").toOption.getD "root"
  let arg := field cmd "arg"
  let extra := field cmd "extra"
  match op with
  | "create" => s.install name (← createActor arg)
  | "import" => s.install name (← importJournal arg)
  | "log" => return .arr (← s.log.get)
  | _ =>
    let some a := (← s.actors.get).get? name | throw (.invalid s!"missing actor {name}")
    match op with
    | "inspect" => return toJson (← a.inspect)
    | "getSnapshot" => return toJson (← a.getSnapshot)
    | "at" => return toJson (← a.at arg)
    | "send" => return toJson (← a.send arg)
    | "advance" => return toJson (← a.advance arg)
    | "record" => return toJson (← a.record arg)
    | "portable" => return toJson (← portable a arg)
    | "resolve" => return toJson (← a.resolve arg extra)
    | "pending" =>
      let point ← a.at arg
      let some effect := point.pending[0]? | throw (.invalid "missing test effect")
      return toJson (← a.resolve (toJson effect) extra)
    | "fork" =>
      let branch ← a.fork arg extra
      s.install branch.timeline branch
    | "replay" => return toJson (← a.replay ((J.field? cmd "arg").getD (Json.mkObj [])))
    | "export" => a.export
    | "explore" => return toJson (← a.explore arg)
    | "observe" => observe s a; return .null
    | _ => throw (.invalid s!"unknown operation {op}")

def main : IO Unit := do
  let input ← (← IO.getStdin).readToEnd
  let programs ← IO.ofExcept (Json.parse input >>= J.arr)
  for program in programs do
    let s : Session := ⟨← IO.mkRef {}, ← IO.mkRef #[]⟩
    let mut results := #[]
    for cmd in ← IO.ofExcept program.getArr? do
      let result ← (command s cmd).run
      results := results.push (match result with
        | .ok data => json% {"ok": $(data)}
        | .error e => failure e)
    IO.println (Json.arr results).compress
