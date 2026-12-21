import Reprise.Compiler
import Reprise.Runtime.Journal

open Lean
namespace Reprise.Runtime

/-- Domain errors and evidence are values. Process/IO failures propagate as IO errors. -/
abbrev Action := ExceptT Error IO

def checked (r : Result α) : Action α := ExceptT.mk (pure r)

def compileSource (machine : Json) (bindings : Option Json) : Action Definition := do
  match ← Compiler.compile machine bindings with
  | .ok d => return d
  | .errors diagnostics =>
    let text ← checked (canonical (toJson diagnostics))
    throw (.invalid ("Invalid definition: " ++ text))

def createJournal (options : Json) : Action Journal := do
  checked (checkData options)
  unless keys options ["machine", "input", "timeline"] ["bindings"] do
    throw (.invalid "Invalid actor options")
  let timeline ← checked (timelineId (field options "timeline"))
  let machine := field options "machine"
  let definition ← compileSource machine (J.field? options "bindings")
  checked (Journal.start definition machine (field options "input") timeline)

def checkLineage (value : Json) (size : Nat) : Result (Array Lineage) := do
  let missing := Error.invalid "Missing timeline lineage"
  let .arr parts := value | throw missing
  if parts.isEmpty then throw missing
  let mut names : Dict Unit := {}
  let mut last : Int := 0
  let mut lineage := #[]
  for part in parts do
    unless keys part ["timeline", "after"] do throw (.invalid "Invalid timeline lineage")
    let id ← timelineId (field part "timeline")
    if names.contains id then throw (.invalid "Duplicate timeline")
    let .ok pos := J.safeInt (field part "after") | throw (.invalid "Invalid fork position")
    unless (if names.isEmpty then pos == -1 else last ≤ pos && pos < (size : Int)) do
      throw (.invalid "Invalid fork position")
    last := max pos 0
    names := names.insert id ()
    lineage := lineage.push (⟨id, pos⟩ : Lineage)
  return lineage

def digest (value : Json) : Action String := do
  let bytes ← checked (canonical value)
  Compiler.fingerprint bytes

def sealedHeader (j : Journal) (causes : Array Json) : Json :=
  j.header.mergeObj (Json.mkObj [("causes", .arr causes)])

def Journal.archive (j : Journal) : Action Json := do
  let causes ← j.entries.mapM fun entry => do return Json.str (← digest entry.cause)
  let header := sealedHeader j causes
  let checksum ← digest header
  return header.mergeObj (Json.mkObj [("entries", toJson j.entries), ("seal", checksum)])

/-- Verify each position, including cause-only evidence, before proceeding.
    The journal in the accumulator contains exclusively recomputed decisions. -/
def restore (data : Json) : Action Journal := do
  checked (checkData data)
  unless keys data ["format", "machine", "bindings", "definition", "lineage",
      "entries", "causes", "seal"] && field data "format" == .str format do
    throw (.invalid "Unsupported or incomplete journal format")
  let missing := Error.invalid "Missing journal history"
  let .arr entries := field data "entries" | throw missing
  let .arr causes := field data "causes" | throw missing
  if entries.isEmpty then throw missing
  let machine := field data "machine"
  let definition ← compileSource machine (J.field? data "bindings")
  unless (← checked (canonical (toJson definition))) ==
      (← checked (canonical (field data "definition"))) do
    throw (.invalid "Compiled artifact or profile mismatch")
  let lineage ← checked (checkLineage (field data "lineage") entries.size)
  let mut j : Journal := { machine, definition, lineage }
  for h : position in [:entries.size] do
    let some (.str expected) := causes[position]? |
      throw (.invalid s!"Missing cause digest at position {position}")
    let entry ← checked (j.verify j.head? position entries[position])
    let computed ← digest entry.cause
    checked (compareEvidence position entry.cause "/causeDigest" (.str expected) (.str computed))
    if entry.decision.outcome != .accepted && lineage.any (·.after == (position : Int)) then
      throw (.invalid "Fork requires an accepted checkpoint")
    j := j.push entry
  unless causes.size == entries.size do throw (.invalid "Truncated journal history")
  unless field data "seal" == .str (← digest (sealedHeader j causes)) do
    throw (.invalid "Journal seal mismatch")
  return j

end Reprise.Runtime
