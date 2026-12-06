; Theorem: StaxBillingVault.settleCumulative moves exactly the cumulative delta
; from the payer's reserved bucket to claimable fees and never over-settles.
; Source:  contracts/src/StaxBillingVault.sol, function settleCumulative.
(set-logic QF_LIA)
(define-fun U256 () Int 115792089237316195423570985008687907853269984665640564039457584007913129639935)
(define-fun U128 () Int 340282366920938463463374607431768211455)
(declare-const reserved Int)      ; reservedBalance[r.account][r.asset]
(declare-const totalReserved Int) ; totalReservedBalance[r.asset]
(declare-const totalFree Int)     ; totalFreeBalance[r.asset]
(declare-const claimable Int)     ; claimableFees[r.asset]
(declare-const maxAmount Int)     ; r.maxAmount
(declare-const prevSettled Int)   ; r.settledAmount
(declare-const newCum Int)        ; newCumulativeAmount argument

(assert (and (<= 0 reserved) (<= 0 totalReserved) (<= 0 totalFree) (<= 0 claimable)))
(assert (and (<= 0 prevSettled) (<= prevSettled maxAmount) (<= maxAmount U128)))
(assert (and (<= 0 newCum) (<= newCum U128)))
; Reachable-state invariants: an open reservation's unsettled remainder is held
; in the payer's reserved bucket, and buckets are backed by a uint256 balance.
(assert (>= reserved (- maxAmount prevSettled)))
(assert (<= reserved totalReserved))
(assert (<= (+ totalFree totalReserved claimable) U256))
; Guards on the state-changing path.
(assert (<= newCum maxAmount))    ; else ExceedsReservationMax
(assert (> newCum prevSettled))   ; else NonMonotonicSettlement or the zero-delta return

(define-fun delta () Int (- newCum prevSettled))
(define-fun reserved1 () Int (- reserved delta))
(define-fun totalReserved1 () Int (- totalReserved delta))
(define-fun claimable1 () Int (+ claimable delta))

; --- negated claim ---
(assert (not (and
  (> delta 0) (<= delta U128)
  (>= reserved1 0) (>= totalReserved1 0) (<= claimable1 U256)
  (= (+ totalFree totalReserved1 claimable1) (+ totalFree totalReserved claimable))
  (= (- claimable1 claimable) (- reserved reserved1))  ; fees grow by exactly what the payer loses
  (<= newCum maxAmount)                                ; cumulative settlement never exceeds the cap
  (>= reserved1 (- maxAmount newCum))                  ; the remainder stays fully backed
  (<= reserved1 totalReserved1))))
(check-sat)
