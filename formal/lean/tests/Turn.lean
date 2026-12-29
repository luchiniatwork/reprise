import Reprise.Core.Request
import Lean.Data.Json.Elab

open Lean Reprise Reprise.Core

private def check (condition : Bool) (why : String) : Except String Unit :=
  unless condition do throw why

-- Typed graph slices allow seeding counters and fingerprints that portable
-- histories cannot reach. No compiler or external worker is involved.
private def machine (name : String) (nodes : Array Node) (edges : Array Edge)
    (children : List (String × Definition) := []) : Definition :=
  { id := name, fingerprint := name, version := "1", initial := "a", input := json% {}
    context := {}, contextSchema := json% {}, publicView := {}, sourceMap := {}
    bindings := json% {format: "bindings/1", workers: {"work@1": {request: {}, result: {}, receipt: {}, error: {}}}}
    recovery := json% {policies: {}, landing: {}, order: []}
    «public» := ⟨name, "1", json% {GO: {}, MISS: {}, NO: {}}, json% {}, #[], nodes.map (·.id), #[]⟩
    graph := ⟨nodes, edges⟩, children }

private def boot (d : Definition) : Except String (Snapshot × Projection) := do
  let decision := Reprise.Core.initialize d (json% {})
  let some s := decision.snapshot | throw s!"initialization: {repr decision.outcome}"
  let some p := decision.projection | throw "missing projection"
  return (s, p)

private def go := json% {kind: "event", event: {type: "GO"}}
private def advance (to : Nat) := Json.mkObj [("kind", "advance"), ("to", toJson to)]
private def again : Edge := { id := "again", source := "a", trigger := .on, event := some "GO", target := some "a" }
private def child := machine "child" #[{ id := "a" }] #[again]
private def family := machine "parent" #[{ id := "a", child? := some ⟨"kid", json% {}⟩ }] #[again] [("kid", child)]

private def compatibility : Except String Unit := do
  let (s, p) ← boot family
  let other := { family with profile := "other" }
  check (Reprise.Core.initialize other (json% {}) == { outcome := .invalid }) "initial profile"
  for (d, previous) in [(other, s), (family, { s with profile := "other" }),
      (family, { s with fingerprint := "other" }),
      (family, { s with actors := s.actors.modify 0 fun a => { a with fingerprint := "child" } }),
      (family, { s with actors := s.actors.modify 1 fun a => { a with fingerprint := "parent" } }),
      ({ family with children := [("kid", { child with profile := "other" })] }, s),
      ({ family with children := [] }, s)] do
    check (step d previous go == { outcome := .invalid, snapshot := some previous }) "mismatch projected or ran"
  let bad := json% {kind: "deliver", actor: 1, recorded: {kind: "advance", to: 3}}
  check (step family s bad == { outcome := .invalid, snapshot := some s, projection := some p }) "nested advance"
  let stale := json% {kind: "deliver", actor: 42, recorded: null}
  check (step family s stale == { outcome := .stale, snapshot := some s, projection := some p }) "outer before inner"
  let request := Json.mkObj [("v", toJson 1), ("op", "initialize"), ("definition", toJson family), ("input", .null)]
  check ((← handleRequest request) == { outcome := .invalid }) "invalid input is not a transport failure"
  check (!(handleRequest (request.mergeObj (json% {v: 2}))).isOk) "protocol version"

private def counters : Except String Unit := do
  let busy : Node := { id := "busy", invoke := some ⟨"work", "work@1", json% {}⟩ }
  let d := machine "job" #[{ id := "a" }, busy] #[
    { again with target := some "busy" },
    { id := "wait", source := "busy", trigger := .after, delay? := some 2, target := some "a" },
    { id := "deny", source := "a", trigger := .on, event := some "NO", deny := true }]
  let (s, p) ← boot d
  let last := { s with generation := maxSafe - 1, revision := maxSafe - 1, occurrence := maxSafe - 1, time := maxSafe - 2 }
  let trace : Array Trace := #[.take 0 "again", .exit 0 "a", .enter 0 "busy"]
  let scheduled := trace.push (.schedule 0 "wait" maxSafe maxSafe)
  let ok := step d last go
  let some live := ok.snapshot | throw "missing checkpoint"
  check (ok.outcome == .accepted && live.revision == maxSafe && ok.trace == scheduled &&
    ok.intents == #[.invoke 0 ⟨"work", maxSafe, "work@1", {}⟩]) "last safe turn"
  for seed in [{ last with generation := maxSafe }, { last with occurrence := maxSafe },
      { last with time := maxSafe - 1 }, { last with revision := maxSafe }] do
    let attempted := if seed.revision == maxSafe then scheduled else trace
    check (step d seed go == {
      outcome := .failed .overflow, snapshot := some seed
      projection := some { p with revision := seed.revision }, trace := attempted }) "counter rollback or trace"
  let atMax := { last with revision := maxSafe }
  check (step d atMax (json% {kind: "event", event: {type: "NO"}}) == {
    outcome := .denied, snapshot := some atMax, projection := some { p with revision := maxSafe }, trace := #[.deny 0 "deny"] })
    "refusal at maximum revision"
  check (step d live (advance maxSafe) == {
    outcome := .failed .overflow, snapshot := some live
    projection := ok.projection, trace := #[.fire 0 "wait" maxSafe maxSafe, .take 0 "wait", .exit 0 "busy", .enter 0 "a"] })
    "revision checked after firing; stop and time rolled back"
  check ((step d live (advance (maxSafe + 1))).outcome == .invalid) "unsafe clock ingress"

-- Neither counter failure nor a later type fault may erase a speculative read.
private def reads : Except String Unit := do
  let busy : Node := { id := "busy", invoke := some ⟨"work", "work@1", json% {id: "valid"}⟩ }
  let base := machine "reads" #[{ id := "a" }, busy] #[{ again with target := some "busy" }]
  let d := {base with bindings := json% {workers: {"work@1": {request: {id: "id"}}}}}
  let (s, _) ← boot d
  for seed in [{s with generation := maxSafe}, {s with revision := maxSafe}] do
    let (decision, log) := observeStep d seed go
    check (decision == step d seed go && decision.outcome == .failed .overflow &&
      decision.snapshot == some seed && decision.intents.isEmpty) "overflow changed a decision"
    check (toJson log == json% [{worker: "work", src: "work@1", field: "id", fault: null}])
      "missing speculative ID before overflow"
  -- Typed but not compiler-produced input: missing reference is not JSON null.
  let bad := {busy with invoke := some ⟨"work", "work@1", json% {id: "$input.absent"}⟩}
  let missing := {d with graph := {d.graph with nodes := #[{ id := "a" }, bad]}}
  let (decision, log) := observeStep missing s go
  check (decision.outcome == .failed .type && toJson log ==
    json% [{worker: "work", src: "work@1", field: "id", fault: "invalid-id"}]) "missing expression"

private def budget : Except String Unit := do
  let cycle : Edge := { id := "loop", source := "a", trigger := .always, guard := some (.bool true), target := some "a" }
  let node : Node := { id := "a", invoke := some ⟨"work", "work@1", json% {}⟩ }
  let d := machine "loop" #[node] #[cycle]
  let guardTrace := Trace.guard 0 "loop" true
  let lap := #[guardTrace, .take 0 "loop", .exit 0 "a", .enter 0 "a"]
  let trace := (#[Trace.enter 0 "a"] ++ (Array.replicate 100 lap).flatten).push guardTrace
  check (Reprise.Core.initialize d (json% {}) == { outcome := .failed .limit, trace }) "guard before 101st take"
  -- Exactly 100 dequeues on initialization must still test the final guard.
  let fifo := fun n => machine "queue" #[{ id := "a", entry? := some { raise := Array.replicate n "MISS" } }]
    #[{ cycle with guard := some (.bool false) }]
  let miss := Trace.guard 0 "loop" false
  let expected := #[Trace.enter 0 "a", miss] ++ (Array.replicate 100 #[.dequeue 0 "MISS", miss]).flatten
  let stable := Reprise.Core.initialize (fifo 100) (json% {})
  check (stable.outcome == .accepted && stable.trace == expected) "stability after final unit"
  check (Reprise.Core.initialize (fifo 101) (json% {}) == { outcome := .failed .limit, trace := expected })
    "no trace for over-budget dequeue"

private def timerMail : Except String Unit := do
  let kid := machine "kid" #[{ id := "a" }, { id := "end", final := true }] #[again,
    { id := "finish", source := "a", trigger := .after, delay? := some 2, target := some "end" }]
  let d := machine "timer" #[{ id := "a", child? := some ⟨"kid", json% {}⟩ }, { id := "done", final := true }] #[
    { id := "restart", source := "a", trigger := .after, delay? := some 2, sendTo? := some #[⟨"kid", "GO", json% {}⟩] },
    { id := "leave", source := "a", trigger := .childDone, target := some "done" }] [("kid", kid)]
  let (s, _) ← boot d
  let result := step d s (advance 10)
  let some next := result.snapshot | throw "no advance checkpoint"
  check (result.outcome == .accepted && next.time == 10 && next.revision == 1 && next.actors.size == 1 &&
    next.mail.isEmpty && next.timers.isEmpty && result.trace == #[.fire 0 "restart" 1 2, .take 0 "restart",
      .send 0 (some 1) "GO", .message 1 0 "GO", .take 1 "again", .exit 1 "a", .cancel 1 "finish" 2 2,
      .enter 1 "a", .schedule 1 "finish" 3 4, .fire 1 "finish" 3 4, .take 1 "finish", .exit 1 "a", .enter 1 "end",
      .finish 1, .take 0 "leave", .exit 0 "a", .enter 0 "done"]) "mail before tied timer; re-entry at deadline"

private def staleMail : Except String Unit := do
  -- Both sends precede finish. The first replaces the sender, invalidating
  -- both the second send and the finish before the replacement starts.
  let send : SendTo := ⟨"$parent", "GO", json% {}⟩
  let kid := machine "kid" #[{ id := "a" },
    { id := "end", final := true, entry? := some { sendTo? := some #[send, send] } }]
    #[{ again with target := some "end" }]
  let d := { family with children := [("kid", kid)] }
  let (s, _) ← boot d
  let result := step d s (json% {kind: "deliver", actor: 1, recorded: {kind: "event", event: {type: "GO"}}})
  check (result.outcome == .accepted && result.trace.extract 5 == #[.message 0 1 "GO", .take 0 "again",
    .exit 0 "a", .stopChild 0 1 "kid", .enter 0 "a", .invokeChild 0 2 "kid", .drop 0, .drop 1,
    .start 2, .enter 2 "a"]) "stale sender and finish after replacement"

private def completions : Except String Unit := do
  -- Consuming the first completion reopens a region. Keep the sibling's
  -- completion but invalidate the queued parallel completion.
  let d := machine "regions" #[
    { id := "a", regions? := some #["a.l", "a.r"] },
    { id := "a.l", parent := some "a", initial := some "a.l.f" },
    { id := "a.l.f", parent := some "a.l", final := true }, { id := "a.l.open", parent := some "a.l" },
    { id := "a.r", parent := some "a", initial := some "a.r.f" },
    { id := "a.r.f", parent := some "a.r", final := true }, { id := "done", final := true }] #[
    { id := "leave", source := "a", trigger := .complete, target := some "done" },
    { id := "reopen", source := "a.l", trigger := .complete, target := some "a.l.open" }]
  let result := Reprise.Core.initialize d (json% {})
  check (result.outcome == .accepted && result.trace.extract 5 == #[.complete 0 "a.l", .take 0 "reopen",
    .exit 0 "a.l.f", .exit 0 "a.l", .enter 0 "a.l", .enter 0 "a.l.open", .complete 0 "a.r"])
    "invalidated parallel completion"

def main : IO Unit := do
  for test in [compatibility, counters, reads, budget, timerMail, staleMail, completions] do
    if let .error reason := test then throw (IO.userError reason)
  IO.println "Lean turn checks passed"
