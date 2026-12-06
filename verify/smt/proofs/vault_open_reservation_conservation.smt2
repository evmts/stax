; Theorem: StaxBillingVault.openReservation conserves the 3-bucket escrow.
; Source:  contracts/src/StaxBillingVault.sol, function openReservation.
;
; Solidity 0.8 arithmetic reverts on overflow and underflow, so the model uses
; unbounded integers and proves that no checked operation can revert and that
; every sum is preserved exactly.
(set-logic QF_LIA)
(define-fun U256 () Int 115792089237316195423570985008687907853269984665640564039457584007913129639935)
(define-fun U128 () Int 340282366920938463463374607431768211455)
(declare-const free Int)          ; freeBalance[msg.sender][asset]
(declare-const reserved Int)      ; reservedBalance[msg.sender][asset]
(declare-const totalFree Int)     ; totalFreeBalance[asset]
(declare-const totalReserved Int) ; totalReservedBalance[asset]
(declare-const claimable Int)     ; claimableFees[asset]
(declare-const maxAmount Int)     ; uint128 argument

; Storage types.
(assert (and (<= 0 free) (<= 0 reserved) (<= 0 totalFree) (<= 0 totalReserved) (<= 0 claimable)))
; Reachable-state invariants: an account bucket is part of its total, and the
; accounted sum is backed by a real uint256 token or ETH balance.
(assert (<= free totalFree))
(assert (<= reserved totalReserved))
(assert (<= (+ totalFree totalReserved claimable) U256))
; Guards that openReservation passes before it mutates state.
(assert (and (< 0 maxAmount) (<= maxAmount U128)))
(assert (<= maxAmount free))

; Post-state.
(define-fun free1 () Int (- free maxAmount))
(define-fun totalFree1 () Int (- totalFree maxAmount))
(define-fun reserved1 () Int (+ reserved maxAmount))
(define-fun totalReserved1 () Int (+ totalReserved maxAmount))

; --- negated claim ---
(assert (not (and
  (>= free1 0) (>= totalFree1 0)                      ; checked subtraction cannot underflow
  (<= reserved1 U256) (<= totalReserved1 U256)        ; checked addition cannot overflow
  (= (+ totalFree1 totalReserved1 claimable) (+ totalFree totalReserved claimable))
  (= (+ free1 reserved1) (+ free reserved))           ; the payer neither gains nor loses
  (<= free1 totalFree1) (<= reserved1 totalReserved1) ; invariants are inductive
  (>= reserved1 maxAmount))))                         ; the new reservation is fully backed
(check-sat)
