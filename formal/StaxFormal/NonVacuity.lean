import StaxFormal.Integrity
import StaxFormal.Capabilities
import StaxFormal.BillingVault
import StaxFormal.NodeRouter
import StaxFormal.SyncJournal
import StaxFormal.McpAuth
import StaxFormal.Wallet

/-!
# Constructive non-vacuity witnesses

A theorem of the form "if the operation succeeds, then P" is worthless when the
operation can never succeed. Every witness below evaluates a model on concrete
inputs and pins the exact result, so:

* each success path that the safety theorems talk about is reachable, and
* each refusal path refuses a concrete hostile input with the expected error.

All witnesses are closed by kernel evaluation with `decide`. None uses an axiom or
`native_decide`, which `formal/AuditAxioms.lean` checks for every theorem.
-/

namespace StaxFormal.NonVacuity

-- ---------------------------------------------------------------------------
-- Wallet: simulation before sign
-- ---------------------------------------------------------------------------

open StaxFormal.Wallet in
/-- A verified, successful, attested receipt for `goodEnvelope`: a lazy fork pinned at a real
    block hash, tier `T1`, no state override. -/
def goodReceipt : Wallet.Receipt :=
  { receiptId := 7, verifierOk := true, executionKind := some Wallet.ExecutionKind.localForkLazy,
    trustTier := some Wallet.TrustTier.t1, stateOverridden := some false, succeeded := true,
    numericsValid := true, expiresAtMs := 500, expiresAt := 400, blockHash := 9,
    simBlockHashAgrees := true, envelopeDigestValid := true, canonicalAgrees := true,
    envelopeDigest := 11, chainId := 8453, attestationOk := true, txDigest := 13 }

def goodEnvelope : Wallet.Envelope :=
  { account := 1, chainId := 8453, txTypeSupported := true, expiresAtValid := true,
    chainNonceValid := true, amountsValid := true, expiresAt := 300, simBlockHash := 9,
    digest := 11, txDigest := 13 }

/-- A fresh wallet that signs for a live network. -/
def canonicalWallet : Wallet.WalletState := Wallet.initial 1 Wallet.SigningScope.canonical

/-- A fresh wallet that signs for the local development chain only. -/
def localDevWallet : Wallet.WalletState := Wallet.initial 1 Wallet.SigningScope.localDev

/-- `goodReceipt` as the local development chain produces it: `local_evm`, tier `T0`. -/
def localReceipt : Wallet.Receipt :=
  { goodReceipt with
    executionKind := some Wallet.ExecutionKind.localEvm
    trustTier := some Wallet.TrustTier.t0 }

/-- The wallet state after approving `goodEnvelope` once. -/
def approvedWallet : Wallet.WalletState :=
  Wallet.recordApproval canonicalWallet (Wallet.mkApproval canonicalWallet goodEnvelope goodReceipt)

def honestClaim : Wallet.ApprovalClaim :=
  { approvalId := 1, digest := 11, approvedBy := 1, timestampsValid := true, expiresAt := 300 }

def goodTx : Wallet.TxRequest :=
  { fromAccount := 1, chainId := 8453, txTypeSupported := true, chainNonceValid := true,
    expiresAtValid := true, amountsValid := true, expiresAt := none, simBlockHash := some 9,
    digest := 11, txDigest := 13 }

theorem wallet_approve_reachable :
    Wallet.approveVerdict canonicalWallet goodEnvelope (some goodReceipt) Wallet.Trigger.user
      true 100 = none := by decide

/-- The recorded expiry is `min 300 (min 500 400) = 300`, and the sequence id is 1. -/
theorem wallet_approval_expiry_is_the_minimum :
    (Wallet.mkApproval canonicalWallet goodEnvelope goodReceipt).expiresAt = 300 ∧
      (Wallet.mkApproval canonicalWallet goodEnvelope goodReceipt).approvalId = 1 := by decide

theorem wallet_sign_reachable :
    Wallet.signVerdict approvedWallet goodEnvelope honestClaim none Wallet.Trigger.user true 200
      = none := by decide

theorem wallet_direct_sign_reachable :
    Wallet.directVerdict canonicalWallet goodTx (some goodReceipt) Wallet.Trigger.user true 100
      = none := by decide

theorem wallet_reverted_simulation_refused :
    Wallet.approveVerdict canonicalWallet goodEnvelope
      (some { goodReceipt with succeeded := false }) Wallet.Trigger.user true 100
      = some Wallet.WalletError.simulationRequired := by decide

/-- A receipt whose `executionKind` is unknown or retired is refused. -/
theorem wallet_unknown_execution_kind_refused :
    Wallet.approveVerdict canonicalWallet goodEnvelope
      (some { goodReceipt with executionKind := none }) Wallet.Trigger.user true 100
      = some Wallet.WalletError.simulationRequired := by decide

/-- A validly attested receipt whose tier contradicts its kind is refused. -/
theorem wallet_tier_mismatch_refused :
    Wallet.approveVerdict canonicalWallet goodEnvelope
      (some { goodReceipt with trustTier := some Wallet.TrustTier.t2 }) Wallet.Trigger.user true 100
      = some Wallet.WalletError.simulationRequired := by decide

/-- An overridden receipt with its honest tier `T0` is refused in both scopes. -/
theorem wallet_overridden_receipt_refused :
    Wallet.approveVerdict canonicalWallet goodEnvelope
      (some { goodReceipt with stateOverridden := some true, trustTier := some .t0 })
      Wallet.Trigger.user true 100 = some Wallet.WalletError.simulationRequired ∧
    Wallet.approveVerdict localDevWallet goodEnvelope
      (some { localReceipt with stateOverridden := some true }) Wallet.Trigger.user true 100
      = some Wallet.WalletError.simulationRequired := by decide

/-- A canonical wallet refuses the local chain receipt that a local development wallet
    approves, and the local development wallet refuses the fork receipt. -/
theorem wallet_scope_decides_local_receipts :
    Wallet.approveVerdict canonicalWallet goodEnvelope (some localReceipt) Wallet.Trigger.user
      true 100 = some Wallet.WalletError.simulationRequired ∧
    Wallet.approveVerdict localDevWallet goodEnvelope (some localReceipt) Wallet.Trigger.user
      true 100 = none ∧
    Wallet.approveVerdict localDevWallet goodEnvelope (some goodReceipt) Wallet.Trigger.user
      true 100 = some Wallet.WalletError.simulationRequired := by decide

/-- `witness_reexecution` receipts at tier `T1` and `proven` receipts at tier `T2` are
    signable by a canonical wallet, and a `witness_reexecution` receipt claiming `T2` is not. -/
theorem wallet_t2_kinds_reachable :
    Wallet.approveVerdict canonicalWallet goodEnvelope
      (some { goodReceipt with
        executionKind := some Wallet.ExecutionKind.witnessReexecution
        trustTier := some Wallet.TrustTier.t1 }) Wallet.Trigger.user true 100 = none ∧
    Wallet.approveVerdict canonicalWallet goodEnvelope
      (some { goodReceipt with
        executionKind := some Wallet.ExecutionKind.witnessReexecution
        trustTier := some Wallet.TrustTier.t2 }) Wallet.Trigger.user true 100 =
      some Wallet.WalletError.simulationRequired ∧
    Wallet.approveVerdict canonicalWallet goodEnvelope
      (some { goodReceipt with
        executionKind := some Wallet.ExecutionKind.proven
        trustTier := some Wallet.TrustTier.t2 }) Wallet.Trigger.user true 100 = none := by
  decide

theorem wallet_forged_attestation_refused :
    Wallet.approveVerdict canonicalWallet goodEnvelope
      (some { goodReceipt with attestationOk := false }) Wallet.Trigger.user true 100
      = some Wallet.WalletError.simulationRequired := by decide

theorem wallet_foreign_account_refused :
    Wallet.approveVerdict (Wallet.initial 2 Wallet.SigningScope.canonical) goodEnvelope
      (some goodReceipt) Wallet.Trigger.user true 100 = some Wallet.WalletError.envelopeMismatch := by decide

/-- One mutated envelope field changes the digest, and the wallet refuses to sign it. -/
theorem wallet_mutated_envelope_refused :
    Wallet.signVerdict approvedWallet { goodEnvelope with digest := 12 } honestClaim none
      Wallet.Trigger.user true 200 = some Wallet.WalletError.envelopeMismatch := by decide

/-- A caller that claims a later expiry still cannot sign after the recorded one. -/
theorem wallet_claimed_expiry_cannot_extend :
    Wallet.signVerdict approvedWallet { goodEnvelope with expiresAt := 300 }
      { honestClaim with expiresAt := 999999 } none Wallet.Trigger.user true 301
      = some Wallet.WalletError.approvalExpired := by decide

theorem wallet_unknown_approval_refused :
    Wallet.signVerdict approvedWallet goodEnvelope { honestClaim with approvalId := 2 } none
      Wallet.Trigger.user true 200 = some Wallet.WalletError.envelopeMismatch := by decide

/-- A substituted receipt with another id is refused even when it is otherwise valid. -/
theorem wallet_substituted_receipt_refused :
    Wallet.signVerdict approvedWallet goodEnvelope honestClaim
      (some { goodReceipt with receiptId := 8 }) Wallet.Trigger.user true 200
      = some Wallet.WalletError.simulationRequired := by decide

-- ---------------------------------------------------------------------------
-- NodeRouter: fork isolation
-- ---------------------------------------------------------------------------

def forkState : NodeRouter.RouterState :=
  { mode := NodeRouter.NodeMode.trusted_fork, forkBlock := some 100, epoch := 3,
    inImmutableCache := false, inMutableCache := false }

theorem router_fork_mutable_stays_in_fork :
    NodeRouter.routeNodeRead NodeRouter.ReadKind.mutable_account forkState
      = NodeRouter.ReadTarget.fork_engine := by decide

theorem router_post_fork_block_stays_in_fork :
    NodeRouter.routeBlockByNumber 101 forkState = NodeRouter.ReadTarget.fork_engine := by decide

/-- The upstream target is reachable, so "never upstream" theorems are not vacuous. -/
theorem router_pre_fork_block_uses_upstream :
    NodeRouter.routeBlockByNumber 100 forkState = NodeRouter.ReadTarget.upstream_rpc := by decide

/-- Two competing blocks at one height both produce a cache key, so the hypotheses of
    `NodeRouter.reorged_block_entry_never_served` are satisfiable. -/
theorem router_competing_block_hashes_both_keyed :
    (NodeRouter.immutableCacheKey 8453
      "0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"
      "0x3333333333333333333333333333333333333333").isSome = true ∧
    (NodeRouter.immutableCacheKey 8453
      "0xB2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2B2"
      "0x3333333333333333333333333333333333333333").isSome = true := by
  decide

theorem router_history_uses_indexer :
    NodeRouter.routeNodeRead NodeRouter.ReadKind.address_history forkState
      = NodeRouter.ReadTarget.minimal_indexer := by decide

-- ---------------------------------------------------------------------------
-- BillingVault: deposit, reserve, settle, close
-- ---------------------------------------------------------------------------

/-- An empty vault that supports asset 0 only. -/
def emptyVault : BillingVault.VaultState :=
  { free := fun _ _ => 0, reserved := fun _ _ => 0, totalFree := fun _ => 0,
    totalReserved := fun _ => 0, claimable := fun _ => 0, hasPaidHistory := fun _ => false,
    enterprise := fun _ => false, supportedAsset := fun a => a == 0,
    reservations := fun _ => none }

/-- Deposit 100, reserve 60, settle 25 cumulatively, replay the same voucher, close.
    Returns (first delta, replay delta, refund, final free, final fees, final total). -/
def vaultLifecycle : Except BillingVault.VaultError (Nat × Nat × Nat × Nat × Nat × Nat) := do
  let s1 ← BillingVault.deposit emptyVault 1 0 100
  let s2 ← BillingVault.openReservation s1 7 1 0 60 1000 300 100
  let (s3, delta) ← BillingVault.settleCumulative s2 7 25 1100
  let (s4, replay) ← BillingVault.settleCumulative s3 7 25 1150
  let (s5, refunded) ← BillingVault.closeReservation s4 7 true 1200
  pure (delta, replay, refunded, s5.free 1 0, s5.claimable 0, BillingVault.totalVaultBalance s5 0)

theorem vault_lifecycle_reachable_and_conserving :
    vaultLifecycle.toOption = some (25, 0, 35, 75, 25, 100) := by decide

/-- A payer cannot reclaim while the operator's claim window is still open. -/
def vaultEarlyReclaim : Except BillingVault.VaultError Nat := do
  let s1 ← BillingVault.deposit emptyVault 1 0 100
  let s2 ← BillingVault.openReservation s1 7 1 0 60 1000 300 100
  let (_, refunded) ← BillingVault.closeReservation s2 7 false 1300
  pure refunded

theorem vault_early_reclaim_refused : vaultEarlyReclaim = .error .claimWindowStillOpen := by rfl

def vaultLateReclaim : Except BillingVault.VaultError Nat := do
  let s1 ← BillingVault.deposit emptyVault 1 0 100
  let s2 ← BillingVault.openReservation s1 7 1 0 60 1000 300 100
  let (_, refunded) ← BillingVault.closeReservation s2 7 false 1301
  pure refunded

theorem vault_late_reclaim_refunds_everything : vaultLateReclaim.toOption = some 60 := by decide

/-- Use a funded account so an unrelated balance check cannot mask the result. -/
def vaultOpening (expiry window : Nat) : Except BillingVault.VaultError Nat := do
  let funded ← BillingVault.deposit emptyVault 1 0 100
  let opened ← BillingVault.openReservation funded 7 1 0 60 expiry window 100
  pure (opened.reserved 1 0)

theorem vault_opening_time_boundaries :
    vaultOpening 400 299 = .error .claimWindowTooShort ∧
    vaultOpening 399 300 = .error .invalidExpiry ∧
    vaultOpening 400 300 = .ok 60 ∧
    vaultOpening (2^64 - 301) 300 = .ok 60 ∧
    vaultOpening (2^64 - 300) 300 = .error .claimWindowOverflow := by
  exact ⟨rfl, rfl, rfl, rfl, rfl⟩

theorem vault_unsupported_asset_refused :
    BillingVault.deposit emptyVault 1 5 100 = .error .unsupportedAsset := by rfl

-- ---------------------------------------------------------------------------
-- Capabilities: personOnly
-- ---------------------------------------------------------------------------

def walletApproveFlow : Capabilities.FlowSpec := { name := "wallet/approve", personOnly := true }

theorem capabilities_person_passes :
    (Capabilities.authorize walletApproveFlow Capabilities.Trigger.user).toOption = some () := by
  decide

theorem capabilities_agent_refused :
    Capabilities.authorize walletApproveFlow Capabilities.Trigger.agent
      = .error (.personOnlyRejected "wallet/approve") := by rfl

-- ---------------------------------------------------------------------------
-- SyncJournal: fenced append
-- ---------------------------------------------------------------------------

def firstFrame : SyncJournal.JournalFrame :=
  { cursor := 1, generation := 1, blockHash := "b1", operationId := "op-1", payload := "p1" }

theorem sync_first_append_reachable :
    ((SyncJournal.appendFrame (SyncJournal.initial "genesis") firstFrame).toOption.map
      (fun s => (s.cursor, s.generation, s.events.length))) = some (1, 1, 1) := by decide

theorem sync_cursor_gap_refused :
    SyncJournal.appendFrame (SyncJournal.initial "genesis") { firstFrame with cursor := 2 }
      = .error (.nonMonotonicCursor 1 2) := by rfl

theorem sync_stale_generation_refused :
    SyncJournal.appendFrame (SyncJournal.initial "genesis") { firstFrame with generation := 0 }
      = .error (.staleGeneration 1 0) := by rfl

-- ---------------------------------------------------------------------------
-- McpAuth: scope sanitization and person:only
-- ---------------------------------------------------------------------------

theorem auth_contributor_scopes_are_stripped :
    McpAuth.sanitizeScopes McpAuth.TrustTier.untrusted_contributor
      [McpAuth.Scope.wiki_read, McpAuth.Scope.cache_write, McpAuth.Scope.person_only,
        McpAuth.Scope.artifact_write] = [McpAuth.Scope.wiki_read] := by decide

theorem auth_maintainer_keeps_writes_but_not_person_only :
    McpAuth.sanitizeScopes McpAuth.TrustTier.trusted_maintainer
      [McpAuth.Scope.cache_write, McpAuth.Scope.person_only]
      = [McpAuth.Scope.cache_write] := by decide

theorem auth_mint_reachable :
    ((McpAuth.mintOtc McpAuth.initial false "digest-1" "issuer" "tenant"
      McpAuth.TrustTier.untrusted_contributor [McpAuth.Scope.wiki_read] 500).toOption.map
      (fun s => s.otcStore.length)) = some 1 := by decide

theorem auth_contributor_cannot_mint_trusted :
    McpAuth.mintOtc McpAuth.initial false "digest-1" "issuer" "tenant"
      McpAuth.TrustTier.trusted_maintainer [McpAuth.Scope.wiki_read] 500
      = .error .notMaintainer := by rfl

theorem auth_person_only_never_authorized :
    McpAuth.authorize McpAuth.initial "any-token" McpAuth.Scope.person_only 0
      = .error .personOnlyDenied := by rfl

-- ---------------------------------------------------------------------------
-- Integrity: hard-fail resource verification
-- ---------------------------------------------------------------------------

theorem integrity_unlisted_resource_refused :
    ∃ path, Integrity.verifyResource id { appName := "app", manifestDigest := "d", resources := [] }
      "index.html" "bytes" = .error (.unlistedResource path) := ⟨_, rfl⟩

end StaxFormal.NonVacuity
