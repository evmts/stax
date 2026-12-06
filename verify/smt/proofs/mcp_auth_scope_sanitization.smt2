; Theorem: sanitizeMcpScopes enforces least privilege for every agent token.
; Source:  packages/mcp/src/auth.ts, function sanitizeMcpScopes.
;
; Model: a scope set is a 16-bit mask. Bit 0 is person:only, bit 1 is
; cache:write, bit 2 is artifact:write. The other 13 bits stand for arbitrary
; other normalized scopes. Tier 0 is trusted:owner, 1 is trusted:agent,
; 2 is untrusted:contributor.
(set-logic QF_BV)
(declare-const tier (_ BitVec 2))
(declare-const scopes (_ BitVec 16))
(declare-const scopes2 (_ BitVec 16))

(define-fun PERSON () (_ BitVec 16) #x0001)
(define-fun WRITES () (_ BitVec 16) #x0006)
(define-fun subset ((a (_ BitVec 16)) (b (_ BitVec 16))) Bool (= (bvand a (bvnot b)) #x0000))
(define-fun sanitize ((t (_ BitVec 2)) (s (_ BitVec 16))) (_ BitVec 16)
  (bvand (bvand s (bvnot PERSON))
         (ite (= t #b10) (bvnot WRITES) #xffff)))

(assert (bvule tier #b10))
(assert (subset scopes2 scopes))

; --- negated claim ---
(assert (not (and
  (= (bvand (sanitize tier scopes) PERSON) #x0000)                       ; person:only never survives
  (=> (= tier #b10) (= (bvand (sanitize tier scopes) WRITES) #x0000))    ; contributors get no writes
  (subset (sanitize tier scopes) scopes)                                 ; nothing is added
  (= (sanitize tier (sanitize tier scopes)) (sanitize tier scopes))      ; idempotent
  (subset (sanitize tier scopes2) (sanitize tier scopes))                ; monotone
  (=> (not (= tier #b10))
      (= (sanitize tier scopes) (bvand scopes (bvnot PERSON))))          ; trusted tiers lose only person:only
  (subset (sanitize #b10 scopes) (sanitize tier scopes)))))              ; contributor is the weakest tier
(check-sat)
