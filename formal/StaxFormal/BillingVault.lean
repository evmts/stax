namespace StaxFormal.BillingVault

/-- Per-job bounded compute reservation mirroring `StaxBillingVault.Reservation`. -/
structure Reservation where
  account : Nat
  asset : Nat
  maxAmount : Nat
  settledAmount : Nat
  expiry : Nat
  claimWindowEnd : Nat
  closed : Bool
  deriving DecidableEq, Repr

/-- Formal 3-bucket state model of `StaxBillingVault.sol` (Base USDC + ETH prepaid escrow).
    Partitions funds per `(account, asset)` into immediately withdrawable `free` and
    job-locked `reserved`, with per-asset `claimable` operator fees strictly segregated. -/
structure VaultState where
  free : Nat → Nat → Nat
  reserved : Nat → Nat → Nat
  totalFree : Nat → Nat
  totalReserved : Nat → Nat
  claimable : Nat → Nat
  hasPaidHistory : Nat → Bool
  enterprise : Nat → Bool
  supportedAsset : Nat → Bool
  reservations : Nat → Option Reservation

inductive VaultError where
  | unsupportedAsset
  | zeroAmount
  | claimWindowTooShort
  | invalidExpiry
  | claimWindowOverflow
  | reservationAlreadyExists
  | reservationNotFound
  | reservationAlreadyClosed
  | insufficientFreeBalance
  | insufficientReservedBalance
  | claimWindowClosed
  | claimWindowStillOpen
  | exceedsReservationMax
  | nonMonotonicSettlement
  | insufficientFees
  | invalidRecipient
  | feeOnTransferNotSupported
  deriving DecidableEq, Repr

def update1 {α : Type} (f : Nat → α) (key : Nat) (val : α) : Nat → α :=
  fun k => if k == key then val else f k

def update2 {α : Type} (f : Nat → Nat → α) (k1 k2 : Nat) (val : α) : Nat → Nat → α :=
  fun x y => if x == k1 && y == k2 then val else f x y

/-- Standing per Stax pricing policy: 0 = New, 1 = Paid, 2 = Enterprise. -/
def standingOf (s : VaultState) (acct : Nat) : Nat :=
  if s.enterprise acct then 2
  else if s.hasPaidHistory acct then 1
  else 0

/-- Total 3-bucket vault accounting invariant for a single asset:
    `totalFree(asset) + totalReserved(asset) + claimable(asset)`. -/
def totalVaultBalance (s : VaultState) (asset : Nat) : Nat :=
  s.totalFree asset + s.totalReserved asset + s.claimable asset

/-- Per-account 3-bucket slice for `(acct, asset)`:
    `free(acct, asset) + reserved(acct, asset) + claimable(asset)`. -/
def accountThreeBucket (s : VaultState) (acct asset : Nat) : Nat :=
  s.free acct asset + s.reserved acct asset + s.claimable asset

/-- Exact-transfer deposit into `free` balance (ETH or allowlisted ERC-20 such as Base USDC). -/
def deposit (s : VaultState) (acct asset amount : Nat) : Except VaultError VaultState :=
  if !s.supportedAsset asset then
    Except.error VaultError.unsupportedAsset
  else if amount == 0 then
    Except.error VaultError.zeroAmount
  else
    Except.ok {
      s with
      free := update2 s.free acct asset (s.free acct asset + amount)
      totalFree := update1 s.totalFree asset (s.totalFree asset + amount)
      hasPaidHistory := update1 s.hasPaidHistory acct true
    }

/-- Pull-safe withdrawal drawn strictly from `free(acct, asset)`.
    Never touches `reserved` or `claimable`, and never underflows. -/
def withdraw (s : VaultState) (acct asset amount : Nat) : Except VaultError VaultState :=
  if amount == 0 then
    Except.error VaultError.zeroAmount
  else if amount > s.free acct asset || amount > s.totalFree asset then
    Except.error VaultError.insufficientFreeBalance
  else
    Except.ok {
      s with
      free := update2 s.free acct asset (s.free acct asset - amount)
      totalFree := update1 s.totalFree asset (s.totalFree asset - amount)
    }

/-- Owner/treasury claims settled operator fees strictly from `claimable(asset)`.
    Never touches any customer's `free` or `reserved` balance. -/
def claimFees (s : VaultState) (asset amount : Nat) : Except VaultError VaultState :=
  if amount == 0 then
    Except.error VaultError.zeroAmount
  else if amount > s.claimable asset then
    Except.error VaultError.insufficientFees
  else
    Except.ok {
      s with
      claimable := update1 s.claimable asset (s.claimable asset - amount)
    }

/-- Match the contract's two minimum durations and its checked uint64 window end. -/
def reservationTimingError (expiry window now : Nat) : Option VaultError :=
  if window < 300 then some .claimWindowTooShort
  else if expiry < now + 300 then some .invalidExpiry
  else if expiry + window ≥ 2^64 then some .claimWindowOverflow
  else none

/-- Open a bounded per-job reservation moving `maxAmount` from `free` -> `reserved`. -/
def openReservation
    (s : VaultState)
    (resId acct asset maxAmount expiry claimWindowSeconds now : Nat) :
    Except VaultError VaultState :=
  if !s.supportedAsset asset then
    Except.error VaultError.unsupportedAsset
  else if maxAmount == 0 then
    Except.error VaultError.zeroAmount
  else if let some err := reservationTimingError expiry claimWindowSeconds now then
    Except.error err
  else
    match s.reservations resId with
    | some _ => Except.error VaultError.reservationAlreadyExists
    | none =>
      if maxAmount > s.free acct asset || maxAmount > s.totalFree asset then
        Except.error VaultError.insufficientFreeBalance
      else
        let r : Reservation := {
          account := acct
          asset := asset
          maxAmount := maxAmount
          settledAmount := 0
          expiry := expiry
          claimWindowEnd := expiry + claimWindowSeconds
          closed := false
        }
        Except.ok {
          s with
          free := update2 s.free acct asset (s.free acct asset - maxAmount)
          reserved := update2 s.reserved acct asset (s.reserved acct asset + maxAmount)
          totalFree := update1 s.totalFree asset (s.totalFree asset - maxAmount)
          totalReserved := update1 s.totalReserved asset (s.totalReserved asset + maxAmount)
          hasPaidHistory := update1 s.hasPaidHistory acct true
          reservations := update1 s.reservations resId (some r)
        }

/-- Monotonic cumulative settlement by `meterOperator`:
    - Requires open reservation and `now ≤ r.claimWindowEnd`.
    - Rejects `newCumulative > r.maxAmount` (`exceedsReservationMax`).
    - Rejects `newCumulative < r.settledAmount` (`nonMonotonicSettlement`).
    - Equal replay (`newCumulative == r.settledAmount`) is an idempotent zero-delta no-op.
    - Moves exact `delta` from `reserved` -> `claimable`. -/
def settleCumulative
    (s : VaultState)
    (resId newCumulative now : Nat) :
    Except VaultError (VaultState × Nat) :=
  match s.reservations resId with
  | none => Except.error VaultError.reservationNotFound
  | some r =>
    if r.closed then
      Except.error VaultError.reservationAlreadyClosed
    else if now > r.claimWindowEnd then
      Except.error VaultError.claimWindowClosed
    else if newCumulative > r.maxAmount then
      Except.error VaultError.exceedsReservationMax
    else if newCumulative < r.settledAmount then
      Except.error VaultError.nonMonotonicSettlement
    else if newCumulative == r.settledAmount then
      Except.ok (s, 0)
    else
      let delta := newCumulative - r.settledAmount
      if delta > s.reserved r.account r.asset || delta > s.totalReserved r.asset then
        Except.error VaultError.insufficientReservedBalance
      else
        let r' : Reservation := { r with settledAmount := newCumulative }
        Except.ok ({
          s with
          reserved := update2 s.reserved r.account r.asset (s.reserved r.account r.asset - delta)
          totalReserved := update1 s.totalReserved r.asset (s.totalReserved r.asset - delta)
          claimable := update1 s.claimable r.asset (s.claimable r.asset + delta)
          reservations := update1 s.reservations resId (some r')
        }, delta)

/-- Close a reservation and refund unused `maxAmount - settledAmount` from `reserved` -> `free`.
    Callable early by `meterOperator` (`isOperator = true`) OR permissionlessly by anyone
    (`isOperator = false`) strictly after `claimWindowEnd` (`now > r.claimWindowEnd`). -/
def closeReservation
    (s : VaultState)
    (resId : Nat)
    (isOperator : Bool)
    (now : Nat) :
    Except VaultError (VaultState × Nat) :=
  match s.reservations resId with
  | none => Except.error VaultError.reservationNotFound
  | some r =>
    if r.closed then
      Except.error VaultError.reservationAlreadyClosed
    else if !isOperator && now ≤ r.claimWindowEnd then
      Except.error VaultError.claimWindowStillOpen
    else if r.settledAmount > r.maxAmount then
      Except.error VaultError.insufficientReservedBalance
    else
      let refunded := r.maxAmount - r.settledAmount
      if refunded > s.reserved r.account r.asset || refunded > s.totalReserved r.asset then
        Except.error VaultError.insufficientReservedBalance
      else
        let r' : Reservation := { r with closed := true }
        Except.ok ({
          s with
          free := update2 s.free r.account r.asset (s.free r.account r.asset + refunded)
          reserved := update2 s.reserved r.account r.asset (s.reserved r.account r.asset - refunded)
          totalFree := update1 s.totalFree r.asset (s.totalFree r.asset + refunded)
          totalReserved := update1 s.totalReserved r.asset (s.totalReserved r.asset - refunded)
          reservations := update1 s.reservations resId (some r')
        }, refunded)

-- ---------------------------------------------------------------------------
-- Helper Simplification Lemmas
-- ---------------------------------------------------------------------------

private theorem update1_self {α : Type} (f : Nat → α) (k : Nat) (v : α) :
    update1 f k v k = v := by
  simp [update1]

private theorem update1_other {α : Type} (f : Nat → α) (k x : Nat) (v : α) (hne : x ≠ k) :
    update1 f k v x = f x := by
  have h : (x == k) = false := beq_false_of_ne hne
  simp [update1, h]

private theorem update2_self {α : Type} (f : Nat → Nat → α) (k1 k2 : Nat) (v : α) :
    update2 f k1 k2 v k1 k2 = v := by
  simp [update2]

private theorem update2_ne_first {α : Type} (f : Nat → Nat → α) (k1 k2 x y : Nat) (v : α)
    (hne : x ≠ k1) :
    update2 f k1 k2 v x y = f x y := by
  have h : (x == k1) = false := beq_false_of_ne hne
  simp [update2, h]

-- ---------------------------------------------------------------------------
-- 1. Exact 3-Bucket Conservation Theorems (0 sorrys)
-- ---------------------------------------------------------------------------

/-- Deposit increases total 3-bucket vault balance and account slice by exact `amount`
    while leaving other assets and other accounts untouched. -/
theorem deposit_conserves_three_buckets (s s' : VaultState) (acct asset amount : Nat)
    (hok : deposit s acct asset amount = Except.ok s') :
    totalVaultBalance s' asset = totalVaultBalance s asset + amount ∧
    accountThreeBucket s' acct asset = accountThreeBucket s acct asset + amount ∧
    (∀ otherAsset, otherAsset ≠ asset → totalVaultBalance s' otherAsset = totalVaultBalance s otherAsset) := by
  unfold deposit at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · cases hok
      refine ⟨?_, ?_, ?_⟩
      · simp only [totalVaultBalance, update1_self]
        omega
      · simp only [accountThreeBucket, update2_self]
        omega
      · intro otherAsset hne
        simp only [totalVaultBalance, update1_other _ _ _ _ hne]

/-- Withdrawal strictly conserves 3-bucket accounting (`post + amount = pre`) with zero underflow. -/
theorem withdraw_conserves_three_buckets (s s' : VaultState) (acct asset amount : Nat)
    (hok : withdraw s acct asset amount = Except.ok s') :
    totalVaultBalance s' asset + amount = totalVaultBalance s asset ∧
    accountThreeBucket s' acct asset + amount = accountThreeBucket s acct asset ∧
    s'.free acct asset + amount = s.free acct asset ∧
    (∀ otherAsset, otherAsset ≠ asset → totalVaultBalance s' otherAsset = totalVaultBalance s otherAsset) := by
  unfold withdraw at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · rename_i _ hbounds
      cases hok
      have hfree : amount ≤ s.free acct asset := by
        simp only [Bool.or_eq_true, decide_eq_true_eq, not_or] at hbounds
        omega
      have htot : amount ≤ s.totalFree asset := by
        simp only [Bool.or_eq_true, decide_eq_true_eq, not_or] at hbounds
        omega
      refine ⟨?_, ?_, ?_, ?_⟩
      · simp only [totalVaultBalance, update1_self]
        omega
      · simp only [accountThreeBucket, update2_self]
        omega
      · simp only [update2_self]
        omega
      · intro otherAsset hne
        simp only [totalVaultBalance, update1_other _ _ _ _ hne]

/-- Fee claim strictly conserves 3-bucket accounting (`post + amount = pre`) while never
    touching any customer's `free` or `reserved` balance or any other asset. -/
theorem claimFees_conserves_three_buckets (s s' : VaultState) (asset amount : Nat)
    (hok : claimFees s asset amount = Except.ok s') :
    totalVaultBalance s' asset + amount = totalVaultBalance s asset ∧
    s'.claimable asset + amount = s.claimable asset ∧
    (∀ u a, s'.free u a = s.free u a ∧ s'.reserved u a = s.reserved u a) ∧
    (∀ otherAsset, otherAsset ≠ asset → totalVaultBalance s' otherAsset = totalVaultBalance s otherAsset) := by
  unfold claimFees at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · rename_i _ hnotgt
      cases hok
      have hle : amount ≤ s.claimable asset := Nat.le_of_not_gt hnotgt
      refine ⟨?_, ?_, fun _ _ => ⟨rfl, rfl⟩, ?_⟩
      · simp only [totalVaultBalance, update1_self]
        omega
      · simp only [update1_self]
        omega
      · intro otherAsset hne
        simp only [totalVaultBalance, update1_other _ _ _ _ hne]

/-- Every accepted reservation meets both minimum durations and fits the contract clock. -/
theorem openReservation_timing
    (s s' : VaultState) (resId acct asset maxAmount expiry window now : Nat)
    (hok : openReservation s resId acct asset maxAmount expiry window now = Except.ok s') :
    300 ≤ window ∧ now + 300 ≤ expiry ∧ expiry + window < 2^64 := by
  unfold openReservation at hok
  split at hok
  · cases hok
  split at hok
  · cases hok
  split at hok
  · cases hok
  rename_i h
  unfold reservationTimingError at h
  split at h
  · exact False.elim (h _ rfl)
  split at h
  · exact False.elim (h _ rfl)
  split at h
  · exact False.elim (h _ rfl)
  omega

/-- Opening a bounded reservation strictly conserves all 3 buckets across every asset
    (`free -> reserved`, `claimable` untouched). -/
theorem openReservation_conserves_three_buckets
    (s s' : VaultState) (resId acct asset maxAmount expiry claimWindow now : Nat)
    (hok : openReservation s resId acct asset maxAmount expiry claimWindow now = Except.ok s') :
    (∀ a, totalVaultBalance s' a = totalVaultBalance s a) ∧
    accountThreeBucket s' acct asset = accountThreeBucket s acct asset ∧
    (∀ a, s'.claimable a = s.claimable a) := by
  unfold openReservation at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · split at hok
      · cases hok
      · cases hres : s.reservations resId with
        | some _ =>
          simp [hres] at hok
        | none =>
          simp only [hres] at hok
          split at hok
          · cases hok
          · rename_i hbounds
            cases hok
            have hfree : maxAmount ≤ s.free acct asset := by
              simp only [Bool.or_eq_true, decide_eq_true_eq, not_or] at hbounds
              omega
            have htot : maxAmount ≤ s.totalFree asset := by
              simp only [Bool.or_eq_true, decide_eq_true_eq, not_or] at hbounds
              omega
            refine ⟨?_, ?_, ?_⟩
            · intro a
              by_cases ha : a = asset
              · subst ha
                simp only [totalVaultBalance, update1_self]
                omega
              · simp only [totalVaultBalance, update1_other _ _ _ _ ha]
            · simp only [accountThreeBucket, update2_self]
              omega
            · intro a
              rfl

/-- Opening a reservation for `acct` never mutates any other account's `free` or `reserved` balance. -/
theorem openReservation_other_accounts_unchanged
    (s s' : VaultState) (resId acct other asset a maxAmount expiry claimWindow now : Nat)
    (hne : other ≠ acct)
    (hok : openReservation s resId acct asset maxAmount expiry claimWindow now = Except.ok s') :
    s'.free other a = s.free other a ∧ s'.reserved other a = s.reserved other a := by
  unfold openReservation at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · split at hok
      · cases hok
      · cases hres : s.reservations resId with
        | some _ =>
          simp [hres] at hok
        | none =>
          simp only [hres] at hok
          split at hok
          · cases hok
          · cases hok
            exact ⟨update2_ne_first _ _ _ _ _ _ hne, update2_ne_first _ _ _ _ _ _ hne⟩

/-- Monotonic cumulative settlement strictly conserves all 3 buckets across every asset
    (`reserved -> claimable`, `free` completely untouched). -/
theorem settleCumulative_conserves_three_buckets
    (s s' : VaultState) (resId newCum now delta : Nat)
    (hok : settleCumulative s resId newCum now = Except.ok (s', delta)) :
    (∀ a, totalVaultBalance s' a = totalVaultBalance s a) ∧
    (∀ u a, s'.free u a = s.free u a) ∧
    (∀ r, s.reservations resId = some r →
      accountThreeBucket s' r.account r.asset = accountThreeBucket s r.account r.asset) := by
  unfold settleCumulative at hok
  cases hres : s.reservations resId with
  | none =>
    simp [hres] at hok
  | some r =>
    simp only [hres] at hok
    split at hok
    · cases hok
    · split at hok
      · cases hok
      · split at hok
        · cases hok
        · split at hok
          · cases hok
          · split at hok
            · cases hok
              refine ⟨fun _ => rfl, fun _ _ => rfl, fun _ _ => rfl⟩
            · split at hok
              · cases hok
              · rename_i hbounds
                cases hok
                have hresBound : newCum - r.settledAmount ≤ s.reserved r.account r.asset := by
                  simp only [Bool.or_eq_true, decide_eq_true_eq, not_or] at hbounds
                  omega
                have htotBound : newCum - r.settledAmount ≤ s.totalReserved r.asset := by
                  simp only [Bool.or_eq_true, decide_eq_true_eq, not_or] at hbounds
                  omega
                refine ⟨?_, fun _ _ => rfl, ?_⟩
                · intro a
                  by_cases ha : a = r.asset
                  · subst ha
                    simp only [totalVaultBalance, update1_self]
                    omega
                  · simp only [totalVaultBalance, update1_other _ _ _ _ ha]
                · intro r0 hr0
                  have heq : r = r0 := Option.some.inj hr0
                  subst heq
                  simp only [accountThreeBucket, update2_self, update1_self]
                  omega

/-- Closing a reservation (early by operator OR permissionlessly post-expiry) strictly conserves
    all 3 buckets across every asset (`reserved -> free`, `claimable` untouched). -/
theorem closeReservation_conserves_three_buckets
    (s s' : VaultState) (resId : Nat) (isOperator : Bool) (now refunded : Nat)
    (hok : closeReservation s resId isOperator now = Except.ok (s', refunded)) :
    (∀ a, totalVaultBalance s' a = totalVaultBalance s a) ∧
    (∀ a, s'.claimable a = s.claimable a) ∧
    (∀ r, s.reservations resId = some r →
      accountThreeBucket s' r.account r.asset = accountThreeBucket s r.account r.asset) := by
  unfold closeReservation at hok
  cases hres : s.reservations resId with
  | none =>
    simp [hres] at hok
  | some r =>
    simp only [hres] at hok
    split at hok
    · cases hok
    · split at hok
      · cases hok
      · split at hok
        · cases hok
        · split at hok
          · cases hok
          · rename_i hbounds
            cases hok
            have hresBound : r.maxAmount - r.settledAmount ≤ s.reserved r.account r.asset := by
              simp only [Bool.or_eq_true, decide_eq_true_eq, not_or] at hbounds
              omega
            have htotBound : r.maxAmount - r.settledAmount ≤ s.totalReserved r.asset := by
              simp only [Bool.or_eq_true, decide_eq_true_eq, not_or] at hbounds
              omega
            refine ⟨?_, fun _ => rfl, ?_⟩
            · intro a
              by_cases ha : a = r.asset
              · subst ha
                simp only [totalVaultBalance, update1_self]
                omega
              · simp only [totalVaultBalance, update1_other _ _ _ _ ha]
            · intro r0 hr0
              have heq : r = r0 := Option.some.inj hr0
              subst heq
              simp only [accountThreeBucket, update2_self]
              omega

-- ---------------------------------------------------------------------------
-- 2. Withdrawal Safety & Non-Interference Theorems
-- ---------------------------------------------------------------------------

/-- User withdrawals NEVER mutate `reserved`, `totalReserved`, or `claimable` for any account/asset. -/
theorem withdraw_never_touches_reserved_or_claimable
    (s s' : VaultState) (acct asset amount : Nat)
    (hok : withdraw s acct asset amount = Except.ok s') :
    (∀ u a, s'.reserved u a = s.reserved u a) ∧
    (∀ a, s'.totalReserved a = s.totalReserved a) ∧
    (∀ a, s'.claimable a = s.claimable a) := by
  unfold withdraw at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · cases hok
      exact ⟨fun _ _ => rfl, fun _ => rfl, fun _ => rfl⟩

/-- Withdrawing strictly more than `free(acct, asset)` is unconditionally rejected (cannot steal reserves). -/
theorem withdraw_overdraft_rejected (s : VaultState) (acct asset amount : Nat)
    (hpos : amount > 0) (hover : amount > s.free acct asset) :
    withdraw s acct asset amount = Except.error VaultError.insufficientFreeBalance := by
  have hnz : (amount == 0) = false := beq_false_of_ne (Nat.ne_of_gt hpos)
  have hor : (decide (amount > s.free acct asset) || decide (amount > s.totalFree asset)) = true := by
    simp [hover]
  unfold withdraw
  simp [hnz, hor]

/-- Withdrawing for `acct` never mutates any other account's `free` or `reserved` balance. -/
theorem withdraw_other_accounts_unchanged
    (s s' : VaultState) (acct other asset a amount : Nat) (hne : other ≠ acct)
    (hok : withdraw s acct asset amount = Except.ok s') :
    s'.free other a = s.free other a ∧ s'.reserved other a = s.reserved other a := by
  unfold withdraw at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · cases hok
      exact ⟨update2_ne_first _ _ _ _ _ _ hne, rfl⟩

-- ---------------------------------------------------------------------------
-- 3. Monotonic Cumulative Settlement & Cap Enforcement Theorems
-- ---------------------------------------------------------------------------

/-- Cumulative settlement exceeding `r.maxAmount` is unconditionally rejected. -/
theorem settleCumulative_exceeds_max_rejected
    (s : VaultState) (resId newCum now : Nat) (r : Reservation)
    (hres : s.reservations resId = some r)
    (hopen : r.closed = false)
    (hinWindow : now ≤ r.claimWindowEnd)
    (hexceed : newCum > r.maxAmount) :
    settleCumulative s resId newCum now = Except.error VaultError.exceedsReservationMax := by
  have hnotAfter : ¬ (now > r.claimWindowEnd) := Nat.not_lt.mpr hinWindow
  unfold settleCumulative
  simp [hres, hopen, hnotAfter, hexceed]

/-- Decreasing cumulative settlement (`newCum < r.settledAmount`) is unconditionally rejected. -/
theorem settleCumulative_decreasing_rejected
    (s : VaultState) (resId newCum now : Nat) (r : Reservation)
    (hres : s.reservations resId = some r)
    (hopen : r.closed = false)
    (hinWindow : now ≤ r.claimWindowEnd)
    (hleMax : newCum ≤ r.maxAmount)
    (hlt : newCum < r.settledAmount) :
    settleCumulative s resId newCum now = Except.error VaultError.nonMonotonicSettlement := by
  have hnotAfter : ¬ (now > r.claimWindowEnd) := Nat.not_lt.mpr hinWindow
  have hnotOver : ¬ (newCum > r.maxAmount) := Nat.not_lt.mpr hleMax
  unfold settleCumulative
  simp [hres, hopen, hnotAfter, hnotOver, hlt]

/-- Operator cannot settle after `r.claimWindowEnd` has elapsed. -/
theorem settleCumulative_after_window_rejected
    (s : VaultState) (resId newCum now : Nat) (r : Reservation)
    (hres : s.reservations resId = some r)
    (hopen : r.closed = false)
    (hafter : now > r.claimWindowEnd) :
    settleCumulative s resId newCum now = Except.error VaultError.claimWindowClosed := by
  unfold settleCumulative
  simp [hres, hopen, hafter]

/-- Equal-amount replay (`newCum = r.settledAmount`) is an exact zero-delta idempotent no-op. -/
theorem settleCumulative_equal_replay_noop
    (s : VaultState) (resId now : Nat) (r : Reservation)
    (hres : s.reservations resId = some r)
    (hopen : r.closed = false)
    (hinWindow : now ≤ r.claimWindowEnd)
    (hvalid : r.settledAmount ≤ r.maxAmount) :
    settleCumulative s resId r.settledAmount now = Except.ok (s, 0) := by
  have hnotAfter : ¬ (now > r.claimWindowEnd) := Nat.not_lt.mpr hinWindow
  have hnotOver : ¬ (r.settledAmount > r.maxAmount) := Nat.not_lt.mpr hvalid
  have hnotLt : ¬ (r.settledAmount < r.settledAmount) := Nat.lt_irrefl _
  unfold settleCumulative
  simp [hres, hopen, hnotAfter, hnotOver, hnotLt]

/-- After any successful settlement to `newCum`, replaying `newCum` within the claim window
    returns `(s', 0)` with zero additional charge. -/
theorem settleCumulative_succeeds_then_replay_noop
    (s s' : VaultState) (resId newCum now now' delta : Nat) (r : Reservation)
    (hres : s.reservations resId = some r)
    (hwin' : now' ≤ r.claimWindowEnd)
    (hok : settleCumulative s resId newCum now = Except.ok (s', delta)) :
    settleCumulative s' resId newCum now' = Except.ok (s', 0) := by
  unfold settleCumulative at hok
  simp only [hres] at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · split at hok
      · cases hok
      · split at hok
        · cases hok
        · split at hok
          · rename_i hopen _ hnotOver _ heq
            cases hok
            have hclosedFalse : r.closed = false := by cases hc : r.closed <;> simp_all
            have hEqNat : newCum = r.settledAmount := beq_iff_eq.mp heq
            have hleMax : r.settledAmount ≤ r.maxAmount := by omega
            subst hEqNat
            exact settleCumulative_equal_replay_noop s resId now' r hres hclosedFalse hwin' hleMax
          · split at hok
            · cases hok
            · rename_i hopen _ hnotOver _ _ _
              cases hok
              have hclosedFalse : r.closed = false := by cases hc : r.closed <;> simp_all
              have hleMax : newCum ≤ r.maxAmount := Nat.le_of_not_gt hnotOver
              have hnotAfter' : ¬ (now' > r.claimWindowEnd) := Nat.not_lt.mpr hwin'
              have hnotLt : ¬ (newCum < newCum) := Nat.lt_irrefl _
              unfold settleCumulative
              simp [update1_self, hclosedFalse, hnotAfter', hnotOver, hnotLt]

/-- Settling a reservation never mutates any other account's `free` or `reserved` balance. -/
theorem settleCumulative_other_accounts_unchanged
    (s s' : VaultState) (resId newCum now delta other a : Nat) (r : Reservation)
    (hres : s.reservations resId = some r)
    (hne : other ≠ r.account)
    (hok : settleCumulative s resId newCum now = Except.ok (s', delta)) :
    s'.free other a = s.free other a ∧ s'.reserved other a = s.reserved other a := by
  unfold settleCumulative at hok
  simp only [hres] at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · split at hok
      · cases hok
      · split at hok
        · cases hok
        · split at hok
          · cases hok
            exact ⟨rfl, rfl⟩
          · split at hok
            · cases hok
            · cases hok
              exact ⟨rfl, update2_ne_first _ _ _ _ _ _ hne⟩

-- ---------------------------------------------------------------------------
-- 4. Permissionless Post-Expiry Reclaim & Non-Interference Theorems
-- ---------------------------------------------------------------------------

/-- Non-operator cannot close or reclaim a reservation at or before `claimWindowEnd`. -/
theorem closeReservation_non_operator_before_window_rejected
    (s : VaultState) (resId now : Nat) (r : Reservation)
    (hres : s.reservations resId = some r)
    (hopen : r.closed = false)
    (hbefore : now ≤ r.claimWindowEnd) :
    closeReservation s resId false now = Except.error VaultError.claimWindowStillOpen := by
  unfold closeReservation
  simp [hres, hopen, hbefore]

/-- Permissionless reclaim (`isOperator = false`) strictly after `claimWindowEnd` succeeds
    when the remainder is within both reserved balances, returns exact `maxAmount - settledAmount` to `free`, preserves total
    3-bucket conservation, and leaves all other accounts completely unchanged.
    `ReservationBacking.reachable_reclaim_succeeds` discharges the balance hypotheses. -/
theorem closeReservation_permissionless_reclaim_after_window
    (s : VaultState) (resId now : Nat) (r : Reservation)
    (hres : s.reservations resId = some r)
    (hopen : r.closed = false)
    (hafter : now > r.claimWindowEnd)
    (hvalid : r.settledAmount ≤ r.maxAmount)
    (hresBound : r.maxAmount - r.settledAmount ≤ s.reserved r.account r.asset)
    (htotBound : r.maxAmount - r.settledAmount ≤ s.totalReserved r.asset) :
    ∃ s',
      closeReservation s resId false now = Except.ok (s', r.maxAmount - r.settledAmount) ∧
      s'.free r.account r.asset = s.free r.account r.asset + (r.maxAmount - r.settledAmount) ∧
      s'.reserved r.account r.asset = s.reserved r.account r.asset - (r.maxAmount - r.settledAmount) ∧
      totalVaultBalance s' r.asset = totalVaultBalance s r.asset ∧
      (∀ other a, other ≠ r.account →
        s'.free other a = s.free other a ∧ s'.reserved other a = s.reserved other a) := by
  have hnotLe : ¬ (now ≤ r.claimWindowEnd) := Nat.not_le.mpr hafter
  have hnotOver : ¬ (r.settledAmount > r.maxAmount) := Nat.not_lt.mpr hvalid
  have hnotRes : ¬ (r.maxAmount - r.settledAmount > s.reserved r.account r.asset) := Nat.not_lt.mpr hresBound
  have hnotTot : ¬ (r.maxAmount - r.settledAmount > s.totalReserved r.asset) := Nat.not_lt.mpr htotBound
  refine ⟨{
    s with
    free := update2 s.free r.account r.asset (s.free r.account r.asset + (r.maxAmount - r.settledAmount))
    reserved := update2 s.reserved r.account r.asset (s.reserved r.account r.asset - (r.maxAmount - r.settledAmount))
    totalFree := update1 s.totalFree r.asset (s.totalFree r.asset + (r.maxAmount - r.settledAmount))
    totalReserved := update1 s.totalReserved r.asset (s.totalReserved r.asset - (r.maxAmount - r.settledAmount))
    reservations := update1 s.reservations resId (some { r with closed := true })
  }, ?_, ?_, ?_, ?_, ?_⟩
  · unfold closeReservation
    simp [hres, hopen, hnotLe, hnotOver, hnotRes, hnotTot]
  · simp [update2_self]
  · simp [update2_self]
  · simp only [totalVaultBalance, update1_self]
    omega
  · intro other a hne
    exact ⟨update2_ne_first _ _ _ _ _ _ hne, update2_ne_first _ _ _ _ _ _ hne⟩

/-- Closing any reservation never mutates any other account's `free` or `reserved` balances. -/
theorem closeReservation_other_accounts_unchanged
    (s s' : VaultState) (resId : Nat) (isOperator : Bool) (now refunded other a : Nat) (r : Reservation)
    (hres : s.reservations resId = some r)
    (hne : other ≠ r.account)
    (hok : closeReservation s resId isOperator now = Except.ok (s', refunded)) :
    s'.free other a = s.free other a ∧ s'.reserved other a = s.reserved other a := by
  unfold closeReservation at hok
  simp only [hres] at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · split at hok
      · cases hok
      · split at hok
        · cases hok
        · cases hok
          exact ⟨update2_ne_first _ _ _ _ _ _ hne, update2_ne_first _ _ _ _ _ _ hne⟩

-- ---------------------------------------------------------------------------
-- 5. Account Standing Theorems
-- ---------------------------------------------------------------------------

/-- Any successful deposit upgrades a non-enterprise account to Paid standing (1). -/
theorem deposit_upgrades_standing_to_paid (s s' : VaultState) (acct asset amount : Nat)
    (hnonEnt : s.enterprise acct = false)
    (hok : deposit s acct asset amount = Except.ok s') :
    standingOf s' acct = 1 := by
  unfold deposit at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · cases hok
      simp [standingOf, hnonEnt, update1_self]

/-- Enterprise accounts always report standing 2 regardless of deposits or balances. -/
theorem enterprise_standing_always_two (s : VaultState) (acct : Nat)
    (hent : s.enterprise acct = true) :
    standingOf s acct = 2 := by
  simp [standingOf, hent]

-- ---------------------------------------------------------------------------
-- 6. Explicit External-Asset-Balance Solvency Model & Theorems (Astra H6)
-- ---------------------------------------------------------------------------

/-- Extended vault state pairing internal 3-bucket accounting (`VaultState`) with external
    on-chain asset balances:
    - `vaultAssetBalance asset` mirrors `address(this).balance` / `IERC20(asset).balanceOf(address(this))`
    - `recipientBalance acct asset` mirrors `IERC20(asset).balanceOf(acct)` -/
structure SolvencyState where
  vault : VaultState
  vaultAssetBalance : Nat → Nat
  recipientBalance : Nat → Nat → Nat

/-- Empty initial vault state with zero internal and external balances across all assets. -/
def initialSolvency (supportedAssets enterprises : List Nat) : SolvencyState :=
  { vault := {
      free := fun _ _ => 0
      reserved := fun _ _ => 0
      totalFree := fun _ => 0
      totalReserved := fun _ => 0
      claimable := fun _ => 0
      hasPaidHistory := fun _ => false
      enterprise := fun u => enterprises.contains u
      supportedAsset := fun a => supportedAssets.contains a
      reservations := fun _ => none
    }
    vaultAssetBalance := fun _ => 0
    recipientBalance := fun _ _ => 0 }

/-- External-to-internal 3-bucket solvency invariant for a single asset:
    `vaultAssetBalance(asset) = totalFree(asset) + totalReserved(asset) + claimable(asset)`. -/
def SolvencyInvariant (st : SolvencyState) (asset : Nat) : Prop :=
  st.vaultAssetBalance asset =
    st.vault.totalFree asset + st.vault.totalReserved asset + st.vault.claimable asset

/-- Global external solvency invariant holding simultaneously across every asset. -/
def AllAssetsSolvent (st : SolvencyState) : Prop :=
  ∀ asset, SolvencyInvariant st asset

/-- Balance-checked deposit mirroring `_depositToken`:
    requires exact external vault balance delta `actualReceived == amount`, rejecting
    fee-on-transfer or rebasing tokens with `VaultError.feeOnTransferNotSupported`. -/
def depositChecked
    (st : SolvencyState)
    (acct asset amount actualReceived : Nat) :
    Except VaultError SolvencyState :=
  if actualReceived != amount then
    Except.error VaultError.feeOnTransferNotSupported
  else
    match deposit st.vault acct asset amount with
    | Except.error e => Except.error e
    | Except.ok v' =>
      Except.ok {
        st with
        vault := v'
        vaultAssetBalance := update1 st.vaultAssetBalance asset (st.vaultAssetBalance asset + actualReceived)
      }

/-- Balance-checked withdrawal mirroring `withdraw` + `_transferOut` (Astra H6):
    - Rejects self-recipient (`isSelfRecipient = true`) with `VaultError.invalidRecipient`.
    - Measures BOTH vault balance delta (`actualVaultDebit == amount`) AND recipient balance
      delta (`actualRecipientCredit == amount`), rejecting sender-fee and recipient-fee tokens
      with `VaultError.feeOnTransferNotSupported`. -/
def withdrawChecked
    (st : SolvencyState)
    (acct asset amount actualVaultDebit actualRecipientCredit : Nat)
    (isSelfRecipient : Bool) :
    Except VaultError SolvencyState :=
  if isSelfRecipient then
    Except.error VaultError.invalidRecipient
  else if actualVaultDebit != amount || actualRecipientCredit != amount then
    Except.error VaultError.feeOnTransferNotSupported
  else if actualVaultDebit > st.vaultAssetBalance asset then
    Except.error VaultError.feeOnTransferNotSupported
  else
    match withdraw st.vault acct asset amount with
    | Except.error e => Except.error e
    | Except.ok v' =>
      Except.ok {
        st with
        vault := v'
        vaultAssetBalance := update1 st.vaultAssetBalance asset (st.vaultAssetBalance asset - actualVaultDebit)
        recipientBalance := update2 st.recipientBalance acct asset (st.recipientBalance acct asset + actualRecipientCredit)
      }

/-- Balance-checked fee claim mirroring `claimFees` / `claimFeesAmount` + `_transferOut` (Astra H6):
    - Rejects self-recipient (`isSelfRecipient = true`) with `VaultError.invalidRecipient`.
    - Measures BOTH vault balance delta (`actualVaultDebit == amount`) AND recipient balance
      delta (`actualRecipientCredit == amount`), rejecting sender-fee and recipient-fee tokens
      with `VaultError.feeOnTransferNotSupported`. -/
def claimFeesChecked
    (st : SolvencyState)
    (recipient asset amount actualVaultDebit actualRecipientCredit : Nat)
    (isSelfRecipient : Bool) :
    Except VaultError SolvencyState :=
  if isSelfRecipient then
    Except.error VaultError.invalidRecipient
  else if actualVaultDebit != amount || actualRecipientCredit != amount then
    Except.error VaultError.feeOnTransferNotSupported
  else if actualVaultDebit > st.vaultAssetBalance asset then
    Except.error VaultError.feeOnTransferNotSupported
  else
    match claimFees st.vault asset amount with
    | Except.error e => Except.error e
    | Except.ok v' =>
      Except.ok {
        st with
        vault := v'
        vaultAssetBalance := update1 st.vaultAssetBalance asset (st.vaultAssetBalance asset - actualVaultDebit)
        recipientBalance := update2 st.recipientBalance recipient asset (st.recipientBalance recipient asset + actualRecipientCredit)
      }

/-- Lift `openReservation` onto `SolvencyState` (pure internal bucket transfer, external balances unchanged). -/
def openReservationChecked
    (st : SolvencyState)
    (resId acct asset maxAmount expiry claimWindowSeconds now : Nat) :
    Except VaultError SolvencyState :=
  match openReservation st.vault resId acct asset maxAmount expiry claimWindowSeconds now with
  | Except.error e => Except.error e
  | Except.ok v' => Except.ok { st with vault := v' }

/-- Lift `settleCumulative` onto `SolvencyState` (pure internal bucket transfer, external balances unchanged). -/
def settleCumulativeChecked
    (st : SolvencyState)
    (resId newCumulative now : Nat) :
    Except VaultError (SolvencyState × Nat) :=
  match settleCumulative st.vault resId newCumulative now with
  | Except.error e => Except.error e
  | Except.ok (v', delta) => Except.ok ({ st with vault := v' }, delta)

/-- Lift `closeReservation` onto `SolvencyState` (pure internal bucket transfer, external balances unchanged). -/
def closeReservationChecked
    (st : SolvencyState)
    (resId : Nat)
    (isOperator : Bool)
    (now : Nat) :
    Except VaultError (SolvencyState × Nat) :=
  match closeReservation st.vault resId isOperator now with
  | Except.error e => Except.error e
  | Except.ok (v', refunded) => Except.ok ({ st with vault := v' }, refunded)

/-- Unified action type over all external-balance-checked vault transitions. -/
inductive CheckedVaultAction where
  | deposit (acct asset amount actualReceived : Nat)
  | withdraw (acct asset amount actualVaultDebit actualRecipientCredit : Nat) (isSelfRecipient : Bool)
  | claimFees (recipient asset amount actualVaultDebit actualRecipientCredit : Nat) (isSelfRecipient : Bool)
  | openReservation (resId acct asset maxAmount expiry claimWindowSeconds now : Nat)
  | settleCumulative (resId newCumulative now : Nat)
  | closeReservation (resId : Nat) (isOperator : Bool) (now : Nat)
  deriving DecidableEq, Repr

/-- Single balance-checked vault step. -/
def stepChecked (st : SolvencyState) : CheckedVaultAction → Except VaultError SolvencyState
  | CheckedVaultAction.deposit acct asset amount actualReceived =>
    depositChecked st acct asset amount actualReceived
  | CheckedVaultAction.withdraw acct asset amount debit credit isSelf =>
    withdrawChecked st acct asset amount debit credit isSelf
  | CheckedVaultAction.claimFees recipient asset amount debit credit isSelf =>
    claimFeesChecked st recipient asset amount debit credit isSelf
  | CheckedVaultAction.openReservation resId acct asset maxAmount expiry win now =>
    openReservationChecked st resId acct asset maxAmount expiry win now
  | CheckedVaultAction.settleCumulative resId newCum now =>
    match settleCumulativeChecked st resId newCum now with
    | Except.error e => Except.error e
    | Except.ok (st', _) => Except.ok st'
  | CheckedVaultAction.closeReservation resId isOp now =>
    match closeReservationChecked st resId isOp now with
    | Except.error e => Except.error e
    | Except.ok (st', _) => Except.ok st'

/-- Execute a finite trace of balance-checked vault actions (reverted actions leave state unchanged,
    mirroring atomic EVM transaction revert semantics). -/
def runTraceChecked : SolvencyState → List CheckedVaultAction → SolvencyState
  | st, [] => st
  | st, act :: rest =>
    match stepChecked st act with
    | Except.ok st' => runTraceChecked st' rest
    | Except.error _ => runTraceChecked st rest

/-- The empty initial vault is globally solvent across every asset. -/
theorem initialSolvency_is_solvent (supportedAssets enterprises : List Nat) :
    AllAssetsSolvent (initialSolvency supportedAssets enterprises) := by
  intro asset
  simp [SolvencyInvariant, initialSolvency]

/-- Any incoming fee-on-transfer deposit (`actualReceived ≠ amount`) is unconditionally rejected. -/
theorem depositChecked_rejects_fee_on_transfer
    (st : SolvencyState) (acct asset amount actualReceived : Nat)
    (hne : actualReceived ≠ amount) :
    depositChecked st acct asset amount actualReceived = Except.error VaultError.feeOnTransferNotSupported := by
  have hb : (actualReceived != amount) = true := bne_iff_ne.mpr hne
  unfold depositChecked
  simp [hb]

/-- Balance-checked deposits preserve `vaultAssetBalance = totalFree + totalReserved + claimable`
    for every asset. -/
theorem depositChecked_preserves_solvency
    (st st' : SolvencyState) (acct asset amount actualReceived : Nat)
    (hsolv : AllAssetsSolvent st)
    (hok : depositChecked st acct asset amount actualReceived = Except.ok st') :
    AllAssetsSolvent st' := by
  unfold depositChecked at hok
  split at hok
  · cases hok
  · rename_i hnotNe
    have heqRecv : actualReceived = amount := by
      simp only [bne_iff_ne, ne_eq, Decidable.not_not] at hnotNe
      exact hnotNe
    cases hdep : deposit st.vault acct asset amount with
    | error e => simp [hdep] at hok
    | ok v' =>
      simp only [hdep] at hok
      cases hok
      have hcons := deposit_conserves_three_buckets st.vault v' acct asset amount hdep
      intro a
      unfold SolvencyInvariant
      by_cases ha : a = asset
      · subst ha
        have hpre : st.vaultAssetBalance a = totalVaultBalance st.vault a := hsolv a
        have hpost : totalVaultBalance v' a = totalVaultBalance st.vault a + amount := hcons.1
        simp only [update1_self, heqRecv]
        unfold totalVaultBalance at hpre hpost
        omega
      · have hpre : st.vaultAssetBalance a = totalVaultBalance st.vault a := hsolv a
        have hother : totalVaultBalance v' a = totalVaultBalance st.vault a := hcons.2.2 a ha
        simp only [update1_other _ _ _ _ ha]
        unfold totalVaultBalance at hpre hother
        omega

/-- Self-recipient withdrawal (`recipient == address(this)`) is unconditionally rejected. -/
theorem withdrawChecked_rejects_self_recipient
    (st : SolvencyState) (acct asset amount debit credit : Nat) :
    withdrawChecked st acct asset amount debit credit true = Except.error VaultError.invalidRecipient := by
  rfl

/-- Any outgoing sender-fee (`actualVaultDebit ≠ amount`) or recipient-fee (`actualRecipientCredit ≠ amount`)
    ERC-20 withdrawal is unconditionally rejected with `feeOnTransferNotSupported`. -/
theorem withdrawChecked_rejects_fee_on_transfer
    (st : SolvencyState) (acct asset amount debit credit : Nat)
    (hfot : debit ≠ amount ∨ credit ≠ amount) :
    withdrawChecked st acct asset amount debit credit false =
      Except.error VaultError.feeOnTransferNotSupported := by
  have hor : (debit != amount || credit != amount) = true := by
    cases hfot with
    | inl hd => simp [bne_iff_ne.mpr hd]
    | inr hc => simp [bne_iff_ne.mpr hc]
  unfold withdrawChecked
  simp [hor]

/-- Balance-checked withdrawals preserve `vaultAssetBalance = totalFree + totalReserved + claimable`
    for every asset. -/
theorem withdrawChecked_preserves_solvency
    (st st' : SolvencyState) (acct asset amount debit credit : Nat) (isSelf : Bool)
    (hsolv : AllAssetsSolvent st)
    (hok : withdrawChecked st acct asset amount debit credit isSelf = Except.ok st') :
    AllAssetsSolvent st' := by
  unfold withdrawChecked at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · rename_i hnotSelf hnotFot
      split at hok
      · cases hok
      · rename_i hnotOver
        have hdebitEq : debit = amount := by
          simp only [Bool.or_eq_true, bne_iff_ne, not_or, Decidable.not_not] at hnotFot
          exact hnotFot.1
        have hdebitLe : debit ≤ st.vaultAssetBalance asset := Nat.le_of_not_gt hnotOver
        cases hw : withdraw st.vault acct asset amount with
        | error e => simp [hw] at hok
        | ok v' =>
          simp only [hw] at hok
          cases hok
          have hcons := withdraw_conserves_three_buckets st.vault v' acct asset amount hw
          intro a
          unfold SolvencyInvariant
          by_cases ha : a = asset
          · subst ha
            have hpre : st.vaultAssetBalance a = totalVaultBalance st.vault a := hsolv a
            have hpost : totalVaultBalance v' a + amount = totalVaultBalance st.vault a := hcons.1
            simp only [update1_self]
            unfold totalVaultBalance at hpre hpost
            omega
          · have hpre : st.vaultAssetBalance a = totalVaultBalance st.vault a := hsolv a
            have hother : totalVaultBalance v' a = totalVaultBalance st.vault a := hcons.2.2.2 a ha
            simp only [update1_other _ _ _ _ ha]
            unfold totalVaultBalance at hpre hother
            omega

/-- Self-recipient fee claim (`recipient == address(this)`) is unconditionally rejected. -/
theorem claimFeesChecked_rejects_self_recipient
    (st : SolvencyState) (recipient asset amount debit credit : Nat) :
    claimFeesChecked st recipient asset amount debit credit true = Except.error VaultError.invalidRecipient := by
  rfl

/-- Any outgoing sender-fee (`actualVaultDebit ≠ amount`) or recipient-fee (`actualRecipientCredit ≠ amount`)
    ERC-20 fee claim is unconditionally rejected with `feeOnTransferNotSupported`. -/
theorem claimFeesChecked_rejects_fee_on_transfer
    (st : SolvencyState) (recipient asset amount debit credit : Nat)
    (hfot : debit ≠ amount ∨ credit ≠ amount) :
    claimFeesChecked st recipient asset amount debit credit false =
      Except.error VaultError.feeOnTransferNotSupported := by
  have hor : (debit != amount || credit != amount) = true := by
    cases hfot with
    | inl hd => simp [bne_iff_ne.mpr hd]
    | inr hc => simp [bne_iff_ne.mpr hc]
  unfold claimFeesChecked
  simp [hor]

/-- Balance-checked fee claims preserve `vaultAssetBalance = totalFree + totalReserved + claimable`
    for every asset. -/
theorem claimFeesChecked_preserves_solvency
    (st st' : SolvencyState) (recipient asset amount debit credit : Nat) (isSelf : Bool)
    (hsolv : AllAssetsSolvent st)
    (hok : claimFeesChecked st recipient asset amount debit credit isSelf = Except.ok st') :
    AllAssetsSolvent st' := by
  unfold claimFeesChecked at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · rename_i hnotSelf hnotFot
      split at hok
      · cases hok
      · rename_i hnotOver
        have hdebitEq : debit = amount := by
          simp only [Bool.or_eq_true, bne_iff_ne, not_or, Decidable.not_not] at hnotFot
          exact hnotFot.1
        have hdebitLe : debit ≤ st.vaultAssetBalance asset := Nat.le_of_not_gt hnotOver
        cases hc : claimFees st.vault asset amount with
        | error e => simp [hc] at hok
        | ok v' =>
          simp only [hc] at hok
          cases hok
          have hcons := claimFees_conserves_three_buckets st.vault v' asset amount hc
          intro a
          unfold SolvencyInvariant
          by_cases ha : a = asset
          · subst ha
            have hpre : st.vaultAssetBalance a = totalVaultBalance st.vault a := hsolv a
            have hpost : totalVaultBalance v' a + amount = totalVaultBalance st.vault a := hcons.1
            simp only [update1_self]
            unfold totalVaultBalance at hpre hpost
            omega
          · have hpre : st.vaultAssetBalance a = totalVaultBalance st.vault a := hsolv a
            have hother : totalVaultBalance v' a = totalVaultBalance st.vault a := hcons.2.2.2 a ha
            simp only [update1_other _ _ _ _ ha]
            unfold totalVaultBalance at hpre hother
            omega

/-- Opening a reservation preserves global external-asset-balance solvency. -/
theorem openReservationChecked_preserves_solvency
    (st st' : SolvencyState) (resId acct asset maxAmount expiry win now : Nat)
    (hsolv : AllAssetsSolvent st)
    (hok : openReservationChecked st resId acct asset maxAmount expiry win now = Except.ok st') :
    AllAssetsSolvent st' := by
  unfold openReservationChecked at hok
  cases ho : openReservation st.vault resId acct asset maxAmount expiry win now with
  | error e => simp [ho] at hok
  | ok v' =>
    simp only [ho] at hok
    cases hok
    have hcons := (openReservation_conserves_three_buckets st.vault v' resId acct asset maxAmount expiry win now ho).1
    intro a
    unfold SolvencyInvariant
    dsimp only
    have hpre : st.vaultAssetBalance a = totalVaultBalance st.vault a := hsolv a
    have hpost : totalVaultBalance v' a = totalVaultBalance st.vault a := hcons a
    unfold totalVaultBalance at hpre hpost
    omega

/-- Monotonic cumulative settlement preserves global external-asset-balance solvency. -/
theorem settleCumulativeChecked_preserves_solvency
    (st st' : SolvencyState) (resId newCum now delta : Nat)
    (hsolv : AllAssetsSolvent st)
    (hok : settleCumulativeChecked st resId newCum now = Except.ok (st', delta)) :
    AllAssetsSolvent st' := by
  unfold settleCumulativeChecked at hok
  cases hs : settleCumulative st.vault resId newCum now with
  | error e => simp [hs] at hok
  | ok pair =>
    rcases pair with ⟨v', d⟩
    simp only [hs] at hok
    cases hok
    have hcons := (settleCumulative_conserves_three_buckets st.vault v' resId newCum now delta hs).1
    intro a
    unfold SolvencyInvariant
    dsimp only
    have hpre : st.vaultAssetBalance a = totalVaultBalance st.vault a := hsolv a
    have hpost : totalVaultBalance v' a = totalVaultBalance st.vault a := hcons a
    unfold totalVaultBalance at hpre hpost
    omega

/-- Closing or reclaiming a reservation preserves global external-asset-balance solvency. -/
theorem closeReservationChecked_preserves_solvency
    (st st' : SolvencyState) (resId : Nat) (isOp : Bool) (now refunded : Nat)
    (hsolv : AllAssetsSolvent st)
    (hok : closeReservationChecked st resId isOp now = Except.ok (st', refunded)) :
    AllAssetsSolvent st' := by
  unfold closeReservationChecked at hok
  cases hc : closeReservation st.vault resId isOp now with
  | error e => simp [hc] at hok
  | ok pair =>
    rcases pair with ⟨v', ref⟩
    simp only [hc] at hok
    cases hok
    have hcons := (closeReservation_conserves_three_buckets st.vault v' resId isOp now refunded hc).1
    intro a
    unfold SolvencyInvariant
    dsimp only
    have hpre : st.vaultAssetBalance a = totalVaultBalance st.vault a := hsolv a
    have hpost : totalVaultBalance v' a = totalVaultBalance st.vault a := hcons a
    unfold totalVaultBalance at hpre hpost
    omega

/-- Unified single-step solvency preservation theorem across all 6 balance-checked vault actions
    (deposit, withdraw, claimFees, openReservation, settleCumulative, closeReservation). -/
theorem stepChecked_preserves_solvency
    (st st' : SolvencyState) (act : CheckedVaultAction)
    (hsolv : AllAssetsSolvent st)
    (hok : stepChecked st act = Except.ok st') :
    AllAssetsSolvent st' := by
  cases act with
  | deposit acct asset amount actualReceived =>
    exact depositChecked_preserves_solvency st st' acct asset amount actualReceived hsolv hok
  | withdraw acct asset amount debit credit isSelf =>
    exact withdrawChecked_preserves_solvency st st' acct asset amount debit credit isSelf hsolv hok
  | claimFees recipient asset amount debit credit isSelf =>
    exact claimFeesChecked_preserves_solvency st st' recipient asset amount debit credit isSelf hsolv hok
  | openReservation resId acct asset maxAmount expiry win now =>
    exact openReservationChecked_preserves_solvency st st' resId acct asset maxAmount expiry win now hsolv hok
  | settleCumulative resId newCum now =>
    unfold stepChecked at hok
    cases hs : settleCumulativeChecked st resId newCum now with
    | error e => simp [hs] at hok
    | ok pair =>
      rcases pair with ⟨s1, d⟩
      simp only [hs] at hok
      cases hok
      exact settleCumulativeChecked_preserves_solvency st st' resId newCum now d hsolv hs
  | closeReservation resId isOp now =>
    unfold stepChecked at hok
    cases hc : closeReservationChecked st resId isOp now with
    | error e => simp [hc] at hok
    | ok pair =>
      rcases pair with ⟨s1, ref⟩
      simp only [hc] at hok
      cases hok
      exact closeReservationChecked_preserves_solvency st st' resId isOp now ref hsolv hc

/-- Inductive trace solvency theorem: starting from ANY solvent state (including `initialSolvency`),
    after ANY arbitrary finite sequence of balance-checked deposits, withdrawals, fee claims,
    reservations, settlements, and closes (including reverted adversarial fee-on-transfer attempts),
    `vaultAssetBalance asset = totalFree asset + totalReserved asset + claimable asset` holds
    for EVERY asset. -/
theorem traceChecked_preserves_solvency
    (st : SolvencyState) (actions : List CheckedVaultAction)
    (hsolv : AllAssetsSolvent st) :
    AllAssetsSolvent (runTraceChecked st actions) := by
  induction actions generalizing st with
  | nil => exact hsolv
  | cons act rest ih =>
    unfold runTraceChecked
    cases hstep : stepChecked st act with
    | error _ => exact ih st hsolv
    | ok st' => exact ih st' (stepChecked_preserves_solvency st st' act hsolv hstep)

end StaxFormal.BillingVault
