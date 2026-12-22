import Reprise.Custom.V1.Booking

/-! Review independently of Proof.lean. There are no hypotheses about the
machine, worker honesty, or which steps succeed. -/
open Reprise Reprise.Custom.V1
namespace Reviewed

def chart : Definition := Booking.definition

def Notice (past : List Attempt) (a : Attempt) : Prop :=
  ∀ p, Published a "notice" p →
    ∃ hit id, Latest past "reserve" hit ∧ String.isEmpty id = false ∧
      hit.result.get? "reservationId" = some (.str id) ∧
      p.request.get? "reservationId" = some (.str id)

def Property (d : Definition) : Prop := Every d Notice

end Reviewed
