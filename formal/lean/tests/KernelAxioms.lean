import Lean.Elab.Command
import Lean.Util.CollectAxioms
import Reprise.Proofs.Kernel

/-! Audit every theorem (even private helpers) imported from the kernel
proof modules, not just a manually chosen list of entry points. -/
open Lean

run_cmd do
  let header := (← getEnv).header
  let mut checked : Nat := 0
  let mut used : Array Name := #[]
  for mod in header.moduleNames, data in header.moduleData do
    unless (`Reprise.Proofs).isPrefixOf mod do continue
    for decl in data.constants do
      if let .axiomInfo _ := decl then throwError "axiom in {mod}: {decl.name}"
      unless decl.isTheorem do continue
      checked := checked + 1
      for ax in ← collectAxioms decl.name do
        unless [``propext, ``Classical.choice, ``Quot.sound].contains ax do
          throwError "unexpected dependency in {decl.name}: {ax}"
        unless used.contains ax do used := used.push ax
  if checked == 0 then throwError "no kernel theorems audited"
  logInfo m!"Audited {checked} theorems. Axioms: {used}."
