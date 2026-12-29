import Reprise.Compiler.Mutations
import Reprise.Compiler.Expressions
import Reprise.Compiler.Selectors

open Lean
namespace Reprise.Compiler

/-- A child exposes only its input and event schemas to its parent. -/
structure ChildContract where
  input : Json
  events : Json

structure Slots where
  children : Dict ChildContract
  parent : Option Json
  invoked : Dict Unit := {}

def actionKeys := ["assign", "mutate", "raise", "stop", "spawn", "sendTo"]

/-- Preserve singleton vs authored array pointers while normalizing both. -/
def alternatives (value : Json) (path : String)
    (read : Json → String → Nat → Check α) : Check (Array α) := do
  if value matches .arr _ then
    return ← checked (← list value path true) fun v i => read v s!"{path}/{i}" i
  return #[← read value path 0]

private def slot (value : Json) (path : String) (slots : Slots) (dynamic : Bool) :
    Check (String × ChildContract) := do
  let id ← name value path
  let some info := slots.children.get? id | invalid .reference path "Unknown child slot"
  if dynamic && slots.invoked.contains id then
    invalid .reference path "Cannot spawn or stop a state-owned child"
  return (id, info)

def readChild (raw : J.Object) (path : String) (scopes : Scopes) (slots : Slots)
    (dynamic : Bool) : Check Child := do
  let keys := ["child", "input"]
  members raw path (if dynamic then keys else "onDone" :: keys) keys
  let loc := path ++ "/child"
  let (id, info) ← slot (raw.getD "child" .null) loc slots dynamic
  if !dynamic && slots.invoked.contains id then
    invalid .duplicate loc "Duplicate invoked child slot"
  return ⟨id, ← fields (raw.getD "input" .null) (path ++ "/input") info.input .request scopes⟩

private def message (value : Json) (path : String) (scopes : Scopes) (slots : Slots) :
    Check SendTo := do
  let raw ← record value path
  let keys := ["to", "event", "payload"]
  members raw path keys keys
  let recipient := raw.getD "to" .null
  let (to, events) ← if recipient == .str "$parent" then do
      let some events := slots.parent | invalid .reference (path ++ "/to") "Root has no parent"
      pure ("$parent", events)
    else do
      let (id, info) ← slot recipient (path ++ "/to") slots false
      pure (id, info.events)
  let bad := invalid (α := SendTo) .reference (path ++ "/event") "Unknown recipient event"
  let some (.str event) := raw.get? "event" | bad
  let some dest := J.field? events event | bad
  return ⟨to, event, ← fields (raw.getD "payload" .null) (path ++ "/payload") dest .request scopes⟩

def actions (raw : J.Object) (path : String) (scopes : Scopes) (events : Json)
    (slots : Slots) : Check Actions := do
  let assign ← (raw.get? "assign").mapM fun value =>
    alternatives value (path ++ "/assign") fun v loc _ =>
      fields v loc (scopes.records.getD "context" emptyObject) .assign scopes
  let mutate? ← (raw.get? "mutate").mapM fun value =>
    mutations value (path ++ "/mutate") scopes
  let raise ← (raw.get? "raise").mapM fun value => do
    checked (← list value (path ++ "/raise") true) fun v i => do
      let loc := s!"{path}/raise/{i}"
      let .str event := v | invalid .reference loc "Unknown event"
      let some payload := J.field? events event | invalid .reference loc "Unknown event"
      unless payload == emptyObject do invalid .type loc "Raised events require an empty schema"
      return event
  let stop? ← (raw.get? "stop").mapM fun v => do
    return (← slot v (path ++ "/stop") slots true).1
  let spawn? ← (raw.get? "spawn").mapM fun v => do
    let loc := path ++ "/spawn"
    readChild (← record v loc) loc scopes slots true
  let sendTo? ← (raw.get? "sendTo").mapM fun value => do
    checked (← list value (path ++ "/sendTo") true) fun v i =>
      message v s!"{path}/sendTo/{i}" scopes slots
  return ⟨assign.getD #[], raise.getD #[], stop?, spawn?, sendTo?, mutate?⟩

end Reprise.Compiler
