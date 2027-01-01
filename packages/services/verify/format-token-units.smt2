; Arithmetic refinement for formatTokenUnits. Run with z3, expect unsat.
; The companion token-registry.model.test.ts checks the actual JS string operations.
(set-logic QF_NIA)
(set-info :status unsat)
(declare-const raw Int)

; For p = min(decimals, maxFraction), units = 10^p and quantum = 10^(decimals-p).
; Prove the result for all positive integer factors, including 1 at either boundary.
(declare-const units Int)
(declare-const quantum Int)
(assert (> units 0))
(assert (> quantum 0))

; Split the magnitude at the decimal point. Keeping the first p digits of
; the zero-padded fractional part discards the remainder modulo quantum.
(define-fun magnitude () Int (abs raw))
(define-fun scale () Int (* units quantum))
(define-fun whole () Int (div magnitude scale))
(define-fun prefix () Int (div (mod magnitude scale) quantum))

; Removing k trailing zeros divides the fractional digits and their scale
; by trim = 10^k. Allow every common factor, including no trimming (1).
(declare-const trim Int)
(assert (> trim 0))
(assert (= (mod units trim) 0))
(assert (= (mod prefix trim) 0))
(define-fun parsed () Int (+ (* whole (div units trim)) (div prefix trim)))
(define-fun shown () Int (* parsed trim))
(define-fun signed () Int (ite (< raw 0) (- shown) shown))
(define-fun residual () Int (- raw (* signed quantum)))

; Seek a display that overflows its fractional width, disagrees with the
; single-division oracle, loses a full display unit or rounds away from zero.
(assert (not (and
  (< prefix units)
  (= shown (div magnitude quantum))
  (< (abs residual) quantum)
  (ite (< raw 0) (<= residual 0) (>= residual 0))
  (= (= signed 0) (< magnitude quantum)))))
(check-sat)
