import Lean.Elab.Command
import Lean.Util.CollectAxioms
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
def checkQuotation (d : Definition) (r : Rule) (artifactDigest ruleDigest : String) : IO Unit := do
  unless (← Target.digest (toJson d)) == artifactDigest &&
      (← Target.digest (Target.translated r)) == ruleDigest do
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

private def unsupported (d : Definition) (r : Rule) : Option String := do
  if !Static.eligible d then return "unsupported-chart"
  if !Static.supported d r.trigger || !Static.supported d r.assertion then return "unsupported-rule"
  let some cert := Static.propose d r 32 | return "no-proposal-within-limit"
  if !Static.check d r cert then return "open-obligations"
  none

elab "#prove_static " data:str : command => do
  let some source := decode data.getString | throwError "invalid application data"
  let target ← IO.ofExcept (Json.parse source)
  let (d, property) ← Target.read target
  let r ← IO.ofExcept (Target.rule property)
  let targetDigest ← Target.digest target
  let artifactDigest ← Target.digest (toJson d)
  let ruleDigest ← Target.digest (Target.translated r)
  let result := json% {targetDigest: $(targetDigest), artifactDigest: $(artifactDigest), ruleDigest: $(ruleDigest)}
  if let some reason := unsupported d r then
    IO.println (result.setObjVal! "reason" (.str reason)).compress
    return
  let chart := mkIdent `Reprise.Local.chart
  let prop := mkIdent `Reprise.Local.property
  let proof := mkIdent `Reprise.Local.checked
  let artifact := Syntax.mkStrLit (← IO.ofExcept (J.canonical (toJson d)))
  let rule := Syntax.mkStrLit (← IO.ofExcept (J.canonical property))
  elabCommand (← `(def $chart : Definition := compiled% $artifact))
  elabCommand (← `(def $prop : Rule := property% $rule))
  elabCommand (← `(#eval checkQuotation $chart $prop $(Syntax.mkStrLit artifactDigest) $(Syntax.mkStrLit ruleDigest)))
  elabCommand (← `(theorem $proof : Rule.Safe $prop $chart :=
    Static.verify_sound (limit := 32) (by decide +kernel)))
  let statement := mkApp2 (mkConst ``Rule.Safe) (mkConst prop.getId) (mkConst chart.getId)
  let axioms ← audit proof.getId statement
  IO.println ((result.setObjVal! "theorem" (.str proof.getId.toString)).setObjVal! "axioms" (toJson axioms)).compress

end Reprise.Verification.Application
