import Reprise.Data
import Reprise.Selectors.Run

open Lean
namespace Reprise.Core

abbrev Scopes := Dict Fields

def actorScopes (actor : Actor) (extra : Scopes := {}) : Scopes :=
  (extra.insert "input" actor.input).insert "context" actor.context

def fits (value : Scalar) (schema : String) : Bool :=
  match value with
  | .compound _ => false
  | .ints xs => schema == "integers" && xs.size ≤ vectorLimit && xs.all (·.natAbs ≤ maxSafe)
  | .null => ["id?", "string?", "integer?", "boolean?"].contains schema
  | .bool _ => schema == "boolean" || schema == "boolean?"
  | .int i => (schema == "integer" || schema == "integer?") && i.natAbs ≤ maxSafe
  | .str s => schema == "string" || schema == "string?" ||
      ((schema == "id" || schema == "id?") && !s.isEmpty)

/-- Read compiled syntax once. Neither referenced data nor escaped literals are expressions. -/
private def operation (op : String) (args : List Scalar) : Scalar := Id.run do
  match op, args with
  | "add", [.int a, .int b] => return if (a+b).natAbs ≤ maxSafe then .int (a+b) else .null
  | "div", [.int a, .int b] => return if a ≥ 0 && b > 0 then .int (a/b) else .null
  | "mod", [.int a, .int b] => return if a ≥ 0 && b > 0 then .int (a%b) else .null
  | "pack", xs =>
    let mut values := #[]
    for x in xs do
      let .int i := x | return .null
      values := values.push i
    return if values.size ≤ vectorLimit then .ints values else .null
  | "length", [.ints v] => return .int v.size
  | "max", [.ints v] => return (v.max?.map Scalar.int).getD .null
  | "indexOf", [.ints v, .int a] => return .int ((v.idxOf? a).map Int.ofNat |>.getD (-1))
  | "at", [.ints v, .int i] =>
    if i < 0 then return .null
    return (v[i.toNat]?.map Scalar.int).getD .null
  | "append", [.ints v, .int a] => return if v.size < vectorLimit then .ints (v.push a) else .null
  | "removeAt", [.ints v, .int i] =>
    if i < 0 then return .null
    if h : i.toNat < v.size then return .ints (v.eraseIdx i.toNat h)
    return .null
  | "put", [.ints v, .int i, .int a] =>
    if i < 0 then return .null
    if h : i.toNat < v.size then return .ints (v.set i.toNat a h)
    return .null
  | "slice", [.ints v, .int i, .int j] =>
    if i < 0 || j < i || j.toNat > v.size then return .null
    return .ints (v.extract i.toNat j.toNat)
  | "indices", [.ints v, .int lo, .int hi] =>
    let mut out := #[]
    for a in v, i in [:v.size] do
      if lo ≤ a && a ≤ hi then out := out.push (Int.ofNat i)
    return .ints out
  | "unique", [.ints v] => return .ints v.toList.eraseDups.toArray
  | "intersect", [.ints v, .ints w] => return .ints (v.filter w.contains).toList.eraseDups.toArray
  | "except", [.ints v, .ints w] => return .ints (v.filter (!w.contains ·)).toList.eraseDups.toArray
  | "neighbors", [.ints v, .ints w] =>
    if v.size % 2 != 0 then return .null
    let mut out := #[]
    for i in [:v.size:2] do
      let some a := v[i]? | return .null
      let some b := v[i+1]? | return .null
      if w.contains a then out := out.push b
      if w.contains b then out := out.push a
    return .ints out.toList.eraseDups.toArray
  | _, _ => return .null

def atom (expression : Json) (scopes : Scopes) : Option Scalar := do
  if let .str s := expression then
    if s.startsWith "$$" then return .str (s.drop 1).toString
    if s.startsWith "$" then
      let [scope, key] := (s.drop 1).toString.splitOn "." | none
      return ← (← scopes.get? scope).get? key
  (fromJson? expression).toOption

private def compute (scopes : Scopes) : Nat → Json → Option Scalar
  | 0, _ => none
  | n+1, .obj o => do
    let [(op, .arr xs)] := o.toList | none
    return operation op (← xs.toList.mapM (compute scopes n))
  | _+1, value => atom value scopes

def readExpr (expression : Json) (scopes : Scopes) (model : Model := {}) : Option Scalar :=
  match expression with
  | .obj o => match o.get? "selector", o.get? "literal" with
    | some plan, none => Selectors.run plan scopes model
    | none, some j => (J.readValue j).toOption
    | none, none => compute scopes (expressionLimit + 1) expression
    | _, _ => none
  | _ => atom expression scopes

/-- The compiler normalizes literals. Copies and computed results must already
    be canonical, including uniqueness and ordering of nested sets. -/
def writable (model : Model) (decl : Json) (value : Scalar) : Bool := Id.run do
  if !Model.Field.rich decl then
    let .str ty := decl | return false
    return fits value ty
  let .ok f := model.resolve decl | return false
  unless model.canReplace f do return false
  let raw := toJson value
  let .ok j := model.normalize f raw | return false
  return j == raw

/-- Ephemeral, value-free observations. Invocation IDs are unique per definition.
    Only a root worker supplies an observer; not patches, messages or child inputs. -/
structure RequestRead where
  worker : String
  src : String
  field : String
  fault : Option String
  deriving ToJson

def noteRead (worker : Option Invoke) (field : String) (spec : Option Json)
    (value : Option Scalar) (reads : Array RequestRead) : Array RequestRead :=
  match worker, spec with
  | some w, some (.str "id") =>
    let fault := match value with
      | some .null => some "null"
      | some v => if fits v "id" then none else some "invalid-id"
      | none => some "invalid-id"
    reads.push ⟨w.id, w.src, field, fault⟩
  | _, _ => reads

/-- One loop for all compiled maps. Record just the evaluated prefix, including
    a faulting expression, before any allocation. Never store a field value. -/
def evaluateFields (schema : Json) (scopes : Scopes) (model : Model) (worker : Option Invoke) :
    J.Pairs → Fields → Array RequestRead → Except Failure Fields × Array RequestRead
  | [], result, reads => (.ok result, reads)
  | (key, expr) :: rest, result, reads =>
    let value := readExpr expr scopes model
    let spec := J.field? schema key
    let next := noteRead worker key spec value reads
    match value, spec with
    | some v, some decl =>
      if writable model decl v then evaluateFields schema scopes model worker rest (result.insert key v) next
      else (.error .type, next)
    | _, _ => (.error .type, next)

def evaluateObserved (expressions schema : Json) (scopes : Scopes) (model : Model)
    (worker : Option Invoke) : Except Failure Fields × Array RequestRead :=
  match J.obj expressions with
  | .error _ => (.error .type, #[])
  | .ok entries => evaluateFields schema scopes model worker (J.sorted entries) {} #[]

/-- A compiled map may be a patch. Evaluate every RHS against the same scopes. -/
def evaluate (expressions schema : Json) (scopes : Scopes) (model : Model := {}) :
    Except Failure Fields :=
  (evaluateObserved expressions schema scopes model none).1

/-- Sequential patches can see earlier patches, but never their own writes. -/
def assign (maps : Array Json) (schema : Json) (scopes : Scopes) (model : Model := {}) :
    Except Failure Fields := do
  let some context := scopes.get? "context" | throw .type
  maps.foldlM (init := context) fun current patch => do
    let updates ← evaluate patch schema (scopes.insert "context" current) model
    return updates.foldl (fun acc key value => acc.insert key value) current

private def compareOperands (op : String) (args : Array Json) (scopes : Scopes) : Bool := Id.run do
  let [a, b] := args.toList | return false
  let some left := readExpr a scopes | return false
  let some right := readExpr b scopes | return false
  if op == "eq" then return left == right
  let .int x := left | return false
  let .int y := right | return false
  return op == "gte" && x >= y

-- A compiled operator has exactly one key. Match the entry directly so Lean sees
-- structural descent through Json; carry polarity through chains of negations.
private def checkGuard (scopes : Scopes) (paths : Array String) (neg : Bool) : Json → Bool
  | .bool value => value != neg
  | .obj ⟨⟨.inner _ key arg .leaf .leaf⟩⟩ =>
    match key, arg with
    | "not", term => checkGuard scopes paths (!neg) term
    | "and", .arr terms => terms.all (checkGuard scopes paths false) != neg
    | "or", .arr terms => terms.any (checkGuard scopes paths false) != neg
    | "stateIn", .str path => paths.contains path != neg
    | op, .arr args => compareOperands op args scopes != neg
    | _, _ => false
  | _ => false

def passes (guard : Json) (scopes : Scopes) (paths : Array String) : Bool :=
  checkGuard scopes paths false guard

end Reprise.Core
