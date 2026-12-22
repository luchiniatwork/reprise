import Reprise.Proofs.Verification.Requests
import Reprise.Proofs.Verification.Invariants.Values
import Reprise.Proofs.Verification.Static.Literal

namespace Reprise.Verification.Invariants.Booking

set_option maxRecDepth 8192
set_option maxHeartbeats 5000000

/-- Complete compiled artifact, compared to fresh compilation in tests/Invariants.lean. -/
def definition : Definition := compiled% r#"{"bindings":{"format":"bindings/1","workers":{"gate.admit@1":{"error":{"code":"id"},"receipt":{"admissionId":"id"},"request":{"reservationId":"id"},"result":{}},"inventory.release@1":{"error":{"code":"id"},"receipt":{"reservationId":"id"},"request":{"reservationId":"id"},"result":{}},"inventory.reserve@1":{"error":{"code":"id"},"receipt":{"reservationId":"id"},"request":{"seatId":"id","showId":"id"},"result":{"reservationId":"id"}},"mail.confirm@1":{"error":{"code":"id"},"receipt":{"messageId":"id"},"request":{"customerId":"id","reservationId":"id"},"result":{}},"mail.correct@1":{"error":{"code":"id"},"receipt":{"messageId":"id"},"request":{"customerId":"id","inReplyTo":"id"},"result":{}}}},"children":{},"context":{"reservationId":null,"seatId":null},"contextSchema":{"reservationId":"id?","seatId":"id?"},"fingerprint":"sha256:a9fd018f03ebae7eeb85dafbec5b8c3226a143d930af2664d8113f988c29bf46","graph":{"nodes":[{"alias":null,"final":true,"id":"admitted","initial":null,"invoke":null,"parent":null,"tags":[]},{"alias":null,"final":false,"id":"admitting","initial":null,"invoke":{"id":"entry","input":{"reservationId":"$context.reservationId"},"src":"gate.admit@1"},"parent":null,"tags":["busy"]},{"alias":null,"final":false,"id":"confirmed","initial":null,"invoke":null,"parent":null,"tags":["awaiting-entry"]},{"alias":null,"final":false,"id":"draft","initial":null,"invoke":null,"parent":null,"tags":[]},{"alias":null,"final":false,"id":"notifying","initial":null,"invoke":{"id":"notice","input":{"customerId":"$input.customerId","reservationId":"$context.reservationId"},"src":"mail.confirm@1"},"parent":null,"tags":["busy"]},{"alias":null,"final":false,"id":"reserved","initial":null,"invoke":null,"parent":null,"tags":[]},{"alias":null,"final":false,"id":"reserving","initial":null,"invoke":{"id":"reserve","input":{"seatId":"$context.seatId","showId":"$input.showId"},"src":"inventory.reserve@1"},"parent":null,"tags":["busy"]}],"transitions":[{"assign":[],"deny":false,"event":null,"guard":null,"id":"admitting:onDone:0","raise":[],"source":"admitting","target":"admitted","trigger":"onDone"},{"assign":[],"deny":false,"event":null,"guard":null,"id":"admitting:onError:0","raise":[],"source":"admitting","target":"confirmed","trigger":"onError"},{"assign":[],"deny":false,"event":"ADMIT","guard":null,"id":"confirmed:on:ADMIT:0","raise":[],"source":"confirmed","target":"admitting","trigger":"on"},{"assign":[{"seatId":"$event.seatId"}],"deny":false,"event":"RESERVE","guard":null,"id":"draft:on:RESERVE:0","raise":[],"source":"draft","target":"reserving","trigger":"on"},{"assign":[],"deny":false,"event":null,"guard":null,"id":"notifying:onDone:0","raise":[],"source":"notifying","target":"confirmed","trigger":"onDone"},{"assign":[],"deny":false,"event":null,"guard":null,"id":"notifying:onError:0","raise":[],"source":"notifying","target":"reserved","trigger":"onError"},{"assign":[],"deny":false,"event":"CONFIRM","guard":null,"id":"reserved:on:CONFIRM:0","raise":[],"source":"reserved","target":"notifying","trigger":"on"},{"assign":[{"reservationId":"$result.reservationId"}],"deny":false,"event":null,"guard":null,"id":"reserving:onDone:0","raise":[],"source":"reserving","target":"reserved","trigger":"onDone"},{"assign":[{"seatId":null}],"deny":false,"event":null,"guard":null,"id":"reserving:onError:0","raise":[],"source":"reserving","target":"draft","trigger":"onError"}]},"id":"booking","initial":"draft","input":{"customerId":"id","showId":"id"},"profile":"reprise-core/1","public":{"events":{"ADMIT":{},"CONFIRM":{},"RESERVE":{"seatId":"id"}},"indexes":["showId"],"machine":"booking","paths":["admitted","admitting","confirmed","draft","notifying","reserved","reserving"],"tags":["awaiting-entry","busy"],"version":"1","view":{"seatId":"id?","showId":"id"}},"publicView":{"seatId":"$context.seatId","showId":"$input.showId"},"recovery":{"landing":{"draft":{"from":["reserved","confirmed"],"restore":"checkpoint"}},"order":["reserve","notice"],"policies":{"entry":{"mode":"boundary","reason":"A person has already entered the venue."},"notice":{"after":["reserve"],"input":{"customerId":"$request.customerId","inReplyTo":"$receipt.messageId"},"mode":"remedy","residual":"The original confirmation and the correction remain in the recipient's inbox.","with":"mail.correct@1"},"reserve":{"input":{"reservationId":"$receipt.reservationId"},"mode":"compensate","with":"inventory.release@1"}}},"sourceMap":{"admitted":"/machine/states/admitted","admitting":"/machine/states/admitting","admitting:onDone:0":"/machine/states/admitting/invoke/onDone","admitting:onError:0":"/machine/states/admitting/invoke/onError","confirmed":"/machine/states/confirmed","confirmed:on:ADMIT:0":"/machine/states/confirmed/on/ADMIT","draft":"/machine/states/draft","draft:on:RESERVE:0":"/machine/states/draft/on/RESERVE","notifying":"/machine/states/notifying","notifying:onDone:0":"/machine/states/notifying/invoke/onDone","notifying:onError:0":"/machine/states/notifying/invoke/onError","reserved":"/machine/states/reserved","reserved:on:CONFIRM:0":"/machine/states/reserved/on/CONFIRM","reserving":"/machine/states/reserving","reserving:onDone:0":"/machine/states/reserving/invoke/onDone","reserving:onError:0":"/machine/states/reserving/invoke/onError"},"version":"1"}"#

def rows := (propose definition).getD []

def protectedStates := ["reserved","notifying","confirmed","admitting","admitted"]

theorem checked : check definition rows := by decide +kernel

theorem reservationId : HasId definition protectedStates "reservationId" :=
  ids_sound checked (by decide +kernel)

theorem companion : reservedHasId.Safe definition := by
  apply nonnull (key := "reservationId")
  intro past s a reach root state mem active
  obtain rfl := List.mem_singleton.mp mem
  exact reservationId reach root "reserved" (by decide) active

def noticeId : Requests.Site := ⟨"notifying","notice","mail.confirm@1","reservationId"⟩

/-- Includes attempted reads before generation overflow and rollback. -/
theorem confirmation : Requests.Safe definition noticeId :=
  Requests.verify_sound (limit := 32) (by decide +kernel)

/-- Local value lemmas for custom proofs; no history-identity claim here. -/
theorem reserve_result {a b gen result receipt intents}
    (step : Transition definition a b (.deliver 0 (.done "reserve" gen result receipt)) intents) :
    ∃ v, result.get? "reservationId" = some v ∧ b.context.get? "reservationId" = some v := by
  have binding : (owner definition "reserve").any fun n =>
      ((Core.Chart.build definition).group n.id .onDone).all fun e =>
        copies e.assign "reservationId" "result" "reservationId" := by decide +kernel
  generalize h : Core.Turn.Command.deliver 0 (.done "reserve" gen result receipt) = cmd at step
  rcases step with ⟨_,rfl,_⟩ | ⟨e,σ,_,_,sel,_,_,_,_,write,_⟩
  · contradiction
  cases sel with
  | event => cases h
  | @reply p _ _ _ _ _ n _ _ reply _ _ found group =>
    cases reply
    case error => cases h
    change owner definition p.id = some n at found
    simp only [Core.Turn.Command.deliver.injEq,Core.Delivery.done.injEq] at h
    obtain ⟨_,id,_,rfl,_⟩ := h
    rw [id,found,Option.any_some,group] at binding
    have copy := Array.all_eq_true_iff_forall_mem.mp binding e (by simp)
    obtain ⟨v,read,stored⟩ := assign_from copy write
    refine ⟨v,?_,stored⟩
    simp only [fetch,Core.actorScopes,Std.TreeMap.get?_eq_getElem?,Std.TreeMap.getElem?_insert,
      Std.compare_eq_iff_eq,show "context" ≠ "result" by decide,show "input" ≠ "result" by decide,
      ↓reduceIte] at read
    exact read

theorem notice_capture {n a intents}
    (lookup : (Core.Chart.build definition).nodes.get? "notifying" = some n)
    (cap : Capture definition n a intents) :
    ∃ p v, intents = #[.invoke 0 p] ∧ p.id = "notice" ∧
      a.context.get? "reservationId" = some v ∧ p.request.get? "reservationId" = some v := by
  have binding : ((Core.Chart.build definition).nodes.get? "notifying").any fun node =>
      node.invoke.any fun w => w.id == "notice" &&
        readsFrom w.input "reservationId" "context" "reservationId" := by decide +kernel
  rw [lookup,Option.any_some] at binding
  simp only [Option.any_eq_true,Bool.and_eq_true,beq_iff_eq] at binding
  obtain ⟨w,worker,id,ref⟩ := binding
  rw [Capture,worker] at cap
  obtain ⟨p,schema,ordered,_,name,_,_,evaluated⟩ := cap
  obtain ⟨v,read,stored⟩ := evaluate_from ref evaluated
  exact ⟨p,v,ordered,name.trans id,by simpa [fetch,Core.actorScopes] using read,stored⟩

end Reprise.Verification.Invariants.Booking
