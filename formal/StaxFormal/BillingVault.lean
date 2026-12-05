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
  | invalidExpiry
  | reservationAlreadyExists
  | reservationNotFound
  | reservationAlreadyClosed
  | insufficientFreeBalance
  | insufficientReservedBalance
  | claimWindowClosed
  | claimWindowStillOpen
  | exceedsReservationMax
  | nonMonotonicSettlement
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

/-- Open a bounded per-job reservation moving `maxAmount` from `free` -> `reserved`. -/
def openReservation
    (s : VaultState)
    (resId acct asset maxAmount expiry claimWindowSeconds now : Nat) :
    Except VaultError VaultState :=
  if !s.supportedAsset asset then
    Except.error VaultError.unsupportedAsset
  else if maxAmount == 0 then
    Except.error VaultError.zeroAmount
  else if expiry ≤ now then
    Except.error VaultError.invalidExpiry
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
    s'.free acct asset + amount = s.free acct asset := by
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
      refine ⟨?_, ?_, ?_⟩
      · simp only [totalVaultBalance, update1_self]
        omega
      · simp only [accountThreeBucket, update2_self]
        omega
      · simp only [update2_self]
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
    unconditionally, returns exact `maxAmount - settledAmount` to `free`, preserves total
    3-bucket conservation, and leaves all other accounts completely unchanged. -/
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

end StaxFormal.BillingVault
