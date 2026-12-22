import Reprise.Proofs.Verification.Invariants.Attempts

/-! State obligations on independently checked data certificates. -/
namespace Reprise.Verification.Invariants

variable {d : Definition} {rows : Rows} {visit : Visit} {r : Rule} {states : List String}
  {key : String} {limit : Nat}

def ids (rows : Rows) (states : List String) (key : String) : Bool :=
  rows.all fun (src,f) => !states.contains src || get f key == .id

/-- Includes the current snapshot after nonaccepted attempts. -/
def HasId (d : Definition) (states : List String) (key : String) : Prop :=
  ∀ {past s a}, Reachable d past s → s.actor? 0 = some a →
    ∀ state ∈ states, state ∈ paths d a → IsId (a.context.get? key)

theorem ids_sound (checked : check d rows visit) (implies : ids rows states key) :
    HasId d states key := by
  intro past s a reach root state mem active
  obtain ⟨_,src,f,n,h⟩ := valid_root checked reach root
  simp only [paths, h.value, h.paths, Array.mem_singleton] at active
  subst state
  have id := List.all_eq_true.mp implies _ h.row
  simp [mem] at id
  have fact := h.facts.get key
  rw [id] at fact
  exact fact

def impliesRule (rows : Rows) (r : Rule) : Bool :=
  match r.trigger, r.assertion with
  | .stateIn state, .not (.eq (.context key) (.literal .null)) => ids rows [state] key
  | _, _ => false

theorem nonnull {state} (safe : HasId d [state] key) (id : String) :
    (Rule.mk id (.stateIn state) (.not (.eq (.context key) (.literal .null)))).Safe d := by
  intro a past s reach _ root hr
  by_cases hit : state ∈ paths d root
  · obtain ⟨_,read,_⟩ := safe reach hr state (by simp) hit
    simp only [Rule.check,Condition.eval,Operand.read,Array.contains_iff_mem,hit,read]
    intro impossible; cases impossible
  · simp [Rule.check,Condition.eval,hit]

theorem sound (checked : check d rows visit) (implies : impliesRule rows r) : r.Safe d := by
  obtain ⟨name,trigger,assertion⟩ := r
  unfold impliesRule at implies
  dsimp only at implies
  split at implies <;> try contradiction
  exact nonnull (ids_sound checked implies) name

/-- Fragment and reference preflight; the companion still needs normal validation. -/
def supported (d : Definition) (r : Rule) : Bool :=
  match r.trigger, r.assertion with
  | .stateIn state, .not (.eq (.context key) (.literal .null)) =>
    (Core.Chart.build d).nodes.contains state && (J.field? d.contextSchema key).isSome
  | _, _ => false

def verify (d : Definition) (r : Rule) (limit := 32) : Bool :=
  supported d r && (propose d limit).any fun rows => check d rows && impliesRule rows r

theorem verify_sound (verified : verify d r limit) : r.Safe d := by
  simp only [verify,Option.any_eq_true,Bool.and_eq_true] at verified
  obtain ⟨_,_,_,checked,implies⟩ := verified
  exact sound checked implies

end Reprise.Verification.Invariants
