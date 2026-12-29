import Reprise.Runtime
import Reprise.Proofs.Verification.Target

/-! Check companions against the pinned definition before translating them. The
    journal, not a supplied report, is the only source of observations. -/
open Lean
namespace Reprise.Local
open Verification

section Validation
open Compiler

private def operand (d : Definition) (x : Json) (path : String) (integer : Bool) : Check Unit := do
  if let .str s := x then
    if s.startsWith "$" && !s.startsWith "$$" then
      let scopes := Scopes.ofList [("input", d.input), ("context", d.contextSchema)] d.model
      let some decl := scopes.field? s | invalid .reference path "Unknown root field"
      let some base := (← d.model.resolve decl path).kind.base? | invalid .type path "Expected a scalar"
      if integer && base != "integer" then invalid .type path "Expected an integer"
      return
  unless (fromJson? (α := Scalar) x).isOk && (!integer || (J.safeInt x).isOk) do
    invalid .type path "Invalid comparison operand"

private def condition (d : Definition) : Nat → Json → String → Check Unit
  | 0, _, path => invalid .shape path "Condition too deep"
  | _ + 1, .bool _, _ => pure ()
  | n + 1, x, path => do
    let o ← record x path .type
    members o path ["not", "and", "or", "eq", "gte", "stateIn", "previouslyIn", "previouslyAccepted"]
    let [(op, arg)] := o.toList | invalid .shape path "Expected one condition"
    let loc := J.pointer path op
    match op with
    | "not" => condition d n arg loc
    | "and" | "or" =>
      let terms ← list arg loc true
      for term in terms, i in [:terms.size] do condition d n term s!"{loc}/{i}"
    | "eq" | "gte" =>
      let xs ← list arg loc
      unless xs.size == 2 do invalid .shape loc "Expected two operands"
      for item in xs, i in [:xs.size] do operand d item s!"{loc}/{i}" (op == "gte")
    | _ =>
      let .str key := arg | invalid .reference loc "Expected a path or event"
      unless (if op == "previouslyAccepted" then (J.field? d.public.events key).isSome
              else (d.node? key).isSome) do invalid .reference loc "Unknown root path or event"

def properties (d : Definition) (companion : Json) : Check (Array Rule) := do
  let obj ← record companion ""
  members obj "" ["machine", "properties"] ["machine", "properties"]
  let machine ← record (obj.getD "machine" .null) "/machine"
  members machine "/machine" ["id", "version"] ["id", "version"]
  unless (← name (machine.getD "id" .null) "/machine/id") == d.id do
    invalid .reference "/machine/id" "Wrong machine"
  unless (← version (machine.getD "version" .null) "/machine/version") == d.version do
    invalid .reference "/machine/version" "Wrong version"
  let items ← list (obj.getD "properties" .null) "/properties" true
  let mut ids : Dict Unit := {}
  let mut rules := #[]
  for item in items, i in [:items.size] do
    let path := s!"/properties/{i}"
    let p ← record item path
    members p path ["id", "when", "assert"] ["id", "when", "assert"]
    let id ← name (p.getD "id" .null) (path ++ "/id")
    if ids.contains id then invalid .duplicate (path ++ "/id") "Duplicate rule"
    ids := ids.insert id ()
    for k in ["when", "assert"] do condition d 128 (p.getD k .null) (J.pointer path k)
    let .ok rule := Target.rule item | invalid .shape path "Cannot translate rule"
    rules := rules.push rule
  return rules

end Validation

open Reprise.Runtime

private structure Count where
  observations : Nat := 0
  triggers : Nat := 0
  failure : Option (Entry × Array Nat × List Decision) := none

private structure Cursor where
  bits : Monitor := []
  -- Share the path with its predecessor. Only failed checks export a suffix.
  suffix : List Decision := []

/-- This guard applies to *all* entries, including wrapper-level refusals
    which are not kernel attempts. Only an accepted root event teaches a fact. -/
def observation (e : Entry) : Option (Actor × Option String) := do
  guard (e.decision.outcome == .accepted)
  let root ← e.decision.snapshot.bind (·.actor? 0)
  let raw := field e.cause "recorded"
  let event := if field raw "kind" == .str "event" then
    (J.field (α := String) (field raw "event") "type").toOption else none
  return (root, event)

/-- The search key uses only these booleans, not counters, paths or failures. -/
def signature (watch bits : Monitor) := watch.map bits.contains

private def observe (d : Definition) (rules : Array Rule) (watch : Monitor)
    (counts : Array Count) (cursor : Cursor) (e : Entry) (path : Array Nat) : Array Count × Cursor := Id.run do
  let some (root, event) := observation e | return (counts, cursor)
  let bits := cursor.bits
  let suffix := if path.isEmpty then [] else e.decision :: cursor.suffix
  let active := paths d root
  let mut totals := #[]
  for rule in rules, count in counts do
    let v := rule.check bits.contains active root
    let failure := if v == .violated && count.failure.isNone then some (e, path, suffix) else count.failure
    totals := totals.push (⟨count.observations + 1,
      count.triggers + (if v == .inactive then 0 else 1), failure⟩ : Count)
  return (totals, ⟨advance watch bits event active, suffix⟩)

private def report (d : Definition) (index : Nat) (rule : Rule) (count : Count) : Json := Id.run do
  let path := s!"/properties/{index}"
  let base := json% {id: $(rule.id), path: $(path), observations: $(count.observations),
    triggers: $(count.triggers), firstFailure: null}
  let some (entry, samples, suffix) := count.failure | return base
  let source := fun key => d.sourceMap.getD key ""
  let leaves := (entry.decision.projection.map (·.value)).getD #[]
  let taken := entry.decision.trace.filterMap fun item => match item with
    | .take 0 edge => some (source edge)
    | _ => none
  let failure := json% {position: $(entry.position), revision: $(entry.revision),
    assertion: $(path ++ "/assert"), cause: $(s!"/entries/{entry.position}/cause"),
    states: $(leaves.map source), transitions: $(taken)}
  return base.mergeObj (json% {firstFailure: $(failure), sampleIndexes: $(samples), suffix: $(suffix.reverse)})

private def stats (x : Exploration) : Json := Id.run do
  let mut depth := 0
  let mut outcomes : Dict Nat := {}
  for edge in x.edges do
    let name := edge.decision.outcome.name
    outcomes := outcomes.insert name (outcomes.getD name 0 + 1)
    if edge.decision.outcome == .accepted then
      if let some node := x.nodes[edge.from]? then depth := max depth (node.path.size + 1)
  return json% {states: $(x.nodes.size), steps: $(x.edges.size), depth: $(depth),
    outcomes: $(toJson outcomes), limits: $(x.limits)}

def check (j : Journal) (companion : Json) (search : Option Json) : Result Json := do
  let options ← search.mapM readSearch
  let rules ← match properties j.definition companion with
    | .ok rules => pure rules
    | .error ds => return json% {ok: false, diagnostics: $(Compiler.sortDiagnostics ds)}
  let watch := (rules.toList.flatMap (·.watch)).eraseDups
  let visit := observe j.definition rules watch
  let mut state := (Array.replicate rules.size ({} : Count), ({} : Cursor))
  for e in j.entries do state := visit state.1 state.2 e #[]
  let mut counts := state.1
  let mut domain := Json.null
  if let some options := options then
    if let some start := j.head? then
      let key := fun (c : Cursor) => (toJson (signature watch c.bits)).compress
      let (x, totals) ← walk j.definition start options (j.entries.size - 1) state.2 key counts visit
      counts := totals
      domain := stats x
    else domain := stats ⟨#[], #[], #[], #[]⟩
  let mut results := #[]
  for r in rules, c in counts, i in [:rules.size] do results := results.push (report j.definition i r c)
  return json% {ok: true, results: $(results), stats: $(domain)}

end Reprise.Local
