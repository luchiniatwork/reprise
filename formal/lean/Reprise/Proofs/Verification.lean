import Reprise.Proofs.Verification.Monitor

/-! Settled-root properties. Terms are translated *after* companion validation;
there is no JSON loader or execution switch in this library. -/
namespace Reprise.Verification

inductive Operand where
  | literal (value : Scalar)
  | input (field : String)
  | context (field : String)

def Operand.read (root : Actor) : Operand → Option Scalar
  | .literal v => some v
  | .input key => root.input.get? key
  | .context key => root.context.get? key

inductive Condition where
  | bool (value : Bool)
  | stateIn (path : String)
  | prior (fact : Fact)
  | eq (left right : Operand)
  | gte (left right : Operand)
  | not (term : Condition)
  | and (left right : Condition)
  | or (left right : Condition)

def Condition.eval (prior : Fact → Bool) (active : Array String) (root : Actor) : Condition → Bool
  | .bool b => b
  | .stateIn p => active.contains p
  | .prior f => prior f
  | .eq x y => (x.read root).any fun v => y.read root == some v
  | .gte x y => match x.read root, y.read root with
    | some (.int a), some (.int b) => a >= b
    | _, _ => false
  | .not term => !(term.eval prior active root)
  | .and x y => x.eval prior active root && y.eval prior active root
  | .or x y => x.eval prior active root || y.eval prior active root

def Condition.facts : Condition → List Fact
  | .prior f => [f]
  | .not term => term.facts
  | .and x y | .or x y => x.facts ++ y.facts
  | _ => []

theorem Condition.agree (c : Condition) (active root) {p q : Fact → Bool}
    (h : ∀ f ∈ c.facts, p f = q f) : c.eval p active root = c.eval q active root := by
  induction c <;> simp [facts, eval] at h ⊢
  all_goals grind

inductive Verdict where
  | inactive | satisfied | violated
  deriving DecidableEq, Repr

structure Rule where
  id : String
  trigger : Condition
  assertion : Condition

def paidBeforeShipping : Rule :=
  ⟨"paid-before-shipping", .stateIn "shipped", .prior (.previouslyAccepted "PAYMENT_RECEIVED")⟩

def noShippingAfterCancellation : Rule :=
  ⟨"no-shipping-after-cancellation", .prior (.previouslyIn "cancelled"), .not (.stateIn "shipped")⟩

def reservedHasId : Rule :=
  ⟨"reserved-has-id", .stateIn "reserved", .not (.eq (.context "reservationId") (.literal .null))⟩

structure Report where
  attempts : Nat := 0
  observations : Nat := 0
  triggers : Nat := 0
  firstFailure : Option (Nat × Nat) := none  -- position, revision
  deriving BEq, Repr

def Report.note (report : Report) (snapshot : Option Snapshot) (result : Option Verdict) : Report :=
  let next := { report with attempts := report.attempts + 1 }
  match result with
  | none => next
  | some v =>
    { next with
      observations := report.observations + 1
      triggers := report.triggers + if v == .inactive then 0 else 1
      firstFailure := if v == .violated && report.firstFailure.isNone then
        snapshot.map fun s => (report.attempts, s.revision)
      else report.firstFailure }

theorem Report.note_ok (report : Report) (s result) :
    (report.note (some s) result).firstFailure = none ↔
      report.firstFailure = none ∧ result ≠ some .violated := by
  cases result with
  | none => simp [note]
  | some v => cases v <;> cases hf : report.firstFailure <;> simp [note, hf]

namespace Rule

def watch (r : Rule) : Monitor := (r.trigger.facts ++ r.assertion.facts).eraseDups

def check (r : Rule) (prior : Fact → Bool) (active : Array String) (root : Actor) : Verdict :=
  if r.trigger.eval prior active root then
    if r.assertion.eval prior active root then .satisfied else .violated
  else .inactive

def observe (r : Rule) (d : Definition) (bits : Monitor) (a : Attempt) : Option Verdict :=
  a.settled?.map fun root => r.check bits.contains (paths d root) root

/-- Reading the finite incoming bits is equivalent to querying the whole strictly earlier log. -/
theorem check_eq (r : Rule) (d past active root) :
    r.check (monitor d r.watch past).contains active root = r.check (seen d past) active root := by
  have agree : ∀ f ∈ r.watch, (monitor d r.watch past).contains f = seen d past f := by
    intro f hf
    rw [Bool.eq_iff_iff]
    simp [monitor_iff, hf]
  unfold check
  rw [r.trigger.agree active root (q := seen d past) (fun f h => agree f (by simp [watch, h])),
      r.assertion.agree active root (q := seen d past) (fun f h => agree f (by simp [watch, h]))]

/-- A single chronological pass. The current attempt updates only the *outgoing* bits. -/
def scan (r : Rule) (d : Definition) : List Attempt → Monitor × Report
  | [] => ([], {})
  | a :: past =>
    let (bits, report) := r.scan d past
    (update d r.watch bits a, report.note a.decision.snapshot (r.observe d bits a))

theorem scan_monitor (r : Rule) (d past) : (r.scan d past).1 = monitor d r.watch past := by
  induction past with
  | nil => rfl
  | cons a past ih => simp [scan, ih, monitor] at *

theorem scan_report (r : Rule) (d a past) :
    (r.scan d (a :: past)).2 = (r.scan d past).2.note a.decision.snapshot
      (a.settled?.map fun root => r.check (seen d past) (paths d root) root) := by
  simp only [scan, observe, scan_monitor, check_eq]

/-- The statement mentions the actual settled root and the history, not a checker or certificate. -/
def Safe (r : Rule) (d : Definition) : Prop :=
  ∀ {a past s}, Reachable d (a :: past) s → a.decision.outcome = .accepted →
    ∀ root, s.actor? 0 = some root → r.check (seen d past) (paths d root) root ≠ .violated

private theorem scan_step_ok {d s a past} (r : Rule) (h : Reachable d (a :: past) s) :
    (r.scan d (a :: past)).2.firstFailure = none ↔
      (r.scan d past).2.firstFailure = none ∧
      (a.decision.outcome = .accepted → ∀ root, s.actor? 0 = some root →
        r.check (seen d past) (paths d root) root ≠ .violated) := by
  rw [scan_report, h.snapshot, Report.note_ok]
  obtain ⟨root, hr⟩ := h.root
  by_cases ok : a.decision.outcome = .accepted
  · simp [h.settled ok hr, ok, hr]
  · have skip : a.settled? = none := by
      cases hs : a.settled? with
      | none => rfl
      | some root => exact False.elim (ok ((settled_iff _ _).mp hs).1)
    simp [skip, ok]

/-- The report has no failing position on every run iff the direct history property holds.
This does not promote any finite collection of passing reports to a proof. -/
theorem safe_iff_no_failure (r : Rule) (d) : r.Safe d ↔
    ∀ {past s}, Reachable d past s → (r.scan d past).2.firstFailure = none := by
  constructor
  · intro safe past s h
    induction h with
    | init ok hs =>
      have first := Reachable.init ok hs
      exact (r.scan_step_ok first).mpr ⟨rfl, safe first⟩
    | step prev hs ih =>
      have next := prev.step hs
      exact (r.scan_step_ok next).mpr ⟨ih, safe next⟩
  · intro good _ _ _ h
    exact ((r.scan_step_ok h).mp (good h)).2

/-- Check the current observation on *incoming* bits, then re-establish the invariant. -/
def Obligation (r : Rule) (d : Definition) (I : Snapshot → Monitor → Prop)
    (bits : Monitor) (a : Attempt) (s : Snapshot) : Prop :=
  ∀ root, s.actor? 0 = some root → r.check bits.contains (paths d root) root ≠ .violated ∧
    I s (advance r.watch bits a.event? (paths d root))

theorem safe_of_invariant (r : Rule) (d : Definition) (I : Snapshot → Monitor → Prop)
    (base : ∀ input s, (Core.initialize d input).outcome = .accepted →
      (Core.initialize d input).snapshot = some s → r.Obligation d I [] (initial d input) s)
    (preserve : ∀ s bits x t, I s bits → (Core.step d s x).outcome = .accepted →
      (Core.step d s x).snapshot = some t → r.Obligation d I bits (recorded d s x) t) : r.Safe d := by
  have inv : ∀ {past s}, Reachable d past s → I s (monitor d r.watch past) := by
    intro past s h
    obtain ⟨root, hr⟩ := h.root
    induction h generalizing root with
    | init ok hs =>
      have settled := (Reachable.init ok hs).settled ok hr
      simpa only [monitor, List.foldr_cons, List.foldr_nil, update, settled] using
        (base _ _ ok hs root hr).2
    | @step past p x q prev hs ih =>
      obtain ⟨old, ho⟩ := prev.root
      have prior := ih old ho
      change I q (update d r.watch (monitor d r.watch past) (recorded d p x))
      by_cases ok : (Core.step d p x).outcome = .accepted
      · have settled := (prev.step hs).settled ok hr
        simpa only [update, settled] using (preserve _ _ _ _ prior ok hs root hr).2
      · rw [update_skip _ _ _ _ ok, Option.some.inj (hs.symm.trans (rollback ok).1)]
        exact prior
  intro a past s h ok root hr
  rw [← check_eq r d past]
  cases h with
  | init _ hs => exact (base _ _ ok hs root hr).1
  | step prev hs => exact (preserve _ _ _ _ (inv prev) ok hs root hr).1

end Rule
end Reprise.Verification
