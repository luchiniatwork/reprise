import Reprise.Runtime.Decision

open Lean
namespace Reprise.Runtime

-- Object.keys after canonical JSON roundtrip: array-index names first,
-- otherwise UTF-16 order. Arrays themselves always use natural order.
private def keyOrder (key : String) : Nat :=
  if key.length ≤ 10 then
    match key.toNat? with
    | some n => if n < 4294967295 && toString n == key then n else 4294967295
    | none => 4294967295
  else 4294967295

private def orderedKeys (o : J.Object) : List String :=
  (J.sorted o).map Prod.fst |>.mergeSort fun a b => keyOrder a ≤ keyOrder b

-- A missing member comes after every recorded key. If several are missing,
-- prefer constructor order for newly built records (JS Object.keys). A
-- snapshot or nested record carried through a turn was already canonicalized.
private def computedKeys (position : Nat) (decision : Json) (path : String) (o : J.Object) :
    List String := Id.run do
  let keys := orderedKeys o
  let value := Json.obj o
  let kind := field value "kind"
  let parts := (path.splitOn "/").reverse
  let emitted := fun (items target : String) =>
    ((field decision items).getArr?.toOption.getD #[]).any (fun item =>
      field item target == field value target)
  let order := match parts with
    | [""] => ["position", "timeline", "revision", "cause", "decision"]
    | ["checkpoint", ""] => ["position", "timeline", "profile", "revision", "decision", "pending"]
    | "decision" :: _ =>
      if field value "outcome" == Json.str "accepted" || (position == 0 && field value "outcome" == Json.str "invalid")
      then ["outcome", "snapshot", "projection", "intents", "trace"]
      else ["outcome", "error", "snapshot", "projection", "trace", "intents"]
    | "projection" :: _ => ["machine", "version", "revision", "status", "value", "paths", "tags", "view"]
    | "snapshot" :: _ => if position == 0 then
        ["fingerprint", "revision", "time", "generation", "occurrence", "incarnation",
         "actors", "timers", "mail", "profile"] else keys
    | _ :: "actors" :: _ =>
      let fresh := ((field decision "trace").getArr?.toOption.getD #[]).any fun item =>
        field item "child" == field value "incarnation"
      if position == 0 || fresh then ["fingerprint", "parent", "incarnation", "slot", "owner",
        "input", "status", "value", "context", "pending", "history", "queue"] else keys
    | _ :: "pending" :: _ =>
      if emitted "intents" "generation" then ["id", "src", "generation", "request", "actor", "timeline"]
      else ["generation", "id", "request", "src", "actor", "timeline"]
    | _ :: "timers" :: _ => if emitted "trace" "occurrence" then
        ["actor", "transition", "occurrence", "deadline", "node"] else keys
    | _ :: "intents" :: _ => if kind == Json.str "stop" then ["kind", "actor", "id", "generation"]
      else ["actor", "kind", "id", "src", "generation", "request"]
    | _ :: "trace" :: _ =>
      if [Json.str "cancel", Json.str "schedule", Json.str "stopChild"].contains kind then
        ["kind", "actor", "transition", "occurrence", "deadline", "slot", "child"]
      else if kind == Json.str "fire" then ["actor", "kind", "occurrence", "deadline", "transition"]
      else ["actor", "kind", "node", "transition", "pass", "slot", "child", "from", "event", "to"]
    | _ => keys
  return (order.filter (o.contains ·)) ++ keys.filter (!order.contains ·)

private def difference (position : Nat) (cause decision : Json) :
    Nat → String → Option Json → Option Json → Result Unit
  | 0, path, a, b => throw (.divergence ⟨position, cause, path, a, b⟩)
  | fuel + 1, path, a, b => do
    match a, b with
    | some (.obj left), some (.obj right) =>
      for key in orderedKeys left do
        difference position cause decision fuel (J.pointer path key) (left.get? key) (right.get? key)
      for key in computedKeys position decision path right do
        unless left.contains key do
          throw (.divergence ⟨position, cause, J.pointer path key, none, right.get? key⟩)
    | some (.arr left), some (.arr right) =>
      for i in [:max left.size right.size] do
        difference position cause decision fuel (J.pointer path (toString i)) left[i]? right[i]?
    | some (.num x), some (.num y) =>
      unless (J.safeInt (.num x)).toOption == (J.safeInt (.num y)).toOption do
        throw (.divergence ⟨position, cause, path, a, b⟩)
    | _, _ =>
      unless a == b do throw (.divergence ⟨position, cause, path, a, b⟩)

/-- Compare complete canonical values. Only walk individual fields on mismatch.
    Recursion can descend through at most the recorded tree, plus a missing leaf. -/
def compareEvidence (position : Nat) (cause : Json) (path : String) (recorded computed : Json) :
    Result Unit := do
  if (← canonical recorded) == (← canonical computed) then return
  difference position cause (field computed "decision") (J.depth recorded + 1) path recorded computed
  throw (.divergence ⟨position, cause, path, recorded, computed⟩)

end Reprise.Runtime
