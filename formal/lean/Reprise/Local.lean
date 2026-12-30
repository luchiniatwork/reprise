import Reprise.Local.Requests

/-! Private, serial, process-scoped handles. No paths, worker adapters, public
    protocol operations, or user-controlled executable code. -/
open Lean
namespace Reprise.Local
open Reprise.Runtime

structure Session where
  next : Nat := 1
  writers : Std.TreeMap Nat LocalActor := {}

private def install (session : IO.Ref Session) (a : LocalActor) : IO Json := do
  let id := (← session.get).next
  session.modify fun s => ⟨id + 1, s.writers.insert id a⟩
  return json% {handle: $(id), timeline: $(a.timeline), sandbox: $(a.sandbox)}

/-- One trusted artifact decode per group. No initial checkpoint or oracle result. -/
def history (d : Definition) (run : Json) : Except String (Array Decision) := do
  J.members run ["input", "recorded"]
  let mut head := Core.initialize d (← run.getObjVal? "input")
  let mut decisions := #[head]
  for envelope in ← J.arr (← run.getObjVal? "recorded") do
    let some snapshot := head.snapshot | throw "Attempt after failed initialization"
    let next := Core.step d snapshot envelope
    decisions := decisions.push next
    if next.outcome == .accepted then head := next
  return decisions

private def batch (artifact runs : Json) : Except String Json := do
  let d : Definition ← fromJson? artifact
  return toJson (← (← J.arr runs).mapM (history d))

private def actorCommand (session : IO.Ref Session) (id : Nat) (a : LocalActor)
    (method : String) (args : List Json) : Action Json := do
  match method, args with
  | "send", [event] => return toJson (← a.send event)
  | "record", [cause] => return toJson (← a.record cause)
  | "resolve", [work, outcome] => return toJson (← a.resolve work outcome)
  | "advance", [tick] => return toJson (← a.advance tick)
  | "at", [revision] => return toJson (← a.at revision)
  | "getSnapshot", [] => return toJson (← a.getSnapshot)
  | "inspect", [] => return toJson (← a.inspect)
  | "export", [] => a.export
  | "replay", [interval] => return toJson (← a.replay interval)
  | "explore", [search] => return toJson (← a.explore search)
  | "fork", [revision, fresh] => install session (← a.fork revision fresh)
  | "eventTypes", [revision] =>
    let some p := (← a.at revision).decision.projection | throw (.invalid "No projection")
    if p.status == .done then return .arr #[]
    return toJson ((Core.Chart.build (← a.inspect).definition).eventTypes p.value)
  | "reads", [] => return toJson (← checked (reads (← a.inspect)))
  | "requests", [search] => checked (requests (← a.inspect) search)
  | "check", [rules] => checked (check (← a.inspect) rules none)
  | "search", [rules, search] => checked (check (← a.inspect) rules (some search))
  | "close", [] =>
    session.modify fun s => {s with writers := s.writers.erase id}
    return .null
  | _, _ => throw (.invalid "Unknown local method or invalid arguments")

-- Keep the strict v1 handshake byte-compatible. Richer discovery is opt-in.
private def capabilities : Json :=
  json% {kernel: "lean", format: "statechart/1", profile: $(profile),
    journal: $(format), properties: "reprise-properties/1", features:
      ["model", "cedar", "mutate", "batch", "replay", "fork", "explore", "eventTypes", "check", "search", "requests"]}

private def description : Json :=
  json% {
    capabilities: $(capabilities),
    execution: {writer: "session-local", durable: false, statelessStep: true, dispatch: false},
    discovery: {eventTypes: "structural", payloadCheck: "explore", generatesPayloads: false},
    exploration: {strategy: "breadth-first", requiresSamples: true,
      bounds: ["maxDepth", "maxStates", "maxSteps"], earlyExitOnMatch: false},
    history: {replay: "recompute", workerOutcomes: "recorded", fork: "sandbox"},
    limits: {actors: $(treeLimit), settlement: $(workLimit), collection: $(vectorLimit),
      selectorStages: $(Selectors.maxStages), selectorUnits: $(Selectors.budget)}
  }

private def command (session : IO.Ref Session) (request : Json) : Action Json := do
  let bad := Error.invalid "Invalid local request"
  unless keys request ["v", "op", "method", "args"] && (J.counter request "v").toOption == some 1 do
    throw bad
  let .str method := field request "method" | throw bad
  let .arr args := field request "args" | throw bad
  match method, args.toList with
  | "capabilities", [] => return capabilities
  | "describe", [] => return description
  | "create", [options] => install session (← createActor options)
  | "import", [archive] => install session (← importJournal archive)
  | "batch", [d, runs] => checked ((batch d runs).mapError Error.invalid)
  | _, handle :: rest =>
    let .ok id := J.safeNat handle | throw bad
    let some a := (← session.get).writers.get? id | throw (.invalid "Unknown writer")
    actorCommand session id a method rest
  | _, [] => throw bad

def dispatch (session : IO.Ref Session) (request : Json) : IO (Except String Json) := do
  try
    match ← (command session request).run with
    | .ok result => return .ok (json% {value: $(result)})
    | .error (.invalid msg) => return .ok (json% {invalid: $(msg)})
    | .error (.divergence d) => return .ok (json% {divergence: $(toJson d)})
  catch _ => return .error "Local operation failed"

end Reprise.Local
