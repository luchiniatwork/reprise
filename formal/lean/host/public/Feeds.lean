import Directory

open Lean Reprise.Sqlite
namespace Reprise.Host.Public

/-- The logical window is not an output queue. Only one encoded message can be
    outstanding per peer. 'cut' may skip unchanged windows; 'token' never does. -/
structure Subscription where
  request : Json
  cut : Nat
  token : String
  rows : Array Store.Item
  syncAt : Option Nat

structure Step where
  sub : Option Subscription
  frame : Option Json

private def frame (j : Json) (op : String) (fields : J.Pairs := []) : Json :=
  Json.mkObj ([("v",toJson 1),("op",.str op),("sub",Runtime.field j "sub")] ++ fields)

private def terminal (j : Json) (code : String) : Step :=
  ⟨none,some (if code == "reset" then frame j code else frame j "error" [("code",.str code)])⟩

private def initial (db : Connection) (i : Identity) (j : Json) : IO (Except String Subscription) := do
  let a := audience i j
  let f := filter? (Runtime.field j "filter")
  if let some filter := f then
    unless i.discover filter do return .error "forbidden"
  let high ← Store.highWater db a.scope
  let token := str j "after"
  let mut cut := high
  -- Resolve the audience, check continuity and rebuild on the same read cut.
  if !token.isEmpty then
    let some cursor ← Store.cursor? db token a | return .error "reset"
    if cursor.cut > high then return .error "reset"
    cut := cursor.cut
  if let some filter := f then
    let rows ← window db i filter a.windowSize (if cut == high then none else some cut)
    let syncAt := if Runtime.field j "sync" == .bool true then some high else none
    return .ok ⟨j,cut,token,rows,syncAt⟩
  let some x ← current? db i (str j "ref") | return .error "notFound"
  -- A resumed direct sub never sends the current row ahead of catch-up.
  return .ok ⟨j,cut,token,if token.isEmpty then #[x] else #[],none⟩

def Context.attach (c : Context) (i : Identity) (j : Json) : IO Step := do
  unless c.service.db.intact i.principal.scope do return terminal j "reset"
  match ← c.service.db.read (initial · i j) with
  | .error code => return terminal j code
  | .ok sub =>
    if !sub.token.isEmpty then
      return ⟨some sub,some (frame j "resumed" [("cursor",.str sub.token)])⟩
    let some token ← c.save i j ⟨sub.cut,""⟩ | return terminal j "reset"
    return ⟨some { sub with token },some (frame j "ready"
      [("cursor",.str token),("items",itemsJson sub.rows)])⟩

private abbrev Edit := String × J.Pairs

/-- A single accepted turn changes only one row. Refill after a departure
    requires the next visible row at that historical cut, not the latest one. -/
private def change (db : Connection) (i : Identity) (s : Subscription)
    (x : Store.Change) : IO (Array Store.Item × Option Edit) := do
  let j := s.request
  let row := x.item
  let item := fun () => [("item",itemJson row)]
  let some f := filter? (Runtime.field j "filter") | do
    if row.ref != str j "ref" then return (s.rows,none)
    unless i.visible row do Store.invalid
    return (#[row],some ("snapshot",item ()))
  let n := limit j
  let inside := s.rows.any (·.ref == row.ref)
  let rest := s.rows.filter (·.ref != row.ref)
  if i.visible row && matchesFilter f row.projection then
    let rows := ((rest.push row).qsort (fun a b => a.ref < b.ref)).take n
    if inside then return (rows,some ("update",item ()))
    if rows == s.rows then return (s.rows,none)
    if rows.size > s.rows.size then return (rows,some ("enter",item ()))
    return (rows,some ("window",[("items",itemsJson rows)]))
  if !inside then return (s.rows,none)
  if s.rows.size == n then
    let rows ← window db i f n (some x.seq)
    if rows.size == n then return (rows,some ("window",[("items",itemsJson rows)]))
  return (rest,some ("leave",[("ref",.str row.ref)]))

private def pull (db : Connection) (i : Identity) (s : Subscription) :
    IO (Option (Subscription × Option Edit)) := do
  let scope := i.principal.scope
  let high ← Store.highWater db scope
  -- Never mix edits after attachment into the initial suffix. Even a
  -- hidden-only suffix must be consumed before certifying the window.
  let through := s.syncAt.getD high
  if high < through || through < s.cut then return none
  if through == s.cut then
    if s.syncAt.isSome then return some ({s with syncAt := none},some ("synced",[]))
    return some (s,none)
  let batch ← Store.changes db scope s.cut (min 32 (through - s.cut))
  if batch.isEmpty then return none
  let mut next := s
  for x in batch do
    if x.seq != next.cut + 1 then return none
    let (rows,edit) ← change db i next x
    next := { next with cut := x.seq, rows }
    if edit.isSome then return some (next,edit)
  return some (next,none)

def Context.advance (c : Context) (i : Identity) (s : Subscription) : IO Step := do
  let j := s.request
  let some (next,edit) ← c.service.db.read (pull · i s) | return terminal j "reset"
  let some (op,fields) := edit | return ⟨some next,none⟩
  let some token ← c.save i j ⟨next.cut,""⟩ | return terminal j "reset"
  return ⟨some { next with token },some (frame j op
    ([("prev",.str s.token),("cursor",.str token)] ++ fields))⟩

structure Batch where
  subs : List Subscription
  message : Option String

/-- Calls for one socket never overlap. Idle turns rotate the subscriptions.
    Cancellation therefore follows any already issued write. -/
def Context.feed (c : Context) (i : Identity) (subs : List Subscription)
    (control : Option Json) : IO (Option Batch) := do
  unless ← c.auth.live i do return none
  let finish := fun (j : Json) (tail : List Subscription) (step : Step) => do
    let next := tail ++ step.sub.toList
    let some data := step.frame | return some (Batch.mk next none)
    let op := str data "op"
    c.record i j (if op == "error" then str data "code" else op)
    return some (Batch.mk next (some data.compress))
  if let some j := control then
    let rest := subs.filter (fun s => str s.request "sub" != str j "sub")
    if str j "op" == "cancel" then
      if rest.length == subs.length then return none
      return ← finish j rest ⟨none,some (frame j "cancelled")⟩
    if rest.length != subs.length || subs.length ≥ 16 then return none
    return ← finish j rest (← c.attach i j)
  let head :: tail := subs | return some ⟨[],none⟩
  finish head.request tail (← c.advance i head)

end Reprise.Host.Public
