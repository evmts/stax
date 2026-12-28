namespace StaxFormal.NodeRouter

/-- Execution mode of the unified local-first Stax node. -/
inductive NodeMode where
  | trusted_local
  | trusted_fork
  | light_client
  deriving DecidableEq, Repr

/-- Classification of node read requests matching `@stax/node`. -/
inductive ReadKind where
  | finalized_bytecode (deployBlock : Option Nat)
  | historical_block (blockNumber : Nat)
  | mutable_account
  | post_fork_block (blockNumber : Nat)
  | address_history
  deriving DecidableEq, Repr

/-- Target execution backend selected by `routeNodeRead`. -/
inductive ReadTarget where
  | lru_cache
  | local_evm
  | fork_engine
  | light_client_verified
  | upstream_rpc
  | minimal_indexer
  deriving DecidableEq, Repr

/-- Pure routing context matching `NodeRouterState` in `@stax/node`. -/
structure RouterState where
  mode : NodeMode
  forkBlock : Option Nat
  epoch : Nat
  inImmutableCache : Bool
  inMutableCache : Bool
  deriving DecidableEq, Repr

/-- Effective fork height (defaults to `0` when omitted, matching `forkBlockNumber ?? 0n`). -/
def effectiveForkBlock (st : RouterState) : Nat :=
  st.forkBlock.getD 0

/-- Classify a `block_by_number` read relative to `forkBlock`. -/
def classifyBlockRead (forkBlock blockNumber : Nat) : ReadKind :=
  if blockNumber > forkBlock then
    ReadKind.post_fork_block blockNumber
  else
    ReadKind.historical_block blockNumber

/-- Pure local-first node read router matching `@stax/node` `routeNodeRead`. -/
def routeNodeRead (req : ReadKind) (st : RouterState) : ReadTarget :=
  match req with
  | ReadKind.address_history => ReadTarget.minimal_indexer
  | ReadKind.finalized_bytecode deployBlock =>
    if st.inImmutableCache then
      ReadTarget.lru_cache
    else
      match st.mode with
      | NodeMode.trusted_local => ReadTarget.local_evm
      | NodeMode.light_client => ReadTarget.light_client_verified
      | NodeMode.trusted_fork =>
        match st.forkBlock, deployBlock with
        | some fb, some b =>
          if b ≤ fb then ReadTarget.upstream_rpc else ReadTarget.fork_engine
        | _, _ => ReadTarget.fork_engine
  | ReadKind.mutable_account =>
    if st.inMutableCache then
      ReadTarget.lru_cache
    else
      match st.mode with
      | NodeMode.trusted_local => ReadTarget.local_evm
      | NodeMode.trusted_fork => ReadTarget.fork_engine
      | NodeMode.light_client => ReadTarget.light_client_verified
  | ReadKind.historical_block n =>
    match st.mode with
    | NodeMode.trusted_local =>
      if st.inImmutableCache then ReadTarget.lru_cache else ReadTarget.local_evm
    | NodeMode.light_client =>
      if st.inImmutableCache then ReadTarget.lru_cache else ReadTarget.light_client_verified
    | NodeMode.trusted_fork =>
      if n > effectiveForkBlock st then
        if st.inMutableCache then ReadTarget.lru_cache else ReadTarget.fork_engine
      else
        if st.inImmutableCache then ReadTarget.lru_cache else ReadTarget.upstream_rpc
  | ReadKind.post_fork_block _ =>
    match st.mode with
    | NodeMode.trusted_local =>
      if st.inImmutableCache then ReadTarget.lru_cache else ReadTarget.local_evm
    | NodeMode.light_client =>
      if st.inImmutableCache then ReadTarget.lru_cache else ReadTarget.light_client_verified
    | NodeMode.trusted_fork =>
      if st.inMutableCache then ReadTarget.lru_cache else ReadTarget.fork_engine

/-- Route a `block_by_number` query by classifying against `effectiveForkBlock st`. -/
def routeBlockByNumber (blockNumber : Nat) (st : RouterState) : ReadTarget :=
  routeNodeRead (classifyBlockRead (effectiveForkBlock st) blockNumber) st

/-- Epoch-partitioned two-tier cache mirroring `EpochStateCache` in `@stax/node`. -/
structure TwoTierCache where
  epoch : Nat
  immutable : List (String × String)
  mutable : List (String × Nat × String)
  deriving DecidableEq, Repr

/-- Initial empty two-tier cache at epoch `0`. -/
def TwoTierCache.empty : TwoTierCache :=
  { epoch := 0, immutable := [], mutable := [] }

/-- Look up an immutable finalized bytecode or historical block entry. -/
def getImmutable (c : TwoTierCache) (key : String) : Option String :=
  match c.immutable.find? (fun e => e.1 == key) with
  | some (_, v) => some v
  | none => none

/-- Insert or update an immutable entry (survives all epoch advances). -/
def setImmutable (c : TwoTierCache) (key val : String) : TwoTierCache :=
  { c with immutable := (key, val) :: c.immutable.filter (fun e => e.1 != key) }

/-- Look up a mutable account/tip entry scoped strictly to `c.epoch`. -/
def getMutable (c : TwoTierCache) (key : String) : Option String :=
  match c.mutable.find? (fun e => e.1 == key) with
  | some (_, ep, v) => if ep == c.epoch then some v else none
  | none => none

/-- Insert or update a mutable entry tagged with the current `c.epoch`. -/
def setMutable (c : TwoTierCache) (key val : String) : TwoTierCache :=
  { c with mutable := (key, c.epoch, val) :: c.mutable.filter (fun e => e.1 != key) }

/-- Advance the mutable state epoch: increments `epoch`, strictly preserves `immutable`,
    and clears every `mutable` entry. -/
def advanceEpoch (c : TwoTierCache) : TwoTierCache :=
  { epoch := c.epoch + 1, immutable := c.immutable, mutable := [] }

/-- Iterate `advanceEpoch` `n` times. -/
def advanceEpochs : Nat → TwoTierCache → TwoTierCache
  | 0, c => c
  | n + 1, c => advanceEpochs n (advanceEpoch c)

/-- Construct a `RouterState` from live cache presence for a given read key. -/
def stateFromCache
    (mode : NodeMode)
    (forkBlock : Option Nat)
    (c : TwoTierCache)
    (immKey mutKey : String) : RouterState :=
  { mode := mode
    forkBlock := forkBlock
    epoch := c.epoch
    inImmutableCache := !immKey.isEmpty && (getImmutable c immKey).isSome
    inMutableCache := !mutKey.isEmpty && (getMutable c mutKey).isSome }

-- ---------------------------------------------------------------------------
-- Formal Theorems (0 sorrys)
-- ---------------------------------------------------------------------------

/-- In `trusted_fork`, live `upstream_rpc` and `minimal_indexer` NEVER serve `mutable_account`. -/
theorem trusted_fork_mutable_never_upstream (st : RouterState)
    (hmode : st.mode = NodeMode.trusted_fork) :
    routeNodeRead ReadKind.mutable_account st ≠ ReadTarget.upstream_rpc ∧
    routeNodeRead ReadKind.mutable_account st ≠ ReadTarget.minimal_indexer := by
  unfold routeNodeRead
  rw [hmode]
  cases st.inMutableCache <;> simp

/-- In `trusted_fork`, live `upstream_rpc` and `minimal_indexer` NEVER serve `post_fork_block`. -/
theorem trusted_fork_post_fork_block_never_upstream (st : RouterState) (n : Nat)
    (hmode : st.mode = NodeMode.trusted_fork) :
    routeNodeRead (ReadKind.post_fork_block n) st ≠ ReadTarget.upstream_rpc ∧
    routeNodeRead (ReadKind.post_fork_block n) st ≠ ReadTarget.minimal_indexer := by
  unfold routeNodeRead
  rw [hmode]
  cases st.inMutableCache <;> simp

/-- In `trusted_fork`, any block read strictly above `effectiveForkBlock st` NEVER routes to
    `upstream_rpc`, whether passed as `historical_block n` or via `routeBlockByNumber n`. -/
theorem trusted_fork_above_fork_never_upstream (st : RouterState) (n : Nat)
    (hmode : st.mode = NodeMode.trusted_fork)
    (hgt : n > effectiveForkBlock st) :
    routeNodeRead (ReadKind.historical_block n) st ≠ ReadTarget.upstream_rpc ∧
    routeBlockByNumber n st ≠ ReadTarget.upstream_rpc := by
  constructor
  · unfold routeNodeRead
    rw [hmode]
    simp only [hgt, ↓reduceIte]
    cases st.inMutableCache <;> simp
  · unfold routeBlockByNumber classifyBlockRead
    simp only [hgt, ↓reduceIte]
    exact (trusted_fork_post_fork_block_never_upstream st n hmode).1

/-- In `trusted_fork`, `mutable_account` routes exclusively to `lru_cache` (on hit) or `fork_engine`. -/
theorem trusted_fork_mutable_exact_target (st : RouterState)
    (hmode : st.mode = NodeMode.trusted_fork) :
    routeNodeRead ReadKind.mutable_account st =
      if st.inMutableCache then ReadTarget.lru_cache else ReadTarget.fork_engine := by
  simp [routeNodeRead, hmode]

/-- In `trusted_fork`, historical blocks at or below `effectiveForkBlock st` route to
    `lru_cache` on immutable cache hit and `upstream_rpc` on miss. -/
theorem trusted_fork_historical_le_fork_exact (st : RouterState) (n : Nat)
    (hmode : st.mode = NodeMode.trusted_fork)
    (hle : n ≤ effectiveForkBlock st) :
    routeNodeRead (ReadKind.historical_block n) st =
      if st.inImmutableCache then ReadTarget.lru_cache else ReadTarget.upstream_rpc := by
  have hnotgt : ¬ (n > effectiveForkBlock st) := Nat.not_lt.mpr hle
  unfold routeNodeRead
  rw [hmode]
  simp [hnotgt]

/-- In `trusted_fork`, bytecode deployed strictly above `forkBlock` (or with unknown deploy block)
    NEVER routes to `upstream_rpc`. -/
theorem trusted_fork_post_fork_bytecode_never_upstream (st : RouterState) (deployBlock : Option Nat)
    (hmode : st.mode = NodeMode.trusted_fork)
    (hpost : match st.forkBlock, deployBlock with
      | some fb, some b => b > fb
      | _, _ => True) :
    routeNodeRead (ReadKind.finalized_bytecode deployBlock) st ≠ ReadTarget.upstream_rpc := by
  unfold routeNodeRead
  rw [hmode]
  cases st.inImmutableCache
  · simp only [Bool.false_eq_true, ↓reduceIte]
    cases hfb : st.forkBlock with
    | none => simp
    | some fb =>
      cases hdb : deployBlock with
      | none => simp
      | some b =>
        simp only [hfb, hdb] at hpost
        have hnotle : ¬ (b ≤ fb) := Nat.not_le.mpr hpost
        simp [hnotle]
  · simp

/-- `routeBlockByNumber` agrees identically with `routeNodeRead (historical_block n)` in every mode. -/
theorem routeBlockByNumber_eq_historical_block (st : RouterState) (n : Nat) :
    routeBlockByNumber n st = routeNodeRead (ReadKind.historical_block n) st := by
  unfold routeBlockByNumber classifyBlockRead
  split
  · rename_i hgt
    cases hmode : st.mode <;> simp [routeNodeRead, hmode, hgt]
  · rfl

/-- In `light_client` mode, NO read ever routes to unverified `fork_engine`, `upstream_rpc`,
    or `local_evm`. -/
theorem light_client_never_routes_to_unverified_fork (st : RouterState) (req : ReadKind)
    (hmode : st.mode = NodeMode.light_client) :
    routeNodeRead req st ≠ ReadTarget.fork_engine ∧
    routeNodeRead req st ≠ ReadTarget.upstream_rpc ∧
    routeNodeRead req st ≠ ReadTarget.local_evm := by
  cases req with
  | address_history =>
    simp [routeNodeRead]
  | finalized_bytecode _ =>
    unfold routeNodeRead
    rw [hmode]
    cases st.inImmutableCache <;> simp
  | mutable_account =>
    unfold routeNodeRead
    rw [hmode]
    cases st.inMutableCache <;> simp
  | historical_block _ =>
    unfold routeNodeRead
    rw [hmode]
    cases st.inImmutableCache <;> simp
  | post_fork_block _ =>
    unfold routeNodeRead
    rw [hmode]
    cases st.inImmutableCache <;> simp

/-- In `trusted_local` mode, EVM reads stay strictly local (`lru_cache` or `local_evm`) and
    never touch `upstream_rpc`, `fork_engine`, or `light_client_verified`. -/
theorem trusted_local_never_routes_remote_or_fork (st : RouterState) (req : ReadKind)
    (hmode : st.mode = NodeMode.trusted_local) :
    routeNodeRead req st ≠ ReadTarget.upstream_rpc ∧
    routeNodeRead req st ≠ ReadTarget.fork_engine ∧
    routeNodeRead req st ≠ ReadTarget.light_client_verified := by
  cases req with
  | address_history =>
    simp [routeNodeRead]
  | finalized_bytecode _ =>
    unfold routeNodeRead
    rw [hmode]
    cases st.inImmutableCache <;> simp
  | mutable_account =>
    unfold routeNodeRead
    rw [hmode]
    cases st.inMutableCache <;> simp
  | historical_block _ =>
    unfold routeNodeRead
    rw [hmode]
    cases st.inImmutableCache <;> simp
  | post_fork_block _ =>
    unfold routeNodeRead
    rw [hmode]
    cases st.inImmutableCache <;> simp

/-- Any immutable cache hit for `finalized_bytecode` always serves directly from `lru_cache`. -/
theorem finalized_bytecode_cache_hit_always_lru (st : RouterState) (deployBlock : Option Nat)
    (hhit : st.inImmutableCache = true) :
    routeNodeRead (ReadKind.finalized_bytecode deployBlock) st = ReadTarget.lru_cache := by
  simp [routeNodeRead, hhit]

/-- `address_history` unconditionally routes to `minimal_indexer` in every mode. -/
theorem address_history_always_minimal_indexer (st : RouterState) :
    routeNodeRead ReadKind.address_history st = ReadTarget.minimal_indexer :=
  rfl

/-- Routing is total and deterministic: every `(req, st)` maps to a unique `ReadTarget`. -/
theorem routeNodeRead_total_and_deterministic (req₁ req₂ : ReadKind) (st₁ st₂ : RouterState) :
    (∃ t : ReadTarget, routeNodeRead req₁ st₁ = t) ∧
    (req₁ = req₂ → st₁ = st₂ → routeNodeRead req₁ st₁ = routeNodeRead req₂ st₂) := by
  constructor
  · exact ⟨routeNodeRead req₁ st₁, rfl⟩
  · intro hreq hst
    subst hreq
    subst hst
    rfl

/-- `advanceEpoch` strictly increments the epoch counter by 1. -/
theorem advanceEpoch_increments_epoch (c : TwoTierCache) :
    (advanceEpoch c).epoch = c.epoch + 1 :=
  rfl

/-- `advanceEpoch` strictly preserves every `immutable` entry and every `getImmutable` lookup. -/
theorem advanceEpoch_preserves_immutable (c : TwoTierCache) :
    (advanceEpoch c).immutable = c.immutable ∧
    (∀ k : String, getImmutable (advanceEpoch c) k = getImmutable c k) := by
  exact ⟨rfl, fun _ => rfl⟩

/-- `advanceEpoch` completely clears every `mutable` entry so all `getMutable` lookups miss. -/
theorem advanceEpoch_clears_mutable (c : TwoTierCache) :
    (advanceEpoch c).mutable = [] ∧
    (∀ k : String, getMutable (advanceEpoch c) k = none) := by
  exact ⟨rfl, fun _ => rfl⟩

/-- Every immutable entry written via `setImmutable` survives arbitrarily many `advanceEpoch` steps. -/
theorem immutable_survives_arbitrary_epoch_advances (c : TwoTierCache) (k v : String) (n : Nat) :
    getImmutable (advanceEpochs n (setImmutable c k v)) k = some v := by
  have hpres : ∀ m (cache : TwoTierCache), getImmutable (advanceEpochs m cache) k = getImmutable cache k := by
    intro m
    induction m with
    | zero => intro cache; rfl
    | succ m ih =>
      intro cache
      simp only [advanceEpochs]
      rw [ih (advanceEpoch cache)]
      rfl
  rw [hpres n (setImmutable c k v)]
  simp [getImmutable, setImmutable]

/-- A mutable entry is readable in the same epoch and guaranteed evicted after `advanceEpoch`. -/
theorem mutable_roundtrip_and_cleared_on_advance (c : TwoTierCache) (k v : String) :
    getMutable (setMutable c k v) k = some v ∧
    getMutable (advanceEpoch (setMutable c k v)) k = none := by
  constructor
  · simp [getMutable, setMutable]
  · rfl

-- ---------------------------------------------------------------------------
-- Hash-keyed immutable cache keys (reorg safety)
-- ---------------------------------------------------------------------------

/-- One character of `[0-9a-f]`. -/
def isLowerHexDigit (ch : Char) : Bool :=
  (decide ('0' ≤ ch) && decide (ch ≤ '9')) || (decide ('a' ≤ ch) && decide (ch ≤ 'f'))

/-- A block hash that `formatImmutableCacheKey` accepts: after lowercasing, `0x` and 64 hex
    digits, not all zero. Lowercasing is ASCII, which agrees with `toLowerCase` on every
    string the check can accept. -/
def validBlockHash (blockHash : String) : Bool :=
  match blockHash.toList.map Char.toLower with
  | '0' :: 'x' :: digits =>
    digits.length == 64 && digits.all isLowerHexDigit && digits.any (fun ch => ch != '0')
  | _ => false

/-- `formatImmutableCacheKey(chainId, blockHash, address)` in `@stax/node`: the key
    `${chainId}:${blockHashLower}:${addressLower}`. `none` models the `Error` it throws when
    the block hash is not a non-zero 32-byte hex string, such as a block number. The key
    names the block by hash and never by number. -/
def immutableCacheKey (chainId : Nat) (blockHash address : String) : Option String :=
  if validBlockHash blockHash then
    some (toString chainId ++ ":" ++ blockHash.toLower ++ ":" ++ address.toLower)
  else none

/-- Normalizing the block hash and address preserves the entire lookup decision,
    including rejection of an invalid block identity. -/
theorem immutableCacheKey_case_normalized (chainId : Nat) {h₁ h₂ a₁ a₂ : String}
    (hh : h₁.toLower = h₂.toLower) (ha : a₁.toLower = a₂.toLower) :
    immutableCacheKey chainId h₁ a₁ = immutableCacheKey chainId h₂ a₂ := by
  have chars := congrArg String.toList hh
  simp only [String.toLower, String.toList_map] at chars
  have valid : validBlockHash h₁ = validBlockHash h₂ := by
    unfold validBlockHash
    rw [chars]
  simp only [immutableCacheKey, valid, hh, ha]

theorem immutableCacheKey_some {chainId : Nat} {blockHash address key : String}
    (h : immutableCacheKey chainId blockHash address = some key) :
    validBlockHash blockHash = true ∧
      key = toString chainId ++ ":" ++ blockHash.toLower ++ ":" ++ address.toLower := by
  unfold immutableCacheKey at h
  by_cases hv : validBlockHash blockHash = true
  · simp only [hv, ↓reduceIte, Option.some.injEq] at h
    exact ⟨hv, h.symm⟩
  · simp [hv] at h

/-- The key is injective in the block hash: for a fixed chain and address, two hashes that
    produce the same key are the same hash up to letter case. -/
theorem immutableCacheKey_injective_blockHash {chainId : Nat} {h₁ h₂ address key : String}
    (e₁ : immutableCacheKey chainId h₁ address = some key)
    (e₂ : immutableCacheKey chainId h₂ address = some key) :
    h₁.toLower = h₂.toLower := by
  obtain ⟨_, k₁⟩ := immutableCacheKey_some e₁
  obtain ⟨_, k₂⟩ := immutableCacheKey_some e₂
  have hl := congrArg String.toList (k₁.symm.trans k₂)
  simp only [String.toList_append, List.append_assoc, List.append_cancel_left_eq] at hl
  exact String.toList_inj.mp (List.append_cancel_right hl)

/-- Block numbers, the zero hash, and short hashes are never accepted as block identity. -/
theorem immutableCacheKey_rejects_non_hash (chainId : Nat) (address : String) :
    immutableCacheKey chainId "25000000" address = none ∧
    immutableCacheKey chainId "0x17d7840" address = none ∧
    immutableCacheKey chainId
      "0x0000000000000000000000000000000000000000000000000000000000000000" address = none := by
  refine ⟨?_, ?_, ?_⟩ <;> simp only [immutableCacheKey] <;> rw [ite_eq_right_iff] <;>
    intro h <;> exact absurd h (by decide)

private theorem find?_filter_of_imp {α : Type} (p q : α → Bool) (l : List α)
    (himp : ∀ x, p x = true → q x = true) :
    (l.filter q).find? p = l.find? p := by
  induction l with
  | nil => rfl
  | cons x xs ih =>
    by_cases hp : p x = true
    · simp [List.filter, himp x hp, List.find?, hp]
    · cases hq : q x <;> simp [List.filter, hq, List.find?, hp, ih]

/-- Writing one immutable key never changes the lookup of a different key. -/
theorem getImmutable_setImmutable_ne (c : TwoTierCache) {k₁ k₂ : String} (v : String)
    (hne : k₁ ≠ k₂) :
    getImmutable (setImmutable c k₁ v) k₂ = getImmutable c k₂ := by
  unfold getImmutable setImmutable
  have hhead : ((k₁, v).1 == k₂) = false := by simpa using hne
  have hfilter :
      (c.immutable.filter (fun e => e.1 != k₁)).find? (fun e => e.1 == k₂) =
        c.immutable.find? (fun e => e.1 == k₂) := by
    apply find?_filter_of_imp
    intro x hx
    have hx' : x.1 = k₂ := by simpa using hx
    simp [hx', Ne.symm hne]
  simp only [List.find?_cons, hhead, hfilter]

/-- Immutable lookups are unchanged by any number of epoch advances. -/
theorem getImmutable_advanceEpochs (n : Nat) (c : TwoTierCache) (k : String) :
    getImmutable (advanceEpochs n c) k = getImmutable c k := by
  induction n generalizing c with
  | zero => rfl
  | succ m ih =>
    simp only [advanceEpochs]
    rw [ih (advanceEpoch c)]
    rfl

/-- Reorg safety. Block `hOld` is cached, then reorged out and replaced by block `hNew` at
    the same height. The entry cached for `hOld` is never served for `hNew`: a lookup under
    the new block's key sees exactly what it saw before the old entry was written, after any
    number of epoch advances. -/
theorem reorged_block_entry_never_served (c : TwoTierCache) (chainId : Nat)
    {hOld hNew address kOld kNew : String} (v : String) (n : Nat)
    (hdiff : hOld.toLower ≠ hNew.toLower)
    (eOld : immutableCacheKey chainId hOld address = some kOld)
    (eNew : immutableCacheKey chainId hNew address = some kNew) :
    getImmutable (setImmutable c kOld v) kNew = getImmutable c kNew ∧
      getImmutable (advanceEpochs n (setImmutable c kOld v)) kNew = getImmutable c kNew := by
  have hne : kOld ≠ kNew := by
    intro heq
    subst heq
    exact hdiff (immutableCacheKey_injective_blockHash eOld eNew)
  have hset := getImmutable_setImmutable_ne c v hne
  exact ⟨hset, by rw [getImmutable_advanceEpochs, hset]⟩

end StaxFormal.NodeRouter
