import Lean.Elab.Command
import Lean.Util.CollectAxioms
import Reprise.Proofs.Verification.Requests
import Reprise.Proofs.Verification.Target
import Reprise.Proofs.Verification.Static.Literal
import Reprise.Proofs.Verification.Static.Propose

/-! Private local proof driver. One closed application per Lean invocation.
Only data literals and fixed declarations, never author-provided syntax. -/
namespace Reprise.Verification.Application
open Lean Elab Command

deriving instance ToExpr for Fact
deriving instance ToExpr for Operand
deriving instance ToExpr for Condition
deriving instance ToExpr for Rule
deriving instance ToExpr for Requests.Site

elab "site% " payload:str : term => do
  let .ok j := Json.parse payload.getString | throwError "invalid site JSON"
  let .ok s := fromJson? (α := Requests.Site) j | throwError "invalid site"
  return toExpr s

elab "property% " payload:str : term => do
  let .ok j := Json.parse payload.getString | throwError "invalid rule JSON"
  let .ok r := Target.rule j | throwError "invalid rule"
  return toExpr r

private def decode (hex : String) : Option String := do
  let mut bytes := ByteArray.empty
  let mut high := none
  for c in hex do
    guard (c.isDigit || ('a' ≤ c && c ≤ 'f'))
    let n := if c.isDigit then c.toNat - 48 else c.toNat - 87
    match high with
    | none => high := some n
    | some h =>
      bytes := bytes.push (16 * h + n).toUInt8
      high := none
  guard high.isNone
  String.fromUTF8? bytes

/-- Compare the quoted data back to the unquoted target outside the proof. -/
def checkQuotation (d : Definition) (quoted : Json) (artifactDigest ruleDigest : String) : IO Unit := do
  unless (← Target.digest (toJson d)) == artifactDigest &&
      (← Target.digest quoted) == ruleDigest do
    throw (IO.userError "quotation mismatch")

/-- Require the exact closed statement and audit the actual specialization,
not only the imported generic checker. Do not accept additional premises. -/
def audit (name : Name) (expected : Expr) : CommandElabM (Array String) := do
  let decl ← getConstInfo name
  unless decl.isTheorem && decl.type == expected do throwError "unexpected theorem statement"
  let axioms ← collectAxioms name
  for ax in axioms do
    unless [``propext, ``Classical.choice, ``Quot.sound].contains ax do
      throwError "unexpected dependency: {ax}"
  return axioms.map toString

private inductive Claim where
  | staticRule (r : Rule)
  | invariant (r : Rule)
  | request (s : Requests.Site)

private def Claim.checker : Claim → Name
  | .staticRule _ => ``Static.verify_sound
  | .invariant _ => ``Invariants.verify_sound
  | .request _ => ``Requests.verify_sound

private def Claim.translated : Claim → Json
  | .staticRule r | .invariant r => Target.translated r
  | .request s => toJson s

private def Claim.unsupported (d : Definition) (claim : Claim) : Option String := do
  match claim with
  | .staticRule r =>
    if !Static.eligible d then return "unsupported-chart"
    if !Static.supported d r.trigger || !Static.supported d r.assertion then return "unsupported-rule"
    let some cert := Static.propose d r 32 | return "no-proposal-within-limit"
    if !Static.check d r cert then return "open-obligations"
  | _ =>
    if !Invariants.eligible d then return "unsupported-chart"
    if (Invariants.propose d 32).isNone then return "no-proposal-within-limit"
    match claim with
    | .invariant r => if !Invariants.verify d r then return "open-obligations"
    | .request s => if !Requests.verify d s then return "open-obligations"
    | _ => return "unsupported-rule"
  none

private def readClaim (target : Json) : IO (Definition × Json × Claim) := do
  if target.getObjValD "semantics" == .str "reprise-request-ids/1" then
    let (d, site) ← Target.readSite target
    return (d, toJson site, .request site)
  let (d, property) ← Target.read target
  let r ← IO.ofExcept (Target.rule property)
  return (d, property, if Invariants.supported d r then .invariant r else .staticRule r)

elab "#prove_static " data:str : command => do
  let some source := decode data.getString | throwError "invalid application data"
  let target ← IO.ofExcept (Json.parse source)
  let (d, property, claim) ← readClaim target
  let targetDigest ← Target.digest target
  let artifactDigest ← Target.digest (toJson d)
  let ruleDigest ← Target.digest claim.translated
  let result := json% {targetDigest: $(targetDigest), artifactDigest: $(artifactDigest),
    ruleDigest: $(ruleDigest), checker: $(claim.checker.toString)}
  if let some reason := claim.unsupported d then
    IO.println (result.setObjVal! "reason" (.str reason)).compress
    return
  let chart := mkIdent `Reprise.Local.chart
  let prop := mkIdent `Reprise.Local.property
  let proof := mkIdent `Reprise.Local.checked
  let artifact := Syntax.mkStrLit (← IO.ofExcept (J.canonical (toJson d)))
  let rule := Syntax.mkStrLit (← IO.ofExcept (J.canonical property))
  elabCommand (← `(def $chart : Definition := compiled% $artifact))
  let a := Syntax.mkStrLit artifactDigest
  let b := Syntax.mkStrLit ruleDigest
  let statement ← match claim with
    | .request _ => do
      elabCommand (← `(def $prop : Requests.Site := site% $rule))
      elabCommand (← `(#eval checkQuotation $chart (Lean.toJson $prop) $a $b))
      elabCommand (← `(theorem $proof : Requests.Safe $chart $prop :=
        Requests.verify_sound (limit := 32) (by decide +kernel)))
      pure (mkApp2 (mkConst ``Requests.Safe) (mkConst chart.getId) (mkConst prop.getId))
    | _ => do
      elabCommand (← `(def $prop : Rule := property% $rule))
      elabCommand (← `(#eval checkQuotation $chart (Target.translated $prop) $a $b))
      if let .invariant _ := claim then
        elabCommand (← `(theorem $proof : Rule.Safe $prop $chart :=
          Invariants.verify_sound (limit := 32) (by decide +kernel)))
      else
        elabCommand (← `(theorem $proof : Rule.Safe $prop $chart :=
          Static.verify_sound (limit := 32) (by decide +kernel)))
      pure (mkApp2 (mkConst ``Rule.Safe) (mkConst prop.getId) (mkConst chart.getId))
  let axioms ← audit proof.getId statement
  IO.println ((result.setObjVal! "theorem" (.str proof.getId.toString)).setObjVal! "axioms" (toJson axioms)).compress

end Reprise.Verification.Application
