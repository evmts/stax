; Theorem: an accepted token delegation only narrows authority.
; Sources: packages/mcp/src/auth.ts, functions sanitizeMcpScopes and
;          makeMcpAuthService (the delegateToken method).
;
; Model of delegateToken's accept path, in source order:
;   ttlMs > 0, parent not revoked, now <= parent.expiresAtMs,
;   parent.delegationDepth + 1 <= maxDelegationDepth,
;   now + ttlMs <= parent.expiresAtMs,
;   every requested scope is in parent.scopes.
; The child stores sanitizeMcpScopes(parent.tier, requested).
; Scope masks follow mcp_auth_scope_sanitization.smt2.
(set-logic ALL)
(declare-const tier (_ BitVec 2))
(declare-const parentScopes (_ BitVec 16))
(declare-const requested (_ BitVec 16))
(declare-const now Int)
(declare-const ttl Int)
(declare-const parentExp Int)
(declare-const parentDepth Int)
(declare-const maxDepth Int)
(declare-const parentRevoked Bool)

(define-fun PERSON () (_ BitVec 16) #x0001)
(define-fun WRITES () (_ BitVec 16) #x0006)
(define-fun subset ((a (_ BitVec 16)) (b (_ BitVec 16))) Bool (= (bvand a (bvnot b)) #x0000))
(define-fun sanitize ((t (_ BitVec 2)) (s (_ BitVec 16))) (_ BitVec 16)
  (bvand (bvand s (bvnot PERSON))
         (ite (= t #b10) (bvnot WRITES) #xffff)))

(assert (bvule tier #b10))
(assert (and (<= 0 now) (<= 0 parentDepth)))
; Stored-token invariant: every stored scope list is a sanitize fixed point
; (redeemOtc and delegateToken store only sanitizeMcpScopes output).
(assert (= parentScopes (sanitize tier parentScopes)))
; The accept path.
(assert (> ttl 0))
(assert (not parentRevoked))
(assert (<= now parentExp))
(assert (<= (+ parentDepth 1) maxDepth))
(assert (<= (+ now ttl) parentExp))
(assert (subset requested parentScopes))

(define-fun childScopes () (_ BitVec 16) (sanitize tier requested))
(define-fun childExp () Int (+ now ttl))
(define-fun childDepth () Int (+ parentDepth 1))

; --- negated claim ---
(assert (not (and
  (subset childScopes parentScopes)                               ; never wider than the parent
  (= (bvand childScopes PERSON) #x0000)                           ; never person:only
  (=> (= tier #b10) (= (bvand childScopes WRITES) #x0000))        ; contributor chains never gain writes
  (= childScopes requested)                                       ; an accepted request is granted verbatim
  (= childScopes (sanitize tier childScopes))                     ; the stored-token invariant is inductive
  (<= childExp parentExp)                                         ; never outlives the parent
  (> childExp now)                                                ; not born expired
  (> childDepth parentDepth) (<= childDepth maxDepth))))          ; depth strictly grows and stays bounded
(check-sat)
