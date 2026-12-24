import Dispatch

/-! One live scanner per host. No job or claim comes from a client.
Only a confirmed claim leaves the root stripe for simulator IO. -/
open Lean Reprise.Sqlite
namespace Reprise.Host.Workers
open Store (Root Remedy invalid)

private def transaction (e : Engine) (r : Root) (run : Store.Run) (op key : String)
    (write : Connection → IO (Option Remedy × Option Store.Written)) : IO (Option Remedy) := do
  let s := e.host
  let hook := fun point => e.settings.hook point r key
  hook ("before" ++ op)
  let some t ← s.recoveryJob r (do
    unless s.db.intact r.toScope do return none
    try
      let (lease,written) ← e.write fun db => do
        -- Bind this transaction to the exact immutable identity hashed
        -- outside the stripe. Store revalidates progress and forward facts.
        Store.conditional db "SELECT 1 FROM recovery WHERE tenant=? AND environment=? AND ref=?
          AND approval=? AND command_id=? AND identity=? AND phase=? AND position=?"
          (r.params ++ #[← Store.encode run.approval,.text run.commandId,.text run.identity,
            .text run.boundary.phase,← Store.num run.boundary.after.stamp.position])
        let result ← write db
        hook (op ++ "Staged")
        return result
      hook ("after" ++ op)
      if let some w := written then s.boundaryCommitted r w
      return lease
    catch err =>
      s.evict r
      throw err) | return none
  MonadExcept.ofExcept (← IO.wait t)

private def observation : Simulated.Answer → Json
  | .receipt result => result
  | .absent => json% {kind:"absent"}
  | .ambiguous => json% {kind:"unknown"}
  | .sealed => json% {kind:"sealed"}

/-- Check the lease again after any scheduling delay. A forward arrival
during the call is handled under the settlement writer, not discarded. -/
private def call (e : Engine) (r : Root) (run : Store.Run) (lease : Remedy) : IO Json := do
  let mode ← e.settings.simulate lease.step.src lease.lookup
  e.settings.hook (if lease.lookup then "beforeRemedyLookup" else "beforeRemedyDispatch") r lease.effect
  let allowed ← e.host.db.read fun db => do
    let current ← Store.loadRecovery db e.host.registry r
    return current.identity == run.identity && current.approval == run.approval &&
      current.action == run.action && current.fresh && Store.ownsRemedy current lease &&
      (← e.settings.nowMs) < lease.expires
  unless allowed do return json% {kind:"unknown"}
  let result ← try Simulated.remedy e.provider r lease mode catch _ => pure .ambiguous
  e.settings.hook "afterRemedyProvider" r lease.effect
  return observation result

def Engine.advanceRecovery (e : Engine) (r : Root) : IO Unit := do
  let s := e.host
  unless s.db.intact r.toScope do return
  let run ← s.db.read (Store.loadRecovery · s.registry r)
  if run.action == .idle then return
  if let some m := run.active then
    if m.status == "claimed" && m.expires > (← e.settings.nowMs) then return
  let n := run.confirmed.size
  let mut key := ""
  if let some step := run.steps[n]? then
    unless ← e.settings.enabled r step.src do return
    key ← Store.effectId r 1 run.boundary.after.stamp.revision 0 0
  unless run.approval.fingerprint == (← Compiler.fingerprint run.identity) do invalid
  let op := match run.action with
    | .resume => "Resume"
    | .review => "RecoveryReview"
    | _ => "RemedyClaim"
  let some lease ← transaction e r run op key (fun db => do
    Store.prepareRemedy db s.registry r (← e.settings.nowMs) e.settings.leaseMs) | return
  let answer ← call e r run lease
  discard <| transaction e r run "RemedySettle" key fun db => do
    let w ← Store.finishRemedy db s.registry r lease answer (← e.settings.nowMs)
    return (none,w)

end Reprise.Host.Workers
