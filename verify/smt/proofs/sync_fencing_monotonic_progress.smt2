; Theorem: every event accepted by applyFencedEvent strictly advances the
; cursor and never lowers the generation, and the state stays in safe-integer
; range so that state.cursor + 1 is exact in IEEE-754 doubles.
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
(declare-const sg Int)   ; state.generation
(declare-const sc Int)   ; state.cursor
(declare-const eg Int)   ; event.generation
(declare-const ec Int)   ; event.cursor

; Reachable states hold safe integers: the initial state is (1, 0) and every
; accepted event passed the safe-integer guard.
(assert (and (safe sg) (safe sc)))
(assert (accept sg sc eg ec))

; --- negated claim ---
(assert (not (and
  (> ec sc)                                  ; the cursor strictly advances
  (>= eg sg)                                 ; the generation never goes back
  (=> (= eg sg) (= ec (+ sc 1)))             ; no gaps inside a generation
  (and (safe eg) (safe ec))                  ; the next state is a safe-integer state
  (<= (+ sc 1) 9007199254740992))))          ; sc + 1 <= 2^53 is exactly representable
(check-sat)
