namespace StaxFormal.SyncJournal

/-- Canonical event-sourced journal frame with `(cursor, generation, blockHash)` fencing
    and `operationId` deduplication. -/
structure JournalFrame where
  cursor : Nat
  generation : Nat
  blockHash : String
  operationId : String
  payload : String
  deriving DecidableEq, Repr

/-- Local-first user intent queued in the outbox; preserved untouched across chain reorgs. -/
structure PendingIntent where
  intentId : String
  payload : String
  deriving DecidableEq, Repr

/-- Typed sync and reorg errors matching `@stax/services` `SyncFencingError` + dedup/reorg guards. -/
inductive SyncError where
  | staleGeneration (expected actual : Nat)
  | nonMonotonicCursor (expected actual : Nat)
  | payloadConflict (operationId expectedPayload actualPayload : String)
  | invalidRollbackTarget (requested currentCursor : Nat)
  deriving DecidableEq, Repr

/-- Full local-first event-sourced journal state. -/
structure JournalState where
  cursor : Nat
  generation : Nat
  headHash : String
  events : List JournalFrame
  opLog : List (String × String)
  pendingIntents : List PendingIntent
  deriving DecidableEq, Repr

/-- Genesis journal state starting at `cursor = 0`, `generation = 1`. -/
def initial (genesisHash : String) : JournalState :=
  { cursor := 0
    generation := 1
    headHash := genesisHash
    events := []
    opLog := []
    pendingIntents := [] }

/-- Look up the canonical payload recorded for `opId` in `opLog`. -/
def lookupOp (opLog : List (String × String)) (opId : String) : Option String :=
  match opLog.find? (fun p => p.1 == opId) with
  | some (_, payload) => some payload
  | none => none

/-- Rebuild the deduplication `opLog` canonically from `events`. -/
def rebuildOpLog (events : List JournalFrame) : List (String × String) :=
  events.map (fun e => (e.operationId, e.payload))

/-- Derive the canonical head block hash from `events` (falling back to `genesisHash`). -/
def headHashOf (genesisHash : String) (events : List JournalFrame) : String :=
  match events.getLast? with
  | some last => last.blockHash
  | none => genesisHash

/-- Enqueue a local-first pending intent into the outbox without mutating canonical chain state. -/
def enqueueIntent (s : JournalState) (intent : PendingIntent) : JournalState :=
  { s with pendingIntents := s.pendingIntents ++ [intent] }

/-- Append a frame under strict `(cursor, generation)` fencing and `operationId` deduplication:
    1. Rejects stale `f.generation < s.generation` (`staleGeneration`).
    2. If `f.operationId` is already present in `s.opLog`:
       - identical payload -> idempotent no-op returning `s` unchanged.
       - conflicting payload -> hard-rejected (`payloadConflict`).
    3. On the same generation, requires `f.cursor == s.cursor + 1`.
       On a strictly newer generation, requires `f.cursor > s.cursor`.
    4. Appends frame to `events` and `opLog` and leaves `pendingIntents` untouched. -/
def appendFrame (s : JournalState) (f : JournalFrame) : Except SyncError JournalState :=
  if f.generation < s.generation then
    Except.error (SyncError.staleGeneration s.generation f.generation)
  else
    match lookupOp s.opLog f.operationId with
    | some prevPayload =>
      if prevPayload == f.payload then
        Except.ok s
      else
        Except.error (SyncError.payloadConflict f.operationId prevPayload f.payload)
    | none =>
      if f.generation == s.generation && f.cursor != s.cursor + 1 then
        Except.error (SyncError.nonMonotonicCursor (s.cursor + 1) f.cursor)
      else if f.generation > s.generation && f.cursor ≤ s.cursor then
        Except.error (SyncError.nonMonotonicCursor (s.cursor + 1) f.cursor)
      else
        Except.ok {
          cursor := f.cursor
          generation := f.generation
          headHash := f.blockHash
          events := s.events ++ [f]
          opLog := s.opLog ++ [(f.operationId, f.payload)]
          pendingIntents := s.pendingIntents
        }

/-- Roll back canonical events to `ancestor` on chain reorg:
    - Rejects `ancestor > s.cursor`.
    - Retains canonical prefix (`e.cursor ≤ ancestor`) and drops orphaned suffix.
    - Strictly increments `generation := s.generation + 1`.
    - Rebuilds `opLog` from the retained prefix.
    - Preserves every `pendingIntent` untouched. -/
def rollbackTo (genesisHash : String) (s : JournalState) (ancestor : Nat) :
    Except SyncError JournalState :=
  if ancestor > s.cursor then
    Except.error (SyncError.invalidRollbackTarget ancestor s.cursor)
  else
    let kept := s.events.filter (fun e => decide (e.cursor ≤ ancestor))
    Except.ok {
      cursor := ancestor
      generation := s.generation + 1
      headHash := headHashOf genesisHash kept
      events := kept
      opLog := rebuildOpLog kept
      pendingIntents := s.pendingIntents
    }

/-- Replay a list of frames sequentially through `appendFrame`. -/
def replayFrames : JournalState → List JournalFrame → Except SyncError JournalState
  | s, [] => Except.ok s
  | s, f :: rest => do
    let s' ← appendFrame s f
    replayFrames s' rest

/-- Pure fold projection over a journal's canonical event log. -/
def projectState {σ : Type} (init : σ) (step : σ → JournalFrame → σ) (s : JournalState) : σ :=
  s.events.foldl step init

/-- Pure fresh fold from genesis over a canonical frame list. -/
def foldFromGenesis {σ : Type} (init : σ) (step : σ → JournalFrame → σ)
    (chain : List JournalFrame) : σ :=
  chain.foldl step init

/-- Canonical chain state equivalence (modulo local `pendingIntents` and fencing `generation`). -/
def ChainEquiv (a b : JournalState) : Prop :=
  a.cursor = b.cursor ∧
  a.headHash = b.headHash ∧
  a.events = b.events ∧
  a.opLog = b.opLog

-- ---------------------------------------------------------------------------
-- Helper Lemmas
-- ---------------------------------------------------------------------------

private theorem lookupOp_append_fresh (opLog : List (String × String))
    (opId1 payload1 opId2 : String)
    (hnone : lookupOp opLog opId2 = none)
    (hne : opId1 ≠ opId2) :
    lookupOp (opLog ++ [(opId1, payload1)]) opId2 = none := by
  unfold lookupOp at hnone ⊢
  cases hfind : opLog.find? (fun p => p.1 == opId2) with
  | some val =>
    simp [hfind] at hnone
  | none =>
    have hneq : (opId1 == opId2) = false := beq_false_of_ne hne
    rw [List.find?_append, hfind]
    simp [hneq]

private theorem headHashOf_append_singleton (genesisHash : String)
    (events : List JournalFrame) (f : JournalFrame) :
    headHashOf genesisHash (events ++ [f]) = f.blockHash := by
  unfold headHashOf
  simp [List.getLast?_append]

private theorem replayFrames_append (s : JournalState) (xs ys : List JournalFrame) :
    replayFrames s (xs ++ ys) = (do
      let s1 ← replayFrames s xs
      replayFrames s1 ys) := by
  induction xs generalizing s with
  | nil =>
    simp [replayFrames, bind, Except.bind]
  | cons x rest ih =>
    simp only [List.cons_append, replayFrames, bind, Except.bind]
    cases hstep : appendFrame s x with
    | error e => rfl
    | ok s1 => exact ih s1

-- ---------------------------------------------------------------------------
-- Formal Theorems (0 sorrys)
-- ---------------------------------------------------------------------------

/-- Any frame with stale `generation < currentGen` is unconditionally rejected without mutation. -/
theorem stale_generation_rejected (s : JournalState) (f : JournalFrame)
    (hlt : f.generation < s.generation) :
    appendFrame s f = Except.error (SyncError.staleGeneration s.generation f.generation) := by
  unfold appendFrame
  simp [hlt]

/-- On the same generation, any fresh frame with `cursor ≤ s.cursor` is rejected without mutation. -/
theorem same_gen_le_cursor_rejected (s : JournalState) (f : JournalFrame)
    (hgen : f.generation = s.generation)
    (hfresh : lookupOp s.opLog f.operationId = none)
    (hle : f.cursor ≤ s.cursor) :
    appendFrame s f = Except.error (SyncError.nonMonotonicCursor (s.cursor + 1) f.cursor) := by
  have hne : f.cursor ≠ s.cursor + 1 := by omega
  have hbne : (f.cursor != s.cursor + 1) = true := bne_iff_ne.mpr hne
  unfold appendFrame
  simp [hfresh, hgen, hbne]

/-- On the same generation, any fresh frame with `cursor ≠ s.cursor + 1` (stale or skipped) is rejected. -/
theorem same_gen_non_contiguous_cursor_rejected (s : JournalState) (f : JournalFrame)
    (hgen : f.generation = s.generation)
    (hfresh : lookupOp s.opLog f.operationId = none)
    (hne : f.cursor ≠ s.cursor + 1) :
    appendFrame s f = Except.error (SyncError.nonMonotonicCursor (s.cursor + 1) f.cursor) := by
  have hbne : (f.cursor != s.cursor + 1) = true := bne_iff_ne.mpr hne
  unfold appendFrame
  simp [hfresh, hgen, hbne]

/-- Even on a higher generation, any fresh frame with `cursor ≤ s.cursor` is rejected. -/
theorem higher_gen_le_cursor_rejected (s : JournalState) (f : JournalFrame)
    (hgt : f.generation > s.generation)
    (hfresh : lookupOp s.opLog f.operationId = none)
    (hle : f.cursor ≤ s.cursor) :
    appendFrame s f = Except.error (SyncError.nonMonotonicCursor (s.cursor + 1) f.cursor) := by
  have hnotlt : ¬ (f.generation < s.generation) := by omega
  have hneqGen : (f.generation == s.generation) = false := beq_false_of_ne (by omega)
  unfold appendFrame
  simp [hnotlt, hfresh, hneqGen, hgt, hle]

/-- Every accepted `appendFrame` advances `(generation, cursor)` monotonically (`s.gen ≤ s'.gen ∧ s.cursor ≤ s'.cursor`). -/
theorem appendFrame_monotone (s s' : JournalState) (f : JournalFrame)
    (hok : appendFrame s f = Except.ok s') :
    s.generation ≤ s'.generation ∧ s.cursor ≤ s'.cursor := by
  unfold appendFrame at hok
  split at hok
  · cases hok
  · rename_i hnotlt
    cases hlook : lookupOp s.opLog f.operationId with
    | some prev =>
      simp only [hlook] at hok
      split at hok
      · cases hok
        exact ⟨Nat.le_refl _, Nat.le_refl _⟩
      · cases hok
    | none =>
      simp only [hlook] at hok
      split at hok
      · cases hok
      · rename_i hnotSameBad
        split at hok
        · cases hok
        · rename_i hnotHighBad
          cases hok
          dsimp only
          refine ⟨by omega, ?_⟩
          by_cases hEq : f.generation = s.generation
          · have hbe : (f.generation == s.generation) = true := beq_iff_eq.mpr hEq
            by_cases hcur : f.cursor = s.cursor + 1
            · omega
            · have hbne : (f.cursor != s.cursor + 1) = true := bne_iff_ne.mpr hcur
              simp [hbe, hbne] at hnotSameBad
          · have hgt : f.generation > s.generation := by omega
            simp only [Bool.and_eq_true, decide_eq_true_eq, not_and] at hnotHighBad
            have hnotle := hnotHighBad hgt
            omega

/-- Duplicate `operationId` with identical payload (on non-stale generation) is an exact idempotent no-op. -/
theorem duplicate_op_identical_payload_noop (s : JournalState) (f : JournalFrame)
    (hgen : s.generation ≤ f.generation)
    (hdup : lookupOp s.opLog f.operationId = some f.payload) :
    appendFrame s f = Except.ok s := by
  have hnotlt : ¬ (f.generation < s.generation) := Nat.not_lt.mpr hgen
  unfold appendFrame
  simp [hnotlt, hdup]

/-- Duplicate `operationId` with a conflicting payload is hard-rejected with `payloadConflict`. -/
theorem duplicate_op_conflicting_payload_rejected (s : JournalState) (f : JournalFrame)
    (existingPayload : String)
    (hgen : s.generation ≤ f.generation)
    (hdup : lookupOp s.opLog f.operationId = some existingPayload)
    (hconflict : existingPayload ≠ f.payload) :
    appendFrame s f =
      Except.error (SyncError.payloadConflict f.operationId existingPayload f.payload) := by
  have hnotlt : ¬ (f.generation < s.generation) := Nat.not_lt.mpr hgen
  have hbeq : (existingPayload == f.payload) = false := beq_false_of_ne hconflict
  unfold appendFrame
  simp [hnotlt, hdup, hbeq]

/-- `appendFrame` never modifies `pendingIntents`. -/
theorem appendFrame_preserves_pendingIntents (s s' : JournalState) (f : JournalFrame)
    (hok : appendFrame s f = Except.ok s') :
    s'.pendingIntents = s.pendingIntents := by
  unfold appendFrame at hok
  split at hok
  · cases hok
  · cases hlook : lookupOp s.opLog f.operationId with
    | some _ =>
      simp only [hlook] at hok
      split at hok <;> cases hok
      rfl
    | none =>
      simp only [hlook] at hok
      split at hok
      · cases hok
      · split at hok
        · cases hok
        · cases hok
          rfl

/-- `replayFrames` preserves every `pendingIntent` untouched and advances `generation` monotonically. -/
theorem replayFrames_preserves_intents_and_gen_monotone (s s' : JournalState)
    (frames : List JournalFrame)
    (hok : replayFrames s frames = Except.ok s') :
    s'.pendingIntents = s.pendingIntents ∧ s.generation ≤ s'.generation := by
  induction frames generalizing s with
  | nil =>
    simp only [replayFrames] at hok
    cases hok
    exact ⟨rfl, Nat.le_refl _⟩
  | cons f rest ih =>
    simp only [replayFrames, bind, Except.bind] at hok
    cases hstep : appendFrame s f with
    | error e =>
      simp [hstep] at hok
    | ok s1 =>
      simp only [hstep] at hok
      have h1 := appendFrame_preserves_pendingIntents s s1 f hstep
      have h2 := (appendFrame_monotone s s1 f hstep).1
      have ⟨hrest1, hrest2⟩ := ih s1 hok
      exact ⟨by rw [hrest1, h1], Nat.le_trans h2 hrest2⟩

/-- `enqueueIntent` records the intent in `pendingIntents` without modifying canonical chain state. -/
theorem enqueueIntent_preserves_chain_state (s : JournalState) (intent : PendingIntent) :
    let s' := enqueueIntent s intent
    ChainEquiv s' s ∧ s'.generation = s.generation ∧ intent ∈ s'.pendingIntents := by
  simp [enqueueIntent, ChainEquiv]

/-- Rolling back to a cursor strictly above `s.cursor` is unconditionally rejected. -/
theorem rollbackTo_above_cursor_rejected (genesisHash : String) (s : JournalState) (ancestor : Nat)
    (hgt : ancestor > s.cursor) :
    rollbackTo genesisHash s ancestor =
      Except.error (SyncError.invalidRollbackTarget ancestor s.cursor) := by
  unfold rollbackTo
  simp [hgt]

/-- `rollbackTo` strictly increments `generation` (`nextGen = currentGen + 1`), sets `cursor = ancestor`,
    and preserves every `pendingIntent` untouched. -/
theorem rollbackTo_increments_generation_and_preserves_intents
    (genesisHash : String) (s s' : JournalState) (ancestor : Nat)
    (hok : rollbackTo genesisHash s ancestor = Except.ok s') :
    s'.generation = s.generation + 1 ∧
    s'.cursor = ancestor ∧
    s'.pendingIntents = s.pendingIntents := by
  unfold rollbackTo at hok
  split at hok
  · cases hok
  · cases hok
    exact ⟨rfl, rfl, rfl⟩

/-- `rollbackTo` keeps the exact canonical prefix `pfx` and drops the entire orphaned suffix `oldSuffix`. -/
theorem rollbackTo_truncates_orphaned_suffix
    (genesisHash : String) (s s' : JournalState) (ancestor : Nat)
    (pfx oldSuffix : List JournalFrame)
    (hevents : s.events = pfx ++ oldSuffix)
    (hpfx : ∀ e ∈ pfx, e.cursor ≤ ancestor)
    (hold : ∀ e ∈ oldSuffix, e.cursor > ancestor)
    (hle : ancestor ≤ s.cursor)
    (hok : rollbackTo genesisHash s ancestor = Except.ok s') :
    s'.events = pfx ∧
    s'.opLog = rebuildOpLog pfx ∧
    s'.headHash = headHashOf genesisHash pfx ∧
    s'.generation = s.generation + 1 ∧
    s'.pendingIntents = s.pendingIntents := by
  have hnotgt : ¬ (ancestor > s.cursor) := Nat.not_lt.mpr hle
  unfold rollbackTo at hok
  simp only [hnotgt, ↓reduceIte] at hok
  cases hok
  have hfilterPfx : pfx.filter (fun e => decide (e.cursor ≤ ancestor)) = pfx := by
    rw [List.filter_eq_self]
    intro e he
    exact decide_eq_true (hpfx e he)
  have hfilterOld : oldSuffix.filter (fun e => decide (e.cursor ≤ ancestor)) = [] := by
    rw [List.filter_eq_nil_iff]
    intro e he
    have hgt := hold e he
    simp [Nat.not_le.mpr hgt]
  have hkept : s.events.filter (fun e => decide (e.cursor ≤ ancestor)) = pfx := by
    rw [hevents, List.filter_append, hfilterPfx, hfilterOld, List.append_nil]
  simp [hkept]

/-- `appendFrame` preserves the canonical `opLog = rebuildOpLog events` and `headHash = headHashOf` invariants. -/
theorem appendFrame_preserves_canonical_invariants (genesisHash : String) (s s' : JournalState)
    (f : JournalFrame)
    (hop : s.opLog = rebuildOpLog s.events)
    (hhead : s.headHash = headHashOf genesisHash s.events)
    (hok : appendFrame s f = Except.ok s') :
    s'.opLog = rebuildOpLog s'.events ∧ s'.headHash = headHashOf genesisHash s'.events := by
  unfold appendFrame at hok
  split at hok
  · cases hok
  · cases hlook : lookupOp s.opLog f.operationId with
    | some _ =>
      simp only [hlook] at hok
      split at hok <;> cases hok
      exact ⟨hop, hhead⟩
    | none =>
      simp only [hlook] at hok
      split at hok
      · cases hok
      · split at hok
        · cases hok
        · cases hok
          refine ⟨?_, ?_⟩
          · simp [rebuildOpLog, hop]
          · exact (headHashOf_append_singleton genesisHash s.events f).symm

/-- Replaying a list of fresh, distinct-`operationId` frames appends them verbatim to `s.events`. -/
theorem replayFrames_fresh_appends_verbatim (s s' : JournalState) (frames : List JournalFrame)
    (hfresh : ∀ f ∈ frames, lookupOp s.opLog f.operationId = none)
    (hnodup : (frames.map (·.operationId)).Nodup)
    (hok : replayFrames s frames = Except.ok s') :
    s'.events = s.events ++ frames := by
  induction frames generalizing s with
  | nil =>
    simp only [replayFrames] at hok
    cases hok
    simp
  | cons f rest ih =>
    simp only [replayFrames, bind, Except.bind] at hok
    cases hstep : appendFrame s f with
    | error e => simp [hstep] at hok
    | ok s1 =>
      simp only [hstep] at hok
      have hfFresh : lookupOp s.opLog f.operationId = none := hfresh f (by simp)
      have hs1 : s1.events = s.events ++ [f] ∧ s1.opLog = s.opLog ++ [(f.operationId, f.payload)] := by
        unfold appendFrame at hstep
        split at hstep
        · cases hstep
        · simp only [hfFresh] at hstep
          split at hstep
          · cases hstep
          · split at hstep
            · cases hstep
            · cases hstep
              exact ⟨rfl, rfl⟩
      simp only [List.map_cons, List.nodup_cons] at hnodup
      rcases hnodup with ⟨hnotmem, hnodupRest⟩
      have hrestFresh : ∀ g ∈ rest, lookupOp s1.opLog g.operationId = none := by
        intro g hg
        rw [hs1.2]
        have hgOld : lookupOp s.opLog g.operationId = none := hfresh g (by simp [hg])
        have hne : f.operationId ≠ g.operationId := by
          intro heq
          apply hnotmem
          exact List.mem_map.mpr ⟨g, hg, heq.symm⟩
        exact lookupOp_append_fresh s.opLog f.operationId f.payload g.operationId hgOld hne
      have hih := ih s1 hrestFresh hnodupRest hok
      rw [hih, hs1.1]
      simp [List.append_assoc]

/-- Reorg equivalence (Projection Form): rolling back `pfx ++ oldSuffix` to `ancestor` and
    replaying a canonical fresh `newSuffix` produces the EXACT same projected state as a fresh
    fold from genesis over `pfx ++ newSuffix`, strictly advances `generation`, and preserves all
    `pendingIntents` untouched. -/
theorem rollback_then_replay_equals_fresh_genesis_fold
    {σ : Type} (init : σ) (step : σ → JournalFrame → σ)
    (genesisHash : String) (s sRolled sReorged : JournalState) (ancestor : Nat)
    (pfx oldSuffix newSuffix : List JournalFrame)
    (hevents : s.events = pfx ++ oldSuffix)
    (hpfx : ∀ e ∈ pfx, e.cursor ≤ ancestor)
    (hold : ∀ e ∈ oldSuffix, e.cursor > ancestor)
    (hle : ancestor ≤ s.cursor)
    (hrollback : rollbackTo genesisHash s ancestor = Except.ok sRolled)
    (hfresh : ∀ f ∈ newSuffix, lookupOp (rebuildOpLog pfx) f.operationId = none)
    (hnodup : (newSuffix.map (·.operationId)).Nodup)
    (hreplay : replayFrames sRolled newSuffix = Except.ok sReorged) :
    projectState init step sReorged = foldFromGenesis init step (pfx ++ newSuffix) ∧
    sReorged.events = pfx ++ newSuffix ∧
    sReorged.generation ≥ s.generation + 1 ∧
    sReorged.pendingIntents = s.pendingIntents := by
  have ⟨hEv, hOp, _, hGen, hInt⟩ :=
    rollbackTo_truncates_orphaned_suffix genesisHash s sRolled ancestor pfx oldSuffix
      hevents hpfx hold hle hrollback
  have hfreshRolled : ∀ f ∈ newSuffix, lookupOp sRolled.opLog f.operationId = none := by
    rw [hOp]
    exact hfresh
  have hReorgEv : sReorged.events = pfx ++ newSuffix := by
    have h := replayFrames_fresh_appends_verbatim sRolled sReorged newSuffix hfreshRolled hnodup hreplay
    rw [h, hEv]
  have ⟨hInt2, hGen2⟩ := replayFrames_preserves_intents_and_gen_monotone sRolled sReorged newSuffix hreplay
  refine ⟨?_, hReorgEv, by omega, by rw [hInt2, hInt]⟩
  unfold projectState foldFromGenesis
  rw [hReorgEv]

/-- Reorg equivalence (Full Journal State Form): even in the presence of duplicate frames in
    `newSuffix`, rollback + replay produces a journal with the EXACT same `(cursor, headHash,
    events, opLog)` and projected state as replaying `pfx ++ newSuffix` directly from `initial`. -/
theorem rollback_then_replay_matches_fresh_replay_from_genesis
    (genesisHash : String) (s sRolled sReorged sPfx sFresh : JournalState) (ancestor : Nat)
    (pfx oldSuffix newSuffix : List JournalFrame)
    (hevents : s.events = pfx ++ oldSuffix)
    (hpfx : ∀ e ∈ pfx, e.cursor ≤ ancestor)
    (hold : ∀ e ∈ oldSuffix, e.cursor > ancestor)
    (hle : ancestor ≤ s.cursor)
    (hrollback : rollbackTo genesisHash s ancestor = Except.ok sRolled)
    (hreplayReorg : replayFrames sRolled newSuffix = Except.ok sReorged)
    (hreplayPfx : replayFrames (initial genesisHash) pfx = Except.ok sPfx)
    (hpfxCursor : sPfx.cursor = ancestor)
    (hpfxEvents : sPfx.events = pfx)
    (hreplayFresh : replayFrames (initial genesisHash) (pfx ++ newSuffix) = Except.ok sFresh) :
    ChainEquiv sReorged sFresh ∧
    sReorged.pendingIntents = s.pendingIntents ∧
    (∀ {σ : Type} (init : σ) (step : σ → JournalFrame → σ),
      projectState init step sReorged = projectState init step sFresh) := by
  have hStepEquiv : ∀ (a b a' b' : JournalState) (f : JournalFrame),
      ChainEquiv a b →
      appendFrame a f = Except.ok a' →
      appendFrame b f = Except.ok b' →
      ChainEquiv a' b' := by
    intro a b a' b' f ⟨hcur, hhd, hev, hop⟩ ha hb
    unfold appendFrame at ha hb
    split at ha
    · cases ha
    · split at hb
      · cases hb
      · cases hlook : lookupOp a.opLog f.operationId with
        | some prev =>
          have hlookB : lookupOp b.opLog f.operationId = some prev := by rw [← hop]; exact hlook
          simp only [hlook] at ha
          simp only [hlookB] at hb
          split at ha
          · rename_i hmatch
            simp only [hmatch, ↓reduceIte] at hb
            cases ha; cases hb
            exact ⟨hcur, hhd, hev, hop⟩
          · cases ha
        | none =>
          have hlookB : lookupOp b.opLog f.operationId = none := by rw [← hop]; exact hlook
          simp only [hlook] at ha
          simp only [hlookB] at hb
          split at ha
          · cases ha
          · split at ha
            · cases ha
            · split at hb
              · cases hb
              · split at hb
                · cases hb
                · cases ha; cases hb
                  exact ⟨rfl, rfl, by simp [hev], by simp [hop]⟩
  have hReplayEquiv : ∀ (fs : List JournalFrame) (a b a' b' : JournalState),
      ChainEquiv a b →
      replayFrames a fs = Except.ok a' →
      replayFrames b fs = Except.ok b' →
      ChainEquiv a' b' := by
    intro fs
    induction fs with
    | nil =>
      intro a b a' b' heq ha hb
      simp only [replayFrames] at ha hb
      cases ha; cases hb
      exact heq
    | cons f rest ih =>
      intro a b a' b' heq ha hb
      simp only [replayFrames, bind, Except.bind] at ha hb
      cases ha1 : appendFrame a f with
      | error _ => simp [ha1] at ha
      | ok a1 =>
        cases hb1 : appendFrame b f with
        | error _ => simp [hb1] at hb
        | ok b1 =>
          simp only [ha1] at ha
          simp only [hb1] at hb
          exact ih a1 b1 a' b' (hStepEquiv a b a1 b1 f heq ha1 hb1) ha hb
  have hReplayInv : ∀ (fs : List JournalFrame) (st st' : JournalState),
      st.opLog = rebuildOpLog st.events →
      st.headHash = headHashOf genesisHash st.events →
      replayFrames st fs = Except.ok st' →
      st'.opLog = rebuildOpLog st'.events ∧ st'.headHash = headHashOf genesisHash st'.events := by
    intro fs
    induction fs with
    | nil =>
      intro st st' hop hhd hrep
      simp only [replayFrames] at hrep
      cases hrep
      exact ⟨hop, hhd⟩
    | cons f rest ih =>
      intro st st' hop hhd hrep
      simp only [replayFrames, bind, Except.bind] at hrep
      cases h1 : appendFrame st f with
      | error _ => simp [h1] at hrep
      | ok st1 =>
        simp only [h1] at hrep
        have ⟨hop1, hhd1⟩ := appendFrame_preserves_canonical_invariants genesisHash st st1 f hop hhd h1
        exact ih st1 st' hop1 hhd1 hrep
  have ⟨hPfxOp, hPfxHead⟩ :=
    hReplayInv pfx (initial genesisHash) sPfx rfl rfl hreplayPfx
  have ⟨hRollEv, hRollOp, hRollHead, _, hRollInt⟩ :=
    rollbackTo_truncates_orphaned_suffix genesisHash s sRolled ancestor pfx oldSuffix
      hevents hpfx hold hle hrollback
  have hRollCur : sRolled.cursor = ancestor :=
    (rollbackTo_increments_generation_and_preserves_intents genesisHash s sRolled ancestor hrollback).2.1
  have hEquivMid : ChainEquiv sRolled sPfx := by
    refine ⟨?_, ?_, ?_, ?_⟩
    · rw [hRollCur, hpfxCursor]
    · rw [hRollHead, hPfxHead, hpfxEvents]
    · rw [hRollEv, hpfxEvents]
    · rw [hRollOp, hPfxOp, hpfxEvents]
  have hFreshSuffix : replayFrames sPfx newSuffix = Except.ok sFresh := by
    rw [replayFrames_append, hreplayPfx] at hreplayFresh
    simpa [bind, Except.bind] using hreplayFresh
  have hFinalEquiv := hReplayEquiv newSuffix sRolled sPfx sReorged sFresh hEquivMid hreplayReorg hFreshSuffix
  have hIntFinal := (replayFrames_preserves_intents_and_gen_monotone sRolled sReorged newSuffix hreplayReorg).1
  refine ⟨hFinalEquiv, by rw [hIntFinal, hRollInt], ?_⟩
  intro σ init step
  unfold projectState
  rw [hFinalEquiv.2.2.1]

end StaxFormal.SyncJournal
