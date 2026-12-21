import Reprise.Compiler
import Std.Data.HashMap

open Lean
namespace Reprise.Host.Resident

structure Root where
  tenant : String
  environment : String
  ref : String
  deriving BEq, Hashable

/-- The wire layer still validates the ref suffix. No path comes from a ref. -/
def Root.machine? (root : Root) : Option String :=
  if root.ref.startsWith "booking/" then some "booking"
  else if root.ref.startsWith "order/" then some "Order"
  else if root.ref.startsWith "proof/" then some "Proof"
  else none

structure Pin where
  profile : String
  fingerprint : String
  machine : String
  version : String
  deriving BEq

structure Artifact where
  machine : Json
  definition : Definition

def Artifact.pin (a : Artifact) : Pin :=
  ⟨a.definition.profile, a.definition.fingerprint, a.definition.id, a.definition.version⟩

/-- Immutable for the life of the process. Retain both Order versions. -/
structure Registry where
  private mk ::
  private artifacts : Std.HashMap (String × String) Artifact

private structure Source where
  path : String
  bindings : Bool
  pin : Pin

private def shipped : List Source := [
  ⟨"booking", true, ⟨profile,
    "sha256:a9fd018f03ebae7eeb85dafbec5b8c3226a143d930af2664d8113f988c29bf46", "booking", "1"⟩⟩,
  ⟨"proof", true, ⟨profile,
    "sha256:8b8915a12610b3a3ee5d3600e8e227a400bb74faa4fd694576616cbb5a23afab", "Proof", "1"⟩⟩,
  ⟨"protocol/v1/order", false, ⟨profile,
    "sha256:3f65ede220fc85bf8bd77b7ea074c3f4f7d421e767ad9962202973570d4feb05", "Order", "1"⟩⟩,
  ⟨"order", false, ⟨profile,
    "sha256:19124b6bae445553947084a818944bb136f5f56d504a8740e93c61888617c3f5", "Order", "2"⟩⟩]

private def readSource (path : System.FilePath) : IO Json := do
  IO.ofExcept (Json.parse (← IO.FS.readFile path))

/-- Startup only. Supply the host's trusted examples directory, never request data. -/
def Registry.load (examples : System.FilePath) : IO Registry := do
  let mut artifacts : Std.HashMap (String × String) Artifact := {}
  for source in shipped do
    let machine ← readSource (examples / (source.path ++ ".machine.json"))
    let bindings ← if source.bindings then
        some <$> readSource (examples / (source.path ++ ".bindings.json"))
      else pure none
    let .ok definition ← Compiler.compile machine bindings
      | throw <| IO.userError s!"Invalid host definition: {source.path}"
    let a : Artifact := ⟨machine, definition⟩
    unless a.pin == source.pin do throw <| IO.userError s!"Host pin mismatch: {source.path}"
    artifacts := artifacts.insert (a.pin.profile, a.pin.fingerprint) a
  return ⟨artifacts⟩

/-- Iterate for retention in the trusted store, not public discovery. -/
def Registry.pins (registry : Registry) : List Pin :=
  registry.artifacts.values.map (·.pin)

/-- For creation only. Existing roots must use their exact durable pin. -/
def Registry.pin? (registry : Registry) (machine version : String) : Option Pin :=
  registry.pins.find? fun p => p.machine == machine && p.version == version

def Registry.resolve (registry : Registry) (pin : Pin) : Except String Artifact := do
  let some a := registry.artifacts.get? (pin.profile, pin.fingerprint) | throw "Unknown host pin"
  unless pin == a.pin do throw "Incompatible host pin"
  return a

end Reprise.Host.Resident
