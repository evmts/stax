; Theorem: withdrawals and fee claims keep the vault solvent and cannot spend
; another bucket.
;   withdraw:        only the caller's free balance moves. Reserved funds and
;                    fees stay fully backed.
;   claimFeesAmount: only claimable fees move. User free and reserved funds
;                    stay fully backed.
;   claimFees:       the amount == claimableFees case of claimFeesAmount.
; _transferOut reverts unless the vault's balance drops by exactly the amount.
; Sources: contracts/src/StaxBillingVault.sol, functions withdraw, claimFees,
;          claimFeesAmount, _transferOut.
(set-logic QF_LIA)
(define-fun U256 () Int 115792089237316195423570985008687907853269984665640564039457584007913129639935)
(declare-const free Int)
(declare-const totalFree Int)
(declare-const totalReserved Int)
(declare-const claimable Int)
(declare-const held Int)       ; real ETH or ERC-20 balance of the vault
(declare-const wAmount Int)    ; withdraw amount
(declare-const fAmount Int)    ; fee claim amount

(assert (and (<= 0 free) (<= 0 totalFree) (<= 0 totalReserved) (<= 0 claimable)))
(assert (<= free totalFree))
(assert (<= held U256))
(assert (<= (+ totalFree totalReserved claimable) held))   ; solvency invariant
(assert (and (< 0 wAmount) (<= wAmount free)))             ; withdraw guards
(assert (and (< 0 fAmount) (<= fAmount claimable)))        ; claimFeesAmount guards

; withdraw post-state
(define-fun w_free () Int (- free wAmount))
(define-fun w_totalFree () Int (- totalFree wAmount))
(define-fun w_held () Int (- held wAmount))
; fee-claim post-state
(define-fun f_claimable () Int (- claimable fAmount))
(define-fun f_held () Int (- held fAmount))

; --- negated claim ---
(assert (not (and
  (>= w_free 0) (>= w_totalFree 0) (>= w_held 0)
  (<= (+ w_totalFree totalReserved claimable) w_held)   ; still solvent
  (<= (+ totalReserved claimable) w_held)               ; reservations and fees untouched
  (<= w_free w_totalFree)
  (>= f_claimable 0) (>= f_held 0)
  (<= (+ totalFree totalReserved f_claimable) f_held)   ; still solvent
  (<= (+ totalFree totalReserved) f_held)               ; the owner cannot take user funds
  (=> (= fAmount claimable) (= f_claimable 0)))))       ; claimFees drains exactly the fee bucket
(check-sat)
