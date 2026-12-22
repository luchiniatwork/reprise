import Reprise.Proofs.Verification.History

/-! A monitor stores a sublist of the facts mentioned by the rule, never a log. -/
namespace Reprise.Verification

inductive Fact where
  | previouslyAccepted (event : String)
  | previouslyIn (path : String)
  deriving DecidableEq, Repr

abbrev Monitor := List Fact

def paths (d : Definition) (root : Actor) : Array String :=
  (Core.Chart.build d).active root.value

def Attempt.settled? (a : Attempt) : Option Actor :=
  match a.decision.outcome with
  | .accepted => a.root?
  | _ => none

theorem settled_iff (a : Attempt) (root : Actor) :
    a.settled? = some root ↔ a.decision.outcome = .accepted ∧ a.root? = some root := by
  unfold Attempt.settled?
  cases a.decision.outcome <;> simp

theorem Reachable.settled {d past s a} (h : Reachable d (a :: past) s)
    (ok : a.decision.outcome = .accepted) {root} (hr : s.actor? 0 = some root) :
    a.settled? = some root :=
  (settled_iff _ _).mpr ⟨ok, by simp [Attempt.root?, h.snapshot, hr]⟩

def learned (event : Option String) (active : Array String) : Fact → Bool
  | .previouslyAccepted e => event == some e
  | .previouslyIn p => active.contains p

/-- Reference meaning at `a :: past`: look only in `past`. -/
def seen (d : Definition) (past : List Attempt) (f : Fact) : Bool :=
  past.any fun a => a.settled?.any fun root => learned a.event? (paths d root) f

theorem seen_iff (d past f) : seen d past f = true ↔
    ∃ a ∈ past, ∃ root, (a.decision.outcome = .accepted ∧ a.root? = some root) ∧
      match f with
      | .previouslyAccepted e => a.event? = some e
      | .previouslyIn p => p ∈ paths d root := by
  cases f <;> simp [seen, Option.any_eq_true, settled_iff, learned]

/-- The abstract checker can use this update directly with its event and active paths. -/
def advance (watch bits : Monitor) (event : Option String) (active : Array String) : Monitor :=
  watch.filter fun f => bits.contains f || learned event active f

def update (d : Definition) (watch bits : Monitor) (a : Attempt) : Monitor :=
  match a.settled? with
  | none => bits
  | some root => advance watch bits a.event? (paths d root)

def monitor (d : Definition) (watch : Monitor) (past : List Attempt) : Monitor :=
  past.foldr (fun a bits => update d watch bits a) []

theorem update_skip (d watch bits a) (h : a.decision.outcome ≠ .accepted) :
    update d watch bits a = bits := by
  unfold update Attempt.settled?
  cases ho : a.decision.outcome <;> first | rfl | contradiction

theorem monitor_sublist (d watch past) : (monitor d watch past).Sublist watch := by
  induction past with
  | nil => exact List.nil_sublist _
  | cons a past ih =>
    change (update d watch (monitor d watch past) a).Sublist watch
    unfold update
    split
    · exact ih
    · exact List.filter_sublist

/-- Exact for every watched name, even when two histories reach identical snapshots. -/
theorem monitor_iff (d watch past f) :
    f ∈ monitor d watch past ↔ f ∈ watch ∧ seen d past f = true := by
  induction past with
  | nil => simp [monitor, seen]
  | cons a past ih =>
    change f ∈ update d watch (monitor d watch past) a ↔ _
    unfold update
    cases ha : a.settled? <;> simp [advance, seen, ha] at ih ⊢ <;> grind

end Reprise.Verification
