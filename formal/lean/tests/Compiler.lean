import Reprise.Compiler

open Lean Reprise

-- Exercise the checked JSON boundary independently of any transport parser.
private def deepGuard : IO Unit := do
  let mut guard := json% {"bad/~":false}
  let mut pointer := "/machine/states/a/always/guard"
  for _ in [:3000] do
    guard := Json.mkObj [("not", guard)]
    pointer := pointer ++ "/not"
  let machine := json% {
    "format":"statechart/1", "id":"Deep", "version":"1", "initial":"a",
    "states":{"a":{"always":{"guard":$(guard), "target":"a"}}}}
  let .errors #[d] ← Reprise.Compiler.compile machine
    | throw (IO.userError "Expected one deep guard error")
  unless d.code == .unsupported && d.path == pointer ++ "/bad~1~0" do
    throw (IO.userError "Incorrect deep guard diagnostic")

/-- Batch test adapter. Only authored JSON is supplied, never an expected graph. -/
def main : IO Unit := do
  deepGuard
  let input ← (← IO.getStdin).readToEnd
  let sources ← IO.ofExcept (Json.parse input >>= J.arr)
  for source in sources do
    let machine ← IO.ofExcept (source.getObjVal? "machine")
    let result ← Reprise.Compiler.compile machine (J.field? source "bindings")
    IO.println (toJson result).compress
