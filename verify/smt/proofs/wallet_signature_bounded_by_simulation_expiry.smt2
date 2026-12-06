; Theorem: signApprovedEnvelope never produces a signature after the approved
; envelope or its simulation receipt has expired, whatever expiry the caller
; claims in the approval object it passes in.
; Source:  packages/services/src/wallet.ts, function makeMemoryWalletService
;          (the approveEnvelope and signApprovedEnvelope methods and the
;          validateSimulation helper they share).
;
; Model:
;   approveEnvelope at time nowA passes  nowA <= envelope.expiresAt  and
;   validateSimulation ( nowA <= receipt.expiresAtMs and nowA <= receipt.expiresAt ),
;   then records  recordedExp = min(envelope.expiresAt, receipt.expiresAtMs, receipt.expiresAt).
;   signApprovedEnvelope at time nowS looks the record up by approvalId and
;   rejects when  nowS > recordedExp  or  nowS > approval.expiresAt  or
;   nowS > envelope.expiresAt.
; The canonical envelope digest covers expiresAt and must equal the recorded
; digest, so the signed envelope carries the approved expiresAt (SHA-256
; collision resistance is assumed). claimedExp is the caller-supplied
; approval.expiresAt and is unconstrained: an attacker may claim any value.
(set-logic QF_LIA)
(declare-const nowA Int)
(declare-const nowS Int)
(declare-const envExp Int)       ; envelope.expiresAt
(declare-const rExpMs Int)       ; receipt.expiresAtMs
(declare-const rExp Int)         ; receipt.expiresAt
(declare-const claimedExp Int)   ; approval.expiresAt as passed by the caller

(define-fun min2 ((a Int) (b Int)) Int (ite (<= a b) a b))
(define-fun recordedExp () Int (min2 envExp (min2 rExpMs rExp)))

(assert (and (<= 0 nowA) (<= 0 nowS) (<= 0 envExp) (<= 0 rExpMs) (<= 0 rExp)))
; approveEnvelope accepted.
(assert (not (> nowA envExp)))
(assert (not (or (> nowA rExpMs) (> nowA rExp))))
; signApprovedEnvelope passed its expiry guard.
(assert (not (or (> nowS recordedExp) (> nowS claimedExp) (> nowS envExp))))

; --- negated claim ---
(assert (not (and
  (<= nowS envExp) (<= nowS rExpMs) (<= nowS rExp)                       ; nothing is signed past any expiry
  (<= recordedExp envExp) (<= recordedExp rExpMs) (<= recordedExp rExp)  ; the recorded bound is the tightest
  (>= recordedExp nowA))))                                               ; an approval is not born expired
(check-sat)
