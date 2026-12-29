; Theorem: reservation close and reclaim respect the operator's claim window.
;   1. A caller who is not the meter operator closes only after claimWindowEnd.
;   2. reclaimExpired closes only after claimWindowEnd, for every caller.
;   3. After claimWindowEnd any caller can reclaim, so the payer is never locked.
;   4. settleCumulative and a non-operator close never both succeed at one timestamp.
;   5. At open time the operator has at least 600 seconds before any reclaim.
; Sources: contracts/src/StaxBillingVault.sol, functions _closeReservation,
;          closeReservation, reclaimExpired, openReservation, settleCumulative.
(set-logic QF_LIA)
(define-fun U64 () Int 18446744073709551615)
(declare-const now Int)              ; block.timestamp at close or settle
(declare-const openedAt Int)         ; block.timestamp at openReservation
(declare-const expiry Int)           ; uint64 argument
(declare-const claimWindowSeconds Int)
(declare-const isOperator Bool)      ; msg.sender == meterOperator
(declare-const requireExpired Bool)  ; true for reclaimExpired, false for closeReservation

(assert (and (<= 0 openedAt) (<= openedAt now)))
(assert (and (<= 0 expiry) (<= expiry U64) (<= 0 claimWindowSeconds) (<= claimWindowSeconds U64)))
; openReservation guards.
(assert (>= claimWindowSeconds 300))            ; MIN_CLAIM_WINDOW_SECONDS
(assert (>= expiry (+ openedAt 300)))           ; else InvalidExpiry
(assert (<= (+ expiry claimWindowSeconds) U64)) ; else ClaimWindowOverflow
(define-fun claimWindowEnd () Int (+ expiry claimWindowSeconds))

(define-fun expired () Bool (> now claimWindowEnd))
; _closeReservation proceeds past its window check.
(define-fun closeOk () Bool
  (ite requireExpired expired (or isOperator expired)))
; settleCumulative proceeds past its window check.
(define-fun settleOk () Bool (<= now claimWindowEnd))

; --- negated claim ---
(assert (not (and
  (=> (and closeOk (not isOperator)) expired)
  (=> (and closeOk requireExpired) expired)
  (=> expired closeOk)
  (not (and settleOk closeOk (not isOperator)))
  (not (and settleOk closeOk requireExpired))
  (>= (- claimWindowEnd openedAt) 600))))
(check-sat)
