import Reprise.Data.Json
import Cedar.Spec.Evaluator
import Cedar.Validation.Typechecker

/-! Decode Cedar's JSON expression syntax (EST), not policy source or host code.
The upstream Cedar modules own both typing and evaluation. Only the context
variable is populated; this is not an authorization request or an entity DB. -/
open Lean
namespace Reprise.Selectors
open Cedar.Spec Cedar.Validation

def stringLimit := 1024
def budget := 16384
def maxStages := 8

/-- Attribute descriptors are closed compiler output: scalar (omitted),
    scalar record fields, scalar set capacity, or an unexposed complex item. -/
def projectionCost : Json → Nat
  | .arr fields => fields.size
  | .num n => (J.safeNat (.num n)).toOption.getD budget
  | _ => 0

def callCost (size bindings : Nat) (project : J.Object) :=
  project.toList.foldl (fun cost (_, v) => cost + projectionCost v) (1 + size + bindings)

def bodySize : Json → Nat := J.fold
  (fun j => match j with
    | .str s => if s.utf8ByteSize > stringLimit then budget else 1
    | _ => 1)
  (fun xs => xs.foldl (· + ·) 1)
  (fun xs => xs.foldl (fun acc (key, cost) =>
    if key.utf8ByteSize > stringLimit then budget else acc + cost) 1)

private def extension : String → Option ExtFun
  | "decimal" => some .decimal
  | "lessThan" => some .lessThan
  | "lessThanOrEqual" => some .lessThanOrEqual
  | "greaterThan" => some .greaterThan
  | "greaterThanOrEqual" => some .greaterThanOrEqual
  | "ip" => some .ip
  | "isIpv4" => some .isIpv4
  | "isIpv6" => some .isIpv6
  | "isLoopback" => some .isLoopback
  | "isMulticast" => some .isMulticast
  | "isInRange" => some .isInRange
  | "datetime" => some .datetime
  | "duration" => some .duration
  | "offset" => some .offset
  | "durationSince" => some .durationSince
  | "toDate" => some .toDate
  | "toTime" => some .toTime
  | "toMilliseconds" => some .toMilliseconds
  | "toSeconds" => some .toSeconds
  | "toMinutes" => some .toMinutes
  | "toHours" => some .toHours
  | "toDays" => some .toDays
  | _ => none

private def binary (op : String) (a b : Cedar.Spec.Expr) : J.Read Cedar.Spec.Expr :=
  match op with
  | "&&" => .ok (.and a b)
  | "||" => .ok (.or a b)
  | "==" => .ok (.binaryApp .eq a b)
  | "!=" => .ok (.unaryApp .not (.binaryApp .eq a b))
  | "<" => .ok (.binaryApp .less a b)
  | "<=" => .ok (.binaryApp .lessEq a b)
  | ">" => .ok (.binaryApp .less b a)
  | ">=" => .ok (.binaryApp .lessEq b a)
  | "+" => .ok (.binaryApp .add a b)
  | "-" => .ok (.binaryApp .sub a b)
  | "*" => .ok (.binaryApp .mul a b)
  | "contains" => .ok (.binaryApp .contains a b)
  | "containsAny" => .ok (.binaryApp .containsAny a b)
  | "containsAll" => .ok (.binaryApp .containsAll a b)
  | _ => .error s!"Unsupported Cedar operation: {op}"

private def patternPart (j : Json) : J.Read (List PatElem) := do
  if j == .str "Wildcard" then return [.star]
  J.members j ["Literal"]
  let s : String ← J.field j "Literal"
  return s.toList.map PatElem.justChar

private def decode : Nat → Json → J.Read Cedar.Spec.Expr
  | 0, _ => throw "Cedar expression too deep"
  | n+1, j => do
    let [(op, arg)] := (← J.obj j).toList | throw "Expected a Cedar EST expression"
    let child := fun k => arg.getObjVal? k >>= decode n
    match op with
    | "Var" =>
      unless arg == .str "context" do throw "Only context is bound for selectors"
      return .var .context
    | "Value" =>
      match arg with
      | .bool x => return .lit (.bool x)
      | .str x => return .lit (.string x)
      | .num _ => return .lit (.int (Int64.ofInt (← J.safeInt arg)))
      | _ => throw "Expected a scalar Cedar literal"
    | "." | "has" =>
      J.members arg ["left", "attr"]
      let obj ← child "left"
      if op == "." then return .getAttr obj (← J.field arg "attr")
      if let some (.str k) := J.field? arg "attr" then return .hasAttr obj k
      let k :: ks ← J.field (α := List String) arg "attr" | throw "Empty has path"
      return .extHasAttr obj k ks
    | "if-then-else" =>
      J.members arg ["if", "then", "else"]
      return .ite (← child "if") (← child "then") (← child "else")
    | "neg" | "!" | "isEmpty" =>
      J.members arg ["arg"]
      let un := if op == "neg" then UnaryOp.neg else if op == "!" then .not else .isEmpty
      return .unaryApp un (← child "arg")
    | "like" =>
      J.members arg ["left", "pattern"]
      let parts : List Json ← J.field arg "pattern"
      return .unaryApp (.like (← parts.mapM patternPart).flatten) (← child "left")
    | "Set" => return .set (← (← J.arr arg).toList.mapM (decode n))
    | "Record" =>
      let entries ← (J.sorted (← J.obj arg)).mapM fun (k,v) => do return (k, ← decode n v)
      return .record entries
    | _ =>
      if let some f := extension op then return .call f (← (← J.arr arg).toList.mapM (decode n))
      J.members arg ["left", "right"]
      binary op (← child "left") (← child "right")

def body (j : Json) : J.Read Cedar.Spec.Expr := do
  if bodySize j > 256 || J.depth j > 32 then throw "Cedar body exceeds structural or string limits"
  decode 32 j

def scalarType : String → Option CedarType
  | "integer" => some .int
  | "boolean" => some (.bool .anyBool)
  | "string" | "id" => some .string
  | _ => none

def scalarValue : Scalar → Option Value
  | .bool b => some (.prim (.bool b))
  | .int x => if x.natAbs ≤ maxSafe then some (.prim (.int (Int64.ofInt x))) else none
  | .str s => if s.utf8ByteSize ≤ stringLimit then some (.prim (.string s)) else none
  | _ => none

private def uid : EntityUID := ⟨⟨"Selector", []⟩, "local"⟩

def resultType (e : Cedar.Spec.Expr) (attrs : List (String × QualifiedType)) : J.Read String := do
  let env : TypeEnv := ⟨.empty, .empty, ⟨uid.ty, uid, uid.ty, .make attrs⟩⟩
  let .ok (typed, _) := Cedar.Validation.typeOf e [] env | throw "Cedar type check failed"
  match typed.typeOf with
  | .int => return "integer"
  | .bool _ => return "boolean"
  | .string => return "string"
  | _ => throw "Expected a scalar selector result"

def runBody (e : Cedar.Spec.Expr) (attrs : List (String × Value)) : Option Scalar := do
  let request : Request := ⟨uid, uid, uid, .make attrs⟩
  let .ok (.prim v) := Cedar.Spec.evaluate e request .empty | none
  match v with
  | .int n => if n.toInt.natAbs ≤ maxSafe then some (.int n.toInt) else none
  | .bool b => some (.bool b)
  | .string s => if s.utf8ByteSize ≤ stringLimit then some (.str s) else none
  | _ => none

end Reprise.Selectors
