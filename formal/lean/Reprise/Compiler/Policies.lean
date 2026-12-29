import Reprise.Compiler.Expressions
import Reprise.Compiler.Selectors

open Lean
namespace Reprise.Compiler

private def root := "/machine/recovery"
private def policiesPath := root ++ "/policies"

/-- A boundary has no place in a recovery schedule, unlike an action with no prerequisites. -/
inductive Requirement where
  | boundary
  | after (ids : List String)
  deriving BEq, Repr

abbrev Requirements := Dict Requirement

private def ready (rules : Requirements) (done : Dict Unit) (id : String) : Bool :=
  match rules.get? id with
  | some (.after deps) => deps.all done.contains
  | _ => false

-- Removing a single item preserves the priority of all other pending IDs.
-- Reconsider the whole list: the new minimum may precede the last selection.
private def schedule (rules : Requirements) : Nat → List String → Dict Unit → Option (List String)
  | _, [], _ => some []
  | 0, _ :: _, _ => none
  | n + 1, x :: xs, done =>
    let pending := x :: xs
    match pending.find? (ready rules done) with
    | none => none
    | some id => (schedule rules n (pending.erase id) (done.insert id ())).map (id :: ·)

private def prerequisites (rules : Requirements) (id : String) : List String :=
  match rules.get? id with
  | some (.after deps) => deps
  | _ => []

-- Only the error path needs reachability. A shortest nonempty return to the
-- start has at most |V| edges; expand each intervening vertex at most once.
private def inCycle (rules : Requirements) (start : String) : Bool := Id.run do
  let mut seen : Dict Unit := {}
  let mut frontier := [start]
  for _ in [:rules.size] do
    if frontier.isEmpty then break
    let mut next := []
    for id in frontier do
      for dep in prerequisites rules id do
        if dep == start then return true
        unless seen.contains dep do
          seen := seen.insert dep ()
          next := dep :: next
    frontier := next
  return false

private def afterPath (id : String) := J.pointer policiesPath id ++ "/after"

private def checkDependencies (rules : Requirements) (ids : List String) : Check Unit := do
  for id in ids do
    let _ ← checked (prerequisites rules id).toArray fun other i => do
      unless other != id && (rules.get? other matches some (.after _)) do
        invalid .dependency s!"{afterPath id}/{i}" "Expected a different non-boundary policy"

/-- Repeatedly select the least ready non-boundary. Diagnose the least member
    of an actual cycle, not an earlier policy blocked by the cycle. -/
def policyOrder (rules : Requirements) : Check (List String) :=
  let ids := (rules.keys.filter fun id => rules.get? id != some .boundary).mergeSort J.utf16LE
  match checkDependencies rules ids with
  | .error ds => .error ds
  | .ok _ => match schedule rules ids.length ids {} with
    | some result => .ok result
    | none =>
      let path := (ids.find? (inCycle rules)).map afterPath |>.getD policiesPath
      invalid .dependency path "Cyclic prerequisites"

private theorem schedule_safe {rules : Requirements} {n : Nat} {todo : List String}
    {done : Dict Unit} {before : List String} {id : String} {rest : List String}
    (h : schedule rules n todo done = some (before ++ id :: rest)) :
    ∃ deps, rules.get? id = some (.after deps) ∧
      ∀ dep ∈ deps, done.contains dep = true ∨ dep ∈ before := by
  induction n generalizing todo done before with
  | zero => cases todo <;> simp [schedule] at h
  | succ n ih =>
    cases todo with
    | nil => simp [schedule] at h
    | cons x xs =>
      simp only [schedule] at h
      split at h
      · contradiction
      · rename_i chosen found
        obtain ⟨tail, run, eq⟩ := Option.map_eq_some_iff.mp h
        cases before with
        | nil =>
          simp only [List.nil_append, List.cons.injEq] at eq
          obtain ⟨rfl, _⟩ := eq
          have r := List.find?_some found
          unfold ready at r
          split at r
          · rename_i deps lookup
            exact ⟨deps, lookup, fun dep hd => .inl (List.all_eq_true.mp r dep hd)⟩
          · contradiction
        | cons a as =>
          simp only [List.cons_append, List.cons.injEq] at eq
          obtain ⟨rfl, rfl⟩ := eq
          obtain ⟨deps, lookup, earlier⟩ := ih run
          refine ⟨deps, lookup, fun dep hd => ?_⟩
          have prior := earlier dep hd
          simp [Std.TreeMap.contains_insert] at prior
          simp [List.mem_cons]
          grind

private theorem schedule_of_success {rules : Requirements} {result : List String}
    (h : policyOrder rules = .ok result) :
    let ids := (rules.keys.filter fun id => rules.get? id != some .boundary).mergeSort J.utf16LE
    schedule rules ids.length ids {} = some result := by
  unfold policyOrder at h
  dsimp only at h
  split at h
  · contradiction
  · split at h
    · rename_i order run
      cases h
      exact run
    · contradiction

/-- At every position in a successful executable order, the declaration is an
    action (never a boundary), and every prerequisite occurs strictly earlier. -/
theorem policyOrder_safe {rules : Requirements} {before : List String} {id : String}
    {rest : List String} (h : policyOrder rules = .ok (before ++ id :: rest)) :
    ∃ deps, rules.get? id = some (.after deps) ∧ ∀ dep ∈ deps, dep ∈ before := by
  simpa using schedule_safe (schedule_of_success h)

private theorem schedule_perm {rules : Requirements} {n : Nat} {todo result : List String}
    {done : Dict Unit} (h : schedule rules n todo done = some result) : result.Perm todo := by
  induction n generalizing todo result done with
  | zero => cases todo <;> simp [schedule] at h <;> simp [← h]
  | succ n ih =>
    cases todo with
    | nil => simp [schedule] at h; simp [← h]
    | cons x xs =>
      simp only [schedule] at h
      split at h
      · contradiction
      · rename_i chosen found
        obtain ⟨tail, run, rfl⟩ := Option.map_eq_some_iff.mp h
        exact ((ih run).cons chosen).trans
          (List.perm_cons_erase (List.mem_of_find?_eq_some found)).symm

/-- A successful order neither drops nor repeats action IDs. -/
theorem policyOrder_perm {rules : Requirements} {result : List String}
    (h : policyOrder rules = .ok result) :
    result.Perm (rules.keys.filter fun id => rules.get? id != some .boundary) :=
  (schedule_perm (schedule_of_success h)).trans (List.mergeSort_perm _ _)

/-- Nodes in graph order have their parents before them. Inherit all lifetime,
    timer and eventless exclusions, even for guarded branches. A spawn can
    outlive its source state and therefore excludes every landing in the root. -/
def quiescentLeaves (graph : Graph) (isChild : Bool) : Dict Unit := Id.run do
  if isChild || graph.transitions.any (·.spawn?.isSome) || graph.nodes.any (fun node =>
      [node.entry?, node.exit?].any fun a => a.any (·.spawn?.isSome)) then return {}
  let mut busy : Dict Unit := {}
  let mut leaves : Dict Unit := {}
  for e in graph.transitions do
    if e.trigger == .always || e.trigger == .after then busy := busy.insert e.source ()
  for n in graph.nodes do
    if n.regions?.isSome || n.child?.isSome || n.invoke.isSome || n.parent.any busy.contains then
      busy := busy.insert n.id ()
    if !n.final && n.initial.isNone && !busy.contains n.id then
      leaves := leaves.insert n.id ()
  return leaves

private def nonemptyText (v : Json) (path : String) : Check Unit := do
  if let .str s := v then
    unless s.isEmpty do return
  invalid .shape path "Expected a nonempty string"

private def policy (value : Json) (path : String) (forward bindings : Json) : Check Requirement := do
  let raw ← record value path
  let mode := raw.getD "mode" .null
  if mode == .str "boundary" then
    members raw path ["mode", "reason"] ["reason"] .policy
    nonemptyText (raw.getD "reason" .null) (path ++ "/reason")
    return .boundary
  let remedy := mode == .str "remedy"
  unless remedy || mode == .str "compensate" do
    invalid .policy (path ++ "/mode") "Unknown recovery mode"
  let required := ["with", "input"] ++ if remedy then ["residual"] else []
  members raw path ("mode" :: "after" :: required) required .policy
  let key ← workerKey (raw.getD "with" .null) (path ++ "/with")
  let target ← worker bindings key (path ++ "/with")
  let scopes := Scopes.ofList <| ["request", "receipt"].map fun k =>
    (k, (J.field? forward k).getD .null)
  let _ ← fields (raw.getD "input" .null) (path ++ "/input")
    ((J.field? target "request").getD .null) .request scopes
  let deps ← distinct (raw.getD "after" (.arr #[])) (path ++ "/after")
  if remedy then nonemptyText (raw.getD "residual" .null) (path ++ "/residual")
  return .after deps.toList

private def landing (leaves : Dict Unit) (target : String) (v : Json) (path : String) : Check Unit := do
  unless leaves.contains target do invalid .landing path "Expected a quiescent target leaf"
  let raw ← record v path
  members raw path ["from", "restore"] ["from", "restore"]
  unless raw.get? "restore" == some (.str "checkpoint") do
    invalid .landing (path ++ "/restore") "Expected checkpoint"
  let sources ← distinct (raw.getD "from" .null) (path ++ "/from") true
  let _ ← checked sources fun source i => do
    unless leaves.contains source do
      invalid .landing s!"{path}/from/{i}" "Expected a quiescent source leaf"

/-- `invocations` maps each unique worker invocation ID to its validated worker
    declaration, not its key. Keep authored policies (including omitted after). -/
def recovery (value bindings : Json) (invocations : Dict Json) (leaves : Dict Unit) : Check Json := do
  let raw ← record value root
  members raw root ["policies", "landing"]
  let policies := raw.getD "policies" emptyObject
  let declared ← record policies policiesPath
  let ids := invocations.keys ++ declared.keys.filter (!invocations.contains ·)
  let _ ← checked ids.toArray fun id _ => do
    unless invocations.contains id && declared.contains id do
      invalid .policy (J.pointer policiesPath id) "Expected exactly one policy per invocation"
  let rules ← readMap policies policiesPath fun id v path =>
    policy v path (invocations.getD id .null) bindings
  let landings := raw.getD "landing" emptyObject
  let _ ← readMap landings (root ++ "/landing") (landing leaves)
  let order ← policyOrder (Std.TreeMap.ofList rules)
  return Json.mkObj [("policies", policies), ("landing", landings), ("order", toJson order)]

end Reprise.Compiler
