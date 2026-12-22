import Reprise.Custom.V1
import Reprise.Proofs.Verification.Invariants.Booking

/-! Local observations for the *existing* checked artifact. No history invariant
or domain property is assumed or exported here. -/
namespace Reprise.Custom.V1.Booking
open Verification Invariants Invariants.Booking
open Core

set_option maxRecDepth 8192
set_option maxHeartbeats 5000000

export Verification.Invariants.Booking (definition)

theorem start (input) : intents (initial definition input) = #[] := by
  by_cases ok : (Core.initialize definition input).outcome = .accepted
  · obtain ⟨_, out, _⟩ := Proofs.initialize_revision _ _ ok
    obtain ⟨_, n, _, _, _, lookup, cap⟩ := accepted_init checked ok out
    have quiet : ((Chart.build definition).nodes.get? definition.initial).all
        (·.invoke.isNone) := by decide +kernel
    rw [lookup, Option.all_some, Option.isNone_iff_eq_none] at quiet
    rw [Capture, quiet] at cap
    exact cap
  · exact failed_start ok

theorem initial_field {input root} (h : Started definition input root) :
    root.context.get? "reservationId" = some .null := by
  obtain ⟨_, ok, out, hr⟩ := h
  obtain ⟨a, _, valid, _, ctx, _⟩ := accepted_init checked ok out
  cases Option.some.inj (hr.symm.trans valid.1.root_eq)
  rw [ctx]
  rfl

private def keep (e : Edge) := preserves e.assign "reservationId"

private theorem reply_keeps {id n trigger e}
    (found : owner definition id = some n)
    (group : (Chart.build definition).group n.id trigger = #[e])
    (kind : trigger = .onError ∨ (trigger = .onDone ∧ id ≠ "reserve")) : keep e := by
  have all : definition.graph.nodes.all fun m =>
      ((Chart.build definition).group m.id .onError).all keep &&
      (m.invoke.any (·.id == "reserve") || ((Chart.build definition).group m.id .onDone).all keep) :=
    by decide +kernel
  unfold owner at found
  have row := Bool.and_eq_true_iff.mp
    (Array.all_eq_true_iff_forall_mem.mp all n (Array.mem_of_find?_eq_some found))
  suffices ((Chart.build definition).group n.id trigger).all keep by
    rw [group] at this
    exact Array.all_eq_true_iff_forall_mem.mp this e (by simp)
  rcases kind with rfl | ⟨rfl, other⟩
  · exact row.1
  apply (Bool.or_eq_true_iff.mp row.2).resolve_left
  have invoked := Array.find?_some found
  simp only [Option.any_eq_true, beq_iff_eq] at invoked ⊢
  obtain ⟨w, eq, rfl⟩ := invoked
  simpa [eq] using other

private theorem reserve_quiet {n e dst m b published}
    (found : owner definition "reserve" = some n)
    (group : (Chart.build definition).group n.id .onDone = #[e]) (target : e.target = some dst)
    (lookup : (Chart.build definition).nodes.get? dst = some m)
    (cap : Capture definition m b published) : published = #[] := by
  have quiet : (owner definition "reserve").any fun src =>
      ((Chart.build definition).group src.id .onDone).all fun edge =>
        edge.target.any fun path => ((Chart.build definition).nodes.get? path).any (·.invoke.isNone) :=
    by decide +kernel
  rw [found, Option.any_some, group] at quiet
  have noWork := Array.all_eq_true_iff_forall_mem.mp quiet e (by simp)
  simp only [target, lookup, Option.any_some, Option.isNone_iff_eq_none] at noWork
  rw [Capture, noWork] at cap
  exact cap

/-- Exhaustive one-attempt frame rule, not restricted to accepted attempts. -/
theorem update {past a before after} (turn : V1.Turn definition past a before after) :
    (success? a "reserve" = none ∧
      after.context.get? "reservationId" = before.context.get? "reservationId") ∨
    ∃ hit, success? a "reserve" = some hit ∧ Correlated past "reserve" hit ∧
      hit.result.get? "reservationId" = after.context.get? "reservationId" ∧ intents a = #[] := by
  obtain ⟨s, x, _, reach, root, rfl, out, next⟩ := turn
  by_cases ok : (Core.step definition s x).outcome = .accepted
  · obtain ⟨b, cmd, valid, admitted, tr⟩ := accepted_step (valid_root checked reach root) checked ok out
    cases Option.some.inj (next.symm.trans valid.1.root_eq)
    have actual := tr
    simp only [success?, acceptedCause?, recorded, ok, admitted]
    rcases tr with ⟨_, rfl, rfl, _⟩ | ⟨e, σ, dst, m, sel, target, lookup, _, _, write, cap⟩
    · exact .inl ⟨rfl, rfl⟩
    cases sel with
    | event win =>
      have all : rows.all fun (src, _) => Static.handlers (Chart.build definition) src keep :=
        by decide +kernel
      have preservesId := (event_checked checked reach root all (.event win)).2
      exact .inl ⟨rfl, assign_preserved preservesId write⟩
    | @reply p _ _ _ result _ n _ pending reply _ _ found group =>
      change owner definition p.id = some n at found
      cases reply with
      | error => exact .inl ⟨rfl, assign_preserved (reply_keeps found group (.inl rfl)) write⟩
      | done =>
        by_cases id : p.id = "reserve"
        · rw [id] at actual found
          obtain ⟨_, read, stored⟩ := reserve_result actual
          refine .inr ⟨⟨p.generation, result⟩, by simp [id], ?_, read.trans stored.symm,
            reserve_quiet found group target lookup cap⟩
          have prior : V1.Turn definition past (recorded definition s x) before after :=
            ⟨_, _, _, reach, root, rfl, out, next⟩
          exact prior.pending (p := p) (by simp [pending]) id rfl
        · exact .inl ⟨by simp [id], assign_preserved (reply_keeps found group (.inr ⟨rfl, id⟩)) write⟩
  · cases Option.some.inj (out.symm.trans (rollback ok).1)
    cases Option.some.inj (root.symm.trans next)
    refine .inl ⟨?_, rfl⟩
    simp only [success?, acceptedCause?, recorded]

/-- Invert *membership* in the published array; do not assume that entry at
notifying is the only possible source of a notice. -/
theorem capture {past a before after p} (turn : V1.Turn definition past a before after)
    (notice : Published a "notice" p) :
    ∃ id : String, id.isEmpty = false ∧ after.context.get? "reservationId" = some (.str id) ∧
      p.request.get? "reservationId" = some (.str id) := by
  obtain ⟨s, x, t, reach, root, rfl, out, next⟩ := turn
  obtain ⟨mem, name⟩ := notice
  change Intent.invoke 0 p ∈ (Core.step definition s x).intents at mem
  by_cases ok : (Core.step definition s x).outcome = .accepted
  case neg => simp [(rollback ok).2] at mem
  obtain ⟨b, _, valid, _, tr⟩ := accepted_step (valid_root checked reach root) checked ok out
  cases Option.some.inj (next.symm.trans valid.1.root_eq)
  rcases tr with ⟨_, _, _, empty⟩ | ⟨_, _, dst, m, _, _, lookup, value, _, _, cap⟩
  · simp [empty] at mem
  have only : rows.all fun (src, _) => ((Chart.build definition).nodes.get? src).any fun node =>
      node.invoke.all fun w => w.id != "notice" || src == "notifying" := by decide +kernel
  obtain ⟨_, src, _, n, state⟩ := valid
  have same : src = dst := by simpa using state.value.symm.trans value
  subst src
  have test := List.all_eq_true.mp only _ state.row
  simp only [lookup, Option.any_some] at test
  have location : dst = "notifying" := by
    unfold Capture at cap
    cases hw : m.invoke <;> rw [hw] at cap test
    · simp [cap] at mem
    obtain ⟨q, _, ordered, _, worker, _⟩ := cap
    simp only [ordered, Array.mem_singleton, Intent.invoke.injEq] at mem
    have eq := mem.2
    subst q
    simpa [← worker, name] using test
  subst dst
  obtain ⟨q, _, ordered, _, read, request⟩ := notice_capture lookup cap
  simp only [ordered, Array.mem_singleton, Intent.invoke.injEq] at mem
  obtain ⟨id, field, nonempty⟩ := reservationId (reach.step out) next "notifying" (by decide)
    (by simp [paths, value, state.paths])
  exact ⟨id, nonempty, field, mem.2.symm ▸ request.trans (read.symm.trans field)⟩

end Reprise.Custom.V1.Booking
