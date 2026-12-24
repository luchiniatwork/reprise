import Reprise.Recovery

/-! Pure gates for the pinned, simulated Booking run. The host supplies a
verified ready plan, lease ownership and the result of comparing the entire
forward cut with the approved one. Neither provider nor storage IO here. -/
open Lean
namespace Reprise.Recovery.Execution
open Reprise.Runtime (field)

/-- The binding success shapes are closed. A release for a different
reservation and a replay of the original confirmation are not remedies. -/
def success (step : Step) (answer : Json) : Bool :=
  let request := toJson step.request
  let receipt := field answer "receipt"
  answer == (json% {kind:"done",result:{},receipt:$(receipt)}) &&
    match step.src with
    | "inventory.release@1" =>
      receipt == request && Runtime.keys receipt ["reservationId"] &&
        (field receipt "reservationId").getStr?.toOption.any (!·.isEmpty)
    | "mail.correct@1" =>
      Runtime.keys receipt ["messageId"] && (field receipt "messageId").getStr?.toOption.any
        (fun id => !id.isEmpty && .str id != field request "inReplyTo")
    | _ => false

inductive Action where
  | release | correct | resume | review | idle
  deriving BEq

/-- Require an exact confirmed prefix, not just a phase label or a count.
No step exists for a blocked plan. Review and resume are terminal. -/
def next (fresh : Bool) (phase : String) (steps : List Step) (confirmed : List Json) : Action :=
  if phase == "needsReview" || phase == "resumed" then .idle
  else if !fresh then .review
  else match steps with
    | [] => .review
    | release :: rest =>
      if release.src != "inventory.release@1" || !release.after.isEmpty then .review else
      match phase, confirmed, rest with
      | "fenced", [], [] => .release
      | "fenced", [], [mail] =>
        if mail.src == "mail.correct@1" && mail.after == #[release.effect] then .release else .review
      | "released", [r], [] => if success release r then .resume else .review
      | "released", [r], [mail] =>
        if success release r && mail.src == "mail.correct@1" && mail.after == #[release.effect]
        then .correct else .review
      | "corrected", [r,m], [mail] =>
        if success release r && mail.src == "mail.correct@1" && mail.after == #[release.effect] &&
            success mail m then .resume else .review
      | _, _, _ => .review

inductive Verdict where
  | lookup | retry | complete | review (reason : String)
  deriving BEq

def Verdict.status : Verdict → String
  | .lookup => "lookup"
  | .retry => "pending"
  | .complete => "complete"
  | .review _ => "review"

/-- A lease lost after a provider response preserves that observation but
cannot commit progress. A lookup must agree with any earlier terminal fact. -/
def assess (step : Step) (attempt : Nat) (lookup expired fresh : Bool)
    (prior : Option Json) (answer : Json) : Verdict :=
  if !fresh then .review "forwardChanged"
  else if answer == (json% {kind:"unknown"}) then
    if lookup && !expired then .review "ambiguousLookup" else .lookup
  else if prior.any (· != answer) then .review "conflict"
  else if expired then .lookup
  else if answer == (json% {kind:"absent"}) then
    if lookup && attempt < 4 then .retry else .review "noSafeRetry"
  else if success step answer then .complete
  else if answer == (json% {kind:"error",error:{code:"REFUSED"}}) then .review "refused"
  else .review "invalidReceipt"

end Reprise.Recovery.Execution
