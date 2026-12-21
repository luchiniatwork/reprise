import Public
import Workers

namespace Reprise.Host.Native

@[extern "reprise_owner_acquire"]
private opaque acquire (state : @& String) : IO UInt32
@[extern "reprise_owner_release"]
private opaque release (fd : UInt32) : IO Unit

/-- Live host lifetime. Test drivers may inject private hooks and a clock.
    The same clock drives new actor origins, deadlines and claim leases.
    The callback must finish all network and driver jobs before returning. -/
def withHost (state : String) (run : Commit.Service → Public.Authority → Workers.Service → IO Unit)
    (workers : Workers.Settings := {}) (tests : Commit.TestHooks := {}) : IO Unit := do
  let owner ← acquire state
  try
    let a ← Public.Authority.load (state ++ "/policy.json")
    let s ← Commit.Service.start (state ++ "/actors.sqlite") "examples" a.policy
      {clock := .live 1000 workers.nowMs, adapterFor := Workers.adapterFor, tests}
    try
      let w ← Workers.start s (state ++ "/provider.sqlite") workers
      try run s a w
      finally w.stop
      if (← w.errors) != 0 then IO.eprintln "Worker errors occurred; inspect private state."
    finally s.stop
  finally release owner

def listening (port : UInt16) : IO Unit := do
  IO.println s!"port {port}"
  (← IO.getStdout).flush

end Reprise.Host.Native
