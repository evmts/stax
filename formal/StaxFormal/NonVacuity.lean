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
/-- A verified, successful, attested fork-execution receipt for `goodEnvelope`. -/
def goodReceipt : Wallet.Receipt :=
  { receiptId := 7, verifierOk := true, forkExecution := true, succeeded := true,
    numericsValid := true, expiresAtMs := 500, expiresAt := 400, blockHash := 9,
    simBlockHashAgrees := true, envelopeDigestValid := true, canonicalAgrees := true,
    envelopeDigest := 11, chainId := 8453, attestationOk := true, txDigest := 13 }

def goodEnvelope : Wallet.Envelope :=
  { account := 1, chainId := 8453, txTypeSupported := true, expiresAtValid := true,
    chainNonceValid := true, amountsValid := true, expiresAt := 300, simBlockHash := 9,
    digest := 11, txDigest := 13 }

/-- The wallet state after approving `goodEnvelope` once. -/
def approvedWallet : Wallet.WalletState :=
  Wallet.recordApproval (Wallet.initial 1)
    (Wallet.mkApproval (Wallet.initial 1) goodEnvelope goodReceipt)

def honestClaim : Wallet.ApprovalClaim :=
  { approvalId := 1, digest := 11, approvedBy := 1, timestampsValid := true, expiresAt := 300 }

def goodTx : Wallet.TxRequest :=
  { fromAccount := 1, chainId := 8453, txTypeSupported := true, chainNonceValid := true,
    expiresAtValid := true, amountsValid := true, expiresAt := none, simBlockHash := some 9,
    digest := 11, txDigest := 13 }

theorem wallet_approve_reachable :
    Wallet.approveVerdict (Wallet.initial 1) goodEnvelope (some goodReceipt) Wallet.Trigger.user
      true 100 = none := by decide

/-- The recorded expiry is `min 300 (min 500 400) = 300`, and the sequence id is 1. -/
theorem wallet_approval_expiry_is_the_minimum :
    (Wallet.mkApproval (Wallet.initial 1) goodEnvelope goodReceipt).expiresAt = 300 ∧
      (Wallet.mkApproval (Wallet.initial 1) goodEnvelope goodReceipt).approvalId = 1 := by decide

theorem wallet_sign_reachable :
    Wallet.signVerdict approvedWallet goodEnvelope honestClaim none Wallet.Trigger.user true 200
      = none := by decide

theorem wallet_direct_sign_reachable :
    Wallet.directVerdict (Wallet.initial 1) goodTx (some goodReceipt) Wallet.Trigger.user true 100
      = none := by decide

theorem wallet_reverted_simulation_refused :
    Wallet.approveVerdict (Wallet.initial 1) goodEnvelope
      (some { goodReceipt with succeeded := false }) Wallet.Trigger.user true 100
      = some Wallet.WalletError.simulationRequired := by decide

theorem wallet_estimator_only_receipt_refused :
    Wallet.approveVerdict (Wallet.initial 1) goodEnvelope
      (some { goodReceipt with forkExecution := false }) Wallet.Trigger.user true 100
      = some Wallet.WalletError.simulationRequired := by decide

theorem wallet_forged_attestation_refused :
    Wallet.approveVerdict (Wallet.initial 1) goodEnvelope
      (some { goodReceipt with attestationOk := false }) Wallet.Trigger.user true 100
      = some Wallet.WalletError.simulationRequired := by decide

theorem wallet_foreign_account_refused :
    Wallet.approveVerdict (Wallet.initial 2) goodEnvelope (some goodReceipt) Wallet.Trigger.user
      true 100 = some Wallet.WalletError.envelopeMismatch := by decide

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

theorem vault_early_reclaim_refused : vaultEarlyReclaim.toOption = none := by decide

def vaultLateReclaim : Except BillingVault.VaultError Nat := do
  let s1 ← BillingVault.deposit emptyVault 1 0 100
  let s2 ← BillingVault.openReservation s1 7 1 0 60 1000 300 100
  let (_, refunded) ← BillingVault.closeReservation s2 7 false 1301
  pure refunded

theorem vault_late_reclaim_refunds_everything : vaultLateReclaim.toOption = some 60 := by decide

theorem vault_unsupported_asset_refused :
    (BillingVault.deposit emptyVault 1 5 100).toOption.isNone = true := by decide

-- ---------------------------------------------------------------------------
-- Capabilities: personOnly
-- ---------------------------------------------------------------------------

def walletApproveFlow : Capabilities.FlowSpec := { name := "wallet/approve", personOnly := true }

theorem capabilities_person_passes :
    (Capabilities.authorize walletApproveFlow Capabilities.Trigger.user).toOption = some () := by
  decide

theorem capabilities_agent_refused :
    (Capabilities.authorize walletApproveFlow Capabilities.Trigger.agent).toOption = none := by
  decide

-- ---------------------------------------------------------------------------
-- SyncJournal: fenced append
-- ---------------------------------------------------------------------------

def firstFrame : SyncJournal.JournalFrame :=
  { cursor := 1, generation := 1, blockHash := "b1", operationId := "op-1", payload := "p1" }

theorem sync_first_append_reachable :
    ((SyncJournal.appendFrame (SyncJournal.initial "genesis") firstFrame).toOption.map
      (fun s => (s.cursor, s.generation, s.events.length))) = some (1, 1, 1) := by decide

theorem sync_cursor_gap_refused :
    (SyncJournal.appendFrame (SyncJournal.initial "genesis")
      { firstFrame with cursor := 2 }).toOption.isNone = true := by decide

theorem sync_stale_generation_refused :
    (SyncJournal.appendFrame (SyncJournal.initial "genesis")
      { firstFrame with generation := 0 }).toOption.isNone = true := by decide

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
    (McpAuth.mintOtc McpAuth.initial false "digest-1" "issuer" "tenant"
      McpAuth.TrustTier.trusted_maintainer [McpAuth.Scope.wiki_read] 500).toOption.isNone
      = true := by decide

theorem auth_person_only_never_authorized :
    (McpAuth.authorize McpAuth.initial "any-token" McpAuth.Scope.person_only 0).toOption.isNone
      = true := by decide

-- ---------------------------------------------------------------------------
-- Integrity: hard-fail resource verification
-- ---------------------------------------------------------------------------

theorem integrity_unlisted_resource_refused :
    (Integrity.verifyResource id { appName := "app", manifestDigest := "d", resources := [] }
      "index.html" "bytes").toOption.isNone = true := by decide

end StaxFormal.NonVacuity
