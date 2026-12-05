namespace StaxFormal.BillingVault

/-- Formal state model of `StaxBillingVault.sol` (Base prepaid ETH escrow). -/
structure VaultState where
  balances : Nat → Nat
  totalDeposited : Nat → Nat
  enterprise : Nat → Bool
  accruedFees : Nat
  settledReceipts : List Nat

inductive VaultError where
  | insufficientBalance
  | zeroAmount
  deriving DecidableEq, Repr

def updateFn {α : Type} (f : Nat → α) (key : Nat) (val : α) : Nat → α :=
  fun k => if k == key then val else f k

/-- Standing per Stax pricing model: 0 = New, 1 = Paid, 2 = Enterprise. -/
def standingOf (s : VaultState) (acct : Nat) : Nat :=
  if s.enterprise acct then 2
  else if s.balances acct > 0 || s.totalDeposited acct > 0 then 1
  else 0

/-- Prepaid deposit: credits account balance and lifetime totalDeposited. -/
def deposit (s : VaultState) (acct amount : Nat) : Except VaultError VaultState :=
  if amount == 0 then
    Except.error VaultError.zeroAmount
  else
    Except.ok {
      s with
      balances := updateFn s.balances acct (s.balances acct + amount)
      totalDeposited := updateFn s.totalDeposited acct (s.totalDeposited acct + amount)
    }

/-- Pull-safe withdrawal of unspent balance. Never touches `accruedFees`. -/
def withdraw (s : VaultState) (acct amount : Nat) : Except VaultError VaultState :=
  if amount == 0 then
    Except.error VaultError.zeroAmount
  else if amount > s.balances acct then
    Except.error VaultError.insufficientBalance
  else
    Except.ok {
      s with
      balances := updateFn s.balances acct (s.balances acct - amount)
    }

/-- Meter-operator usage settlement:
    - Idempotent per `receipt`: already-settled receipts return `(s, false)` with zero double-charge.
    - Zero overdraft: rejects `amount > s.balances acct` with `insufficientBalance`.
    - Transfers `amount` from `balances acct` to `accruedFees` atomically. -/
def settleUsage (s : VaultState) (acct amount receipt : Nat) :
    Except VaultError (VaultState × Bool) :=
  if s.settledReceipts.contains receipt then
    Except.ok (s, false)
  else if amount > s.balances acct then
    Except.error VaultError.insufficientBalance
  else
    Except.ok ({
      s with
      balances := updateFn s.balances acct (s.balances acct - amount)
      accruedFees := s.accruedFees + amount
      settledReceipts := receipt :: s.settledReceipts
    }, true)

-- ---------------------------------------------------------------------------
-- Formal Theorems (0 sorrys)
-- ---------------------------------------------------------------------------

/-- Unsettled usage exceeding an account's prepaid balance is unconditionally rejected (zero overdraft). -/
theorem settle_overdraft_rejected (s : VaultState) (acct amount receipt : Nat)
    (hfresh : s.settledReceipts.contains receipt = false)
    (hover : amount > s.balances acct) :
    settleUsage s acct amount receipt = Except.error VaultError.insufficientBalance := by
  unfold settleUsage
  rw [hfresh]
  simp [hover]

/-- Replaying an already-settled receipt is a strict no-op returning `false` (zero double-charge). -/
theorem settle_idempotent_replay (s : VaultState) (acct amount receipt : Nat)
    (hseen : s.settledReceipts.contains receipt = true) :
    settleUsage s acct amount receipt = Except.ok (s, false) := by
  unfold settleUsage
  rw [hseen]
  rfl

/-- After any successful settlement `(s', true)`, replaying the same receipt ID is guaranteed to be a no-op. -/
theorem settle_marks_receipt_and_replays_noop (s s' : VaultState) (acct amount amount2 receipt : Nat)
    (hok : settleUsage s acct amount receipt = Except.ok (s', true)) :
    settleUsage s' acct amount2 receipt = Except.ok (s', false) := by
  unfold settleUsage at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · cases hok
      simp [settleUsage]

/-- Settlement strictly conserves total value: `balances acct + accruedFees` is invariant. -/
theorem settle_preserves_conservation (s s' : VaultState) (acct amount receipt : Nat) (settled : Bool)
    (hok : settleUsage s acct amount receipt = Except.ok (s', settled)) :
    s'.balances acct + s'.accruedFees = s.balances acct + s.accruedFees := by
  unfold settleUsage at hok
  split at hok
  · cases hok
    rfl
  · split at hok
    · cases hok
    · rename_i hnotover
      cases hok
      have hle : amount ≤ s.balances acct := Nat.le_of_not_gt hnotover
      simp only [updateFn, beq_self_eq_true, ↓reduceIte]
      omega

/-- Settling usage for `acct` never mutates any other account's prepaid balance. -/
theorem settle_other_accounts_unchanged (s s' : VaultState) (acct other amount receipt : Nat)
    (settled : Bool) (hne : other ≠ acct)
    (hok : settleUsage s acct amount receipt = Except.ok (s', settled)) :
    s'.balances other = s.balances other := by
  unfold settleUsage at hok
  split at hok
  · cases hok
    rfl
  · split at hok
    · cases hok
    · cases hok
      have hfalse : (other == acct) = false := beq_false_of_ne hne
      simp [updateFn, hfalse]

/-- Withdrawing more than available balance is unconditionally rejected. -/
theorem withdraw_overdraft_rejected (s : VaultState) (acct amount : Nat)
    (hpos : amount > 0) (hover : amount > s.balances acct) :
    withdraw s acct amount = Except.error VaultError.insufficientBalance := by
  have hnz : (amount == 0) = false := beq_false_of_ne (Nat.ne_of_gt hpos)
  simp [withdraw, hnz, hover]

/-- User withdrawals NEVER touch `accruedFees`. -/
theorem withdraw_preserves_accruedFees (s s' : VaultState) (acct amount : Nat)
    (hok : withdraw s acct amount = Except.ok s') :
    s'.accruedFees = s.accruedFees := by
  unfold withdraw at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · cases hok
      rfl

/-- Depositing a positive amount upgrades any non-enterprise account to Paid standing (1). -/
theorem deposit_upgrades_standing_to_paid (s s' : VaultState) (acct amount : Nat)
    (hnonEnt : s.enterprise acct = false)
    (hok : deposit s acct amount = Except.ok s') :
    standingOf s' acct = 1 := by
  unfold deposit at hok
  split at hok
  · cases hok
  · rename_i hnz
    cases hok
    have hpos : amount > 0 := Nat.pos_of_ne_zero (by simpa using hnz)
    have hbalPos : s.balances acct + amount > 0 := Nat.add_pos_right _ hpos
    unfold standingOf
    simp only [hnonEnt, updateFn, beq_self_eq_true, ↓reduceIte, Bool.false_eq_true]
    have hgt : decide (s.balances acct + amount > 0) = true := decide_eq_true hbalPos
    simp [hgt]

/-- Enterprise accounts always report standing 2 regardless of balance. -/
theorem enterprise_standing_always_two (s : VaultState) (acct : Nat)
    (hent : s.enterprise acct = true) :
    standingOf s acct = 2 := by
  simp [standingOf, hent]

end StaxFormal.BillingVault
