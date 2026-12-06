; Theorem: verifyBearer is a sound authorization gate.
; Source:  packages/mcp/src/auth.ts, function makeMcpAuthService (the
;          verifyBearer method).
;
; Model of the accept path: the token is known, no token in its parent chain
; is revoked, now <= expiresAtMs, and when a scope is required it is not
; person:only and it is in the stored scopes. The stored scopes are left
; unconstrained on purpose: the person:only refusal must hold even for a
; corrupted record that contains the person:only bit.
(set-logic ALL)
(declare-const known Bool)
(declare-const revokedInChain Bool)
(declare-const now Int)
(declare-const exp Int)
(declare-const hasRequired Bool)
(declare-const required (_ BitVec 16))
(declare-const scopes (_ BitVec 16))

(define-fun PERSON () (_ BitVec 16) #x0001)
(define-fun has ((s (_ BitVec 16)) (c (_ BitVec 16))) Bool (not (= (bvand s c) #x0000)))

; required names exactly one scope.
(assert (not (= required #x0000)))
(assert (= (bvand required (bvsub required #x0001)) #x0000))

(define-fun accept () Bool
  (and known
       (not revokedInChain)
       (not (> now exp))
       (or (not hasRequired)
           (and (not (= required PERSON)) (has scopes required)))))

; --- negated claim ---
(assert (not (and
  (=> (not known) (not accept))
  (=> revokedInChain (not accept))
  (=> (> now exp) (not accept))
  (=> (and accept hasRequired) (has scopes required))
  (=> (and hasRequired (= required PERSON)) (not accept))
  (=> (and accept hasRequired) (not (= required PERSON))))))
(check-sat)
