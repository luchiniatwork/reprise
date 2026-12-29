-- Only legacy patches have an abstract transfer function in this checker.
import Reprise.Proofs.Verification.Invariants.Transfer

namespace Reprise.Verification.Invariants
open Core

abbrev Rows := List (String × Facts)
abbrev Visit := String → Facts → Bool

def flat (c : Chart) (n : Node) : Bool :=
  n.parent.isNone && n.initial.isNone && n.regions?.isNone &&
  n.entry?.isNone && n.exit?.isNone && n.child?.isNone && (c.group n.id .after).isEmpty

def basic (e : Edge) : Bool :=
  e.target.isSome && e.history?.isNone && e.raise.isEmpty &&
  e.stop?.isNone && e.spawn?.isNone && e.sendTo?.isNone && e.mutate?.isNone

def owner (d : Definition) (id : String) :=
  d.graph.nodes.find? fun n => n.invoke.any (·.id == id)

private def edgeOK (d : Definition) (c : Chart) (e : Edge) : Bool :=
  basic e && !e.deny && e.guard.isNone && e.delay?.isNone &&
  (transfer d [] ⟨"",.null⟩ e.assign).isSome && e.target.any c.nodes.contains &&
  (c.group e.source e.trigger e.event).size == 1 &&
  (c.nodes.get? e.source).any fun n => !n.final &&
    match e.trigger, e.event, n.invoke with
    | .on, some name, none => !name.isEmpty && !name.toList.contains '*' &&
      (J.field? d.public.events name).isSome
    | .onDone, none, some _ | .onError, none, some _ => true
    | _, _, _ => false

def eligible (d : Definition) : Bool :=
  let c := Chart.build d
  d.profile == profile && d.children.isEmpty && c.nodes.contains d.initial &&
  d.graph.nodes.size == c.nodes.size && d.graph.transitions.all (edgeOK d c) &&
  d.graph.nodes.all fun n => !n.id.isEmpty && flat c n && c.path n.id == [n.id] &&
    n.invoke.all fun w => !n.final && (owner d w.id).any (·.id == n.id) &&
      (workerSchema? d w.src "request").isSome &&
      (c.group n.id .onDone).size == 1 && (c.group n.id .onError).size == 1

/-- Check the indexes and computed paths actually used by react. -/
def landing (c : Chart) (before : Array String) (edges : Array Edge) (dst : String) : Bool :=
  Static.active c before == before && Static.exiting c edges before == before &&
  Static.nextValue c before edges == #[dst] && Static.active c #[dst] == #[dst] &&
  Static.stable c dst && (c.completed #[dst]).isEmpty &&
  (c.nodes.get? dst).any fun n => n.id == dst && flat c n

def along (c : Chart) (src : String) (f : Facts) (post : Visit) (p : Payload) (e : Edge) : Bool :=
  basic e && e.target.any fun dst =>
    landing c #[src] #[e] dst && (transfer c.definition f p e.assign).any (post dst)

def onEvent (c : Chart) (src : String) (f : Facts) (post : Visit) (n : Node) (e : Edge) : Bool :=
  n.invoke.isNone && e.event.any fun name =>
    (J.field? c.definition.public.events name).any fun schema =>
      along c src f post ⟨"event",schema⟩ e

def onReply (c : Chart) (src : String) (f : Facts) (post : Visit) (w : Invoke)
    (trigger : Trigger) (scope : String) : Bool :=
  (owner c.definition w.id).any fun n =>
    match (c.group n.id trigger).toList with
    | [e] => (workerSchema? c.definition w.src scope).any fun schema =>
      along c src f post ⟨scope,schema⟩ e
    | _ => false

def choices (c : Chart) (src : String) (f : Facts) (post : Visit) (n : Node) : Bool :=
  flat c n && Static.handlers c src (onEvent c src f post n) &&
    n.invoke.all fun w =>
      onReply c src f post w .onDone "result" && onReply c src f post w .onError "error"

def covers (rows : Rows) (dst : String) (f : Facts) : Bool :=
  rows.any fun (leaf,g) => dst == leaf && entails f g

def post (rows : Rows) (visit : Visit) (dst : String) (f : Facts) : Bool :=
  covers rows dst f && visit dst f

/-- The extra obligation sees precise facts before entry, not a weakened
join or the published snapshot. It must also hold at initialization. -/
def check (d : Definition) (rows : Rows) (visit : Visit := fun _ _ => true) : Bool :=
  let c := Chart.build d
  eligible d && landing c #[] #[] d.initial && post rows visit d.initial (seed d) &&
  rows.all fun (src,f) =>
    (c.nodes.get? src).any (choices c src f (post rows visit))

/- Candidate generation. No properties of these functions are needed for soundness. -/
def join (f g : Facts) : Facts :=
  f.map fun (key,k) => (key, if get g key == k then k else .unknown)

private def add (rows : Rows) (dst : String) (f : Facts) : Rows :=
  match rows.lookup dst with
  | none => (dst,f) :: rows
  | some old =>
    if entails f old then rows
    else (dst,join old f) :: rows.filter (·.1 != dst)

private def payload? (d : Definition) (e : Edge) : Option Payload := do
  if let some name := e.event then
    return ⟨"event",← J.field? d.public.events name⟩
  let w ← (← d.node? e.source).invoke
  let scope := if e.trigger == .onDone then "result" else "error"
  return ⟨scope,← workerSchema? d w.src scope⟩

private def propagate (d : Definition) (rows : Rows) (e : Edge) : Rows :=
  let next := do
    let f ← rows.lookup e.source
    let g ← transfer d f (← payload? d e) e.assign
    return add rows (← e.target) g
  next.getD rows

private def iterate (d : Definition) : Nat → Rows → Option Rows
  | 0, _ => none
  | k+1, rows =>
    let next := d.graph.transitions.toList.foldl (propagate d) rows
    if rows == next then some rows else iterate d k next

def propose (d : Definition) (limit := 32) : Option Rows :=
  iterate d limit [(d.initial,seed d)]

end Reprise.Verification.Invariants
