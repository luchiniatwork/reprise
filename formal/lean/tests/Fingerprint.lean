import Reprise.Compiler.Fingerprint

private def check (s expected : String) : IO Unit := do
  unless (← Reprise.Compiler.fingerprint s) == "sha256:" ++ expected do
    throw (IO.userError s!"SHA-256 mismatch at {s.utf8ByteSize} bytes")

def main : IO Unit := do
  check "" "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  check "abc" "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  check "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
  check (String.ofList (List.replicate 55 'a')) "9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318"
  check (String.ofList (List.replicate 64 'a')) "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb"
  check (String.ofList (List.replicate 120 'a')) "2f3d335432c70b580af0e8e1b3674a7c020d683aa5f73aaaedfdc55af904c21c"
  check "𐐀雪🎵\x00Ω🪄\r\n" "2ad204bea3847b88913c5906213ee4fe5be8dd12b7d3954de6092ee198526cbc"
