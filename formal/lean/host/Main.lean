import Native

open Reprise.Host

private def options (args : List String) : Option (String × UInt16 × String) := do
  let state :: rest := args | none
  let port ← (rest.head?.getD "0").toNat?
  guard (port ≤ 65535 && rest.length ≤ 2)
  let origin := rest[1]?.getD ""
  unless origin.isEmpty do
    guard (origin.startsWith "https://" && origin.length > 8 &&
      (origin.drop 8).toString.toList.all fun c =>
        c.isAlphanum || ['-', '.', ':', '[', ']'].contains c)
  return (state,port.toUInt16,origin)

def main (args : List String) : IO UInt32 := do
  let some (state,port,origin) := options args | do
    IO.eprintln "Usage: server /absolute/state [port [https://allowed-origin]]"
    return 2
  try
    Native.withHost state fun s a _ => Public.serve s a Native.listening origin port
    return 0
  catch _ =>
    IO.eprintln "Host failed. Check private state, ownership, policy, examples and listener settings."
    return 1
