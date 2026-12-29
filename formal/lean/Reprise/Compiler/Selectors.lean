-- Check named and anonymous plans against the actual use-site scopes and credit.
import Reprise.Compiler.Reads
import Reprise.Data.Graph

open Lean
namespace Reprise.Compiler.Selector
open Cedar.Validation Reprise.Selectors

private def initialType (j : Json) (path : String) : Check String := do
  match j with
  | .num _ => return "integer"
  | .bool _ => return "boolean"
  | .str s =>
    if s.utf8ByteSize > stringLimit then invalid .type path "Accumulator string too large"
    return "string"
  | _ => invalid .type path "Expected a scalar initial accumulator"

private def qualify (f : Model.Field) (ty : CedarType) : QualifiedType :=
  if f.nullable then .optional ty else .required ty

/-- Only project the immediate scalar fields of a record. Do not expand a
    shared schema DAG or convert its vector fields to unordered Cedar sets. -/
private def projection (m : Model) (f : Model.Field) : Check (Option QualifiedType × Option Json) := do
  if let some t := f.kind.base?.bind scalarType then return (some (qualify f t), none)
  match f.kind with
  | .record fields =>
    let mut attrs := []
    for (k,decl) in J.sorted (← record fields "") do
      let child ← m.resolve decl
      if let some ty := child.kind.base?.bind scalarType then
        attrs := (k, qualify child ty) :: attrs
    return (some (qualify f (.record (.make attrs))), some (toJson (attrs.map Prod.fst)))
  | .set t limit =>
    if t != "#entry" then
      let child ← m.resolve (.str t)
      if let some ty := child.kind.base?.bind scalarType then
        if !child.nullable then return (some (qualify f (.set ty)), some (toJson limit))
  | _ => pure ()
  return (none, some .null)

private structure Bindings where
  attrs : List (String × QualifiedType) := []
  project : J.Pairs := []
  code : J.Pairs := []
  cost : Nat := 0

private def captures (m : Model) (resolve : Resolve) (locals : Locals) (reserved : List String)
    (o : J.Object) (path : String) (credit : Nat) : Check Bindings := do
  let mut b : Bindings := {}
  for (key, raw) in J.sorted o do
    let loc := J.pointer path key
    let _ ← name (.str key) loc
    if reserved.contains key then invalid .shape loc "Duplicate or reserved binding"
    let asSet := raw matches .obj _
    if asSet then members (← record raw loc) loc ["asSet"] ["asSet"]
    let ref := if asSet then raw.getObjValD "asSet" else raw
    let .str src := ref | invalid .reference loc "Expected a source reference"
    let p ← resolve locals (credit - b.cost) src (if asSet then loc ++ "/asSet" else loc)
    let mut code := if p.stages.isEmpty then ref else Json.mkObj [("plan", .arr p.stages)]
    let mut f := p.result.field
    let mut cost := b.cost + p.cost
    if asSet then
      let .vector t n _ := f.kind | invalid .type loc "asSet requires a vector"
      f := {f with kind := .set t n}
      code := Json.mkObj [("asSet", code)]
      cost := cost + vectorLimit
    withinBudget cost credit loc
    let (some ty, desc) ← projection m f | invalid .type loc "Expected a Cedar-compatible capture"
    let project := if asSet then b.project else match desc with
      | none => b.project
      | some d => (key,d) :: b.project
    b := ⟨(key,ty) :: b.attrs, project, (key,code) :: b.code, cost⟩
  return b

private structure Loop where
  locals : Locals := {}
  attrs : List (String × QualifiedType) := []
  project : J.Pairs := []
  extra : J.Pairs := []
  expected : Option String := none
  count : Nat := 1

private def iteration (m : Model) (src : Result) (op : String) (raw : J.Object) (path : String) : Check Loop := do
  let .ok limit := J.positive (raw.getD "maxItems" .null)
    | invalid .shape (path ++ "/maxItems") "Expected a positive size"
  if limit > vectorLimit then invalid .shape (path ++ "/maxItems") "Item limit exceeded"
  let mut loop : Loop := {
    locals := (∅ : Locals).insert "index" (← m.resolve (.str "integer"))
    attrs := [("index", .required .int)], count := limit
    expected := if op == "map" then none else some "boolean" }
  if op == "reduce" then
    unless src.field.kind matches .vector .. do invalid .type (path ++ "/from") "Reduce requires a vector"
    let expected ← initialType (raw.getD "initial" .null) (path ++ "/initial")
    let some ty := scalarType expected | invalid .type path "Invalid accumulator"
    loop := {loop with
      locals := loop.locals.insert "acc" (← m.resolve (.str expected)),
      attrs := ("acc", .required ty) :: loop.attrs, expected := some expected}
  let t ← match src.field.kind with
    | .vector t .. | .set t .. | .map _ t _ => pure t
    | _ => invalid .type (path ++ "/from") "Expected a collection"
  if let .map k .. := src.field.kind then
    let key ← m.resolve (.str k)
    let some ty := key.kind.base?.bind scalarType | invalid .type path "Invalid key"
    loop := {loop with
      locals := loop.locals.insert "key" key,
      attrs := ("key", .required ty) :: loop.attrs, extra := [("keyType", .str k)]}
  if src.field.kind matches .set .. then loop := {loop with extra := [("setSource", .bool true)]}
  let item ← src.element m t path
  let (attr, desc) ← projection m item
  return {loop with
    locals := loop.locals.insert "item" item,
    attrs := (attr.toList.map ("item", ·)) ++ loop.attrs,
    project := desc.toList.map ("item", ·)}

private def result (m : Model) (src : Result) (op t : String) (limit : Nat) : Check Result := do
  if op == "filter" then return src
  if op != "map" then return ⟨← m.resolve (.str t), none⟩
  match src.field.kind with
  | .map k _ n => return computed (.map k t (min limit n))
  | .set _ n => return computed (.set t (min limit n))
  | .vector _ n _ => return computed (.vector t (min limit n) false)
  | _ => invalid .type "" "Expected a collection"

/-- Authoring retains text in the fingerprinted machine, not in executable
    plans. Only the pinned parser can attest that this text produced this EST. -/
private def cedarTree (j : Json) (path : String) : Check (Json × String) := do
  let some text := J.field? j "cedar" | return (j, path)
  let loc := path ++ "/cedar"
  let .str s := text | invalid .shape loc "Expected Cedar source text"
  if s.isEmpty || s.utf8ByteSize > 4096 then invalid .shape loc "Invalid Cedar source size"
  let keys := ["cedar", "parser", "est"]
  members (← record j path) path keys keys
  unless J.field? j "parser" == some (.str "@cedar-policy/cedar-wasm@4.16.0") do
    invalid .unsupported (path ++ "/parser") "Unsupported Cedar parser"
  return (j.getObjValD "est", loc)

private def cedarStage (m : Model) (resolve : Resolve) (locals : Locals) (credit : Nat)
    (src : Result) (raw : J.Object) (op path : String) (direct := false) :
    Check (Json × Result × Nat) := do
  let required := if op == "value" then ["op","body"] else
    ["op","from","maxItems","body"] ++ (if op == "reduce" then ["initial"] else [])
  members raw path ("bind" :: required ++ (if op == "value" then [] else ["each"])) required
  let (tree, loc) ← cedarTree (raw.getD "body" .null) (if direct then path else path ++ "/body")
  let e ← match body tree with
    | .ok e => pure e
    | .error msg => invalid .shape loc msg
  let bind ← record (raw.getD "bind" (Json.mkObj [])) (path ++ "/bind")
  let each ← record (raw.getD "each" (Json.mkObj [])) (path ++ "/each")
  let count := bind.size + each.size
  if count > 16 then invalid .shape path "Too many captures"
  let loop ← if op == "value" then pure ({} : Loop) else iteration m src op raw path
  let reserved := ["item", "index", "acc"] ++ (if loop.locals.contains "key" then ["key"] else [])
  let fixed ← captures m resolve locals reserved bind (path ++ "/bind") credit
  let repeated ← captures m resolve loop.locals (reserved ++ bind.keys) each (path ++ "/each")
    ((credit - fixed.cost) / loop.count)
  let project := Json.mkObj (loop.project ++ fixed.project ++ repeated.project)
  let charge := callCost (bodySize tree) count (← record project path)
  let cost := fixed.cost + loop.count * (charge + repeated.cost)
  withinBudget cost credit path
  let .ok t := resultType e (loop.attrs ++ fixed.attrs ++ repeated.attrs)
    | invalid .type loc "Cedar type check failed"
  if loop.expected.any (· != t) then invalid .type loc "Wrong Cedar result type"
  let mut code := Json.obj (raw.insert "body" tree)
  for (k,v) in loop.extra do code := code.setObjVal! k v
  if raw.contains "bind" then code := code.setObjVal! "bind" (Json.mkObj fixed.code)
  if raw.contains "each" then code := code.setObjVal! "each" (Json.mkObj repeated.code)
  if project != Json.mkObj [] then code := code.setObjVal! "project" project
  return (code, ← result m src op t loop.count, cost)

/-- Reserve one unit before descent and pass only the remaining allowance
    to each sibling. Repeated dependencies are bounded even during expansion.
    A linear pipeline retains the original compiled array representation. -/
private def resolve (scopes : Scopes) (seen : List String) : Nat → Resolve
  | fuel, locals, credit, ref, loc => do
    let m := scopes.model
    unless ref.startsWith "$selectors." do
      let f ← if ref.startsWith "$catalog." then do
          pure (← m.catalog (ref.drop 9).toString loc).1
        else if ref.startsWith "$local." then do
          let some f := locals.get? (ref.drop 7).toString | invalid .reference loc "Unknown iteration field"
          pure f
        else do
          let some decl := scopes.field? ref | invalid .reference loc s!"Unknown source {ref}"
          m.resolve decl loc
      return ⟨#[], ⟨f, none⟩, 0⟩
    let key := (ref.drop 11).toString
    if seen.contains key then invalid .cycle loc "Recursive selector"
    let n+1 := fuel | invalid .shape loc "Selector dependency too deep"
    let remaining+1 := credit | invalid .shape loc "Selector worst-case budget exceeded"
    let some stage := (scopes.records.get? "selectors").bind (J.field? · key)
      | invalid .reference loc "Unknown selector"
    let path := J.pointer "/machine/selectors" key
    let raw ← record stage path
    let .str op := raw.getD "op" .null | invalid .shape (path ++ "/op") "Missing selector operation"
    let next := resolve scopes (key :: seen) n
    let prior ← if op == "value" then pure (Plan.mk #[] (computed .boolean) 0) else do
      let .str src := raw.getD "from" .null | invalid .reference (path ++ "/from") "Expected a source"
      next locals remaining src (path ++ "/from")
    let left := remaining - prior.cost
    let (code, out, extra) ← if ["value","map","filter","reduce","any","all"].contains op then
        cedarStage m next locals left prior.result raw op path
      else structural m next locals left prior.result stage op path
    let cost := prior.cost + 1 + extra
    withinBudget cost credit path
    return ⟨prior.stages.push (code.setObjVal! "name" (.str key)), out, cost⟩

/-- Public compiler hooks for typed path and operand consumers. -/
def source (scopes : Scopes) : Resolve := resolve scopes [] maxStages

def compilePath (scopes : Scopes) (root : Model.Field) (segments : Json) (path : String)
    (credit := budget) : Check PathPlan :=
  pathPlan scopes.model (source scopes) {} credit ⟨root, none⟩ segments path

/-- Anonymous value stages consume one dependency level and one setup unit,
    just like named stages. Their captures may use ordinary named plans. -/
def directPlan (scopes : Scopes) (credit : Nat) (dest : Model.Field) (j : Json)
    (path : String) : Check Plan := do
  let remaining+1 := credit | invalid .shape path "Selector worst-case budget exceeded"
  let raw ← record j path
  unless raw.contains "cedar" do invalid .shape (path ++ "/cedar") "Missing Cedar expression"
  let stage := Json.mkObj [("op", .str "value"), ("body", .obj (raw.erase "bind")),
    ("bind", raw.getD "bind" (Json.mkObj []))]
  let next := resolve scopes [] (maxStages - 1)
  let (code, out, cost) ← cedarStage scopes.model next {} remaining (computed .boolean)
    (← record stage path) "value" path true
  unless ← compatible scopes.model out dest do invalid .type (path ++ "/cedar") "Cedar result type mismatch"
  return ⟨#[code], out, 1 + cost⟩

def isSelection (j : Json) : Bool :=
  (J.field? j "selector").isSome || (J.field? j "cedar").isSome

def compile (j : Json) (path : String) (scopes : Scopes) (dest : String) : Check Json := do
  if (J.field? j "cedar").isSome then
    let plan ← directPlan scopes budget (← scopes.model.resolve (.str dest) path) j path
    return Json.mkObj [("selector", .arr plan.stages)]
  members (← record j path) path ["selector"] ["selector"]
  let loc := path ++ "/selector"
  let key ← name (j.getObjValD "selector") loc
  let plan ← source scopes {} budget ("$selectors." ++ key) loc
  unless ← compatible scopes.model plan.result (← scopes.model.resolve (.str dest) loc) do
    invalid .type loc "Selector result type mismatch"
  return Json.mkObj [("selector", .arr plan.stages)]

/-- Only compiled operands can contain subplans. Capture names such as
    "body" or "op" must not hide dependencies or masquerade as stages. -/
def pathOperands (steps : Array Json) : List Json :=
  steps.toList.filterMap fun j => J.field? j "key" <|> J.field? j "index"

private def stageOperands (stage : Json) : List Json := Id.run do
  let mut args := ["start","end","key","value"].filterMap (J.field? stage ·)
  if let some (.arr steps) := J.field? stage "path" then args := pathOperands steps ++ args
  for k in ["bind","each"] do
    if let some (.obj o) := J.field? stage k then
      for (_,v) in o do args := (J.field? v "asSet").getD v :: args
  return args

def usedNames : Nat → Json → List String
  | n+1, .arr stages => stages.toList.flatMap fun stage =>
    let deps := ((stageOperands stage).filterMap (J.field? · "plan")).flatMap (usedNames n)
    match J.field? stage "name" with
    | some (.str key) => key :: deps
    | _ => deps
  | _, _ => []

def operandNames (arg : Json) : List String :=
  (J.field? arg "plan").toList.flatMap (usedNames maxStages)

private def writeOperands (address : WritePath) : List Json :=
  let slots := address.slot?.toList.flatMap fun slot =>
    ["key","index","member"].filterMap (J.field? slot ·)
  pathOperands address.path ++ slots

def checkUses (selectors : Json) (graph : Graph) : Check Unit := do
  let declared ← record selectors "/machine/selectors"
  if declared.isEmpty then return
  let mut used : Dict Unit := {}
  let actions := graph.nodes.flatMap fun n => #[n.entry?, n.exit?].filterMap id
  let allActions := actions ++ graph.transitions.map (·.toActions)
  for action in allActions do
    for op in action.mutate?.getD #[] do
      let args := (op.target :: op.source?.toList).flatMap writeOperands ++ op.value?.toList
      for key in args.flatMap operandNames do used := used.insert key ()
  let patches := allActions.flatMap (·.assign)
  let rhs := patches.flatMap fun patch => ((J.obj patch).toOption.map (·.toList.toArray.map Prod.snd)).getD #[]
  for j in rhs ++ graph.transitions.filterMap (·.guard) do
    if let some plan := J.field? j "selector" then
      for key in usedNames maxStages plan do used := used.insert key ()
  for (key, _) in J.sorted declared do
    let path := J.pointer "/machine/selectors" key
    let _ ← name (.str key) path
    unless used.contains key do invalid .reference path "Unused selector"

end Reprise.Compiler.Selector
