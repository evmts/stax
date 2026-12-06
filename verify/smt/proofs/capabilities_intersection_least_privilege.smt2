; Theorem: the effective capability set is the least privilege of manifest and grant.
; Sources: packages/services/src/registry.ts, functions intersectCapabilities
;          and requireCapability.
;
; Model: a capability set is a 10-bit mask, one bit per entry of
; ALL_CAPABILITIES in packages/core/src/schemas.ts. intersectCapabilities keeps
; a capability exactly when it is in both inputs, which is bitwise AND.
; requireCapability succeeds exactly when the required bit is set.
(set-logic QF_BV)
(declare-const manifest (_ BitVec 10))
(declare-const grant (_ BitVec 10))
(declare-const grant2 (_ BitVec 10))   ; a narrower user grant
(declare-const cap (_ BitVec 10))      ; one required capability

(define-fun zero () (_ BitVec 10) #b0000000000)
(define-fun subset ((a (_ BitVec 10)) (b (_ BitVec 10))) Bool (= (bvand a (bvnot b)) zero))
(define-fun intersect ((m (_ BitVec 10)) (g (_ BitVec 10))) (_ BitVec 10) (bvand m g))
(define-fun allowed ((granted (_ BitVec 10)) (c (_ BitVec 10))) Bool (not (= (bvand granted c) zero)))
(define-fun revoke ((g (_ BitVec 10)) (c (_ BitVec 10))) (_ BitVec 10) (bvand g (bvnot c)))

; cap names exactly one capability.
(assert (not (= cap zero)))
(assert (= (bvand cap (bvsub cap #b0000000001)) zero))
(assert (subset grant2 grant))

; --- negated claim ---
(assert (not (and
  (subset (intersect manifest grant) manifest)
  (subset (intersect manifest grant) grant)
  ; exact membership: allowed iff declared by the app AND approved by the user
  (= (allowed (intersect manifest grant) cap) (and (allowed manifest cap) (allowed grant cap)))
  ; an app can never use a capability it did not declare, whatever the user grants
  (=> (not (allowed manifest cap)) (not (allowed (intersect manifest #b1111111111) cap)))
  ; an empty grant allows nothing
  (not (allowed (intersect manifest zero) cap))
  ; revocation removes the capability
  (not (allowed (intersect manifest (revoke grant cap)) cap))
  ; revocation removes nothing else
  (= (bvor (intersect manifest (revoke grant cap)) (bvand (intersect manifest grant) cap))
     (intersect manifest grant))
  ; narrowing the grant never widens the result
  (subset (intersect manifest grant2) (intersect manifest grant))
  ; idempotent and commutative
  (= (intersect (intersect manifest grant) grant) (intersect manifest grant))
  (= (intersect manifest grant) (intersect grant manifest)))))
(check-sat)
