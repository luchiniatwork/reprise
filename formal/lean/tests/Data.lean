import Reprise.Data

open Lean Reprise

private def check (ok : Bool) (why : String) : Except String Unit :=
  unless ok do throw why

private def rejects (α : Type) [FromJson α] (j : Json) : Except String Unit :=
  match fromJson? (α := α) j with
  | .error _ => pure ()
  | .ok _ => throw ("unexpected decode: " ++ j.compress)

private def roundTrip (α : Type) [ToJson α] [FromJson α] (j : Json) : Except String α := do
  let v : α ← fromJson? j
  unless toJson v == j do throw ("changed JSON: " ++ j.compress)
  return v

private def testJson : Except String Unit := do
  let sample ← Json.parse "{\"\\ue000\":1,\"😀\":2,\"10\":[-0,1.0],\"2\":null}"
  check ((← J.canonical sample) == "{\"10\":[0,1],\"2\":null,\"😀\":2,\"\ue000\":1}") "UTF-16 order"
  check (J.quote "\x00\x08\t\n\x0c\r\x1f\"\\/" == "\"\\u0000\\b\\t\\n\\f\\r\\u001f\\\"\\\\/\"") "escaping"
  let bad := Json.mkObj [("a~/", .arr #[.null, .num ⟨15, 1⟩])]
  let .error path := J.canonical bad | throw "accepted fraction"
  check (path == "/a~0~1/1") "fractional pointer"
  check ((← J.safeInt (toJson (-(maxSafe : Int)))) == -(maxSafe : Int)) "negative boundary"
  check ((← J.safeInt (.num ⟨100, 2⟩)) == 1) "exact integer"
  for j in [toJson (maxSafe + 1), toJson (-(maxSafe : Int) - 1), .num ⟨1, 100000⟩, .arr #[]] do
    rejects Scalar j
  let j := Json.mkObj [("present", .null)]
  check ((J.field? j "absent").isNone && J.field? j "present" == some .null) "null vs absent"
  let fields ← roundTrip Fields j
  check (fields.get? "present" == some .null && fields.get? "absent" == none) "nullable fields"
  rejects Fields (.arr #[])
  rejects Fields (Json.mkObj [("field", .arr #[])])
  let privateData := Json.mkObj [("items", toJson (Array.range vectorLimit))]
  check (toJson (← J.readContext privateData) == privateData) "private vector round trip"
  for xs in [toJson (Array.range (vectorLimit + 1)), .arr #[.str "0"], .arr #[.arr #[]]] do
    -- Container kind is known only with the actor's schema.
    let schema := Json.mkObj [("items", "integers")]
    check (!(Model.context {} schema (Json.mkObj [("items", xs)])).isOk) "invalid private vector"
  for xs in [toJson (Array.range (vectorLimit + 1)), .arr #[.num ⟨15, 1⟩]] do
    check (!(J.readContext (Json.mkObj [("items", xs)])).isOk) "invalid untyped private data"
  rejects Status (Json.mkObj [("active", .null)])
  rejects Actions (Json.mkObj [("assign", .arr #[]), ("raise", .arr #[]), ("stop", .null)])
  rejects Trace (Json.mkObj [("kind", "send"), ("actor", 0), ("event", "X")])
  rejects Intent (Json.mkObj [("kind", "stop"), ("actor", 0), ("id", "x"), ("generation", 0)])
  rejects Message (Json.mkObj [("kind", "message"), ("actor", 0), ("from", 1), ("event", j)])
  let _ ← roundTrip Trace (Json.mkObj [("kind", "send"), ("actor", 0), ("event", "X"), ("to", .null)])

private def testModel : Except String Unit := do
  let schemas := json% {"Numbers":{"type":"map","keys":"integer","values":"integer?","maxItems":2}}
  let catalogs := json% {"n":{"schema":"@Numbers","value":{"-1":null,"1":7}}}
  let .ok m := Model.build schemas catalogs | throw "bad catalog"
  let .ok (some .null) := m.lookup? "n" (toJson (-1 : Int)) | throw "null not present"
  let .ok none := m.lookup? "n" (toJson 0) | throw "missing is not null"
  let .ok (some n) := m.lookup? "n" (toJson 1) | throw "absent catalog entry"
  check (n == toJson 7 && !(m.lookup? "n" (.str "1")).isOk &&
    !(m.lookup? "foreign" (toJson 1)).isOk) "catalog lookup types"
  let .ok items := Model.orderedSet #[toJson 2, toJson 10, toJson 2] "" false
    | throw "set conversion failed"
  check (items == #[toJson 10,toJson 2]) "canonical set order and collisions"
  let map := json% {"2":0,"10":0,"😀":0,"\ue000":0}
  check (((J.sorted (← J.obj map)).map Prod.fst) == ["10","2","😀","\ue000"]) "map order"
  for j in [json% [{"rack":[1,2],"nick":null}], json% [[],["x"]], map, json% [1,2], json% []] do
    let a ← J.readValue j
    check (toJson a == j && (← J.readValue (toJson a)) == a) "private value round trip"

private def testSnapshot (s : Snapshot) : Except String Unit := do
  let j := toJson s
  let some a := s.actor? 0 | throw "root absent"
  let root := toJson a
  for k in ["revision", "generation", "time", "occurrence", "incarnation"] do
    let _ ← roundTrip Snapshot (j.mergeObj (Json.mkObj [(k, maxSafe)]))
    for n in [toJson (maxSafe + 1), toJson (-1 : Int), .num ⟨1, 1⟩, .null, .str "1"] do
      rejects Snapshot (j.mergeObj (Json.mkObj [(k, n)]))
  rejects Snapshot (j.mergeObj (Json.mkObj [("extra", false)]))
  rejects Snapshot (j.mergeObj (Json.mkObj [("actors", .arr #[])]))
  rejects Actor (.obj ((← J.obj root).erase "owner"))
  rejects Actor (root.mergeObj (Json.mkObj [("value", "draft")]))
  let draft := { s with
    actors := #[{ a with queue := #[.raise "E", .complete "n"] }]
    mail := #[.start 1, .message 1 0 (Std.TreeMap.ofList [("type", Scalar.str "E")]), .finish 1] }
  let _ ← roundTrip Snapshot (toJson draft)
  let _ ← roundTrip Snapshot (toJson { s with profile := "other" })

private def testExamples (j : Json) : Except String Unit := do
  let #[booking, proof] ← J.arr j | throw "missing examples"
  for ex in [booking, proof] do
    let d ← roundTrip Definition (← ex.getObjVal? "definition")
    let some n := d.node? d.initial | throw "missing initial node"
    rejects Node (.obj ((← J.obj (toJson n)).erase "alias"))
    rejects Node ((toJson n).mergeObj (Json.mkObj [("entry", .null)]))
    rejects Definition ((toJson d).mergeObj (Json.mkObj [("children", .arr #[])]))
    let ds ← J.arr (← ex.getObjVal? "decisions")
    for raw in ds do
      let dec ← roundTrip Decision raw
      let some s := dec.snapshot | throw "no example checkpoint"
      testSnapshot s
      rejects Decision (raw.mergeObj (Json.mkObj [("error", .null)]))
    let some second := ds[1]? | throw "no second turn"
    let some s := (← roundTrip Decision second).snapshot | throw "missing snapshot"
    if ex == booking then
      check (d.id == "booking" && (s.actor? 0).any (·.pending.any (·.id == "reserve"))) "booking"
    else
      check (d.id == "Proof" && (d.child? "renderer").any (·.id == "Renderer") &&
        s.timers.any (·.deadline == 10) && (s.actor? 2).any (·.pending.any (·.id == "render"))) "proof"

private def run (input : String) : Except String String := do
  testJson
  testModel
  let j ← Json.parse input
  check ((← J.canonical j) == input) "canonical differs from compiler/data.ts"
  let results ← J.arr (← j.getObjVal? "results")
  let decisions ← J.arr (← j.getObjVal? "decisions")
  check (!results.isEmpty && !decisions.isEmpty) "empty corpus"
  for r in results do
    let _ ← roundTrip CompileResult r
  for d in decisions do
    let _ ← roundTrip Decision d
  testExamples (← j.getObjVal? "examples")
  let failed := toJson ({ outcome := .failed .overflow } : Decision)
  rejects Decision (.obj ((← J.obj failed).erase "error"))
  rejects Decision (failed.mergeObj (Json.mkObj [("outcome", "accepted")]))
  return s!"Data: {results.size} compile results, {decisions.size} decisions, Booking and Proof histories, boundary checks passed"

def main : IO Unit := do
  match run (← (← IO.getStdin).readToEnd) with
  | .ok report => IO.println report
  | .error e => throw (IO.userError e)
