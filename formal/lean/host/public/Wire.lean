import Commit

open Lean
namespace Reprise.Host.Public

/- Lean 4.37 Json.parse rejects duplicate decoded keys, bad escapes and trailing
   input. It replaces lone surrogates and accepts exponents. Lex before calling
   it, bounding nesting and integer work and rejecting those spellings. -/
private def unitAt (a : Array Char) (i : Nat) : Option Nat := do
  let mut n := 0
  for j in [i:i+4] do
    let c ← a[j]?
    let d := c.toLower
    if c.isDigit then n := n*16 + (c.toNat - 48)
    else if 'a' ≤ d && d ≤ 'f' then n := n*16 + (d.toNat - 87)
    else return ← none
  return n

private def lexical (s : String) : Option Unit := do
  let a := s.toList.toArray
  let mut i := 0
  let mut quoted := false
  let mut depth := 0
  while i < a.size do
    let c ← a[i]?
    i := i + 1
    if quoted then
      guard (c.toNat ≥ 32)
      if c == '"' then quoted := false
      else if c == '\\' then
        let e ← a[i]?
        i := i+1
        if e == 'u' then
          let u ← unitAt a i
          i := i+4
          if 0xd800 ≤ u && u < 0xe000 then
            guard (u < 0xdc00 && a[i]? == some '\\' && a[i+1]? == some 'u')
            let l ← unitAt a (i+2)
            guard (0xdc00 ≤ l && l < 0xe000)
            i := i+6
    else if c == '"' then quoted := true
    else if c == '[' || c == '{' then
      depth := depth+1
      guard (depth ≤ 8)
    else if c == ']' || c == '}' then
      guard (depth > 0)
      depth := depth-1
    else if c.isDigit then
      let mut n := c.toNat-48
      while (a[i]?.any Char.isDigit) do
        let d ← a[i]?
        n := n*10 + (d.toNat-48)
        guard (c != '0' && n ≤ maxSafe)
        i := i+1
      guard (!a[i]?.any (fun d => d == 'e' || d == 'E'))
    else
      guard (":, \n\r\ttruefalsn".contains c)
  guard (!quoted && depth == 0)

def strict? (bytes : ByteArray) (cap := 16384) : Option Json := do
  -- Bound allocation before any conversion to scalar arrays.
  guard (bytes.size ≤ cap)
  let s ← String.fromUTF8? bytes
  lexical s
  (Json.parse s).toOption

def str (j : Json) (k : String) : String :=
  ((Runtime.field j k).getStr?).toOption.getD ""

def dataId (s : String) : Bool := !s.isEmpty && s.length ≤ 128
def identifier (s : String) (cap := 64) : Bool :=
  !s.isEmpty && s.length ≤ cap && s.toList.all fun c => c.isAlphanum || c == '_' || c == '-'

private def tag (s : String) : Bool :=
  identifier s 128 && s.toList.head?.any (fun c => c.isAlpha || c == '_')

def family (ref : String) : String :=
  match ref.splitOn "/" with
  | [name,id] => if identifier id then
      match name with
      | "booking" => "booking"
      | "order" => "Order"
      | "proof" => "Proof"
      | _ => ""
    else ""
  | _ => ""

private def version (machine v : String) : Bool :=
  v == "1" || (machine == "Order" && v == "2")

private def decimal (s : String) : Bool :=
  s.length ≤ 16 && s.toNat?.any (fun n => n ≤ maxSafe && toString n == s)

private def creation (j : Json) (m : String) : Bool :=
  let input := Runtime.field j "input"
  let fields := match m with
    | "booking" => ["showId","customerId"]
    | "Order" => ["customerId"]
    | _ => ["issue"]
  version m (str j "version") && Runtime.keys input fields &&
    fields.all (fun k => dataId (str input k))

-- The family schema is public. Commit checks the current *pin* after the
-- receipt and head checks (notably, no Order@1 events).
private def event (m : String) (e : Json) : Bool :=
  match m, str e "type" with
  | "booking", "RESERVE" => Runtime.keys e ["type","seatId"] && dataId (str e "seatId")
  | "booking", "CONFIRM" | "booking", "ADMIT" | "Order", "PAYMENT_RECEIVED"
  | "Order", "DISPATCHED" | "Order", "CANCEL" => Runtime.keys e ["type"]
  | "Proof", "REVIEW" => Runtime.keys e ["type","approved"] &&
      (Runtime.field e "approved").getBool?.isOk
  | _, _ => false

def filter? (j : Json) : Option Store.Filter := do
  let m := str j "machine"
  let dims ← match m with
    | "booking" => some ["showId"]
    | "Order" => some ["customerId"]
    | "Proof" => some []
    | _ => none
  guard (J.members j ["machine"] (["version","state","tag"] ++ dims)).isOk
  let optional := fun k => (J.optional (α := String) j k).toOption
  let v ← optional "version"
  let state ← optional "state"
  let t ← optional "tag"
  guard (v.all (version m) && t.all tag &&
    state.all (fun s => s.length ≤ 128 && (s.splitOn ".").all tag))
  let mut dim := none
  for k in dims do
    if let some x ← optional k then
      guard (dataId x)
      dim := some (k,x)
  return ⟨m,v,state,t,dim⟩

def limit (j : Json) : Nat := (J.counter j "limit").toOption.getD 50

private def handle (j : Json) (k pre : String) : Bool :=
  let s := str j k
  (J.field? j k).isNone || (s.startsWith pre && identifier (s.drop 2).toString 128)

def valid (j : Json) (feed : Bool) : Bool :=
  let op := str j "op"
  let m := family (str j "ref")
  let required := if feed then ["v","op","sub"] else ["v","op"]
  let keys := fun ks => Runtime.keys j (required ++ ks)
  let query := fun k pre =>
    let extras := if feed then ["limit",k,"sync"] else ["limit",k]
    (J.members j (required ++ ["filter"]) extras).isOk &&
    (filter? (Runtime.field j "filter")).isSome && handle j k pre &&
    ((J.field? j "limit").isNone || (J.counter j "limit").toOption.any (fun n => 1 ≤ n && n ≤ 50))
  Runtime.field j "v" == toJson 1 && (!feed || identifier (str j "sub")) &&
    match feed,op with
    | false,"get" => keys ["ref"] && !m.isEmpty
    | false,"create" => keys ["ref","commandId","version","input"] && !m.isEmpty &&
        identifier (str j "commandId") && creation j m
    | false,"send" => keys ["ref","commandId","epoch","expectedRevision","event"] &&
        identifier (str j "commandId") && decimal (str j "epoch") && str j "epoch" != "0" &&
        decimal (str j "expectedRevision") && event m (Runtime.field j "event")
    | false,"find" => query "page" "p_"
    | true,"watch" => query "after" "f_" &&
        ((J.field? j "sync").isNone ||
          (Runtime.field j "sync" == .bool true && (J.field? j "after").isSome))
    | true,"cancel" => keys []
    | true,"subscribe" => (J.members j (required ++ ["ref"]) ["after"]).isOk &&
        !m.isEmpty && handle j "after" "f_"
    | _,_ => false

def failure (status : Nat) (code : String) : Store.Reply :=
  ⟨status,json% {"v":1,"op":"error","code":$(code)}⟩

def unauthenticated := failure 401 "unauthenticated"
def forbidden := failure 403 "forbidden"
def missing := failure 404 "notFound"

def decodeRequest (bytes : ByteArray) : Except Store.Reply Json := do
  let bad := failure 400 "invalid"
  let some j := strict? bytes | throw bad
  if let .ok n := J.counter j "v" then
    if n != 1 then throw (failure 400 "upgradeRequired")
  unless valid j false do throw bad
  return j

end Reprise.Host.Public
