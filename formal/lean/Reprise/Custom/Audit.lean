import Lean.Replay
import Reprise.Proofs.Verification.Application

/-! Trusted second process for reviewed consumers. Import the statement but
never import the proof module, its extension state, or its initialization code.
The binary module decoder itself is trusted: run only on pinned local builds. -/
namespace Reprise.Custom.Audit
open Lean Elab Command Verification

def checkTarget (chart : Definition) : IO Unit := do
  let target ← IO.ofExcept (Json.parse (← IO.FS.readFile "/target.json"))
  let compiled ← Target.definition target
  unless toJson chart == toJson compiled do throw (IO.userError "wrong reviewed chart")
  IO.println (← Target.digest target)
  IO.println (← Target.digest (toJson chart))

elab "#audit_custom" : command => do
  let env := (← getEnv).toKernelEnv
  let proof := `Proof.checked
  let expected := mkApp (mkConst `Reviewed.Property) (mkConst `Reviewed.chart)
  let (data, _) ← readModuleData "/Proof.olean"
  unless !data.isModule && data.imports.any (·.module == `Statement) &&
      data.imports.all (fun i => [`Init, `Statement].contains i.module) do
    throwError "unexpected consumer imports"
  let mut decls : Std.HashMap Name ConstantInfo := ∅
  for c in data.constants do
    if c.isAxiom || (env.find? c.name).isSome || decls.contains c.name then
      throwError "unexpected consumer declaration: {c.name}"
    decls := decls.insert c.name c
  let some (.thmInfo thm) := decls[proof]? | throwError "missing theorem"
  unless thm.levelParams.isEmpty && thm.type == expected do throwError "wrong closed type"
  let checked ← env.replay decls
  -- No imported extension caches from the consumer. Recompute dependencies
  -- from the replayed kernel environment, including all local helpers.
  withEnv (Environment.ofKernelEnv checked) do
    let axioms ← Application.audit proof expected
    IO.println (toJson axioms).compress

end Reprise.Custom.Audit
