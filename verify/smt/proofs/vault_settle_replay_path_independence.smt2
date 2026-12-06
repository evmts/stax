; Theorem: cumulative settlement is replay-safe and path-independent.
;   1. Re-submitting the current cumulative amount changes nothing.
;   2. A stale (lower) cumulative amount reverts, so fees are never clawed back.
;   3. settle(a) then settle(b) leaves the same state as settle(b) alone.
; Source:  contracts/src/StaxBillingVault.sol, function settleCumulative.
(set-logic QF_LIA)
(define-fun U128 () Int 340282366920938463463374607431768211455)
(declare-const maxAmount Int)
(declare-const s0 Int)   ; r.settledAmount before
(declare-const r0 Int)   ; reservedBalance before
(declare-const c0 Int)   ; claimableFees before
(declare-const a Int)    ; first cumulative voucher
(declare-const b Int)    ; second cumulative voucher

; One settleCumulative call as a function of (settled, reserved, claimable, n).
(define-fun reverts ((s Int) (n Int)) Bool (or (> n maxAmount) (< n s)))
(define-fun settled_ ((s Int) (n Int)) Int n)
(define-fun reserved_ ((s Int) (r Int) (n Int)) Int (- r (- n s)))
(define-fun claimable_ ((s Int) (c Int) (n Int)) Int (+ c (- n s)))

(assert (and (<= 0 s0) (<= s0 maxAmount) (<= maxAmount U128)))
(assert (and (<= 0 c0) (>= r0 (- maxAmount s0))))
(assert (and (<= 0 a) (<= a U128) (<= 0 b) (<= b U128)))
(assert (and (<= s0 a) (<= a b) (<= b maxAmount)))   ; both vouchers are accepted in order

; --- negated claim ---
(assert (not (and
  ; 1. replay of the current cumulative amount is a no-op
  (not (reverts s0 s0))
  (= (reserved_ s0 r0 s0) r0)
  (= (claimable_ s0 c0 s0) c0)
  ; 2. after settling b, the older voucher a (a < b) reverts
  (=> (< a b) (reverts (settled_ s0 b) a))
  ; 3. path independence
  (not (reverts s0 a))
  (not (reverts (settled_ s0 a) b))
  (= (reserved_ (settled_ s0 a) (reserved_ s0 r0 a) b) (reserved_ s0 r0 b))
  (= (claimable_ (settled_ s0 a) (claimable_ s0 c0 a) b) (claimable_ s0 c0 b))
  ; total fees taken are bounded by the unsettled remainder
  (<= (- (claimable_ s0 c0 b) c0) (- maxAmount s0)))))
(check-sat)
