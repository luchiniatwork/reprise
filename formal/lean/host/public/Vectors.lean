import Wire

open Lean Reprise Reprise.Host.Public

private def check (b : Bool) (name : String) : IO Unit := do
  unless b do throw (IO.userError ("vector failed: " ++ name))

def vectors : IO Unit := do
  for filename in ["positive","negative"] do
    let j ← IO.ofExcept (Json.parse (← IO.FS.readFile ("specs/protocol/v1/" ++ filename ++ ".json")))
    for key in ["Request","ClientFrame"] do
      for (name,x) in (← IO.ofExcept (J.obj (Runtime.field j key))) do
        let actual := (strict? x.compress.toUTF8).any (fun y => valid y (key == "ClientFrame"))
        check (actual == (filename == "positive")) name
    if filename == "negative" then
      for (name,raw) in (← IO.ofExcept (J.obj (Runtime.field j "Raw"))) do
        check (strict? (← IO.ofExcept raw.getStr?).toUTF8).isNone name
  for raw in ["-0","01","1.0","1e5","1E-2","9007199254740992","\uFEFF{}",
      "[[[[[[[[[]]]]]]]]]","\"\\uDEAD\"","\"\\uD800\\uD800\"","\"\\x\"",
      "{\"\\uD834\\uDD1E\":1,\"𝄞\":1}"] do
    check (strict? raw.toUTF8).isNone "invalid JSON"
  for bytes in [#[0xff],#[0xc0,0x80],#[0xed,0xa0,0x80],#[0xf4,0x90,0x80,0x80]] do
    check (strict? (ByteArray.mk (#[34] ++ bytes ++ #[34]))).isNone "invalid UTF-8"
  check (strict? "\"\\uD834\\uDD1E\\u0000\"".toUTF8 == some (.str "𝄞\x00")) "scalars"
  check (strict? "[[[[[[[[]]]]]]]]".toUTF8).isSome "depth"
