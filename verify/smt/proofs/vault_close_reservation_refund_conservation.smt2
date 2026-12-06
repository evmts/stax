; Theorem: closing a reservation refunds exactly the unsettled remainder to the
; payer's free bucket and conserves every bucket sum.
; Source:  contracts/src/StaxBillingVault.sol, function _closeReservation
;          (shared by closeReservation and reclaimExpired).
(set-logic QF_LIA)
(define-fun U256 () Int 115792089237316195423570985008687907853269984665640564039457584007913129639935)
(define-fun U128 () Int 340282366920938463463374607431768211455)
(declare-const free Int)
(declare-const reserved Int)
(declare-const totalFree Int)
(declare-const totalReserved Int)
(declare-const claimable Int)
(declare-const maxAmount Int)
(declare-const settled Int)

(assert (and (<= 0 free) (<= 0 reserved) (<= 0 totalFree) (<= 0 totalReserved) (<= 0 claimable)))
(assert (and (<= 0 settled) (<= settled maxAmount) (<= maxAmount U128)))
(assert (>= reserved (- maxAmount settled)))
(assert (and (<= free totalFree) (<= reserved totalReserved)))
(assert (<= (+ totalFree totalReserved claimable) U256))

(define-fun refunded () Int (- maxAmount settled))
(define-fun moves () Bool (> refunded 0))
(define-fun reserved1 () Int (ite moves (- reserved refunded) reserved))
(define-fun totalReserved1 () Int (ite moves (- totalReserved refunded) totalReserved))
(define-fun free1 () Int (ite moves (+ free refunded) free))
(define-fun totalFree1 () Int (ite moves (+ totalFree refunded) totalFree))

; --- negated claim ---
(assert (not (and
  (>= refunded 0) (<= refunded U128)                  ; uint128 subtraction cannot underflow
  (>= reserved1 0) (>= totalReserved1 0)
  (<= free1 U256) (<= totalFree1 U256)
  (= (+ totalFree1 totalReserved1 claimable) (+ totalFree totalReserved claimable))
  (= (+ free1 reserved1) (+ free reserved))
  (= (+ settled refunded) maxAmount)                  ; operator take + refund = the full reservation
  (<= free1 totalFree1) (<= reserved1 totalReserved1))))
(check-sat)
