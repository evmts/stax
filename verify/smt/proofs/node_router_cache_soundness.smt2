; Theorem: routeNodeRead answers from lru_cache only through the cache tier
; that is valid for the read, and it is total.
; Source:  packages/node/src/router.ts, function routeNodeRead.
;
; The immutable tier survives epoch resets, so serving a mutable read from it
; would return stale balances or nonces. The epoch tier is cleared by
; advanceEpoch and resetFork.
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

; --- negated claim ---
(assert (not (and
  (and (<= 0 route) (<= route 5))                                         ; total
  (=> (= route 0) (or inImm inEpoch))                                     ; a cache answer needs a cache hit
  (=> (and (= route 0) (= kind 2)) inEpoch)                               ; mutable accounts: epoch tier only
  (=> (and (= route 0) (= kind 1)) inImm)                                 ; immutable bytecode: immutable tier only
  (=> (and (= route 0) (= kind 0) (= mode 1) (> blk fb)) inEpoch)         ; fork-tip blocks: epoch tier only
  (=> (and (= route 0) (= kind 0) (not (and (= mode 1) (> blk fb)))) inImm) ; finalized blocks: immutable tier
  ; after an epoch reset (inEpoch = false) a fork mutable read re-executes in the fork
  (=> (and (not inEpoch) (= mode 1) (= kind 2)) (= route 2))
  ; a cache hit in the valid tier is always used
  (=> (and inEpoch (= kind 2)) (= route 0))
  (=> (and inImm (= kind 1)) (= route 0)))))
(check-sat)
