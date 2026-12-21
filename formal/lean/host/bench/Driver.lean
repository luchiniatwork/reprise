import Measure

open Lean Reprise Reprise.Host Reprise.Host.Commit Parity
open Store (invalid)

private def principals (a : Public.Authority) (path : String) : IO (Array Principal) := do
  let .arr rows ← IO.ofExcept (Json.parse (← IO.FS.readFile path)) | invalid
  rows.mapM fun row => do
    let some i ← a.authenticate (Public.str row "token").toUTF8 | invalid
    return i.principal

private def checkAll (path : String) (a : Public.Authority) (p : Principal) (flows : Array Flow) : IO Unit := do
  let start := Service.start path "examples" a.policy {clock := .recorded}
  let s ← start
  let journals ← try
    migration s p
    flows.mapM fun f => do
      let r := f.root p
      for pos in [:f.commands.size], cmd in f.commands do
        match cmd with
        | some c =>
          check ((← submit s p c.request) == c.response) s!"{f.name} response {pos}"
        | none =>
          let some cause := f.causes[pos-1]? | invalid
          discard <| internal s r pos cause
      readJournal s p f
  finally s.stop
  for f in flows, j in journals do offline j f
  let again ← start
  try
    for f in flows do discard <| readJournal again p f
  finally again.stop

def main : List String → IO Unit
  | [dir,mode] => do
    let policy := dir ++ "/policy.json"
    let path := dir ++ "/actors.sqlite"
    let a ← Public.Authority.load policy
    let ps ← principals a policy
    let data ← IO.ofExcept (Json.parse (← IO.FS.readFile (dir ++ "/flows.json")))
    let flows : Array Flow ← IO.ofExcept (fromJson? data)
    match mode with
    | "check" =>
      let #[p] := ps | invalid
      checkAll path a p flows
    | "warm" | "cold" => Measure.measure path a ps flows (mode == "cold")
    | "socket" | "socketCold" =>
      let s ← Service.start path "examples" a.policy {clock := .recorded}
      try Measure.socket s a ps flows (mode == "socketCold") finally s.stop
    | "seed" | "memory" =>
      let count ← IO.ofExcept (J.safeNat (← IO.ofExcept (Json.parse (← IO.FS.readFile (dir ++ "/count")))))
      unless count > 0 && count ≤ 256 do invalid
      let s ← Service.start path "examples" a.policy {clock := .recorded,slots := 8192}
      try Measure.memory s ps count (mode == "seed") finally s.stop
    | _ => invalid
  | _ => invalid
