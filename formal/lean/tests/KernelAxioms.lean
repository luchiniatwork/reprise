import Lean.Elab.Command
import Lean.Util.CollectAxioms
import Reprise.Proofs.Kernel
import Reprise.Proofs.Local
import Reprise.Proofs.Reads
import Reprise.Proofs.Model
import Reprise.Proofs.Mutations
import Reprise.Proofs.Selectors
import Reprise.Proofs.Journal
import Reprise.Proofs.Fork
import Reprise.Proofs.Advance
import Reprise.Proofs.Host
import Reprise.Proofs.Recovery
import Reprise.Proofs.Verification
import Reprise.Proofs.Verification.Static.Order
import Reprise.Proofs.Verification.Requests
import Reprise.Proofs.Verification.Invariants.Booking
import Reprise.Proofs.Verification.Application
import Reprise.Custom.V1.Booking
import Reprise.Compiler.Policies

/-! Audit every theorem (even private helpers) imported from the proof
modules and recovery policy scheduler, not just selected entry points. -/
open Lean Reprise.Recovery

run_cmd do
  let required := [``Reprise.Core.TreeM.run_bind, ``Reprise.Core.TreeM.observe_bind,
    ``Reprise.Core.TreeM.stopped, ``Reprise.Core.Reads.erase_fields,
    ``Reprise.Core.Reads.request_run, ``Reprise.Core.Reads.fault,
    ``Reprise.Core.Reads.turn, ``Reprise.Core.Reads.init, ``Reprise.Core.Reads.step,
    ``Reprise.Verification.Requests.invoke_reads, ``Reprise.Verification.Requests.ReadSafe.observed,
    ``Reprise.Proofs.Fork.observed_foreign,
    ``Reprise.Proofs.Local.skipped, ``Reprise.Proofs.Local.sameVerdict,
    ``Reprise.Proofs.Local.sameSuccessor, ``Safety.stale_or_blocked, ``Safety.admission_blocks,
    ``Safety.completion, ``Safety.retry, ``Safety.refused, ``Safety.refused_stays,
    ``Safety.changed_forward, ``Safety.no_repeat, ``Safety.correction,
    ``Safety.resume, ``Safety.failed_mail]
  let mut recovery : Nat := 0
  let mut missing := required
  let header := (← getEnv).header
  let mut checked : Nat := 0
  let mut host : Nat := 0
  let mut verification : Nat := 0
  let mut applications : Nat := 0
  let mut booking : Nat := 0
  let mut used : Array Name := #[]
  for mod in header.moduleNames, data in header.moduleData do
    unless (`Reprise.Proofs).isPrefixOf mod || (`Reprise.Custom.V1).isPrefixOf mod ||
        mod == `Reprise.Compiler.Policies do continue
    for decl in data.constants do
      if let .axiomInfo _ := decl then throwError "axiom in {mod}: {decl.name}"
      unless decl.isTheorem do continue
      checked := checked + 1
      missing := missing.erase decl.name
      if mod == `Reprise.Proofs.Recovery then recovery := recovery + 1
      if (`Reprise.Proofs.Host).isPrefixOf mod then host := host + 1
      if (`Reprise.Proofs.Verification).isPrefixOf mod then verification := verification + 1
      if [``Reprise.Verification.Static.Order.paid, ``Reprise.Verification.Static.Order.cancelled].contains decl.name then
        applications := applications + 1
      if [``Reprise.Verification.Invariants.Booking.reservationId,
          ``Reprise.Verification.Invariants.Booking.companion,
          ``Reprise.Verification.Invariants.Booking.confirmation].contains decl.name then
        booking := booking + 1
      for ax in ← collectAxioms decl.name do
        unless [``propext, ``Classical.choice, ``Quot.sound].contains ax do
          throwError "unexpected dependency in {decl.name}: {ax}"
        unless used.contains ax do used := used.push ax
  if checked == 0 then throwError "no kernel theorems audited"
  if host == 0 then throwError "no host theorems audited"
  if verification == 0 then throwError "no verification theorems audited"
  if applications != 2 then throwError "missing Order theorem in axiom audit"
  if booking != 3 then throwError "missing Booking theorem in axiom audit"
  unless missing.isEmpty do throwError "missing local or recovery theorems in axiom audit: {missing}"
  logInfo m!"Audited {checked} theorems ({host} host, {verification} verification, {recovery} recovery). Axioms: {used}."
