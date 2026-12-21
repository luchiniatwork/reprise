import Reprise.Proofs.Host.History

namespace Reprise.Proofs.Host
open DB

variable {s t : DB}

theorem History.feed_suffix (h : History s t) : ∃ ys, t.feed = s.feed ++ ys := by
  obtain ⟨suffix, eq⟩ := h.extendsDB.log
  exact ⟨suffix.filterMap change, by simp [feed, eq]⟩

theorem committed_only {p : Projection} (mem : p ∈ s.feed) :
    ∃ e ∈ s.journal.entries, e.decision.outcome = .accepted ∧ e.decision.projection = some p := by
  obtain ⟨e, he, hp⟩ := List.mem_filterMap.mp mem
  unfold change at hp
  split at hp <;> try contradiction
  exact ⟨e, by simpa using he, (accepted_iff _).mp (by assumption), hp⟩

namespace Stream

/-- Offsets in one authorized direct subscription, not wire tokens. A cut
    always persists the last applied full item and its progress together. -/
structure Cut where
  offset : Nat
  item : Projection

structure Frame where
  prev : Nat
  item : Projection

def Frame.offset (f : Frame) : Nat := f.prev + 1

def ready (xs : List Projection) : Option Cut := xs.getLast?.map (⟨xs.length, ·⟩)

/-- None is terminal reset: a failed binding, missing suffix or overflow
    must not masquerade as successful resume with an empty suffix. -/
def resume (available : Bool) (xs : List Projection) (after : Nat) : Option (List Projection) :=
  if available && 0 < after && after ≤ xs.length then some (xs.drop after) else none

def send? (xs : List Projection) (prev : Nat) : Option Frame := xs[prev]?.map (⟨prev, ·⟩)

def deliver (c : Cut) (f : Frame) : Option Cut :=
  if f.offset = c.offset then some c
  else if f.prev = c.offset then some ⟨f.offset, f.item⟩ else none

/-- Feed offset n means exactly the nth committed item is visible. -/
def Valid (xs : List Projection) (c : Cut) : Prop :=
  0 < c.offset ∧ xs[c.offset - 1]? = some c.item

variable {xs ys : List Projection} {c : Cut} {f : Frame}

theorem snapshot (ok : ready xs = some c) : Valid xs c ∧ c.offset = xs.length := by
  rw [← List.reverse_reverse xs] at ok ⊢
  generalize xs.reverse = ys at ok ⊢
  cases ys with
  | nil => simp [ready] at ok
  | cons p tail =>
    simp [ready] at ok
    subst c
    simp [Valid]

theorem Valid.later (h : Valid s.feed c) (later : History s t) : Valid t.feed c := by
  obtain ⟨ys, eq⟩ := later.feed_suffix
  obtain ⟨lt, _⟩ := List.getElem?_eq_some_iff.mp h.2
  exact ⟨h.1, by rw [eq, List.getElem?_append_left lt]; exact h.2⟩

theorem Valid.committed (h : Valid s.feed c) :
    ∃ e ∈ s.journal.entries, e.decision.outcome = .accepted ∧ e.decision.projection = some c.item :=
  committed_only (List.mem_of_getElem? h.2)

theorem duplicate (eq : f.offset = c.offset) : deliver c f = some c := by simp [deliver, eq]

theorem gap (new : f.offset ≠ c.offset) (wrong : f.prev ≠ c.offset) :
    deliver c f = none := by simp [deliver, new, wrong]

theorem unavailable (xs after) : resume false xs after = none := by simp [resume]

/-- Includes a delayed frame selected before later commits. A duplicate or
    out-of-order frame cannot advance over an unseen committed change. -/
theorem delivery {n : Nat} {next : Cut} (old : Valid t.feed c) (selected : send? s.feed n = some f)
    (later : History s t) (ok : deliver c f = some next) :
    Valid t.feed next ∧ (next = c ∨ next.offset = c.offset + 1) := by
  obtain ⟨item, get, rfl⟩ := Option.map_eq_some_iff.mp selected
  unfold deliver at ok
  split at ok
  · cases ok; exact ⟨old, .inl rfl⟩
  split at ok <;> try contradiction
  rename_i eq
  cases ok
  have here : Valid s.feed ⟨n + 1, item⟩ := ⟨Nat.zero_lt_succ _, by simpa using get⟩
  exact ⟨here.later later, .inr (congrArg Nat.succ eq)⟩

/-- A finite prefix of a client execution; disconnected periods can span
    arbitrarily many transactions. Reset discards the cut before reopening. -/
inductive Session : DB → Option Cut → Prop where
  | openAt (s : DB) : Session s (ready s.feed)
  | offline {s t : DB} {v} : Session s v → History s t → Session t v
  | data {s t : DB} {c : Cut} {n} {f : Frame} : Session t (some c) → send? s.feed n = some f →
      History s t → Session t (deliver c f)
  | reset (s : DB) : Session s none

theorem Session.safe (h : Session t (some c)) : Valid t.feed c := by
  suffices ∀ {db v}, Session db v → ∀ cut, v = some cut → Valid db.feed cut from this h c rfl
  intro db v session
  induction session with
  | openAt => exact fun _ eq => (snapshot eq).1
  | offline _ later ih => exact fun _ eq => (ih _ eq).later later
  | data _ sent later ih => exact fun _ eq => (delivery (ih _ rfl) sent later eq).1
  | reset => intro _ eq; contradiction

/-- Resume after a consistent snapshot fetches *all* and only subsequent
    changes, including commits between snapshot selection and registration. -/
theorem resume_exact (cut : ready s.feed = some c) (later : History s t) :
    ∃ suffix, resume true t.feed c.offset = some suffix ∧ t.feed = s.feed ++ suffix := by
  obtain ⟨valid, eq⟩ := snapshot cut
  obtain ⟨suffix, h⟩ := later.feed_suffix
  refine ⟨suffix, ?_, h⟩
  simp [resume, eq, h, show 0 < s.feed.length by rw [← eq]; exact valid.1]

/-- Apply a contiguous finite suffix using the same duplicate/gap logic. -/
def catchUp (c : Cut) : List Projection → Option Cut
  | [] => some c
  | p :: ps => (deliver c ⟨c.offset, p⟩).bind (catchUp · ps)

private theorem catchUp_append (cut : ready xs = some c) (ys : List Projection) :
    catchUp c ys = ready (xs ++ ys) := by
  induction ys generalizing c xs with
  | nil => simp [catchUp, cut]
  | cons p ps ih =>
    have eq := (snapshot cut).2
    have next : ready (xs ++ [p]) = some ⟨c.offset + 1, p⟩ := by simp [ready, eq]
    simpa [catchUp, deliver, Frame.offset] using ih next

/-- A partial catch-up followed by another disconnect works too. This is
    conditional on delivery of the retained suffix, not eventual delivery. -/
theorem caught_up (applied : Valid s.feed c) (later : History s t) :
    (resume true t.feed c.offset).bind (catchUp c) = ready t.feed := by
  have valid := applied.later later
  have lt := (List.getElem?_eq_some_iff.mp valid.2).1
  have pos := valid.1
  have le : c.offset ≤ t.feed.length := by omega
  have cut : ready (t.feed.take c.offset) = some c := by
    simp [ready, List.getLast?_take, Nat.ne_of_gt pos, valid.2, Nat.min_eq_left le]
  have eq := catchUp_append cut (t.feed.drop c.offset)
  simpa [resume, pos, le] using eq

end Stream
end Reprise.Proofs.Host
