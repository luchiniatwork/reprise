import Lean.Data.Json.Elab
import Reprise.Compiler
import Reprise.Proofs.Verification.Requests

/-! Private data boundary for local proof applications and differential tests.
Translate the original companion **after** compileProperties validates all
members against the complete artifact. No proof relies on parser correctness. -/
namespace Reprise.Verification.Target
open Lean

private def operand (x : Json) : J.Read Operand := do
  if let .str s := x then
    if s.startsWith "$$" then return .literal (.str (s.drop 1).toString)
    if s.startsWith "$" then
      match s.splitOn "." with
      | ["$input", k] => return .input k
      | ["$context", k] => return .context k
      | _ => throw "invalid reference"
  return .literal (← fromJson? x)

private def condition : Nat → Json → J.Read Condition
  | 0, _ => throw "condition too deep"
  | _ + 1, .bool b => return .bool b
  | n + 1, j => do
    let [(op, x)] := (← j.getObj?).toList | throw "invalid condition"
    match op with
    | "stateIn" => return .stateIn (← x.getStr?)
    | "previouslyIn" => return .prior (.previouslyIn (← x.getStr?))
    | "previouslyAccepted" => return .prior (.previouslyAccepted (← x.getStr?))
    | "not" => return .not (← condition n x)
    | "and" | "or" =>
      let last :: rest := (← (← x.getArr?).toList.mapM (condition n)).reverse
        | throw "empty connective"
      let join := if op == "and" then Condition.and else Condition.or
      return rest.foldl (fun right left => join left right) last
    | "eq" | "gte" =>
      let [a,b] := (← x.getArr?).toList | throw "invalid comparison"
      let compare := if op == "eq" then Condition.eq else Condition.gte
      return compare (← operand a) (← operand b)
    | _ => throw "unknown condition"

def rule (j : Json) : J.Read Rule := do
  J.members j ["id", "when", "assert"]
  return ⟨← J.field j "id", ← condition 128 (← j.getObjVal? "when"),
    ← condition 128 (← j.getObjVal? "assert")⟩

private def scalar : Operand → Json
  | .input k => json% {input: $(k)}
  | .context k => json% {context: $(k)}
  | .literal v => json% {literal: $(v)}

private def syntaxOf : Condition → Json
  | .bool b => .bool b
  | .stateIn p => json% {stateIn: $(p)}
  | .prior (.previouslyAccepted e) => json% {previouslyAccepted: $(e)}
  | .prior (.previouslyIn p) => json% {previouslyIn: $(p)}
  | .not x => json% {"not": $(syntaxOf x)}
  | .and x y => json% {"and": [$(syntaxOf x), $(syntaxOf y)]}
  | .or x y => json% {"or": [$(syntaxOf x), $(syntaxOf y)]}
  | .eq x y => json% {eq: [$(scalar x), $(scalar y)]}
  | .gte x y => json% {gte: [$(scalar x), $(scalar y)]}

/-- Stable data representation of the actual translated term, including ID. -/
def translated (r : Rule) : Json :=
  json% {id: $(r.id), "when": $(syntaxOf r.trigger), "assert": $(syntaxOf r.assertion)}

def digest (j : Json) : IO String := do
  Compiler.fingerprint (← IO.ofExcept (J.canonical j))

/-- Do not substitute the compiler result for the supplied theorem target. -/
def definition (target : Json) : IO Definition := do
  let artifact ← IO.ofExcept (target.getObjVal? "definition")
  let d : Definition ← IO.ofExcept (fromJson? artifact)
  let .ok compiled ← Reprise.Compiler.compile (target.getObjValD "machine") (some d.bindings)
    | throw (IO.userError "source compilation failed")
  unless toJson compiled == artifact && toJson d == artifact do
    throw (IO.userError "artifact mismatch")
  return d

def read (target : Json) : IO (Definition × Json) := do
  IO.ofExcept (J.members target ["machine", "definition", "semantics", "companion", "index"])
  let d ← definition target
  let companion := target.getObjValD "companion"
  unless target.getObjValD "semantics" == .str "reprise-properties/1" &&
      companion.getObjValD "machine" == json% {id: $(d.id), version: $(d.version)} do
    throw (IO.userError "companion mismatch")
  let properties ← IO.ofExcept (companion.getObjVal? "properties" >>= Json.getArr?)
  let index ← IO.ofExcept (J.counter target "index")
  let some property := properties[index]? | throw (IO.userError "missing property")
  return (d, property)

/-- Re-infer the complete ordered set from the freshly compiled artifact. -/
def sites (d : Definition) : J.Read (Array Requests.Site) := do
  let mut result := #[]
  for n in d.graph.nodes do
    if let some w := n.invoke then
      let some schema := Core.workerSchema? d w.src "request" | throw "no request schema"
      for (field, ty) in J.sorted (← J.obj schema) do
        if ty == .str "id" then result := result.push ⟨n.id, w.id, w.src, field⟩
  return result

def readSite (target : Json) : IO (Definition × Requests.Site) := do
  IO.ofExcept (J.members target ["machine", "definition", "semantics", "sites", "index"])
  let d ← definition target
  let inferred ← IO.ofExcept (sites d)
  unless target.getObjValD "semantics" == .str "reprise-request-ids/1" &&
      target.getObjValD "sites" == toJson inferred do
    throw (IO.userError "request sites mismatch")
  let index ← IO.ofExcept (J.counter target "index")
  let some site := inferred[index]? | throw (IO.userError "missing site")
  return (d, site)

end Reprise.Verification.Target
