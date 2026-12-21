import Reprise.Core.Tree
import Lean.Data.Json.Elab

open Lean Reprise Reprise.Core

private def check (condition : Bool) (why : String) : Except String Unit :=
  unless condition do throw why

private def run (start : Draft) (action : TreeM Unit) : Except String Draft :=
  match Tree.attempt start action with
  | .error e d => .error s!"unexpected {repr e} after {repr d.trace}"
  | .ok _ d => .ok d

private def fails (start : Draft) (reason : Failure) (trace : Array Trace) (action : TreeM Unit) :
    Except String Unit := do
  let .error e d := Tree.attempt start action | throw s!"expected {repr reason}"
  check (e == reason && d.trace == trace) s!"unexpected failure {repr e} after {repr d.trace}"
  check (d.snapshot == start.snapshot && d.intents.isEmpty && d.charts.keys == start.charts.keys)
    "leaked tentative state"

private def key (v : String) : Fields := Std.TreeMap.ofList [("key", Scalar.str v)]
private def job (slot : String) : Child := ⟨slot, json% {key: "$context.key"}⟩
private def tell (slot : String) : SendTo := ⟨slot, "SET", json% {key: "$context.key"}⟩
private def worker : Node :=
  { id := "busy", entry? := some { assign := #[json% {key: "$input.key"}] }
    invoke := some ⟨"write", "work@1", json% {key: "$context.key"}⟩ }

private def afterEdge (source name : String) (delay : Nat) : Edge :=
  { id := name, source, trigger := .after, delay? := some delay, target := some source }

-- Typed graph slices: no transition loop, compiler or external worker in these checks.
private def machine (name : String) (nodes : Array Node) (edges : Array Edge := #[])
    (children : List (String × Definition) := []) : Definition :=
  { id := name, fingerprint := name, version := "1", initial := "busy"
    input := json% {key: "id"}, context := key "original", contextSchema := json% {key: "id", copy: "id"}
    bindings := json% {workers: {"work@1": {request: {key: "id"}}}}
    publicView := {}, sourceMap := {}, recovery := json% {}
    «public» := ⟨name, "1", json% {SET: {key: "id"}}, json% {}, #[], nodes.map (·.id), #[]⟩
    graph := ⟨nodes, edges⟩, children }

private def leaf := machine "leaf" #[worker] #[afterEdge "busy" "timeout" 5]
private def root := machine "root" #[{ id := "busy" }] #[] [("job", leaf)]
private def pending (generation : Nat) (v : String) : Invocation := ⟨"write", generation, "work@1", key v⟩

private def captures : Except String Unit := do
  let start := Tree.initial root (key "input")
  let d ← run start do
    Tree.act 0 {
      assign := #[json% {key: "$event.key", copy: "$context.key"}, json% {key: "$context.copy", copy: "$context.key"}]
      raise := #["A", "B"], spawn? := some ⟨"job", json% {key: "$context.copy"}⟩
      sendTo? := some #[tell "job"] } (Std.TreeMap.ofList [("event", key "captured")])
    Tree.enter 1 worker
    Tree.act 1 { assign := #[json% {key: "$result.key"}], sendTo? := some #[tell "$parent"] }
      (Std.TreeMap.ofList [("result", key "changed")])
    Tree.act 0 { assign := #[json% {key: "$error.key"}] } (Std.TreeMap.ofList [("error", key "new")])
  let some a := d.snapshot.actor? 0 | throw "root"
  let some b := d.snapshot.actor? 1 | throw "job"
  check (a.queue == #[.raise "A", .raise "B"] && a.context.get? "key" == some (.str "new")) "action scope"
  check (b.input == key "captured" && b.context == key "changed" && b.owner.isNone) "spawn input"
  check (b.pending == #[pending 1 "captured"] && d.intents == #[.invoke 1 (pending 1 "captured")])
    "worker request must capture post-entry context"
  check (d.snapshot.mail == #[.start 1, .message 1 0 ((key "original").insert "type" (.str "SET")),
    .message 0 1 ((key "changed").insert "type" (.str "SET"))]) "mail capture"
  let replaced ← run d do
    Tree.act 0 { stop? := some "job", spawn? := some (job "job"), sendTo? := some #[tell "job"] }
    Tree.enter 2 worker
    Tree.consumeWorker 2 2
    Tree.exit 2 worker
  check (replaced.intents == #[.invoke 1 (pending 1 "captured"), .stop 1 "write" 1, .invoke 2 (pending 2 "new")])
    "stop before re-invoke; consumed worker not stopped"
  check (replaced.snapshot.mail == d.snapshot.mail ++ #[.start 2, .message 2 0 ((key "new").insert "type" (.str "SET"))])
    "stale mail must not be retargeted"
  check (replaced.trace == #[.spawn 0 1 "job", .send 0 (some 1) "SET", .enter 1 "busy", .schedule 1 "timeout" 1 5,
    .send 1 (some 0) "SET", .cancel 1 "timeout" 1 5, .stopChild 0 1 "job", .spawn 0 2 "job",
    .send 0 (some 2) "SET", .enter 2 "busy", .schedule 2 "timeout" 2 5, .exit 2 "busy", .cancel 2 "timeout" 2 5])
    "replacement order"
  let .ok resumed := Tree.resume root replaced.snapshot | throw "resume"
  check (resumed.charts.keys == [0, 2] && resumed.trace.isEmpty && resumed.intents.isEmpty) "resume by incarnation"
  let popped ← run resumed do
    discard <| Tree.popLocal 0
    discard Tree.popMail
  check (popped.spent == 2 && (popped.snapshot.actor? 0).map (·.queue) == some #[.raise "B"] &&
    popped.snapshot.mail == replaced.snapshot.mail.extract 1) "charged FIFO pops"

private def nested : Except String Unit := do
  let parent := { worker with entry? := some { spawn? := some (job "inner") } }
  let branch := machine "branch" #[parent] #[afterEdge "busy" "outer" 2] [("inner", leaf)]
  let owner : Node := {
    id := "busy", child? := some (job "second")
    entry? := some { spawn? := some (job "first"), sendTo? := some #[tell "second"] }
    exit? := some { sendTo? := some #[tell "second"] } }
  let d := machine "nested" #[owner] #[afterEdge "busy" "rootTimer" 4] [("first", branch), ("second", leaf)]
  let live ← run (Tree.initial d (key "input")) do
    Tree.enter 0 owner
    Tree.enter 1 parent
    Tree.enter 2 worker
    Tree.enter 3 worker
  check (live.trace.extract 0 6 == #[.enter 0 "busy", .spawn 0 1 "first", .send 0 none "SET", .drop 0,
    .invokeChild 0 2 "second", .schedule 0 "rootTimer" 1 4]) "entry actions precede child allocation"
  check ((live.snapshot.actor? 2).bind (·.owner) == some "busy") "invoked owner"
  let .ok resumed := Tree.resume d live.snapshot | throw "nested reconstruction"
  check ((resumed.charts.get? 3).map (·.definition.id) == some "leaf") "nested chart"
  let stopped ← run resumed (Tree.stopDescendants 0)
  check (stopped.trace == #[.cancel 3 "timeout" 4 5, .stopChild 1 3 "inner", .cancel 1 "outer" 2 2,
    .stopChild 0 1 "first", .cancel 2 "timeout" 3 5, .stopChild 0 2 "second"]) "postorder stop"
  check (stopped.intents == #[.stop 3 "write" 3, .stop 1 "write" 1, .stop 2 "write" 2]) "worker stop order"
  check (stopped.charts.keys == [0] && stopped.snapshot.actors.size == 1 && stopped.snapshot.timers.size == 1 &&
    stopped.snapshot.mail == live.snapshot.mail && stopped.spent == 0) "subtree removal"
  let exited ← run resumed (Tree.exit 0 owner)
  check (exited.trace == #[.exit 0 "busy", .send 0 (some 2) "SET", .cancel 2 "timeout" 3 5,
    .stopChild 0 2 "second", .cancel 0 "rootTimer" 1 4] && exited.charts.keys == [0, 1, 3])
    "exit actions precede owned cleanup; spawns survive"

private def workers : Except String Unit := do
  let other := { worker with id := "parallel", invoke := some ⟨"copy", "work@1", json% {key: "$input.key"}⟩ }
  let jobs := machine "jobs" #[worker, other]
  let start := Tree.initial { root with children := [("job", jobs)] } {}
  let live ← run start do
    Tree.act 0 { spawn? := some (job "job") }
    Tree.enter 1 worker
    Tree.enter 1 other
  let .ok resumed := Tree.resume { root with children := [("job", jobs)] } live.snapshot | throw "resume jobs"
  let stopped ← run resumed (Tree.stopDescendants 0)
  check (stopped.intents == #[.stop 1 "write" 1, .stop 1 "copy" 2]) "pending order within actor"
  let exited ← run resumed (Tree.exit 1 other)
  check (exited.intents == #[.stop 1 "copy" 2] &&
    (exited.snapshot.actor? 1).map (·.pending) == some #[pending 1 "original"]) "owner-specific worker stop"
  fails resumed .overflow #[.exit 1 "parallel"] do
    Tree.exit 1 other
    discard <| Tree.increment maxSafe

private def timers : Except String Unit := do
  let a : Node := { id := "a" }
  let b : Node := { id := "b" }
  let d := machine "clock" #[a, b] #[afterEdge "a" "late" 8, afterEdge "a" "early" 2, afterEdge "b" "tie" 2]
  let scheduled ← run (Tree.initial d {}) do
    Tree.setTime 3
    Tree.enter 0 a
    Tree.enter 0 b
    discard <| Tree.fireDue 4
  check (scheduled.snapshot.timers.map (·.occurrence) == #[2, 3, 1] && scheduled.spent == 0) "deadline / occurrence"
  let fired ← run scheduled do
    discard <| Tree.fireDue 11
    Tree.exit 0 a
    Tree.enter 0 a
    discard <| Tree.fireDue 11
    discard <| Tree.fireDue 11
  check (fired.spent == 3 && fired.snapshot.time == 7 && fired.snapshot.timers == #[⟨0, "a", "late", 4, 13⟩])
    "one-shot timers and re-entry at deadline"
  check (fired.trace.extract 5 == #[.fire 0 "early" 2 5, .exit 0 "a", .cancel 0 "late" 1 11,
    .enter 0 "a", .schedule 0 "late" 4 13, .schedule 0 "early" 5 7, .fire 0 "tie" 3 5, .fire 0 "early" 5 7])
    "fire/cancel/re-entry order"
  let cancelled ← run scheduled (Tree.exit 0 a)
  check (cancelled.trace.extract 5 == #[.exit 0 "a", .cancel 0 "early" 2 5, .cancel 0 "late" 1 11])
    "cancel in timer order"
  fails { scheduled with spent := workLimit } .limit scheduled.trace (discard <| Tree.fireDue 5)
  let base := Tree.initial d {}
  fails base .overflow #[.enter 0 "a", .schedule 0 "late" maxSafe 8] do
    Tree.modifySnapshot fun s => { s with occurrence := maxSafe - 1 }
    Tree.enter 0 a

private def failures : Except String Unit := do
  let start := Tree.initial root (key "input")
  let spawn := Tree.act 0 { spawn? := some (job "job") }
  fails start .type #[.spawn 0 1 "job"] do spawn; spawn
  let bad : SendTo := ⟨"job", "SET", json% {key: "$event.key"}⟩
  let extra : Scopes := Std.TreeMap.ofList [("event", Std.TreeMap.ofList [("key", Scalar.null)])]
  let dropped ← run start (Tree.act 0 { sendTo? := some #[bad] } extra)
  check (dropped.trace == #[.send 0 none "SET", .drop 0]) "absent recipient skips payload evaluation"
  fails start .type #[.spawn 0 1 "job", .enter 1 "busy", .schedule 1 "timeout" 1 5, .send 0 (some 1) "SET"] do
    spawn
    Tree.enter 1 worker
    Tree.act 0 { assign := #[json% {key: "tentative"}], raise := #["X"], sendTo? := some #[bad] } extra
  fails start .type #[] (Tree.act 0 { assign := #[json% {key: "ok"}, json% {key: "$event.key"}] } extra)
  fails start .overflow #[] do
    Tree.modifySnapshot fun s => { s with incarnation := maxSafe }
    spawn
  for seed in [{ start.snapshot with generation := maxSafe }, { start.snapshot with occurrence := maxSafe },
      { start.snapshot with time := maxSafe - 4 }] do
    fails { start with snapshot := seed } .overflow #[.spawn 0 1 "job", .enter 1 "busy"] do
      spawn
      Tree.enter 1 worker
  let atMax ← run start do
    Tree.setTime (maxSafe - 5)
    Tree.modifySnapshot fun s => { s with generation := maxSafe - 1, occurrence := maxSafe - 1 }
    spawn
    Tree.enter 1 worker
  check (atMax.snapshot.generation == maxSafe && atMax.snapshot.occurrence == maxSafe &&
    atMax.snapshot.timers[0]?.map (·.deadline) == some maxSafe) "last safe allocations"
  fails start .limit (Array.replicate workLimit (.drop 1)) do
    for _ in [:workLimit + 1] do
      Tree.enqueue (.start 1)
      discard Tree.popMail
      Tree.emit (.drop 1)
  let slots := (List.range treeLimit).map fun i => (s!"slot{i}", leaf)
  let full ← run (Tree.initial { root with children := slots } {}) do
    for i in [:treeLimit - 1] do Tree.act 0 { spawn? := some (job s!"slot{i}") }
  check (full.snapshot.actors.size == treeLimit && full.spent == 0) "queued starts count toward tree size only"
  fails full .type full.trace (Tree.act 0 { spawn? := some (job "slot0") })
  fails full .limit full.trace (Tree.act 0 { spawn? := some (job s!"slot{treeLimit - 1}") })

def main : IO Unit := do
  for test in [captures, nested, workers, timers, failures] do
    if let .error reason := test then throw (IO.userError reason)
  IO.println "Lean lifetime checks passed"
