; Theorem: a receipt that passes the signing-admissibility guard was not
; simulated with any state override, carries exactly the trust tier its
; execution kind earns, names a real EVM execution kind, and has a kind the
; wallet's signing scope signs for. A canonical wallet therefore never relies on
; a local development chain receipt or on tier T0, and a local_dev wallet never
; relies on a fork, witness or proven receipt.
; Source:  packages/services/src/wallet.ts, functions signingRefusalReason and
;          trustTierFor, and the guard in makeMemoryWalletService
;          (validateSimulation fails with SimulationRequiredError whenever
;          signingRefusalReason(simulation, signingScope) !== undefined).
;
; Encoding:
;   kind   0 local_evm, 1 witness_reexecution, 2 local_fork_lazy, 3 proven.
;          Any other integer is a value outside SIMULATION_EXECUTION_KINDS,
;          such as a retired kind.
;   tier   0 T0, 1 T1, 2 T2. Any other integer is not a SimulationTrustTier.
;   ov     0 false, 1 true. Any other integer is a non-boolean stateOverridden.
;   scope  0 canonical, 1 local_dev. SigningScope has exactly these two values.
; The refusal conditions r1..r6 follow the order of the returns in
; signingRefusalReason. The guard admits a receipt when none of them holds.
(set-logic QF_LIA)
(declare-const kind Int)
(declare-const tier Int)
(declare-const ov Int)
(declare-const scope Int)

(define-fun LOCAL_EVM () Int 0)
(define-fun LOCAL_FORK_LAZY () Int 2)
(define-fun PROVEN () Int 3)
(define-fun CANONICAL () Int 0)
(define-fun LOCAL_DEV () Int 1)
(define-fun T0 () Int 0)

; trustTierFor(kind, stateOverridden)
(define-fun tierFor ((k Int) (o Bool)) Int
  (ite o 0 (ite (= k LOCAL_EVM) 0 (ite (= k PROVEN) 2 1))))

(define-fun knownKind () Bool (and (<= 0 kind) (<= kind 3)))
(define-fun overridden () Bool (= ov 1))

(define-fun r1 () Bool (not knownKind))                                   ; not real EVM execution
(define-fun r2 () Bool (not (or (= ov 0) (= ov 1))))                     ; override flag not a boolean
(define-fun r3 () Bool (not (= tier (tierFor kind overridden))))          ; tier contradicts kind
(define-fun r4 () Bool overridden)                                        ; state overrides applied
(define-fun r5 () Bool (and (= scope CANONICAL) (= kind LOCAL_EVM)))      ; local chain, live wallet
(define-fun r6 () Bool (and (= scope LOCAL_DEV) (not (= kind LOCAL_EVM)))) ; non-local, local_dev wallet
(define-fun admissible () Bool (not (or r1 r2 r3 r4 r5 r6)))

(assert (or (= scope CANONICAL) (= scope LOCAL_DEV)))
; validateSimulation passed the admissibility guard.
(assert admissible)

; --- negated claim ---
(assert (or
  (not knownKind)
  (not (= ov 0))
  (not (= tier (tierFor kind false)))
  (and (= scope CANONICAL) (= kind LOCAL_EVM))
  (and (= scope CANONICAL) (= tier T0))
  (and (= scope LOCAL_DEV) (not (= kind LOCAL_EVM)))))
(check-sat)
