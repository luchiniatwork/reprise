/- Only run inside a disposable namespace. Keep every writable file in the
size-limited tmpfs. Return one fresh object, never a package verdict. -/
def main (args : List String) : IO UInt32 := do
  let [file] := args | return 1
  unless ["Statement.lean", "Proof.lean"].contains file do return 1
  let output := "/tmp/consumer.olean"
  let child ← IO.Process.spawn {
    cmd := (← IO.appPath).toString
    args := #["-j2", "-M2048", "-DElab.async=false", "-DwarningAsError=true", "-o", output, file]
    stdout := .null, stdin := .null }
  let status ← child.wait
  if status != 0 then return status
  (← IO.getStdout).write (← IO.FS.readBinFile output)
  return 0
