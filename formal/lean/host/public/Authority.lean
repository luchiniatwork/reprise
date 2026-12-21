import Wire

open Lean
namespace Reprise.Host.Public

@[extern "reprise_private_read"]
private opaque readPrivate (path : @& String) : IO ByteArray
@[extern "reprise_private_equal"]
private opaque equal (a b : @& ByteArray) : Bool
@[extern "reprise_private_digest"]
private opaque digest (data : @& ByteArray) : IO String
@[extern "reprise_private_nonce"]
opaque nonce : IO String

/-- Immutable throughout a session. Authority never mutates grants in place. -/
structure Identity where
  private mk ::
  principal : Commit.Principal
  private grants : Array String
  private refs : Array String
  private restrictions : Json

private structure Credential where
  token : ByteArray
  expires : Nat
  identity : Identity

structure Authority where
  private mk ::
  private records : Std.Mutex (Array Credential)

private def grantNames :=
  ["discover:Order","discover:booking","discover:Proof",
   "observe:Order","observe:booking","observe:Proof",
   "create:Order:1","create:Order:2","create:booking:1","create:Proof:1",
   "send:RESERVE","send:CONFIRM","send:ADMIT","send:PAYMENT_RECEIVED",
   "send:DISPATCHED","send:CANCEL","send:REVIEW"]

private def credentials (path : String) : IO (Array Credential) := do
  let some (.arr rows) := strict? (← readPrivate path) 65536 | Store.invalid
  unless rows.size ≤ 64 do Store.invalid
  let mut out : Array Credential := #[]
  for j in rows do
    let .ok obj := J.obj j | Store.invalid
    let fields := ["tenant","environment","principal","generation"]
    let constraints := ["customerId","showId","seatId","issue"]
    unless (J.members j (fields ++ ["token","expiresMs","grants","refs"]) constraints).isOk &&
        fields.all (fun k => dataId (str j k)) &&
        constraints.all (fun k => !obj.contains k || dataId (str j k)) do Store.invalid
    let token := str j "token"
    unless token.length == 64 && token.toList.all (fun c => c.isDigit || ('a' ≤ c && c ≤ 'f')) &&
        !out.any (fun x => equal x.token token.toUTF8) do Store.invalid
    let .ok expires := J.serial j "expiresMs" | Store.invalid
    let .ok grants := J.field (α := Array String) j "grants" | Store.invalid
    let .ok refs := J.field (α := Array String) j "refs" | Store.invalid
    unless grants.size ≤ grantNames.length && grants.all grantNames.contains &&
        refs.size ≤ 256 && refs.all (fun r => r == "*" || !(family r).isEmpty) do Store.invalid
    -- A forgotten generation bump must not authorize an old window after an ACL
    -- edit. Never persist the bearer or a digest of it in a cursor binding.
    let policy := Json.obj ((obj.erase "token").erase "expiresMs")
    let generation ← digest (← Store.canonical policy).toUTF8
    let principal : Commit.Principal := ⟨⟨str j "tenant",str j "environment"⟩,
      str j "principal",← nonce,generation⟩
    out := out.push ⟨token.toUTF8,expires,⟨principal,grants,refs,policy⟩⟩
  return out

def Authority.load (path : String) : IO Authority := do
  return ⟨← Std.Mutex.new (← credentials path)⟩

/-- Invalidate all sessions atomically. An invalid replacement fails closed. -/
def Authority.reload (a : Authority) (path : String) : IO Unit := do
  let next ← try credentials path catch e =>
    a.records.atomically (set (#[] : Array Credential))
    throw e
  a.records.atomically (set next)

def Authority.revoke (a : Authority) (scope : Store.Scope) (principal : String) : BaseIO Unit :=
  a.records.atomically do
    modify fun rows => rows.filter fun r =>
      let p := r.identity.principal
      p.id != principal || p.scope != scope

def Authority.authenticate (a : Authority) (token : ByteArray) : IO (Option Identity) := do
  if token.size != 64 then return none
  let rows ← a.records.atomically get
  let now ← Commit.unixMs
  return (rows.find? (fun r => equal r.token token && now < r.expires)).map (·.identity)

private def Authority.current (a : Authority) (p : Commit.Principal) : IO (Option Identity) := do
  let rows ← a.records.atomically get
  let now ← Commit.unixMs
  return (rows.find? fun r =>
    let q := r.identity.principal
    p.session == q.session && p.scope == q.scope && p.id == q.id &&
      p.generation == q.generation && now < r.expires).map (·.identity)

def Authority.live (a : Authority) (i : Identity) : IO Bool := do
  return (← a.current i.principal).isSome

private def Identity.owns (i : Identity) (ref : String) : Bool :=
  (i.refs.contains "*" || i.refs.contains ref) && i.grants.contains ("observe:" ++ family ref)

private def Identity.allows (i : Identity) (key value : String) : Bool :=
  (J.field? i.restrictions key).all (· == .str value)

def Identity.visible (i : Identity) (item : Store.Item) : Bool :=
  let p := item.projection
  let key := match p.machine with
    | "booking" => "showId"
    | "Order" => "customerId"
    | _ => "issue"
  i.owns item.ref && family item.ref == p.machine &&
    (p.view.get? key).any (fun v => match v with | .str s => i.allows key s | _ => false)

def Identity.discover (i : Identity) (f : Store.Filter) : Bool :=
  i.grants.contains ("discover:" ++ f.machine) && f.dimension.all (fun (k,v) => i.allows k v)

private def Identity.check (i : Identity) (r : Store.Root) (j : Json) : Commit.Access := Id.run do
  if i.principal.scope != r.toScope || r.ref != str j "ref" || !valid j false then return .forbidden
  if !i.owns r.ref then return .hidden
  let m := family r.ref
  match str j "op" with
  | "create" =>
    let input := Runtime.field j "input"
    if i.grants.contains ("create:" ++ m ++ ":" ++ str j "version") &&
        ["customerId","showId","issue"].all (fun k =>
          (J.field? input k).isNone || i.allows k (str input k)) then return .granted
  | "send" =>
    let e := Runtime.field j "event"
    if i.grants.contains ("send:" ++ str e "type") &&
        (str e "type" != "RESERVE" || i.allows "seatId" (str e "seatId")) then return .granted
  | _ => pure ()
  return .forbidden

def Authority.policy (a : Authority) : Commit.Policy := {
  check := fun p r j => do
    let some i ← a.current p | return .expired
    return i.check r j
  observe := fun p r item => do
    let some i ← a.current p | return false
    return p.scope == r.toScope && item.ref == r.ref && i.visible item
}

end Reprise.Host.Public
