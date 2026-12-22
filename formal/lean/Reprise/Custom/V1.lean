import Reprise.Proofs.Verification

/-! reprise-custom/1. Observations of the existing kernel, never a second interpreter.
`past` is newest first, *excluding* the attempt under consideration. -/
namespace Reprise.Custom.V1
open Verification

export Verification (Reachable Attempt initial recorded paths rollback reachable_iff)

def intents (a : Attempt) := a.decision.intents

def Published (a : Attempt) (worker : String) (p : Invocation) : Prop :=
  .invoke 0 p ∈ intents a ∧ p.id = worker

def acceptedCause? (a : Attempt) :=
  match a.decision.outcome with
  | .accepted => some a.cause
  | _ => none

structure Success where
  generation : Nat
  result : Fields

def success? (a : Attempt) (worker : String) : Option Success :=
  match acceptedCause? a with
  | some (.recorded _ (some (.deliver 0 (.done id gen result _)))) =>
    if id = worker then some ⟨gen, result⟩ else none
  | _ => none

/-- In the immediately preceding published snapshot, including after refusals. -/
def Correlated (past : List Attempt) (worker : String) (hit : Success) : Prop :=
  ∃ root p, (past.head?.bind Attempt.root?) = some root ∧ p ∈ root.pending ∧
    p.id = worker ∧ p.generation = hit.generation

/-- No intervening accepted root success for this worker. In particular, do not
skip a newer success just because its result disagrees with a request. -/
def Latest (past : List Attempt) (worker : String) (hit : Success) : Prop :=
  ∃ newer a older, past = newer ++ a :: older ∧ (∀ b ∈ newer, success? b worker = none) ∧
    success? a worker = some hit ∧ Correlated older worker hit

theorem latest_here {a past worker hit} (ok : success? a worker = some hit)
    (matchId : Correlated past worker hit) : Latest (a :: past) worker hit :=
  ⟨[], a, past, rfl, by simp, ok, matchId⟩

theorem latest_skip {a past worker hit} (miss : success? a worker = none)
    (old : Latest past worker hit) : Latest (a :: past) worker hit := by
  obtain ⟨newer, b, older, rfl, later, ok, pending⟩ := old
  exact ⟨a :: newer, b, older, rfl, by simpa [miss] using later, ok, pending⟩

/-- Also check an unsuccessful initialization. Never require step acceptance. -/
def Every (d : Definition) (P : List Attempt → Attempt → Prop) : Prop :=
  (∀ input, P [] (initial d input)) ∧
  ∀ {past s}, Reachable d past s → ∀ x, P past (recorded d s x)

def Started (d : Definition) (input : Lean.Json) (root : Actor) : Prop :=
  ∃ s, (Core.initialize d input).outcome = .accepted ∧
    (Core.initialize d input).snapshot = some s ∧ s.actor? 0 = some root

def Turn (d : Definition) (past : List Attempt) (a : Attempt) (before after : Actor) : Prop :=
  ∃ s x t, Reachable d past s ∧ s.actor? 0 = some before ∧ a = recorded d s x ∧
    (Core.step d s x).snapshot = some t ∧ t.actor? 0 = some after

theorem Turn.pending {d past a before after worker} {hit : Success}
    (turn : Turn d past a before after) {p : Invocation} (member : p ∈ before.pending)
    (id : p.id = worker) (gen : p.generation = hit.generation) : Correlated past worker hit := by
  obtain ⟨s, _, _, reach, root, _⟩ := turn
  refine ⟨before, p, ?_, member, id, gen⟩
  cases past with
  | nil => cases reach
  | cons => simp [Attempt.root?, reach.snapshot, root]

theorem failed_start {d input} (bad : (Core.initialize d input).outcome ≠ .accepted) :
    intents (initial d input) = #[] :=
  congrArg Decision.intents (Proofs.initialize_rollback _ _ bad)

/-- Supply the history invariant yourself. This rule discharges all execution
links, including existence of both roots on every attempted step. -/
theorem prove {d P} (I : List Attempt → Actor → Prop)
    (base : ∀ input, P [] (initial d input) ∧ ∀ root, Started d input root → I [initial d input] root)
    (step : ∀ {past a before after}, Turn d past a before after → I past before →
      P past a ∧ I (a :: past) after) : Every d P := by
  refine ⟨fun input => (base input).1, ?_⟩
  intro past s reach x
  have inv : ∀ {h t}, Reachable d h t → ∀ root, t.actor? 0 = some root → I h root := by
    intro h t r
    induction r with
    | init ok out => exact fun root found => (base _).2 root ⟨_, ok, out, found⟩
    | step earlier out ih =>
      intro root found
      obtain ⟨before, old⟩ := earlier.root
      exact (step ⟨_, _, _, earlier, old, rfl, out, found⟩ (ih before old)).2
  obtain ⟨before, old⟩ := reach.root
  obtain ⟨_, next⟩ := reach.extend x
  obtain ⟨_, found⟩ := next.root
  exact (step ⟨_, _, _, reach, old, rfl, next.snapshot, found⟩ (inv reach before old)).1

end Reprise.Custom.V1
