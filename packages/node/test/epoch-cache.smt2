; z3 packages/node/test/epoch-cache.smt2
; Inductive refinement of the EpochStateCache model by observation at any key.
; Keys and values are opaque. Epoch arithmetic models JS while the count of
; invalidations stays within Number.MAX_SAFE_INTEGER. See router.test.ts for
; the finite comparison of the TypeScript implementation with the same oracle.
(set-logic ALL)
(declare-sort Key 0)
(declare-sort Value 0)
(declare-datatype Result ((miss) (hit (payload Value))))
(declare-datatype Entry ((empty) (tagged (stamp Int) (data Value))))
(declare-datatype Op ((setImmutable) (setMutable) (advanceEpoch) (resetFork)))
(declare-const query Key)
(declare-const key Key)
(declare-const value Value)
(declare-const op Op)

; Concrete model: two maps, with an epoch tag on mutable writes.
(declare-datatype Cache ((cache (epoch Int) (immutable (Array Key Result))
                                (mutable (Array Key Entry)))))
(define-fun cleared () (Array Key Entry) ((as const (Array Key Entry)) empty))
(define-fun initial () Cache (cache 0 ((as const (Array Key Result)) miss) cleared))
(define-fun step ((c Cache)) Cache
  (ite (= op setImmutable)
       (cache (epoch c) (store (immutable c) key (hit value)) (mutable c))
  (ite (= op setMutable)
       (cache (epoch c) (immutable c) (store (mutable c) key (tagged (epoch c) value)))
       (cache (+ (epoch c) 1) (immutable c) cleared))))

(define-fun readMutable ((c Cache)) Result
  (let ((e (select (mutable c) query)))
    (ite (and ((_ is tagged) e) (= (stamp e) (epoch c))) (hit (data e)) miss)))

; The history summary retains writes across resets. Indices start at zero,
; with -1 denoting no such event. Only writes at the observed key count.
(declare-datatype History ((history (size Int) (resets Int) (lastReset Int)
                                    (lastWrite Int) (lastMutable Result) (lastImmutable Result))))
(define-fun start () History (history 0 0 (- 1) (- 1) miss miss))
(define-fun append ((h History)) History
  (let ((reset (or (= op advanceEpoch) (= op resetFork)))
        (write (and (= key query) (= op setMutable))))
    (history (+ (size h) 1)
             (+ (resets h) (ite reset 1 0))
             (ite reset (size h) (lastReset h))
             (ite write (size h) (lastWrite h))
             (ite write (hit value) (lastMutable h))
             (ite (and (= key query) (= op setImmutable)) (hit value) (lastImmutable h)))))

(define-fun agrees ((c Cache) (h History)) Bool
  (and (< (lastReset h) (size h))
       (< (lastWrite h) (size h))
       (= (epoch c) (resets h))
       (= (select (immutable c) query) (lastImmutable h))
       (= (readMutable c)
          (ite (> (lastWrite h) (lastReset h)) (lastMutable h) miss))))

; Base case: no observations disagree on the empty history.
(push)
(assert (not (agrees initial start)))
(set-info :status unsat)
(check-sat)
(pop)

; Arbitrary induction hypothesis. Check that it admits two live entries
; at the same key before proving preservation for every operation.
(declare-const c Cache)
(declare-const h History)
(assert (agrees c h))
(push)
(assert (and (distinct (readMutable c) miss) (distinct (select (immutable c) query) miss)))
(set-info :status sat)
(check-sat)
(pop)

(assert (not (agrees (step c) (append h))))
(set-info :status unsat)
(check-sat)
