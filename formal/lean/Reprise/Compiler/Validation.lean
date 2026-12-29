import Reprise.Data
import Reprise.Data.Validation

open Lean
namespace Reprise.Compiler

def version (value : Json) (path : String) : Check String := do
  if let .str s := value then
    if !s.isEmpty && !s.startsWith "0" && s.toList.all Char.isDigit then return s
  invalid .shape path "Expected a version string"

def workerKey (value : Json) (path : String) : Check String := do
  let .str s := value | invalid .shape path "Expected a versioned worker key"
  let [key, v] := s.splitOn "@" | invalid .shape path "Invalid worker key"
  unless (key.splitOn ".").all isName do invalid .shape path "Invalid worker key"
  let _ ← version (.str v) path
  return s

def worker (bindings : Json) (key path : String) : Check Json := do
  let some w := (J.field? bindings "workers").bind (J.field? · key)
    | invalid .binding path s!"Unknown worker {key}"
  return w

/-- Shared, scalar-only input, event and binding schemas. -/
def schema (value : Json) (path : String) : Check Json := do
  let _ ← readMap value path fun k v loc => do
    let _ ← name (.str k) loc
    unless ["id", "string", "integer", "boolean"].any (fun t =>
        v == .str t || v == .str (t ++ "?")) do
      invalid .unsupported loc "Unsupported schema type"
  return value

def emptyObject := Json.mkObj []

def emptyBindings := Json.mkObj [("format", .str "bindings/1"), ("workers", emptyObject)]

/-- Validate even unused worker schemas. Call after the whole-tree data-domain check. -/
def manifest (value : Json) : Check Json := do
  let raw ← record value "/bindings"
  unless raw.get? "format" == some (.str "bindings/1") do
    invalid (if raw.contains "format" then .unsupported else .shape)
      "/bindings/format" "Expected bindings/1"
  members raw "/bindings" ["format", "workers"] ["workers"]
  let _ ← readMap (raw.getD "workers" .null) "/bindings/workers" fun k v path => do
    let _ ← workerKey (.str k) path
    let entry ← record v path
    let keys := ["request", "result", "error", "receipt"]
    members entry path keys keys
    for key in keys do
      let _ ← schema (entry.getD key .null) (J.pointer path key)
  return value

end Reprise.Compiler
