import Statement

open Reprise Reprise.Custom.V1
namespace Proof

-- Track the actual field, not merely its type. Null is allowed before reservation.
private def Tracks (past : List Attempt) (root : Actor) : Prop :=
  root.context.get? "reservationId" = some .null ∨
    ∃ hit, Latest past "reserve" hit ∧
      hit.result.get? "reservationId" = root.context.get? "reservationId"

private theorem quiet {a past} (empty : intents a = #[]) : Reviewed.Notice past a := by
  rintro p ⟨mem, _⟩
  simp [empty] at mem

theorem checked : Reviewed.Property Reviewed.chart := by
  apply prove Tracks
  · exact fun input => ⟨quiet (Booking.start input), fun _ start => .inl (Booking.initial_field start)⟩
  intro past a before after turn ih
  rcases Booking.update turn with ⟨miss, unchanged⟩ | ⟨hit, ok, pending, stored, empty⟩
  · constructor
    · intro p published
      obtain ⟨id, nonempty, field, request⟩ := Booking.capture turn published
      rw [unchanged] at field
      rcases ih with null | ⟨hit, latest, result⟩
      · rw [null] at field; cases field
      exact ⟨hit, id, latest, nonempty, result.trans field, request⟩
    · rcases ih with null | ⟨hit, latest, result⟩
      · exact .inl (unchanged.trans null)
      exact .inr ⟨hit, latest_skip miss latest, result.trans unchanged.symm⟩
  · exact ⟨quiet empty, .inr ⟨hit, latest_here ok pending, stored⟩⟩

end Proof
