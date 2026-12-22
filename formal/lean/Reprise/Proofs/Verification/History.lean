import Reprise.Proofs.Kernel

/-! Finite histories of the kernel, not of a model of its control graph. -/
open Lean
namespace Reprise.Verification
open Core Proofs

inductive Cause where
  | initial (input : Json)
  | recorded (raw : Json) (admitted : Option Turn.Command)

structure Attempt where
  cause : Cause
  decision : Decision

def initial (d : Definition) (input : Json) : Attempt :=
  ⟨.initial input, Core.initialize d input⟩

def admitted? (d : Definition) (s : Snapshot) (x : Json) : Option Turn.Command := do
  let start ← compatible? d s
  (Turn.ingress start x).toOption

def recorded (d : Definition) (s : Snapshot) (x : Json) : Attempt :=
  ⟨.recorded x (admitted? d s x), Core.step d s x⟩

def Attempt.root? (a : Attempt) : Option Actor := a.decision.snapshot.bind (·.actor? 0)

/-- Only an accepted external command to the root. In particular, never scan the trace. -/
def Attempt.event? (a : Attempt) : Option String :=
  match a.decision.outcome, a.cause with
  | .accepted, .recorded _ (some (.deliver 0 (.event fields))) => eventType? fields
  | _, _ => none

theorem recorded_event_iff (d s x e) :
    (recorded d s x).event? = some e ↔
      (Core.step d s x).outcome = .accepted ∧ ∃ start fields,
        compatible? d s = some start ∧
        Turn.ingress start x = .ok (.deliver 0 (.event fields)) ∧ eventType? fields = some e := by
  unfold Attempt.event? recorded admitted?
  dsimp only
  cases (Core.step d s x).outcome <;> try simp
  cases hc : compatible? d s with
  | none => simp
  | some start =>
    simp only [Option.bind_some, Option.some.injEq, exists_eq_left']
    cases hi : Turn.ingress start x with
    | error o => simp [Except.toOption]
    | ok cmd =>
      cases cmd with
      | advance => simp [Except.toOption]
      | deliver id msg => cases id <;> cases msg <;> simp [Except.toOption]

/-- Newest first, so `past` at a step is exactly the strict chronological prefix. -/
inductive Reachable (d : Definition) : List Attempt → Snapshot → Prop where
  | init : (Core.initialize d input).outcome = .accepted →
      (Core.initialize d input).snapshot = some s → Reachable d [initial d input] s
  | step : Reachable d past s → (Core.step d s x).snapshot = some t →
      Reachable d (recorded d s x :: past) t

variable {d : Definition} {past : List Attempt} {s t : Snapshot} {a : Attempt}

theorem rollback {x} (h : (Core.step d s x).outcome ≠ .accepted) :
    (Core.step d s x).snapshot = some s ∧ (Core.step d s x).intents = #[] := by
  have eq := step_rollback d s x h
  exact ⟨congrArg Decision.snapshot eq, congrArg Decision.intents eq⟩

/-- No premise on the attempted command, even after a final state or at overflow. -/
theorem Reachable.extend (h : Reachable d past s) (x : Json) :
    ∃ t, Reachable d (recorded d s x :: past) t := by
  by_cases ok : (Core.step d s x).outcome = .accepted
  · obtain ⟨_, hs, _⟩ := step_revision d s x ok
    exact ⟨_, h.step hs⟩
  · exact ⟨_, h.step (rollback ok).1⟩

/-- Invert an attempted step *without* assuming publication. -/
theorem Reachable.before (h : Reachable d (a :: past) t) (more : past ≠ []) :
    ∃ s x, Reachable d past s ∧ a = recorded d s x ∧ (Core.step d s x).snapshot = some t := by
  cases h with
  | init => contradiction
  | step prev hs => exact ⟨_, _, prev, rfl, hs⟩

/-- Drop any later attempts, retaining a nonempty chronological prefix. -/
theorem Reachable.earlier {later} (h : Reachable d (later ++ past) s) (ne : past ≠ []) :
    ∃ p, Reachable d past p := by
  induction later generalizing s with
  | nil => exact ⟨s, h⟩
  | cons a later ih =>
    obtain ⟨_, _, prev, _⟩ := h.before (by simp [ne])
    exact ih prev

theorem Reachable.snapshot (h : Reachable d (a :: past) s) : a.decision.snapshot = some s := by
  cases h <;> assumption

/-- An invariant of published snapshots supplies preconditions for *all* next attempts. -/
theorem Reachable.invariant (h : Reachable d past s) (I : Snapshot → Prop)
    (base : ∀ input p, (Core.initialize d input).outcome = .accepted →
      (Core.initialize d input).snapshot = some p → I p)
    (preserve : ∀ p x q, I p → (Core.step d p x).outcome = .accepted →
      (Core.step d p x).snapshot = some q → I q) : I s := by
  induction h with
  | init ok hs => exact base _ _ ok hs
  | @step _ p x q _ hs ih =>
    by_cases ok : (Core.step d p x).outcome = .accepted
    · exact preserve p x q ih ok hs
    · have eq := Option.some.inj (hs.symm.trans (rollback ok).1)
      exact eq.symm ▸ ih

private theorem published_root {start old r out p} (pub : Publish start old r out)
    (ok : out.outcome = .accepted) (hs : out.snapshot = some p) : ∃ root, p.actor? 0 = some root := by
  obtain ⟨_, _, _, _, view, rfl⟩ := pub.accepted ok
  cases hs
  unfold project at view
  split at view
  · split at view
    · exact ⟨_, by assumption⟩
    · contradiction
  · contradiction

/-- No accepted observation can be lost through a failed private root lookup. -/
theorem Reachable.root (h : Reachable d past s) : ∃ root, s.actor? 0 = some root := by
  apply h.invariant (fun p => ∃ root, p.actor? 0 = some root)
  · intro input p ok hs
    have legal := initialize_sound d input
    generalize Core.initialize d input = out at *
    cases legal with
    | profileMismatch | invalid => cases ok
    | run _ _ _ pub => exact published_root pub ok hs
  · intro p x q _ ok hs
    have legal := step_sound d p x
    generalize Core.step d p x = out at *
    cases legal with
    | incompatible => cases ok
    | reject _ hi =>
      have refused := hi.determines
      simp only [unchanged] at ok
      rw [ok] at refused
      exact False.elim (ingress_ne_accepted _ _ refused)
    | run _ _ _ pub => exact published_root pub ok hs

/-- Inputs in chronological order. A nonaccepted initialization gives `none`. -/
def run (d : Definition) (input : Json) (xs : List Json) : Option (List Attempt × Snapshot) :=
  let first := initial d input
  let start := match first.decision.outcome with
    | .accepted => first.decision.snapshot.map fun p => ([first], p)
    | _ => none
  xs.foldl (fun prior x => prior.bind fun (history, p) =>
    let a := recorded d p x
    a.decision.snapshot.map fun q => (a :: history, q)) start

theorem run_nil (input) : run d input [] = some (past, s) ↔
    (Core.initialize d input).outcome = .accepted ∧
    (Core.initialize d input).snapshot = some s ∧ past = [initial d input] := by
  unfold run
  simp only [initial, List.foldl_nil]
  cases (Core.initialize d input).outcome <;> simp [Option.map_eq_some_iff]
  simp [eq_comm]

theorem run_snoc (input xs x) : run d input (xs ++ [x]) = some (past, s) ↔
    ∃ before p, run d input xs = some (before, p) ∧
      (Core.step d p x).snapshot = some s ∧ past = recorded d p x :: before := by
  unfold run
  simp only [List.foldl_append, List.foldl_cons, List.foldl_nil]
  simp [Option.bind_eq_some_iff, Option.map_eq_some_iff, recorded, Prod.exists]
  simp [eq_comm]

theorem run_reachable {input xs} (h : run d input xs = some (past, s)) : Reachable d past s := by
  rw [← List.reverse_reverse xs] at h
  generalize xs.reverse = ys at h
  induction ys generalizing past s with
  | nil =>
    obtain ⟨ok, hs, rfl⟩ := (run_nil _).mp h
    exact .init ok hs
  | cons x xs ih =>
    rw [List.reverse_cons] at h
    obtain ⟨_, _, prev, hs, rfl⟩ := (run_snoc _ _ _).mp h
    exact (ih prev).step hs

theorem reachable_iff : Reachable d past s ↔ ∃ input xs, run d input xs = some (past, s) := by
  refine ⟨fun h => ?_, fun ⟨_, _, h⟩ => run_reachable h⟩
  induction h with
  | init ok hs => exact ⟨_, [], (run_nil _).mpr ⟨ok, hs, rfl⟩⟩
  | @step _ _ x _ _ hs ih =>
    obtain ⟨input, xs, prev⟩ := ih
    exact ⟨input, xs ++ [x], (run_snoc _ _ _).mpr ⟨_, _, prev, hs, rfl⟩⟩

/-- Total over every finite list following successful initialization. -/
theorem run_exists {input} (ok : (Core.initialize d input).outcome = .accepted) (xs : List Json) :
    ∃ past s, run d input xs = some (past, s) := by
  rw [← List.reverse_reverse xs]
  generalize xs.reverse = ys
  induction ys with
  | nil =>
    obtain ⟨_, hs, _⟩ := initialize_revision d input ok
    exact ⟨_, _, (run_nil _).mpr ⟨ok, hs, rfl⟩⟩
  | cons x xs ih =>
    rw [List.reverse_cons]
    obtain ⟨_, _, prev⟩ := ih
    obtain ⟨_, h⟩ := (run_reachable prev).extend x
    exact ⟨_, _, (run_snoc _ _ _).mpr ⟨_, _, prev, h.snapshot, rfl⟩⟩

end Reprise.Verification
