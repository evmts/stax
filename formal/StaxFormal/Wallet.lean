namespace StaxFormal.Wallet

/-!
# Simulation-before-sign wallet gate

Formal model of `makeMemoryWalletService` in `packages/services/src/wallet.ts`.

The model keeps the exact order of the refusal checks in `approveEnvelope`,
`signApprovedEnvelope` and `signTransaction`, so the native `stax-oracle`
predicts the same typed error as the TypeScript service for every input
(`fuzz/lean-oracle.fuzz.test.ts`).

Abstractions, stated once:

* A digest is a natural number. Two envelopes with equal digests are the same
  envelope. This is SHA-256 collision resistance, which Lean cannot prove.
* Syntactic field validity (safe integers, 32-byte hex, supported transaction
  type) is a Boolean computed by the caller. The model decides what the wallet
  does with a valid or invalid field, not how validity is parsed.
* `attestationOk` is the result of the HMAC-SHA256 receipt attestation check.
-/

/-- Who triggered the call: a person, or a connected AI agent. -/
inductive Trigger where
  | user
  | agent
  deriving DecidableEq, Repr

def Trigger.isAgent : Trigger → Bool
  | Trigger.agent => true
  | Trigger.user => false

/-- Typed refusals of `WalletService`. One constructor per TypeScript error class. -/
inductive WalletError where
  | personOnly
  | unsupportedTxType
  | approvalExpired
  | envelopeMismatch
  | simulationRequired
  | opaqueRawSignRefused
  deriving DecidableEq, Repr

/-- A `SimulationReceipt` as the wallet sees it. -/
structure Receipt where
  receiptId : Nat
  /-- `verifierTag === "zevm-local-fork"`. -/
  verifierOk : Bool
  /-- `executionKind === "fork_execution"`. -/
  forkExecution : Bool
  succeeded : Bool
  /-- chainId, timestamps, forkBlockNumber and gasUsed are safe non-negative values. -/
  numericsValid : Bool
  expiresAtMs : Nat
  expiresAt : Nat
  /-- `0` models a missing, malformed or all-zero block hash. -/
  blockHash : Nat
  /-- The optional `simulationBlockHash` field agrees with `blockHash`. -/
  simBlockHashAgrees : Bool
  /-- `envelopeDigest` is a well-formed 32-byte value. -/
  envelopeDigestValid : Bool
  /-- The optional `canonicalEnvelopeDigest` field agrees with `envelopeDigest`. -/
  canonicalAgrees : Bool
  envelopeDigest : Nat
  chainId : Nat
  /-- The HMAC-SHA256 attestation over every receipt field verifies. -/
  attestationOk : Bool
  txDigest : Nat
  deriving DecidableEq, Repr

/-- An `UnsignedTransactionEnvelope` as the wallet sees it. -/
structure Envelope where
  account : Nat
  chainId : Nat
  txTypeSupported : Bool
  expiresAtValid : Bool
  chainNonceValid : Bool
  amountsValid : Bool
  expiresAt : Nat
  /-- `0` models a malformed or all-zero `simulationBlockHash`. -/
  simBlockHash : Nat
  /-- Canonical 12-field envelope digest. -/
  digest : Nat
  /-- Digest of the transaction payload the simulator executed. -/
  txDigest : Nat
  deriving DecidableEq, Repr

/-- An approval recorded inside the wallet closure. Callers cannot write it. -/
structure Approval where
  approvalId : Nat
  digest : Nat
  expiresAt : Nat
  receiptId : Nat
  simulation : Receipt
  deriving DecidableEq, Repr

/-- The `EnvelopeApproval` object a caller passes back to `signApprovedEnvelope`.
    Every field is caller controlled, so the model treats all of it as untrusted. -/
structure ApprovalClaim where
  approvalId : Nat
  digest : Nat
  approvedBy : Nat
  timestampsValid : Bool
  expiresAt : Nat
  deriving DecidableEq, Repr

/-- A `TransactionRequest` passed to the direct `signTransaction` path. -/
structure TxRequest where
  fromAccount : Nat
  chainId : Nat
  txTypeSupported : Bool
  chainNonceValid : Bool
  expiresAtValid : Bool
  amountsValid : Bool
  expiresAt : Option Nat
  simBlockHash : Option Nat
  /-- Canonical digest of the envelope normalized from this request and its receipt. -/
  digest : Nat
  txDigest : Nat
  deriving DecidableEq, Repr

structure WalletState where
  account : Nat
  seq : Nat
  approvals : List Approval
  deriving DecidableEq, Repr

/-- What a successful signing call binds into the signature. -/
structure Signed where
  digest : Nat
  approvalId : Option Nat
  receiptId : Nat
  deriving DecidableEq, Repr

def initial (account : Nat) : WalletState :=
  { account := account, seq := 0, approvals := [] }

/-- One guard: the condition that must hold, and the refusal when it does not. -/
abbrev Check := Bool × WalletError

/-- The refusal of the first failing guard, in source order. `none` means every guard holds. -/
def firstError : List Check → Option WalletError
  | [] => none
  | (ok, err) :: rest => if ok then firstError rest else some err

/-- Guards shared by `approveEnvelope` and `signApprovedEnvelope`, in source order:
    personOnly, supported type, `validateNow`, then `validateEnvelopeNumerics`. -/
def entryChecks (trigger : Trigger) (e : Envelope) (nowValid : Bool) : List Check :=
  [ (!trigger.isAgent, WalletError.personOnly),
    (e.txTypeSupported, WalletError.unsupportedTxType),
    (nowValid, WalletError.approvalExpired),
    (e.expiresAtValid, WalletError.approvalExpired),
    (e.chainNonceValid, WalletError.envelopeMismatch),
    (e.amountsValid, WalletError.envelopeMismatch),
    (e.simBlockHash != 0, WalletError.envelopeMismatch) ]

/-- `validateSimulation`: every guard refuses with `SimulationRequiredError`. -/
def simulationChecks (chainId txDigest : Nat) (r : Receipt) (now : Nat) : List Check :=
  [ (r.verifierOk, WalletError.simulationRequired),
    (r.forkExecution, WalletError.simulationRequired),
    (r.succeeded, WalletError.simulationRequired),
    (r.numericsValid, WalletError.simulationRequired),
    (decide (now ≤ r.expiresAtMs), WalletError.simulationRequired),
    (decide (now ≤ r.expiresAt), WalletError.simulationRequired),
    (r.blockHash != 0, WalletError.simulationRequired),
    (r.simBlockHashAgrees, WalletError.simulationRequired),
    (r.envelopeDigestValid, WalletError.simulationRequired),
    (r.canonicalAgrees, WalletError.simulationRequired),
    (r.chainId == chainId, WalletError.simulationRequired),
    (r.attestationOk, WalletError.simulationRequired),
    (r.txDigest == txDigest, WalletError.simulationRequired) ]

/-- The receipt must describe exactly this envelope. -/
def bindingChecks (e : Envelope) (r : Receipt) : List Check :=
  [ (r.blockHash == e.simBlockHash, WalletError.envelopeMismatch),
    (r.envelopeDigest == e.digest, WalletError.envelopeMismatch) ]

def approvePreChecks (w : WalletState) (e : Envelope) (trigger : Trigger) (nowValid : Bool)
    (now : Nat) : List Check :=
  entryChecks trigger e nowValid ++
    [ (decide (now ≤ e.expiresAt), WalletError.approvalExpired),
      (e.account == w.account, WalletError.envelopeMismatch) ]

/-- `Math.min(envelope.expiresAt, receipt.expiresAtMs, receipt.expiresAt)`. -/
def boundedExpiry (e : Envelope) (r : Receipt) : Nat :=
  min e.expiresAt (min r.expiresAtMs r.expiresAt)

/-- The refusal `approveEnvelope` returns, or `none` when it approves. -/
def approveVerdict (w : WalletState) (e : Envelope) (sim : Option Receipt) (trigger : Trigger)
    (nowValid : Bool) (now : Nat) : Option WalletError :=
  match firstError (approvePreChecks w e trigger nowValid now) with
  | some err => some err
  | none =>
    match sim with
    | none => some WalletError.simulationRequired
    | some r => firstError (simulationChecks e.chainId e.txDigest r now ++ bindingChecks e r)

def mkApproval (w : WalletState) (e : Envelope) (r : Receipt) : Approval :=
  { approvalId := w.seq + 1
    digest := e.digest
    expiresAt := boundedExpiry e r
    receiptId := r.receiptId
    simulation := r }

def recordApproval (w : WalletState) (a : Approval) : WalletState :=
  { w with seq := w.seq + 1, approvals := a :: w.approvals }

/-- `approveEnvelope`. The wallet state changes only on success. -/
def approve (w : WalletState) (e : Envelope) (sim : Option Receipt) (trigger : Trigger)
    (nowValid : Bool) (now : Nat) : Except WalletError (WalletState × Approval) :=
  match approveVerdict w e sim trigger nowValid now, sim with
  | none, some r => Except.ok (recordApproval w (mkApproval w e r), mkApproval w e r)
  | none, none => Except.error WalletError.simulationRequired
  | some err, _ => Except.error err

def findApproval (w : WalletState) (approvalId : Nat) : Option Approval :=
  w.approvals.find? (fun a => a.approvalId == approvalId)

def signPreChecks (e : Envelope) (claim : ApprovalClaim) (trigger : Trigger) (nowValid : Bool) :
    List Check :=
  entryChecks trigger e nowValid ++ [ (claim.timestampsValid, WalletError.approvalExpired) ]

/-- Guards of `signApprovedEnvelope` after the recorded approval `a` is found. `r` is the
    receipt that gets re-verified: the caller's receipt when supplied, else the recorded one. -/
def signPostChecks (w : WalletState) (e : Envelope) (claim : ApprovalClaim) (a : Approval)
    (r : Receipt) (now : Nat) : List Check :=
  [ (decide (now ≤ a.expiresAt) && decide (now ≤ claim.expiresAt) && decide (now ≤ e.expiresAt),
      WalletError.approvalExpired),
    (e.account == w.account && claim.approvedBy == w.account, WalletError.envelopeMismatch),
    (a.digest == claim.digest && a.digest == e.digest, WalletError.envelopeMismatch),
    (r.receiptId == a.receiptId, WalletError.simulationRequired) ] ++
  simulationChecks e.chainId e.txDigest r now ++ bindingChecks e r

/-- The refusal `signApprovedEnvelope` returns, or `none` when it signs. -/
def signVerdict (w : WalletState) (e : Envelope) (claim : ApprovalClaim)
    (supplied : Option Receipt) (trigger : Trigger) (nowValid : Bool) (now : Nat) :
    Option WalletError :=
  match firstError (signPreChecks e claim trigger nowValid) with
  | some err => some err
  | none =>
    match findApproval w claim.approvalId with
    | none => some WalletError.envelopeMismatch
    | some a => firstError (signPostChecks w e claim a (supplied.getD a.simulation) now)

/-- `signApprovedEnvelope`. -/
def signApproved (w : WalletState) (e : Envelope) (claim : ApprovalClaim)
    (supplied : Option Receipt) (trigger : Trigger) (nowValid : Bool) (now : Nat) :
    Except WalletError Signed :=
  match signVerdict w e claim supplied trigger nowValid now, findApproval w claim.approvalId with
  | none, some a =>
    Except.ok { digest := e.digest, approvalId := some a.approvalId, receiptId := a.receiptId }
  | none, none => Except.error WalletError.envelopeMismatch
  | some err, _ => Except.error err

def directPreChecks (w : WalletState) (tx : TxRequest) (trigger : Trigger) (nowValid : Bool) :
    List Check :=
  [ (!trigger.isAgent, WalletError.personOnly),
    (tx.fromAccount == w.account, WalletError.envelopeMismatch),
    (tx.txTypeSupported, WalletError.unsupportedTxType),
    (nowValid, WalletError.approvalExpired),
    (tx.chainNonceValid, WalletError.envelopeMismatch),
    (tx.expiresAtValid, WalletError.approvalExpired),
    (tx.amountsValid, WalletError.envelopeMismatch) ]

def directPostChecks (tx : TxRequest) (r : Receipt) (now : Nat) : List Check :=
  simulationChecks tx.chainId tx.txDigest r now ++
    [ ((match tx.simBlockHash with
        | some h => h == r.blockHash
        | none => true), WalletError.envelopeMismatch),
      (decide (now ≤ tx.expiresAt.getD r.expiresAt), WalletError.approvalExpired),
      (r.envelopeDigest == tx.digest, WalletError.envelopeMismatch) ]

/-- The refusal `signTransaction` returns, or `none` when it signs. -/
def directVerdict (w : WalletState) (tx : TxRequest) (sim : Option Receipt) (trigger : Trigger)
    (nowValid : Bool) (now : Nat) : Option WalletError :=
  match firstError (directPreChecks w tx trigger nowValid) with
  | some err => some err
  | none =>
    match sim with
    | none => some WalletError.simulationRequired
    | some r => firstError (directPostChecks tx r now)

/-- `opaqueRawSign`: there is no input for which it signs. -/
def opaqueRawSign (_payload : Nat) : Except WalletError Signed :=
  Except.error WalletError.opaqueRawSignRefused

-- ---------------------------------------------------------------------------
-- Guard-list lemmas
-- ---------------------------------------------------------------------------

/-- No refusal means every guard holds. -/
theorem firstError_none_iff (cs : List Check) :
    firstError cs = none ↔ ∀ c ∈ cs, c.1 = true := by
  induction cs with
  | nil => simp [firstError]
  | cons c rest ih =>
    obtain ⟨ok, err⟩ := c
    cases ok <;> simp [firstError, ih]

/-- A refusal is always the refusal of some failing guard in the list. -/
theorem firstError_some_mem (cs : List Check) (err : WalletError)
    (h : firstError cs = some err) : (false, err) ∈ cs := by
  induction cs with
  | nil => simp [firstError] at h
  | cons c rest ih =>
    obtain ⟨ok, e⟩ := c
    cases ok with
    | true =>
      simp [firstError] at h
      exact List.mem_cons_of_mem _ (ih h)
    | false =>
      simp [firstError] at h
      subst h
      exact List.mem_cons_self

-- ---------------------------------------------------------------------------
-- Inversion lemmas
-- ---------------------------------------------------------------------------

theorem approveVerdict_none_inv {w : WalletState} {e : Envelope} {sim : Option Receipt}
    {trigger : Trigger} {nowValid : Bool} {now : Nat}
    (h : approveVerdict w e sim trigger nowValid now = none) :
    ∃ r, sim = some r ∧
      firstError (approvePreChecks w e trigger nowValid now) = none ∧
      firstError (simulationChecks e.chainId e.txDigest r now ++ bindingChecks e r) = none := by
  unfold approveVerdict at h
  cases hpre : firstError (approvePreChecks w e trigger nowValid now) with
  | some err => rw [hpre] at h; cases h
  | none =>
    rw [hpre] at h
    cases sim with
    | none => cases h
    | some r => exact ⟨r, rfl, rfl, h⟩

theorem approve_ok_inv {w w' : WalletState} {e : Envelope} {sim : Option Receipt}
    {trigger : Trigger} {nowValid : Bool} {now : Nat} {a : Approval}
    (h : approve w e sim trigger nowValid now = Except.ok (w', a)) :
    ∃ r, sim = some r ∧ approveVerdict w e sim trigger nowValid now = none ∧
      a = mkApproval w e r ∧ w' = recordApproval w a := by
  unfold approve at h
  cases hv : approveVerdict w e sim trigger nowValid now with
  | some err => rw [hv] at h; cases h
  | none =>
    rw [hv] at h
    cases sim with
    | none => cases h
    | some r =>
      injection h with h
      injection h with hw ha
      exact ⟨r, rfl, rfl, ha.symm, by rw [← ha]; exact hw.symm⟩

theorem signVerdict_none_inv {w : WalletState} {e : Envelope} {claim : ApprovalClaim}
    {supplied : Option Receipt} {trigger : Trigger} {nowValid : Bool} {now : Nat}
    (h : signVerdict w e claim supplied trigger nowValid now = none) :
    ∃ a, findApproval w claim.approvalId = some a ∧
      firstError (signPreChecks e claim trigger nowValid) = none ∧
      firstError (signPostChecks w e claim a (supplied.getD a.simulation) now) = none := by
  unfold signVerdict at h
  cases hpre : firstError (signPreChecks e claim trigger nowValid) with
  | some err => rw [hpre] at h; cases h
  | none =>
    rw [hpre] at h
    cases hfind : findApproval w claim.approvalId with
    | none => rw [hfind] at h; cases h
    | some a => rw [hfind] at h; exact ⟨a, rfl, rfl, h⟩

theorem signApproved_ok_inv {w : WalletState} {e : Envelope} {claim : ApprovalClaim}
    {supplied : Option Receipt} {trigger : Trigger} {nowValid : Bool} {now : Nat} {s : Signed}
    (h : signApproved w e claim supplied trigger nowValid now = Except.ok s) :
    ∃ a, findApproval w claim.approvalId = some a ∧
      signVerdict w e claim supplied trigger nowValid now = none ∧
      s = { digest := e.digest, approvalId := some a.approvalId, receiptId := a.receiptId } := by
  unfold signApproved at h
  cases hv : signVerdict w e claim supplied trigger nowValid now with
  | some err => rw [hv] at h; cases h
  | none =>
    rw [hv] at h
    cases hfind : findApproval w claim.approvalId with
    | none => rw [hfind] at h; cases h
    | some a =>
      rw [hfind] at h
      injection h with h
      exact ⟨a, rfl, rfl, h.symm⟩

/-- A found approval is a recorded approval with the requested id. -/
theorem findApproval_some {w : WalletState} {approvalId : Nat} {a : Approval}
    (h : findApproval w approvalId = some a) : a ∈ w.approvals ∧ a.approvalId = approvalId := by
  unfold findApproval at h
  refine ⟨List.mem_of_find?_eq_some h, ?_⟩
  have hp := List.find?_some h
  simpa using hp

-- ---------------------------------------------------------------------------
-- personOnly: an agent never approves and never signs
-- ---------------------------------------------------------------------------

theorem approve_agent_rejected (w : WalletState) (e : Envelope) (sim : Option Receipt)
    (nowValid : Bool) (now : Nat) :
    approveVerdict w e sim Trigger.agent nowValid now = some WalletError.personOnly := by
  simp [approveVerdict, approvePreChecks, entryChecks, firstError, Trigger.isAgent]

theorem sign_agent_rejected (w : WalletState) (e : Envelope) (claim : ApprovalClaim)
    (supplied : Option Receipt) (nowValid : Bool) (now : Nat) :
    signVerdict w e claim supplied Trigger.agent nowValid now = some WalletError.personOnly := by
  simp [signVerdict, signPreChecks, entryChecks, firstError, Trigger.isAgent]

theorem direct_agent_rejected (w : WalletState) (tx : TxRequest) (sim : Option Receipt)
    (nowValid : Bool) (now : Nat) :
    directVerdict w tx sim Trigger.agent nowValid now = some WalletError.personOnly := by
  simp [directVerdict, directPreChecks, firstError, Trigger.isAgent]

/-- No wallet state, envelope, receipt or clock lets an agent obtain an approval. -/
theorem approve_agent_never_ok (w : WalletState) (e : Envelope) (sim : Option Receipt)
    (nowValid : Bool) (now : Nat) (out : WalletState × Approval) :
    approve w e sim Trigger.agent nowValid now ≠ Except.ok out := by
  intro h
  obtain ⟨_, _, hv, _, _⟩ := approve_ok_inv h
  rw [approve_agent_rejected] at hv
  cases hv

/-- No wallet state, envelope, approval, receipt or clock lets an agent obtain a signature. -/
theorem sign_agent_never_ok (w : WalletState) (e : Envelope) (claim : ApprovalClaim)
    (supplied : Option Receipt) (nowValid : Bool) (now : Nat) (s : Signed) :
    signApproved w e claim supplied Trigger.agent nowValid now ≠ Except.ok s := by
  intro h
  obtain ⟨_, _, hv, _⟩ := signApproved_ok_inv h
  rw [sign_agent_rejected] at hv
  cases hv

/-- Opaque raw signing is refused for every payload. -/
theorem opaqueRawSign_always_refused (payload : Nat) :
    opaqueRawSign payload = Except.error WalletError.opaqueRawSignRefused := rfl

-- ---------------------------------------------------------------------------
-- Simulation before sign
-- ---------------------------------------------------------------------------

/-- What a receipt must satisfy before the wallet relies on it. -/
structure ReceiptVerified (chainId txDigest : Nat) (r : Receipt) (now : Nat) : Prop where
  verifier : r.verifierOk = true
  fork : r.forkExecution = true
  succeeded : r.succeeded = true
  attested : r.attestationOk = true
  blockHash : r.blockHash ≠ 0
  chain : r.chainId = chainId
  tx : r.txDigest = txDigest
  freshMs : now ≤ r.expiresAtMs
  fresh : now ≤ r.expiresAt

theorem simulationChecks_none {chainId txDigest : Nat} {r : Receipt} {now : Nat}
    {rest : List Check}
    (h : firstError (simulationChecks chainId txDigest r now ++ rest) = none) :
    ReceiptVerified chainId txDigest r now := by
  have hall := (firstError_none_iff _).mp h
  have pick : ∀ c, c ∈ simulationChecks chainId txDigest r now → c.1 = true :=
    fun c hc => hall c (List.mem_append_left _ hc)
  refine
    { verifier := ?_, fork := ?_, succeeded := ?_, attested := ?_, blockHash := ?_, chain := ?_,
      tx := ?_, freshMs := ?_, fresh := ?_ }
  · simpa using pick (r.verifierOk, WalletError.simulationRequired) (by simp [simulationChecks])
  · simpa using pick (r.forkExecution, WalletError.simulationRequired) (by simp [simulationChecks])
  · simpa using pick (r.succeeded, WalletError.simulationRequired) (by simp [simulationChecks])
  · simpa using pick (r.attestationOk, WalletError.simulationRequired) (by simp [simulationChecks])
  · simpa using pick (r.blockHash != 0, WalletError.simulationRequired) (by simp [simulationChecks])
  · simpa using pick (r.chainId == chainId, WalletError.simulationRequired)
      (by simp [simulationChecks])
  · simpa using pick (r.txDigest == txDigest, WalletError.simulationRequired)
      (by simp [simulationChecks])
  · simpa using pick (decide (now ≤ r.expiresAtMs), WalletError.simulationRequired)
      (by simp [simulationChecks])
  · simpa using pick (decide (now ≤ r.expiresAt), WalletError.simulationRequired)
      (by simp [simulationChecks])

theorem bindingChecks_none {e : Envelope} {r : Receipt} {pre : List Check}
    (h : firstError (pre ++ bindingChecks e r) = none) :
    r.blockHash = e.simBlockHash ∧ r.envelopeDigest = e.digest := by
  have hall := (firstError_none_iff _).mp h
  have pick : ∀ c, c ∈ bindingChecks e r → c.1 = true :=
    fun c hc => hall c (List.mem_append_right _ hc)
  constructor
  · simpa using pick (r.blockHash == e.simBlockHash, WalletError.envelopeMismatch)
      (by simp [bindingChecks])
  · simpa using pick (r.envelopeDigest == e.digest, WalletError.envelopeMismatch)
      (by simp [bindingChecks])

/-- An approval is never issued without a simulation receipt. -/
theorem approve_without_simulation_never_ok (w : WalletState) (e : Envelope) (trigger : Trigger)
    (nowValid : Bool) (now : Nat) (out : WalletState × Approval) :
    approve w e none trigger nowValid now ≠ Except.ok out := by
  intro h
  obtain ⟨r, hsim, _, _, _⟩ := approve_ok_inv h
  cases hsim

/-- Every approval rests on a verified, successful, attested fork execution of exactly the
    approved envelope, which has not expired. -/
theorem approve_ok_requires_verified_simulation {w w' : WalletState} {e : Envelope}
    {sim : Option Receipt} {trigger : Trigger} {nowValid : Bool} {now : Nat} {a : Approval}
    (h : approve w e sim trigger nowValid now = Except.ok (w', a)) :
    ∃ r, sim = some r ∧ ReceiptVerified e.chainId e.txDigest r now ∧
      r.blockHash = e.simBlockHash ∧ r.envelopeDigest = e.digest := by
  obtain ⟨r, hsim, hv, _, _⟩ := approve_ok_inv h
  obtain ⟨r', hsim', _, hpost⟩ := approveVerdict_none_inv hv
  rw [hsim] at hsim'
  injection hsim' with hr
  subst hr
  exact ⟨r, hsim, simulationChecks_none hpost, bindingChecks_none hpost⟩

/-- Every approval is for the wallet's own account, a supported type, a person, a valid clock
    and an unexpired envelope. -/
theorem approve_ok_binds_wallet_and_time {w w' : WalletState} {e : Envelope}
    {sim : Option Receipt} {trigger : Trigger} {nowValid : Bool} {now : Nat} {a : Approval}
    (h : approve w e sim trigger nowValid now = Except.ok (w', a)) :
    trigger = Trigger.user ∧ e.txTypeSupported = true ∧ nowValid = true ∧
      e.account = w.account ∧ now ≤ e.expiresAt := by
  obtain ⟨_, _, hv, _, _⟩ := approve_ok_inv h
  obtain ⟨_, _, hpre, _⟩ := approveVerdict_none_inv hv
  have hall := (firstError_none_iff _).mp hpre
  refine ⟨?_, ?_, ?_, ?_, ?_⟩
  · have := hall (!trigger.isAgent, WalletError.personOnly)
      (by simp [approvePreChecks, entryChecks])
    cases trigger <;> simp [Trigger.isAgent] at this ⊢
  · simpa using hall (e.txTypeSupported, WalletError.unsupportedTxType)
      (by simp [approvePreChecks, entryChecks])
  · simpa using hall (nowValid, WalletError.approvalExpired)
      (by simp [approvePreChecks, entryChecks])
  · simpa using hall (e.account == w.account, WalletError.envelopeMismatch)
      (by simp [approvePreChecks, entryChecks])
  · simpa using hall (decide (now ≤ e.expiresAt), WalletError.approvalExpired)
      (by simp [approvePreChecks, entryChecks])

theorem boundedExpiry_le (e : Envelope) (r : Receipt) :
    boundedExpiry e r ≤ e.expiresAt ∧ boundedExpiry e r ≤ r.expiresAtMs ∧
      boundedExpiry e r ≤ r.expiresAt := by
  unfold boundedExpiry
  omega

/-- A recorded approval never outlives the envelope or its simulation receipt, and is not
    born expired. -/
theorem approve_expiry_bounded {w w' : WalletState} {e : Envelope} {sim : Option Receipt}
    {trigger : Trigger} {nowValid : Bool} {now : Nat} {a : Approval}
    (h : approve w e sim trigger nowValid now = Except.ok (w', a)) :
    ∃ r, sim = some r ∧ a.expiresAt ≤ e.expiresAt ∧ a.expiresAt ≤ r.expiresAtMs ∧
      a.expiresAt ≤ r.expiresAt ∧ now ≤ a.expiresAt := by
  obtain ⟨r, hsim, hrv, _, _⟩ := approve_ok_requires_verified_simulation h
  obtain ⟨_, _, _, _, hnow⟩ := approve_ok_binds_wallet_and_time h
  obtain ⟨r', hsim', _, ha, _⟩ := approve_ok_inv h
  rw [hsim] at hsim'
  injection hsim' with hr
  subst hr
  have hfm := hrv.freshMs
  have hf := hrv.fresh
  have hb := boundedExpiry_le e r
  subst ha
  refine ⟨r, hsim, hb.1, hb.2.1, hb.2.2, ?_⟩
  show now ≤ boundedExpiry e r
  unfold boundedExpiry
  omega

/-- A successful approval records exactly one new approval with a fresh sequence id and keeps
    every earlier approval. The wallet account never changes. -/
theorem approve_records_exactly_one {w w' : WalletState} {e : Envelope} {sim : Option Receipt}
    {trigger : Trigger} {nowValid : Bool} {now : Nat} {a : Approval}
    (h : approve w e sim trigger nowValid now = Except.ok (w', a)) :
    w'.approvals = a :: w.approvals ∧ w'.seq = w.seq + 1 ∧ a.approvalId = w.seq + 1 ∧
      a.digest = e.digest ∧ w'.account = w.account := by
  obtain ⟨r, _, _, ha, hw⟩ := approve_ok_inv h
  subst ha
  subst hw
  simp [recordApproval, mkApproval]

/-- Every recorded approval id is at most the sequence counter. -/
def WellFormed (w : WalletState) : Prop :=
  ∀ a ∈ w.approvals, a.approvalId ≤ w.seq

theorem initial_wellFormed (account : Nat) : WellFormed (initial account) := by
  intro a ha
  simp [initial] at ha

theorem approve_preserves_wellFormed {w w' : WalletState} {e : Envelope} {sim : Option Receipt}
    {trigger : Trigger} {nowValid : Bool} {now : Nat} {a : Approval}
    (hwf : WellFormed w) (h : approve w e sim trigger nowValid now = Except.ok (w', a)) :
    WellFormed w' := by
  obtain ⟨happ, hseq, hid, _, _⟩ := approve_records_exactly_one h
  intro b hb
  rw [happ] at hb
  rw [hseq]
  cases hb with
  | head => omega
  | tail _ hmem =>
    have := hwf b hmem
    omega

/-- Approval ids are never reused: a fresh approval's id differs from every earlier one. -/
theorem approve_id_fresh {w w' : WalletState} {e : Envelope} {sim : Option Receipt}
    {trigger : Trigger} {nowValid : Bool} {now : Nat} {a : Approval}
    (hwf : WellFormed w) (h : approve w e sim trigger nowValid now = Except.ok (w', a)) :
    ∀ b ∈ w.approvals, b.approvalId ≠ a.approvalId := by
  obtain ⟨_, _, hid, _, _⟩ := approve_records_exactly_one h
  intro b hb
  have := hwf b hb
  omega

-- ---------------------------------------------------------------------------
-- Signing an approved envelope
-- ---------------------------------------------------------------------------

/-- A signature exists only for an approval the wallet itself recorded, and only for the
    envelope digest that approval covers. A mutated envelope has a different digest and is
    refused. -/
theorem sign_ok_requires_recorded_approval {w : WalletState} {e : Envelope}
    {claim : ApprovalClaim} {supplied : Option Receipt} {trigger : Trigger} {nowValid : Bool}
    {now : Nat} {s : Signed}
    (h : signApproved w e claim supplied trigger nowValid now = Except.ok s) :
    ∃ a ∈ w.approvals, a.approvalId = claim.approvalId ∧ a.digest = e.digest ∧
      a.digest = claim.digest ∧ s.digest = a.digest ∧ s.approvalId = some a.approvalId ∧
      s.receiptId = a.receiptId := by
  obtain ⟨a, hfind, hv, hs⟩ := signApproved_ok_inv h
  obtain ⟨a', hfind', _, hpost⟩ := signVerdict_none_inv hv
  rw [hfind] at hfind'
  injection hfind' with ha
  subst ha
  obtain ⟨hmem, hid⟩ := findApproval_some hfind
  have hall := (firstError_none_iff _).mp hpost
  have hdig : (a.digest == claim.digest && a.digest == e.digest) = true :=
    hall (a.digest == claim.digest && a.digest == e.digest, WalletError.envelopeMismatch)
      (by simp [signPostChecks])
  simp at hdig
  subst hs
  exact ⟨a, hmem, hid, hdig.2, hdig.1, hdig.2.symm, rfl, rfl⟩

/-- Nothing is signed after the recorded approval or the envelope expires. The expiry the
    caller claims in its approval object cannot extend the recorded one. -/
theorem sign_ok_not_expired {w : WalletState} {e : Envelope} {claim : ApprovalClaim}
    {supplied : Option Receipt} {trigger : Trigger} {nowValid : Bool} {now : Nat} {s : Signed}
    (h : signApproved w e claim supplied trigger nowValid now = Except.ok s) :
    ∃ a, findApproval w claim.approvalId = some a ∧ now ≤ a.expiresAt ∧ now ≤ e.expiresAt := by
  obtain ⟨a, hfind, hv, _⟩ := signApproved_ok_inv h
  obtain ⟨a', hfind', _, hpost⟩ := signVerdict_none_inv hv
  rw [hfind] at hfind'
  injection hfind' with ha
  subst ha
  have hall := (firstError_none_iff _).mp hpost
  have hexp := hall
    (decide (now ≤ a.expiresAt) && decide (now ≤ claim.expiresAt) && decide (now ≤ e.expiresAt),
      WalletError.approvalExpired) (by simp [signPostChecks])
  simp at hexp
  exact ⟨a, hfind, hexp.1.1, hexp.2⟩

/-- Signing re-verifies a simulation receipt with the approved receipt id, whether the caller
    supplies one or the wallet falls back to the recorded one. -/
theorem sign_ok_reverifies_simulation {w : WalletState} {e : Envelope} {claim : ApprovalClaim}
    {supplied : Option Receipt} {trigger : Trigger} {nowValid : Bool} {now : Nat} {s : Signed}
    (h : signApproved w e claim supplied trigger nowValid now = Except.ok s) :
    ∃ a, findApproval w claim.approvalId = some a ∧
      (supplied.getD a.simulation).receiptId = a.receiptId ∧
      ReceiptVerified e.chainId e.txDigest (supplied.getD a.simulation) now ∧
      (supplied.getD a.simulation).envelopeDigest = e.digest := by
  obtain ⟨a, hfind, hv, _⟩ := signApproved_ok_inv h
  obtain ⟨a', hfind', _, hpost⟩ := signVerdict_none_inv hv
  rw [hfind] at hfind'
  injection hfind' with ha
  subst ha
  have hall := (firstError_none_iff _).mp hpost
  have hrid := hall ((supplied.getD a.simulation).receiptId == a.receiptId,
    WalletError.simulationRequired) (by simp [signPostChecks])
  simp at hrid
  unfold signPostChecks at hpost
  have hall' := (firstError_none_iff _).mp hpost
  have hsim : firstError
      (simulationChecks e.chainId e.txDigest (supplied.getD a.simulation) now ++
        bindingChecks e (supplied.getD a.simulation)) = none := by
    apply (firstError_none_iff _).mpr
    intro c hc
    apply hall' c
    rw [List.append_assoc]
    exact List.mem_append_right _ hc
  exact ⟨a, hfind, hrid, simulationChecks_none hsim, (bindingChecks_none hsim).2⟩

/-- An approval id the wallet never recorded cannot be signed. -/
theorem sign_unknown_approval_never_ok (w : WalletState) (e : Envelope) (claim : ApprovalClaim)
    (supplied : Option Receipt) (trigger : Trigger) (nowValid : Bool) (now : Nat) (s : Signed)
    (hunknown : findApproval w claim.approvalId = none) :
    signApproved w e claim supplied trigger nowValid now ≠ Except.ok s := by
  intro h
  obtain ⟨a, hfind, _, _⟩ := signApproved_ok_inv h
  rw [hunknown] at hfind
  cases hfind

/-- A fresh wallet has no approvals, so it signs nothing. -/
theorem initial_signs_nothing (account : Nat) (e : Envelope) (claim : ApprovalClaim)
    (supplied : Option Receipt) (trigger : Trigger) (nowValid : Bool) (now : Nat) (s : Signed) :
    signApproved (initial account) e claim supplied trigger nowValid now ≠ Except.ok s :=
  sign_unknown_approval_never_ok _ _ _ _ _ _ _ _ (by simp [findApproval, initial])

/-- End to end: a signature made with an approval that `approve` just issued is never later
    than the simulation receipt's own expiry fields. -/
theorem approve_then_sign_bounded_by_receipt {w w' : WalletState} {e e' : Envelope}
    {sim supplied : Option Receipt} {trigger trigger' : Trigger} {nowValid nowValid' : Bool}
    {now now' : Nat} {a : Approval} {claim : ApprovalClaim} {s : Signed}
    (hwf : WellFormed w)
    (happ : approve w e sim trigger nowValid now = Except.ok (w', a))
    (hclaim : claim.approvalId = a.approvalId)
    (hsign : signApproved w' e' claim supplied trigger' nowValid' now' = Except.ok s) :
    ∃ r, sim = some r ∧ now' ≤ r.expiresAtMs ∧ now' ≤ r.expiresAt ∧ now' ≤ e.expiresAt ∧
      e'.digest = e.digest := by
  obtain ⟨r, hsim, hle1, hle2, hle3, _⟩ := approve_expiry_bounded happ
  obtain ⟨hlist, _, hid, hdig, _⟩ := approve_records_exactly_one happ
  have hfresh := approve_id_fresh hwf happ
  obtain ⟨b, hfind, hnow, _⟩ := sign_ok_not_expired hsign
  obtain ⟨b', hmem', hbid', hbdig', _, _, _, _⟩ := sign_ok_requires_recorded_approval hsign
  obtain ⟨hmem, hbid⟩ := findApproval_some hfind
  have hb : b = a := by
    rw [hlist] at hmem
    cases hmem with
    | head => rfl
    | tail _ hold =>
      exfalso
      exact hfresh b hold (by rw [hbid, hclaim])
  have hb' : b' = a := by
    rw [hlist] at hmem'
    cases hmem' with
    | head => rfl
    | tail _ hold =>
      exfalso
      exact hfresh b' hold (by rw [hbid', hclaim])
  subst hb
  subst hb'
  refine ⟨r, hsim, ?_, ?_, ?_, ?_⟩
  · omega
  · omega
  · omega
  · rw [← hbdig', hdig]

-- ---------------------------------------------------------------------------
-- Direct signTransaction path
-- ---------------------------------------------------------------------------

/-- The direct path also signs only for the wallet's own account, a person, and a verified
    simulation of exactly the normalized envelope. -/
theorem direct_none_requires_verified_simulation {w : WalletState} {tx : TxRequest}
    {sim : Option Receipt} {trigger : Trigger} {nowValid : Bool} {now : Nat}
    (h : directVerdict w tx sim trigger nowValid now = none) :
    ∃ r, sim = some r ∧ tx.fromAccount = w.account ∧ trigger = Trigger.user ∧
      ReceiptVerified tx.chainId tx.txDigest r now ∧ r.envelopeDigest = tx.digest ∧
      now ≤ tx.expiresAt.getD r.expiresAt := by
  unfold directVerdict at h
  cases hpre : firstError (directPreChecks w tx trigger nowValid) with
  | some err => rw [hpre] at h; cases h
  | none =>
    rw [hpre] at h
    cases sim with
    | none => cases h
    | some r =>
      have hall := (firstError_none_iff _).mp hpre
      have hpost := (firstError_none_iff _).mp h
      have hfrom := hall (tx.fromAccount == w.account, WalletError.envelopeMismatch)
        (by simp [directPreChecks])
      have htrig := hall (!trigger.isAgent, WalletError.personOnly) (by simp [directPreChecks])
      have hdig := hpost (r.envelopeDigest == tx.digest, WalletError.envelopeMismatch)
        (by simp [directPostChecks])
      have hexp := hpost (decide (now ≤ tx.expiresAt.getD r.expiresAt), WalletError.approvalExpired)
        (by simp [directPostChecks])
      unfold directPostChecks at h
      refine ⟨r, rfl, by simpa using hfrom, ?_, simulationChecks_none h, by simpa using hdig,
        by simpa using hexp⟩
      cases trigger <;> simp [Trigger.isAgent] at htrig ⊢

/-- The direct path never signs without a simulation receipt. -/
theorem direct_without_simulation_refused (w : WalletState) (tx : TxRequest) (trigger : Trigger)
    (nowValid : Bool) (now : Nat) :
    directVerdict w tx none trigger nowValid now ≠ none := by
  intro h
  obtain ⟨_, hsim, _⟩ := direct_none_requires_verified_simulation h
  cases hsim

end StaxFormal.Wallet
