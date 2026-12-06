; Theorem: fenced sync events apply at most once.
;   1. An accepted event is rejected when it is delivered again.
;   2. After an accepted event, any event from an older generation is rejected.
;   3. After an accepted event, any event that reuses its cursor or an earlier
;      cursor is rejected, in every generation.
;   4. After advanceGeneration, events fenced with the old generation are rejected.
; Source:  packages/services/src/sync.ts, function applyFencedEvent.
(set-logic QF_LIA)
; A safe integer is in [-(2^53 - 1), 2^53 - 1].
(define-fun SAFE () Int 9007199254740991)
(define-fun safe ((x Int)) Bool (and (<= (- SAFE) x) (<= x SAFE)))
; applyFencedEvent accepts (generation eg, cursor ec) in state (sg, sc) when no
; rejection branch fires. Branches in source order:
;   non-safe-integer generation or cursor
;   eg < sg
;   eg == sg and ec != sc + 1
;   eg > sg and ec <= sc
(define-fun accept ((sg Int) (sc Int) (eg Int) (ec Int)) Bool
  (and (safe eg) (safe ec)
       (not (< eg sg))
       (not (and (= eg sg) (not (= ec (+ sc 1)))))
       (not (and (> eg sg) (<= ec sc)))))
(declare-const sg Int)
(declare-const sc Int)
(declare-const eg Int)
(declare-const ec Int)
(declare-const xg Int)   ; a second, arbitrary event
(declare-const xc Int)

(assert (and (safe sg) (safe sc)))
(assert (accept sg sc eg ec))   ; the next state is (eg, ec)

; --- negated claim ---
(assert (not (and
  (not (accept eg ec eg ec))                              ; 1. redelivery
  (=> (< xg eg) (not (accept eg ec xg xc)))               ; 2. stale generation
  (=> (<= xc ec) (not (accept eg ec xg xc)))              ; 3. cursor reuse
  (=> (accept eg ec xg xc) (> xc ec))                     ;    so cursors are unique along a history
  (=> (= xg sg) (not (accept (+ sg 1) sc xg xc))))))      ; 4. fence after advanceGeneration
(check-sat)
