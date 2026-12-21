import Reprise.Data.Json

namespace Reprise.Compiler

/-- SHA-256 of the exact UTF-8 bytes (no trailing newline). Call with the
    result of `J.canonical`. Process or output failures are IO errors, not
    source diagnostics; no identity can be published on failure. -/
def fingerprint (canonical : String) : IO String := do
  let out ← IO.Process.output { cmd := "sha256sum" } (some canonical)
  let hex := (out.stdout.take 64).toString
  unless out.exitCode == 0 && out.stderr.isEmpty && out.stdout == hex ++ "  -\n" &&
      hex.length == 64 && hex.toList.all (fun c => c.isDigit || ('a' ≤ c && c ≤ 'f')) do
    throw (IO.userError "SHA-256 failed or produced invalid output")
  return "sha256:" ++ hex

end Reprise.Compiler
