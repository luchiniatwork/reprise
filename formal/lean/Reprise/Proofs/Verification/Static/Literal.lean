import Reprise.Proofs.Verification.Static
import Lean.Elab.Term

/-! Optional elaboration helper for **trusted local** generated applications.
The result consists of ordinary constructor data. No evaluator is used to
prove a proposition. Check the complete serialized artifact against the
compiler output separately; decoding and quotation are not verified. -/
namespace Reprise.Verification.Static.Literal
open Lean

private def listExpr (type : Expr) (xs : List Expr) : Expr :=
  xs.foldr (fun x tail => mkApp3 (mkConst ``List.cons [.zero]) type x tail)
    (mkApp (mkConst ``List.nil [.zero]) type)

private def jsonExpr : Json → Expr :=
  let type := mkConst ``Json
  J.fold (fun
      | .null => mkConst ``Json.null
      | .bool b => mkApp (mkConst ``Json.bool) (toExpr b)
      | .str s => mkApp (mkConst ``Json.str) (toExpr s)
      | .num n => mkApp (mkConst ``Json.num)
          (mkApp2 (mkConst ``JsonNumber.mk) (toExpr n.mantissa) (toExpr n.exponent))
      | _ => unreachable!)
    (fun xs => mkApp (mkConst ``Json.arr)
      (mkApp2 (mkConst ``Array.mk [.zero]) type (listExpr type xs.toList)))
    (fun pairs =>
      let key := mkConst ``String
      let pair := mkApp2 (mkConst ``Prod [.zero,.zero]) key type
      mkApp (mkConst ``Json.mkObj) (listExpr pair (pairs.map fun (k,v) =>
        mkApp4 (mkConst ``Prod.mk [.zero,.zero]) key type (toExpr k) v)))

local instance : ToExpr Json := ⟨jsonExpr, mkConst ``Json⟩

deriving instance ToExpr for Model.Kind
deriving instance ToExpr for Model
deriving instance ToExpr for Scalar
deriving instance ToExpr for Child
deriving instance ToExpr for SendTo
deriving instance ToExpr for WritePath
deriving instance ToExpr for Mutation
deriving instance ToExpr for Actions
deriving instance ToExpr for Invoke
deriving instance ToExpr for Node
deriving instance ToExpr for Trigger
deriving instance ToExpr for History
deriving instance ToExpr for Edge
deriving instance ToExpr for Graph
deriving instance ToExpr for PublicContract

private def strings (xs : List (String × String)) : Dict String := Std.TreeMap.ofList xs
private def fields (xs : List (String × Scalar)) : Fields := Std.TreeMap.ofList xs
private def noChildren : List (String × Definition) := []

private def literal (d : Definition) : Expr :=
  mkAppN (mkConst ``Definition.mk) #[
    toExpr d.profile, toExpr d.fingerprint, toExpr d.id, toExpr d.version,
    toExpr d.input, mkApp (mkConst ``fields) (toExpr d.context.toList),
    toExpr d.contextSchema, toExpr d.initial, toExpr d.bindings,
    mkApp (mkConst ``strings) (toExpr d.publicView.toList),
    toExpr d.public, toExpr d.graph, mkConst ``noChildren,
    mkApp (mkConst ``strings) (toExpr d.sourceMap.toList), toExpr d.recovery, toExpr d.model]

/-- The string contains a compiled definition, **not** authored source or
a path. Check the ordinary artifact codec before reifying the typed fields. -/
elab "compiled% " payload:str : term => do
  let .ok json := Json.parse payload.getString | throwError "Expected compiled JSON"
  let .ok d := fromJson? (α := Definition) json | throwError "Invalid compiled definition"
  unless toJson d == json do throwError "Lossy artifact decoding"
  unless d.children.isEmpty do throwError "Child definitions are not supported"
  return literal d

end Reprise.Verification.Static.Literal
