import Reprise.Bridge

def main : IO Unit := do
  let stdin ← IO.getStdin
  let stdout ← IO.getStdout
  let session ← IO.mkRef ({} : Reprise.Local.Session)
  repeat
    let line ← stdin.getLine
    if line.isEmpty then break
    stdout.putStrLn (← Reprise.Bridge.respondWith (some session) line)
    stdout.flush
