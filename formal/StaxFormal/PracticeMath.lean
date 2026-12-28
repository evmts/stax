namespace StaxFormal.PracticeMath

/- Model the integer quote in apps/host/src/practice-math.ts for nonnegative
   quantities. The TypeScript guard also returns zero for negative inputs.
   Units are wei and USDC micro-units. Dividing integers rounds down. -/
def denominator (amount eth : Nat) := eth * 10000 + amount * 9995

def quote (amount eth usdc : Nat) : Nat :=
  if amount = 0 ∨ eth = 0 ∨ usdc = 0 then 0
  else (amount * 9995 * usdc) / denominator amount eth

theorem empty_pool (amount eth usdc : Nat) (h : eth = 0 ∨ usdc = 0) :
    quote amount eth usdc = 0 := by
  simp [quote, h]

theorem positive_denominator (amount eth : Nat) (h : 0 < eth) :
    0 < denominator amount eth := by
  unfold denominator
  omega

theorem exact_rounding (amount eth usdc : Nat) (h : 0 < eth) :
    let q := quote amount eth usdc
    let d := denominator amount eth
    q * d ≤ amount * 9995 * usdc ∧ amount * 9995 * usdc < (q + 1) * d := by
  have hd := positive_denominator amount eth h
  have formula : quote amount eth usdc = (amount * 9995 * usdc) / denominator amount eth := by
    by_cases ha : amount = 0
    · simp [ha, quote]
    by_cases hu : usdc = 0
    · simp [hu, quote]
    simp [quote, ha, hu, Nat.ne_of_gt h]
  dsimp only
  rw [formula]
  exact ⟨Nat.div_mul_le_self _ _, (Nat.div_lt_iff_lt_mul hd).mp (Nat.lt_succ_self _)⟩

theorem reserve_never_drained (amount eth usdc : Nat) (h : 0 < eth) (u : 0 < usdc) :
    quote amount eth usdc < usdc := by
  apply Nat.lt_of_not_ge
  intro drained
  have large := Nat.mul_le_mul_right (denominator amount eth) drained
  have upper := (exact_rounding amount eth usdc h).1
  have strict : amount * 9995 * usdc < denominator amount eth * usdc :=
    Nat.mul_lt_mul_of_pos_right (by unfold denominator; omega) u
  rw [Nat.mul_comm (denominator amount eth) usdc] at strict
  exact Nat.not_lt_of_ge (Nat.le_trans large upper) strict

end StaxFormal.PracticeMath
