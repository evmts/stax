; Theorem: routeNodeRead isolates fork-local and local-only state.
; Source:  packages/node/src/router.ts, function routeNodeRead.
;
; The route term below transcribes the switch statement branch for branch.
(set-logic QF_LIA)
; kind:   0 block_by_number, 1 immutable_bytecode, 2 mutable_account, 3 address_history
; mode:   0 trusted_local, 1 trusted_fork, 2 light_client
; target: 0 lru_cache, 1 local_evm, 2 fork_engine, 3 light_client_verified,
;         4 upstream_rpc, 5 minimal_indexer
(declare-const kind Int)
(declare-const mode Int)
(declare-const hasFork Bool)   ; state.forkBlockNumber !== undefined
(declare-const fork Int)       ; state.forkBlockNumber
(declare-const hasBlk Bool)    ; request.blockNumber !== undefined (always true for block_by_number)
(declare-const blk Int)        ; request.blockNumber
(declare-const inImm Bool)     ; state.inImmutableCache
(declare-const inEpoch Bool)   ; state.inEpochCache

(define-fun fb () Int (ite hasFork fork 0))   ; state.forkBlockNumber ?? 0n
(define-fun route () Int
  (ite (= kind 3) 5
  (ite (= kind 1)
       (ite inImm 0
       (ite (= mode 0) 1
       (ite (= mode 2) 3
       (ite (and hasFork hasBlk (<= blk fork)) 4 2))))
  (ite (= kind 2)
       (ite inEpoch 0
       (ite (= mode 0) 1
       (ite (= mode 1) 2 3)))
       ; kind 0: block_by_number
       (ite (= mode 0) (ite inImm 0 1)
       (ite (= mode 1)
            (ite (> blk fb) (ite inEpoch 0 2) (ite inImm 0 4))
            (ite inImm 0 3)))))))

(assert (and (<= 0 kind) (<= kind 3)))
(assert (and (<= 0 mode) (<= mode 2)))
(assert (and (<= 0 fork) (<= 0 blk)))
(assert (=> (= kind 0) hasBlk))

(define-fun preFork () Bool
  (or (and (= kind 0) (<= blk fb))
      (and (= kind 1) hasFork hasBlk (<= blk fork))))

; --- negated claim ---
(assert (not (and
  ; trusted_fork: mutable accounts never leave the fork
  (=> (and (= mode 1) (= kind 2)) (or (= route 0) (= route 2)))
  ; trusted_fork: blocks above the fork block never leave the fork
  (=> (and (= mode 1) (= kind 0) (> blk fb)) (or (= route 0) (= route 2)))
  ; trusted_fork: bytecode not provably at or below the fork block never leaves the fork
  (=> (and (= mode 1) (= kind 1) (not preFork)) (or (= route 0) (= route 2)))
  ; upstream_rpc is reachable only in trusted_fork for provably pre-fork data
  (=> (= route 4) (and (= mode 1) preFork))
  ; trusted_local: every EVM read stays on the local machine
  (=> (and (= mode 0) (not (= kind 3))) (or (= route 0) (= route 1)))
  ; light_client: never an unverified engine or raw upstream RPC
  (=> (= mode 2) (and (not (= route 1)) (not (= route 2)) (not (= route 4))))
  ; address history is the only read that reaches the indexer, in every mode
  (= (= route 5) (= kind 3))
  ; fork_engine is used only in trusted_fork, local_evm only in trusted_local
  (=> (= route 2) (= mode 1))
  (=> (= route 1) (= mode 0)))))
(check-sat)
