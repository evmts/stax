/- Exact integer oracle for build-audit-report.test.ts. Progress is distance
   from the poor endpoint toward the target, with negative progress set to 0.
   The proofs concern this model. The CLI comparison checks JavaScript separately. -/
namespace AuditScore

def score (progress width : Nat) : Nat :=
  (200 * min progress width + width) / (2 * width)

/-- The rounded percentage reaches k exactly at the k - 1/2 boundary, ties included. -/
theorem reaches (progress width k : Nat) (h : 0 < width) :
    k ≤ score progress width ↔
      2 * k * width ≤ 200 * min progress width + width := by
  rw [score, Nat.le_div_iff_mul_le (by omega), ← Nat.mul_assoc, Nat.mul_comm k 2]

theorem bounded (progress width : Nat) (h : 0 < width) :
    score progress width ≤ 100 := by
  have := reaches progress width 101 h
  omega

theorem monotone (p q width : Nat) (h : 0 < width) (hpq : p ≤ q) :
    score p width ≤ score q width := by
  apply (reaches q width _ h).mpr
  have := (reaches p width _ h).mp (Nat.le_refl (score p width))
  omega

/-- Changing units by an exact positive factor leaves the rounded score unchanged. -/
theorem scale (progress width factor : Nat) (h : 0 < factor) :
    score (progress * factor) (width * factor) = score progress width := by
  have clip : min (progress * factor) (width * factor) = min progress width * factor := by
    rcases Nat.le_total progress width with le | le
    · rw [Nat.min_eq_left le, Nat.min_eq_left (Nat.mul_le_mul_right factor le)]
    · rw [Nat.min_eq_right le, Nat.min_eq_right (Nat.mul_le_mul_right factor le)]
  unfold score
  rw [clip, ← Nat.mul_assoc, ← Nat.add_mul, ← Nat.mul_assoc, Nat.mul_div_mul_right _ _ h]

/-- Classify from the unrounded ratio, independently of the division in score. -/
def status (progress width : Nat) : String :=
  if 179 * width ≤ 200 * progress then "pass"
  else if 99 * width ≤ 200 * progress then "warn"
  else "fail"

theorem status_correct (progress width : Nat) (h : 0 < width) :
    status progress width =
      if 90 ≤ score progress width then "pass"
      else if 50 ≤ score progress width then "warn" else "fail" := by
  have high : 90 ≤ score progress width ↔ 179 * width ≤ 200 * progress := by
    rw [reaches _ _ _ h]
    omega
  have middle : 50 ≤ score progress width ↔ 99 * width ≤ 200 * progress := by
    rw [reaches _ _ _ h]
    omega
  simp only [status, high, middle]

end AuditScore

-- Batch input contains one positive width and nonnegative progress per line.
def main : IO Unit := do
  let stdin ← IO.getStdin
  repeat
    let line ← stdin.getLine
    if line.isEmpty then break
    let [w, p] := line.trimAscii.toString.splitOn " "
      | throw (IO.userError "expected width and progress")
    let some (width + 1) := w.toNat? | throw (IO.userError "expected positive width")
    let some progress := p.toNat? | throw (IO.userError "expected natural progress")
    IO.println s!"{AuditScore.score progress (width + 1)} {AuditScore.status progress (width + 1)}"
