/- Standalone test binary, never linked into the host. Only the test driver
   holds the private pipe used for barriers, revocation and migration. -/
import Public
import Vectors

open Reprise.Host

private def say (msg : String) : IO Unit := do
  IO.println msg
  (← IO.getStdout).flush

private def scope : Store.Scope := ⟨"acme","test"⟩

private def controls (s : Commit.Service) (a : Public.Authority) (path : String)
    (gate fence : IO.Promise Unit) : IO Unit := do
  let input ← IO.getStdin
  repeat
    let line ← input.getLine
    match line.trimAscii.toString with
    | "end" | "" => break
    | "release" => gate.resolve ()
    | "fence" =>
      a.revoke scope "other"
      fence.resolve ()
    | "revoke" => a.revoke scope "reader"
    | "reload" => a.reload path
    | "evict" =>
      for ref in ["order/o1","order/o2","order/o3","order/hidden","booking/b42"] do
        s.evict ⟨scope,ref⟩
    | "migrate" =>
      let some task ← s.trusted ⟨scope,"order/o1"⟩ .migrateOrder | Store.invalid
      let .ok (.recorded stamp .accepted) ← IO.wait task | Store.invalid
      unless stamp.epoch == 1 && stamp.revision == 1 do Store.invalid
    | "again" =>
      let some task ← s.trusted ⟨scope,"order/o1"⟩ .migrateOrder | Store.invalid
      let .ok .invalid ← IO.wait task | Store.invalid
    | _ => Store.invalid
    say "ok"

def main (args : List String) : IO Unit := do
  let [db,path] := args | Store.invalid
  vectors
  let a ← Public.Authority.load path
  let gate ← IO.Promise.new
  let fence ← IO.Promise.new
  let settings : Commit.Settings := {
    clock := .recorded
    tests := {prepared := fun r _ => do
      if r.ref == "order/slow" then
        say "blocked"
        discard (IO.wait gate.result?)
      if r.ref == "order/revoked" then
        say "prepared"
        discard (IO.wait fence.result?)
    }
  }
  let s ← Commit.Service.start db "examples" a.policy settings
  try
    let task ← IO.asTask (controls s a path gate fence) (prio := .dedicated)
    Public.serve s a (fun port => say s!"port {port}") "https://inspector.example"
    MonadExcept.ofExcept (← IO.wait task)
  finally s.stop
  say "stopped"
