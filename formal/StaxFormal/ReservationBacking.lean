import StaxFormal.BillingVault

/-!
# Reservation backing

`closeReservation_permissionless_reclaim_after_window` takes "the unsettled remainder is within
both reserved balances" as hypotheses. This module proves them for every reachable vault state:

    reserved(u, a)   = sum of (maxAmount - settledAmount) over open reservations of (u, a)
    totalReserved(a) = sum of (maxAmount - settledAmount) over open reservations of a

`reachable_reclaim_succeeds` then needs no balance hypotheses.
-/

namespace StaxFormal.ReservationBacking

open StaxFormal.BillingVault

abbrev Reservations := Nat → Option Reservation

/-- Amount a reservation still locks: its unsettled remainder while open, zero once closed. -/
def locked (r : Reservation) : Nat :=
  if r.closed then 0 else r.maxAmount - r.settledAmount

/-- Amount locked by reservation `id` when it matches the bucket `p`. -/
def lockedAt (res : Reservations) (p : Reservation → Bool) (id : Nat) : Nat :=
  match res id with
  | some r => if p r then locked r else 0
  | none => 0

/-- Sum of `lockedAt` over every `id < n`. -/
def lockedSum (res : Reservations) (p : Reservation → Bool) : Nat → Nat
  | 0 => 0
  | n + 1 => lockedSum res p n + lockedAt res p n

def inAccount (u a : Nat) (r : Reservation) : Bool := r.account == u && r.asset == a
def inAsset (a : Nat) (r : Reservation) : Bool := r.asset == a

/-- `n` bounds every used reservation id, and both reserved buckets equal the locked sums. -/
structure BackedBy (s : VaultState) (n : Nat) : Prop where
  fresh : ∀ id, n ≤ id → s.reservations id = none
  capped : ∀ id r, s.reservations id = some r → r.settledAmount ≤ r.maxAmount
  account : ∀ u a, s.reserved u a = lockedSum s.reservations (inAccount u a) n
  asset : ∀ a, s.totalReserved a = lockedSum s.reservations (inAsset a) n

def Backed (s : VaultState) : Prop := ∃ n, BackedBy s n

-- ---------------------------------------------------------------------------
-- Sum lemmas
-- ---------------------------------------------------------------------------

theorem lockedAt_le_sum (res : Reservations) (p : Reservation → Bool) (id n : Nat) (h : id < n) :
    lockedAt res p id ≤ lockedSum res p n := by
  induction n with
  | zero => omega
  | succ n ih =>
    simp only [lockedSum]
    by_cases he : id = n
    · subst he; omega
    · have := ih (by omega); omega

theorem lockedSum_extend (res : Reservations) (p : Reservation → Bool) (n k : Nat)
    (h : ∀ id, n ≤ id → res id = none) :
    lockedSum res p (n + k) = lockedSum res p n := by
  induction k with
  | zero => rfl
  | succ k ih =>
    have hz : lockedAt res p (n + k) = 0 := by simp [lockedAt, h (n + k) (by omega)]
    show lockedSum res p (n + k) + lockedAt res p (n + k) = _
    rw [ih, hz, Nat.add_zero]

theorem lockedAt_update (res : Reservations) (p : Reservation → Bool) (k id : Nat)
    (v : Option Reservation) (h : id ≠ k) :
    lockedAt (update1 res k v) p id = lockedAt res p id := by
  simp [lockedAt, update1, h]

theorem lockedSum_update_above (res : Reservations) (p : Reservation → Bool) (k n : Nat)
    (v : Option Reservation) (h : n ≤ k) :
    lockedSum (update1 res k v) p n = lockedSum res p n := by
  induction n with
  | zero => rfl
  | succ n ih =>
    simp only [lockedSum, ih (by omega), lockedAt_update res p k n v (by omega)]

/-- Replacing one reservation changes the sum by exactly that reservation's change. -/
theorem lockedSum_update (res : Reservations) (p : Reservation → Bool) (k n : Nat)
    (v : Option Reservation) (h : k < n) :
    lockedSum (update1 res k v) p n + lockedAt res p k =
      lockedSum res p n + lockedAt (update1 res k v) p k := by
  induction n with
  | zero => omega
  | succ n ih =>
    simp only [lockedSum]
    by_cases he : k = n
    · subst he
      rw [lockedSum_update_above res p k k v (Nat.le_refl k)]
      omega
    · rw [lockedAt_update res p k n v (by omega)]
      have := ih (by omega)
      omega

-- ---------------------------------------------------------------------------
-- Preservation
-- ---------------------------------------------------------------------------

theorem BackedBy.id_lt {s : VaultState} {n id : Nat} {r : Reservation}
    (h : BackedBy s n) (hres : s.reservations id = some r) : id < n := by
  by_cases hlt : id < n
  · exact hlt
  · have := h.fresh id (by omega)
    simp [this] at hres

/-- An open reservation's remainder is covered by both of its reserved buckets. -/
theorem Backed.covers {s : VaultState} {id : Nat} {r : Reservation}
    (h : Backed s) (hres : s.reservations id = some r) (hopen : r.closed = false) :
    r.settledAmount ≤ r.maxAmount ∧
    r.maxAmount - r.settledAmount ≤ s.reserved r.account r.asset ∧
    r.maxAmount - r.settledAmount ≤ s.totalReserved r.asset := by
  obtain ⟨n, hb⟩ := h
  have hlt := hb.id_lt hres
  refine ⟨hb.capped id r hres, ?_, ?_⟩
  · rw [hb.account]
    have := lockedAt_le_sum s.reservations (inAccount r.account r.asset) id n hlt
    simpa [lockedAt, hres, inAccount, locked, hopen] using this
  · rw [hb.asset]
    have := lockedAt_le_sum s.reservations (inAsset r.asset) id n hlt
    simpa [lockedAt, hres, inAsset, locked, hopen] using this

/-- Actions that leave reservations and reserved buckets alone preserve backing. -/
theorem Backed.frame {s s' : VaultState} (h : Backed s)
    (hr : s'.reservations = s.reservations) (ha : s'.reserved = s.reserved)
    (ht : s'.totalReserved = s.totalReserved) : Backed s' := by
  obtain ⟨n, hb⟩ := h
  exact ⟨n, by rw [hr]; exact hb.fresh, by rw [hr]; exact hb.capped,
    by rw [hr, ha]; exact hb.account, by rw [hr, ht]; exact hb.asset⟩

/-- Releasing `d` from reservation `id` and from both of its buckets preserves backing.
    `settleCumulative` and `closeReservation` are both instances. -/
theorem Backed.release {s s' : VaultState} {id d : Nat} {r r' : Reservation} (h : Backed s)
    (hres : s.reservations id = some r)
    (hacct : r'.account = r.account) (hasset : r'.asset = r.asset)
    (hcap : r'.settledAmount ≤ r'.maxAmount)
    (hlocked : locked r' + d = locked r)
    (hr : s'.reservations = update1 s.reservations id (some r'))
    (ha : s'.reserved = update2 s.reserved r.account r.asset (s.reserved r.account r.asset - d))
    (ht : s'.totalReserved = update1 s.totalReserved r.asset (s.totalReserved r.asset - d)) :
    Backed s' := by
  obtain ⟨n, hb⟩ := h
  have hlt := hb.id_lt hres
  refine ⟨n, ?_, ?_, ?_, ?_⟩
  · intro i hi
    have hne : i ≠ id := by omega
    simp [hr, update1, hne, hb.fresh i hi]
  · intro i q hq
    by_cases hi : i = id
    · simp [hr, update1, hi] at hq
      subst hq; exact hcap
    · simp [hr, update1, hi] at hq
      exact hb.capped i q hq
  · intro u a
    have hsum := lockedSum_update s.reservations (inAccount u a) id n (some r') hlt
    have hacc := hb.account u a
    rw [hr, ha]
    by_cases hm : u = r.account ∧ a = r.asset
    · obtain ⟨rfl, rfl⟩ := hm
      simp [lockedAt, update1, hres, inAccount, hacct, hasset] at hsum
      simp only [update2, beq_self_eq_true, Bool.and_self, ite_true]
      omega
    · have hm' : ¬ (r.account = u ∧ r.asset = a) := fun e => hm ⟨e.1.symm, e.2.symm⟩
      simp [lockedAt, update1, hres, inAccount, hacct, hasset, hm'] at hsum
      simp [update2, hm, hacc]
      omega
  · intro a
    have hsum := lockedSum_update s.reservations (inAsset a) id n (some r') hlt
    have htot := hb.asset a
    rw [hr, ht]
    by_cases hm : a = r.asset
    · subst hm
      simp [lockedAt, update1, hres, inAsset, hasset] at hsum
      simp only [update1, beq_self_eq_true, ite_true]
      omega
    · have hm' : ¬ r.asset = a := fun e => hm e.symm
      simp [lockedAt, update1, hres, inAsset, hasset, hm'] at hsum
      simp only [update1, beq_iff_eq, hm, ite_false]
      omega

theorem deposit_backed {s s' : VaultState} {acct asset amount : Nat} (h : Backed s)
    (hok : deposit s acct asset amount = .ok s') : Backed s' := by
  unfold deposit at hok
  repeat' split at hok
  all_goals cases hok
  exact h.frame rfl rfl rfl

theorem withdraw_backed {s s' : VaultState} {acct asset amount : Nat} (h : Backed s)
    (hok : withdraw s acct asset amount = .ok s') : Backed s' := by
  unfold withdraw at hok
  repeat' split at hok
  all_goals cases hok
  exact h.frame rfl rfl rfl

theorem claimFees_backed {s s' : VaultState} {asset amount : Nat} (h : Backed s)
    (hok : claimFees s asset amount = .ok s') : Backed s' := by
  unfold claimFees at hok
  repeat' split at hok
  all_goals cases hok
  exact h.frame rfl rfl rfl

theorem openReservation_backed {s s' : VaultState}
    {resId acct asset maxAmount expiry win now : Nat} (h : Backed s)
    (hok : openReservation s resId acct asset maxAmount expiry win now = .ok s') : Backed s' := by
  obtain ⟨n, hb⟩ := h
  unfold openReservation at hok
  repeat' split at hok
  all_goals cases hok
  rename_i hnone _
  -- Widen the id bound so that it covers `resId`.
  have hfresh : ∀ id, n + (resId + 1) ≤ id → s.reservations id = none :=
    fun id hid => hb.fresh id (by omega)
  refine ⟨n + (resId + 1), ?_, ?_, ?_, ?_⟩
  · intro i hi
    have hne : i ≠ resId := by omega
    simp [update1, hne, hfresh i hi]
  · intro i q hq
    by_cases hi : i = resId
    · simp [update1, hi] at hq
      subst hq; exact Nat.zero_le _
    · simp [update1, hi] at hq
      exact hb.capped i q hq
  · intro u a
    have hacc := hb.account u a
    rw [← lockedSum_extend s.reservations (inAccount u a) n (resId + 1) hb.fresh] at hacc
    have hsum := lockedSum_update s.reservations (inAccount u a) resId (n + (resId + 1))
      (some ⟨acct, asset, maxAmount, 0, expiry, expiry + win, false⟩) (by omega)
    by_cases hm : u = acct ∧ a = asset
    · obtain ⟨rfl, rfl⟩ := hm
      simp only [lockedAt, hnone] at hsum
      simp [update1, inAccount, locked] at hsum
      simp [update2]
      omega
    · have hm' : ¬ (acct = u ∧ asset = a) := fun e => hm ⟨e.1.symm, e.2.symm⟩
      simp only [lockedAt, hnone] at hsum
      simp [update1, inAccount, hm'] at hsum
      simp [update2, hm]
      omega
  · intro a
    have htot := hb.asset a
    rw [← lockedSum_extend s.reservations (inAsset a) n (resId + 1) hb.fresh] at htot
    have hsum := lockedSum_update s.reservations (inAsset a) resId (n + (resId + 1))
      (some ⟨acct, asset, maxAmount, 0, expiry, expiry + win, false⟩) (by omega)
    by_cases hm : a = asset
    · subst hm
      simp only [lockedAt, hnone] at hsum
      simp [update1, inAsset, locked] at hsum
      simp only [update1, beq_self_eq_true, ite_true]
      omega
    · have hm' : ¬ asset = a := fun e => hm e.symm
      simp only [lockedAt, hnone] at hsum
      simp [update1, inAsset, hm'] at hsum
      simp only [update1, beq_iff_eq, hm, ite_false]
      omega

theorem settleCumulative_backed {s s' : VaultState} {resId newCum now delta : Nat} (h : Backed s)
    (hok : settleCumulative s resId newCum now = .ok (s', delta)) : Backed s' := by
  unfold settleCumulative at hok
  cases hres : s.reservations resId with
  | none => simp [hres] at hok
  | some r =>
    simp only [hres] at hok
    repeat' split at hok
    all_goals cases hok
    · exact h
    · rename_i hopen _ hmax hmono _ _
      refine h.release (d := newCum - r.settledAmount)
        (r' := { r with settledAmount := newCum }) hres rfl rfl (Nat.le_of_not_gt hmax) ?_ rfl rfl rfl
      simp [locked, hopen]
      omega

theorem closeReservation_backed {s s' : VaultState} {resId now refunded : Nat} {isOp : Bool}
    (h : Backed s) (hok : closeReservation s resId isOp now = .ok (s', refunded)) : Backed s' := by
  unfold closeReservation at hok
  cases hres : s.reservations resId with
  | none => simp [hres] at hok
  | some r =>
    simp only [hres] at hok
    repeat' split at hok
    all_goals cases hok
    rename_i hopen _ hcap _
    refine h.release (d := r.maxAmount - r.settledAmount)
      (r' := { r with closed := true }) hres rfl rfl (Nat.le_of_not_gt hcap) ?_ rfl rfl rfl
    simp [locked, hopen]

/-- Every balance-checked vault action preserves backing. -/
theorem stepChecked_backed {st st' : SolvencyState} {act : CheckedVaultAction}
    (h : Backed st.vault) (hok : stepChecked st act = .ok st') : Backed st'.vault := by
  cases act <;>
    simp only [stepChecked, depositChecked, withdrawChecked, claimFeesChecked,
      openReservationChecked, settleCumulativeChecked, closeReservationChecked] at hok <;>
    repeat' split at hok
  all_goals first | cases hok | skip
  all_goals grind [deposit_backed, withdraw_backed, claimFees_backed, openReservation_backed,
    settleCumulative_backed, closeReservation_backed]

theorem trace_backed (st : SolvencyState) (actions : List CheckedVaultAction)
    (h : Backed st.vault) : Backed (runTraceChecked st actions).vault := by
  induction actions generalizing st with
  | nil => exact h
  | cons act rest ih =>
    unfold runTraceChecked
    cases hstep : stepChecked st act with
    | error _ => exact ih st h
    | ok st' => exact ih st' (stepChecked_backed h hstep)

theorem initial_backed (assets enterprises : List Nat) :
    Backed (initialSolvency assets enterprises).vault :=
  ⟨0, fun _ _ => rfl, fun _ _ h => (nomatch h), fun _ _ => rfl, fun _ => rfl⟩

/-- After any trace from the empty vault, anyone can reclaim any open reservation once its claim
    window has passed, and the payer's free balance grows by the exact unsettled remainder. -/
theorem reachable_reclaim_succeeds (assets enterprises : List Nat)
    (actions : List CheckedVaultAction) (resId now : Nat) (r : Reservation)
    (hres : (runTraceChecked (initialSolvency assets enterprises) actions).vault.reservations resId
      = some r)
    (hopen : r.closed = false) (hafter : now > r.claimWindowEnd) :
    ∃ s', closeReservation (runTraceChecked (initialSolvency assets enterprises) actions).vault
        resId false now = .ok (s', r.maxAmount - r.settledAmount) ∧
      s'.free r.account r.asset =
        (runTraceChecked (initialSolvency assets enterprises) actions).vault.free
          r.account r.asset + (r.maxAmount - r.settledAmount) := by
  obtain ⟨hcap, hacct, htot⟩ :=
    (trace_backed _ actions (initial_backed assets enterprises)).covers hres hopen
  obtain ⟨s', hclose, hfree, _⟩ := closeReservation_permissionless_reclaim_after_window
    _ resId now r hres hopen hafter hcap hacct htot
  exact ⟨s', hclose, hfree⟩

end StaxFormal.ReservationBacking
