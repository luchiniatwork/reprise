import Reprise.Proofs.Verification.Static.Coverage

/-! A proof checks this computation on the exact typed terms. No trust in
the search that proposed the finite invariant or in the certificate labels. -/
namespace Reprise.Verification.Static
open Core

/-- Reference and fragment checks supplement (never replace) the tests of the
actual kernel indexes, selection groups, and single-leaf landing sites. -/
private def nodeOK (c : Chart) (n : Node) : Bool :=
  !n.id.isEmpty && quietNode c n && (!n.final || n.initial.isNone) &&
  n.initial.all (fun id => (c.nodes.get? id).any (·.parent == some n.id)) &&
  match n.parent with
  | none => c.path n.id == [n.id]
  | some p => (c.nodes.get? p).any (·.initial.isSome) &&
    c.path n.id == c.path p ++ [n.id] && n.id.startsWith (p ++ ".")

private def eventOK (d : Definition) (name : String) : Bool :=
  !name.isEmpty && !name.toList.contains '*' && (J.field? d.public.events name).isSome

private def edgeOK (d : Definition) (c : Chart) (e : Edge) : Bool :=
  e.trigger == .on && plain e && !e.deny && e.guard.isNone && e.delay?.isNone &&
  (c.nodes.get? e.source).any (!·.final) && e.target.any c.nodes.contains &&
  e.event.any (eventOK d) && (c.group e.source .on e.event).size == 1

def eligible (d : Definition) : Bool :=
  let c := Chart.build d
  d.profile == profile && d.children.isEmpty &&
  d.graph.nodes.size == c.nodes.size && (c.nodes.get? d.initial).any (·.parent.isNone) &&
  d.graph.nodes.all (nodeOK c) && d.graph.transitions.all (edgeOK d c) && quiet c

def supported (d : Definition) : Condition → Bool
  | .bool _ => true
  | .stateIn p | .prior (.previouslyIn p) => (Chart.build d).nodes.contains p
  | .prior (.previouslyAccepted e) => eventOK d e
  | .not x => supported d x
  | .and x y | .or x y => supported d x && supported d y
  | .eq .. | .gte .. => false

private theorem independent {d : Definition} (prior paths root) {term}
    (h : supported d term) :
    term.eval prior paths root = term.eval prior paths default := by
  induction term <;> simp [supported, Condition.eval] at h ⊢
  all_goals grind

deriving instance BEq for Operand, Condition, Rule

abbrev Point := String × Monitor

structure Certificate where
  fingerprint : String
  rule : Rule
  points : List Point

/-- Observe on entry, before joining new event and path facts. -/
def observe (c : Chart) (r : Rule) (points : List Point) (bits : Monitor)
    (event : Option String) (leaf : String) : Bool :=
  let ps := active c #[leaf]
  r.check bits.contains ps default != .violated &&
    points.contains (leaf, advance r.watch bits event ps)

def check (d : Definition) (r : Rule) (cert : Certificate) : Bool :=
  let c := Chart.build d
  let post := observe c r cert.points
  cert.fingerprint == d.fingerprint && cert.rule == r && eligible d &&
    supported d r.trigger && supported d r.assertion &&
    land c #[] #[] (post [] none) &&
    cert.points.all fun (leaf, bits) =>
      (c.nodes.get? leaf).any (·.initial.isNone) && moves c leaf (post bits)

def Invariant (points : List Point) (s : Snapshot) (bits : Monitor) : Prop :=
  ∃ a leaf, Single s a ∧ a.value = #[leaf] ∧ (leaf, bits) ∈ points

private theorem obligation {d r points a leaf s bits attempt}
    (ht : supported d (Rule.trigger r)) (ha : supported d r.assertion)
    (hs : Single s a) (hv : a.value = #[leaf])
    (good : observe (Chart.build d) r points bits (Attempt.event? attempt) leaf) :
    r.Obligation d (Invariant points) bits attempt s := by
  intro root hr
  have eq := Option.some.inj (hr.symm.trans hs.root_eq)
  subst root
  simp only [observe, active_eq, Bool.and_eq_true, bne_iff_ne, List.contains_iff_mem] at good
  simp only [paths, hv]
  constructor
  · unfold Rule.check at *
    rw [independent _ _ a ht, independent _ _ a ha]
    exact good.1
  · exact ⟨a,leaf,hs,hv,good.2⟩

/-- The only premise is acceptance of the finite check. All raw initial
inputs and subsequent recorded attempts are quantified by Rule.Safe. -/
theorem sound {d : Definition} {r : Rule} {cert : Certificate}
    (valid : check d r cert) : r.Safe d := by
  simp only [check, Bool.and_eq_true] at valid
  obtain ⟨⟨⟨⟨⟨_,eligible⟩,ht⟩,ha⟩,base⟩,closed⟩ := valid
  have q : quiet (Chart.build d) := (Bool.and_eq_true_iff.mp eligible).2
  apply r.safe_of_invariant d (Invariant cert.points)
  · intro input s ok out
    obtain ⟨a,leaf,hs,hv,good⟩ := initial_cover q base ok out
    apply obligation ht ha hs hv
    simpa only [initial, Attempt.event?, ok] using good
  · rintro s bits x t ⟨a,leaf,hs,hv,mem⟩ ok out
    have row := List.all_eq_true.mp closed (leaf,bits) mem
    have choices := (Bool.and_eq_true_iff.mp row).2
    obtain ⟨root,dst,frame,value,good⟩ := step_cover q choices hs hv ok out
    exact obligation ht ha frame value good

/-- Check this auxiliary rule independently to establish that the original
trigger is impossible. Failure to prove this says nothing about reachability. -/
def exclude (r : Rule) : Rule := {r with assertion := .bool false}

def NeverTriggered (r : Rule) (d : Definition) : Prop :=
  ∀ {a past s}, Reachable d (a :: past) s → a.decision.outcome = .accepted →
    ∀ root, s.actor? 0 = some root →
      r.trigger.eval (seen d past) (paths d root) root = false

theorem never_triggered {d r} (safe : (exclude r).Safe d) : NeverTriggered r d := by
  intro a past s reach ok root hr
  have h := safe reach ok root hr
  simp [exclude, Rule.check, Condition.eval] at h
  exact h

end Reprise.Verification.Static
