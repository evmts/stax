import StaxFormal

open StaxFormal.Integrity
open StaxFormal.Capabilities
open StaxFormal.BillingVault
open StaxFormal.NodeRouter
open StaxFormal.SyncJournal
open StaxFormal.McpAuth

/-- Native batch differential oracle for all 7 formally verified Stax models.
    Reads newline-delimited, tab-separated commands from stdin and emits
    one deterministic output line per input line.

    A wallet command whose numeric field is malformed, or whose record has the wrong number
    of fields, emits `err:malformedInput` and leaves the state unchanged. A field that its own
    validity flag marks invalid is not checked, because no verdict depends on its value.

    Invocation:
      stax-oracle [batch | integrity | capability | vault | router | sync | auth | wallet]
-/

-- ---------------------------------------------------------------------------
-- Parsing & Formatting Helpers
-- ---------------------------------------------------------------------------

private def parseCsv (s : String) : List String :=
  if s.isEmpty then [] else s.splitOn ","

private def parseNatCsv (s : String) : List Nat :=
  (parseCsv s).filterMap String.toNat?

private def parseOptNat (s : String) : Option Nat :=
  if s == "none" || s.isEmpty then none else s.toNat?

private def parseResources (s : String) : List (String × String) :=
  if s.isEmpty then
    []
  else
    (s.splitOn "|").filterMap fun pair =>
      match pair.splitOn "~" with
      | [k, v] => some (k, v)
      | _ => none

private def showVerifyError : VerifyError → String
  | VerifyError.unlistedResource _ => "unlistedResource"
  | VerifyError.digestMismatch _ _ _ => "digestMismatch"
  | VerifyError.selfClaimMismatch _ _ => "selfClaimMismatch"
  | VerifyError.manifestDigestMismatch _ _ => "manifestDigestMismatch"

private def parseTrigger (s : String) : Trigger :=
  if s == "user" then Trigger.user else Trigger.agent

private def showVaultError : VaultError → String
  | VaultError.unsupportedAsset => "unsupportedAsset"
  | VaultError.zeroAmount => "zeroAmount"
  | VaultError.claimWindowTooShort => "claimWindowTooShort"
  | VaultError.invalidExpiry => "invalidExpiry"
  | VaultError.claimWindowOverflow => "claimWindowOverflow"
  | VaultError.reservationAlreadyExists => "reservationAlreadyExists"
  | VaultError.reservationNotFound => "reservationNotFound"
  | VaultError.reservationAlreadyClosed => "reservationAlreadyClosed"
  | VaultError.insufficientFreeBalance => "insufficientFreeBalance"
  | VaultError.insufficientReservedBalance => "insufficientReservedBalance"
  | VaultError.claimWindowClosed => "claimWindowClosed"
  | VaultError.claimWindowStillOpen => "claimWindowStillOpen"
  | VaultError.exceedsReservationMax => "exceedsReservationMax"
  | VaultError.nonMonotonicSettlement => "nonMonotonicSettlement"
  | VaultError.insufficientFees => "insufficientFees"
  | VaultError.invalidRecipient => "invalidRecipient"
  | VaultError.feeOnTransferNotSupported => "feeOnTransferNotSupported"

private def emptyVault (supportedAssets enterprises : List Nat) : VaultState :=
  { free := fun _ _ => 0
    reserved := fun _ _ => 0
    totalFree := fun _ => 0
    totalReserved := fun _ => 0
    claimable := fun _ => 0
    hasPaidHistory := fun _ => false
    enterprise := fun u => enterprises.contains u
    supportedAsset := fun a => supportedAssets.contains a
    reservations := fun _ => none }

private def showVaultMetrics (s : VaultState) (acct asset : Nat) : String :=
  let f := s.free acct asset
  let r := s.reserved acct asset
  let tf := s.totalFree asset
  let tr := s.totalReserved asset
  let cl := s.claimable asset
  let tot := totalVaultBalance s asset
  let st := standingOf s acct
  s!"{f}\t{r}\t{tf}\t{tr}\t{cl}\t{tot}\t{st}"

private def parseNodeMode (s : String) : NodeMode :=
  match s with
  | "trusted_local" => NodeMode.trusted_local
  | "trusted_fork" => NodeMode.trusted_fork
  | _ => NodeMode.light_client

private def showReadTarget : ReadTarget → String
  | ReadTarget.lru_cache => "lru_cache"
  | ReadTarget.local_evm => "local_evm"
  | ReadTarget.fork_engine => "fork_engine"
  | ReadTarget.light_client_verified => "light_client_verified"
  | ReadTarget.upstream_rpc => "upstream_rpc"
  | ReadTarget.minimal_indexer => "minimal_indexer"

private def showSyncError : SyncError → String
  | SyncError.staleGeneration _ _ => "staleGeneration"
  | SyncError.nonMonotonicCursor _ _ => "nonMonotonicCursor"
  | SyncError.payloadConflict _ _ _ => "payloadConflict"
  | SyncError.invalidRollbackTarget _ _ => "invalidRollbackTarget"

private def showSyncSummary (s : JournalState) : String :=
  s!"{s.cursor}\t{s.generation}\t{s.headHash}\t{s.events.length}\t{s.pendingIntents.length}"

private def showEventPayloads (s : JournalState) : String :=
  String.intercalate "," (s.events.map (fun e => s!"{e.cursor}:{e.operationId}:{e.payload}"))

private def parseTrustTier (s : String) : TrustTier :=
  match s with
  | "trusted_maintainer" => TrustTier.trusted_maintainer
  | "trusted_sandbox" => TrustTier.trusted_sandbox
  | _ => TrustTier.untrusted_contributor

private def showTrustTier : TrustTier → String
  | TrustTier.trusted_maintainer => "trusted_maintainer"
  | TrustTier.trusted_sandbox => "trusted_sandbox"
  | TrustTier.untrusted_contributor => "untrusted_contributor"

private def parseScope (s : String) : Scope :=
  match s with
  | "wiki_read" => Scope.wiki_read
  | "history_read" => Scope.history_read
  | "build_read" => Scope.build_read
  | "cache_write" => Scope.cache_write
  | "artifact_write" => Scope.artifact_write
  | _ => Scope.person_only

private def showScope : Scope → String
  | Scope.wiki_read => "wiki_read"
  | Scope.history_read => "history_read"
  | Scope.build_read => "build_read"
  | Scope.cache_write => "cache_write"
  | Scope.artifact_write => "artifact_write"
  | Scope.person_only => "person_only"

private def parseScopes (s : String) : List Scope :=
  (parseCsv s).map parseScope

private def showScopes (xs : List Scope) : String :=
  String.intercalate "," (xs.map showScope)

private def showMcpAuthError : StaxFormal.McpAuth.AuthError → String
  | StaxFormal.McpAuth.AuthError.notMaintainer => "notMaintainer"
  | StaxFormal.McpAuth.AuthError.unknownOtc => "unknownOtc"
  | StaxFormal.McpAuth.AuthError.otcAlreadyExists => "otcAlreadyExists"
  | StaxFormal.McpAuth.AuthError.alreadyRedeemed => "alreadyRedeemed"
  | StaxFormal.McpAuth.AuthError.expired => "expired"
  | StaxFormal.McpAuth.AuthError.unknownToken => "unknownToken"
  | StaxFormal.McpAuth.AuthError.revoked => "revoked"
  | StaxFormal.McpAuth.AuthError.scopeDenied => "scopeDenied"
  | StaxFormal.McpAuth.AuthError.personOnlyDenied => "personOnlyDenied"
  | StaxFormal.McpAuth.AuthError.untrustedDenied => "untrustedDenied"
  | StaxFormal.McpAuth.AuthError.delegationExpiryExceeded => "delegationExpiryExceeded"
  | StaxFormal.McpAuth.AuthError.scopeEscalation => "scopeEscalation"

private def showWalletError : StaxFormal.Wallet.WalletError → String
  | StaxFormal.Wallet.WalletError.personOnly => "personOnly"
  | StaxFormal.Wallet.WalletError.unsupportedTxType => "unsupportedTxType"
  | StaxFormal.Wallet.WalletError.approvalExpired => "approvalExpired"
  | StaxFormal.Wallet.WalletError.envelopeMismatch => "envelopeMismatch"
  | StaxFormal.Wallet.WalletError.simulationRequired => "simulationRequired"
  | StaxFormal.Wallet.WalletError.opaqueRawSignRefused => "opaqueRawSignRefused"

private def parseWalletTrigger (s : String) : StaxFormal.Wallet.Trigger :=
  if s == "user" then StaxFormal.Wallet.Trigger.user else StaxFormal.Wallet.Trigger.agent

private def natAt (xs : List String) (i : Nat) : Nat :=
  ((xs[i]?).bind String.toNat?).getD 0

private def boolAt (xs : List String) (i : Nat) : Bool :=
  (xs[i]?) == some "1"

private def optNatAt (xs : List String) (i : Nat) : Option Nat :=
  (xs[i]?).bind parseOptNat

/-- account,chainId,txTypeSupported,expiresAtValid,chainNonceValid,amountsValid,expiresAt,
    simBlockHash,digest,txDigest -/
private def parseWalletEnvelope (s : String) : StaxFormal.Wallet.Envelope :=
  let xs := s.splitOn ","
  { account := natAt xs 0
    chainId := natAt xs 1
    txTypeSupported := boolAt xs 2
    expiresAtValid := boolAt xs 3
    chainNonceValid := boolAt xs 4
    amountsValid := boolAt xs 5
    expiresAt := natAt xs 6
    simBlockHash := natAt xs 7
    digest := natAt xs 8
    txDigest := natAt xs 9 }

/-- `SimulationExecutionKind` token. Any other token, such as a retired kind, is `none`. -/
private def parseExecutionKind (s : String) : Option StaxFormal.Wallet.ExecutionKind :=
  match s with
  | "local_evm" => some StaxFormal.Wallet.ExecutionKind.localEvm
  | "witness_reexecution" => some StaxFormal.Wallet.ExecutionKind.witnessReexecution
  | "local_fork_lazy" => some StaxFormal.Wallet.ExecutionKind.localForkLazy
  | "proven" => some StaxFormal.Wallet.ExecutionKind.proven
  | _ => none

/-- `SimulationTrustTier` token. Any other token is `none`. -/
private def parseSimTrustTier (s : String) : Option StaxFormal.Wallet.TrustTier :=
  match s with
  | "T0" => some StaxFormal.Wallet.TrustTier.t0
  | "T1" => some StaxFormal.Wallet.TrustTier.t1
  | "T2" => some StaxFormal.Wallet.TrustTier.t2
  | _ => none

/-- `stateOverridden`: `1` true, `0` false, any other token a non-boolean value. -/
private def parseOptBool (s : String) : Option Bool :=
  if s == "1" then some true else if s == "0" then some false else none

private def parseSigningScope (s : String) : StaxFormal.Wallet.SigningScope :=
  if s == "local_dev" then StaxFormal.Wallet.SigningScope.localDev
  else StaxFormal.Wallet.SigningScope.canonical

private def strAt (xs : List String) (i : Nat) : String :=
  (xs[i]?).getD ""

/-- receiptId,verifierOk,executionKind,trustTier,stateOverridden,succeeded,numericsValid,
    expiresAtMs,expiresAt,blockHash,simBlockHashAgrees,envelopeDigestValid,canonicalAgrees,
    envelopeDigest,chainId,attestationOk,txDigest. The literal `none` means that no receipt was
    supplied. -/
private def parseWalletReceipt (s : String) : Option StaxFormal.Wallet.Receipt :=
  if s == "none" then
    none
  else
    let xs := s.splitOn ","
    some
      { receiptId := natAt xs 0
        verifierOk := boolAt xs 1
        executionKind := parseExecutionKind (strAt xs 2)
        trustTier := parseSimTrustTier (strAt xs 3)
        stateOverridden := parseOptBool (strAt xs 4)
        succeeded := boolAt xs 5
        numericsValid := boolAt xs 6
        expiresAtMs := natAt xs 7
        expiresAt := natAt xs 8
        blockHash := natAt xs 9
        simBlockHashAgrees := boolAt xs 10
        envelopeDigestValid := boolAt xs 11
        canonicalAgrees := boolAt xs 12
        envelopeDigest := natAt xs 13
        chainId := natAt xs 14
        attestationOk := boolAt xs 15
        txDigest := natAt xs 16 }

/-- approvalId,digest,approvedBy,timestampsValid,expiresAt -/
private def parseWalletClaim (s : String) : StaxFormal.Wallet.ApprovalClaim :=
  let xs := s.splitOn ","
  { approvalId := natAt xs 0
    digest := natAt xs 1
    approvedBy := natAt xs 2
    timestampsValid := boolAt xs 3
    expiresAt := natAt xs 4 }

/-- fromAccount,chainId,txTypeSupported,chainNonceValid,expiresAtValid,amountsValid,
    expiresAt|none,simBlockHash|none,digest,txDigest -/
private def parseWalletTx (s : String) : StaxFormal.Wallet.TxRequest :=
  let xs := s.splitOn ","
  { fromAccount := natAt xs 0
    chainId := natAt xs 1
    txTypeSupported := boolAt xs 2
    chainNonceValid := boolAt xs 3
    expiresAtValid := boolAt xs 4
    amountsValid := boolAt xs 5
    expiresAt := optNatAt xs 6
    simBlockHash := optNatAt xs 7
    digest := natAt xs 8
    txDigest := natAt xs 9 }

/-- The field does not parse as a natural number. -/
private def malformedNat (s : String) : Bool :=
  s.toNat?.isNone

/-- The field is neither an omitted value (`none` or empty) nor a natural number. -/
private def malformedOptNat (s : String) : Bool :=
  s != "none" && !s.isEmpty && malformedNat s

/-- A record is malformed when it does not have exactly `size` fields, when a `required` index is
    not numeric, or when a `gated` pair `(flag, index)` has its flag set and is not numeric. -/
private def malformedRecord (size : Nat) (required : List Nat) (gated : List (Nat × Nat))
    (s : String) : Bool :=
  let xs := s.splitOn ","
  xs.length != size || required.any (fun i => malformedNat (strAt xs i)) ||
    gated.any (fun (flag, i) => boolAt xs flag && malformedNat (strAt xs i))

private def malformedWalletEnvelope (s : String) : Bool :=
  malformedRecord 10 [0, 7, 8, 9] [(4, 1), (3, 6)] s

private def malformedWalletReceipt (s : String) : Bool :=
  s != "none" && malformedRecord 17 [0, 9, 16] [(6, 7), (6, 8), (6, 14), (11, 13)] s

private def malformedWalletClaim (s : String) : Bool :=
  malformedRecord 5 [0, 1, 2] [(3, 4)] s

private def malformedWalletTx (s : String) : Bool :=
  let xs := s.splitOn ","
  malformedRecord 10 [0, 8, 9] [(3, 1)] s ||
    (boolAt xs 4 && malformedOptNat (strAt xs 6)) || malformedOptNat (strAt xs 7)

/-- `raw` is not checked because it is refused for every payload. -/
private def malformedWallet (args : List String) : Bool :=
  match args with
  | ["reset", acctS, _] => malformedNat acctS
  | ["approve", _, nowValidS, nowS, envS, rcptS] =>
    (nowValidS == "1" && malformedNat nowS) || malformedWalletEnvelope envS ||
      malformedWalletReceipt rcptS
  | ["sign", _, nowValidS, nowS, envS, claimS, rcptS] =>
    (nowValidS == "1" && malformedNat nowS) || malformedWalletEnvelope envS ||
      malformedWalletClaim claimS || malformedWalletReceipt rcptS
  | ["direct", _, nowValidS, nowS, txS, rcptS] =>
    (nowValidS == "1" && malformedNat nowS) || malformedWalletTx txS ||
      malformedWalletReceipt rcptS
  | _ => false

-- ---------------------------------------------------------------------------
-- Unified Batch Execution State
-- ---------------------------------------------------------------------------

private structure BatchState where
  vault : VaultState
  cache : TwoTierCache
  genesisHash : String
  sync : JournalState
  auth : AuthState
  wallet : StaxFormal.Wallet.WalletState

private def initialBatchState : BatchState :=
  { vault := emptyVault [0, 1] []
    cache := TwoTierCache.empty
    genesisHash := "0x00"
    sync := StaxFormal.SyncJournal.initial "0x00"
    auth := StaxFormal.McpAuth.initial
    wallet := StaxFormal.Wallet.initial 1 StaxFormal.Wallet.SigningScope.canonical }

private def handleIntegrity (args : List String) : String :=
  match args with
  | ["manifest", appName, manifestDigest, expectedApp, expectedDigest] =>
    let m : Manifest := { appName := appName, manifestDigest := manifestDigest, resources := [] }
    match verifyManifest m expectedApp expectedDigest with
    | Except.ok _ => "ok"
    | Except.error e => s!"err:{showVerifyError e}"
  | ["resource", appName, resStr, path, actualDigest] =>
    let m : Manifest := {
      appName := appName
      manifestDigest := ""
      resources := parseResources resStr
    }
    match verifyResource id m path actualDigest with
    | Except.ok _ => "ok"
    | Except.error e => s!"err:{showVerifyError e}"
  | _ => "err:badCommand"

private def handleCapability (args : List String) : String :=
  match args with
  | ["authorize", flowName, personOnlyStr, trigStr] =>
    let spec : FlowSpec := { name := flowName, personOnly := (personOnlyStr == "1") }
    match StaxFormal.Capabilities.authorize spec (parseTrigger trigStr) with
    | Except.ok _ => "ok"
    | Except.error (StaxFormal.Capabilities.AuthError.personOnlyRejected _) => "err:personOnlyRejected"
  | ["intersect", manifestStr, approvedStr] =>
    let res := intersectCaps (parseCsv manifestStr) (parseCsv approvedStr)
    s!"ok\t{String.intercalate "," res}"
  | ["revoke", manifestStr, approvedStr, cap] =>
    let res := intersectCaps (parseCsv manifestStr) (revokeCap (parseCsv approvedStr) cap)
    s!"ok\t{String.intercalate "," res}"
  | _ => "err:badCommand"

private def handleVault (v : VaultState) (args : List String) : VaultState × String :=
  match args with
  | ["reset", assetsStr, entStr] =>
    (emptyVault (parseNatCsv assetsStr) (parseNatCsv entStr), "ok")
  | ["deposit", acctS, assetS, amtS] =>
    let acct := acctS.toNat?.getD 0
    let asset := assetS.toNat?.getD 0
    let amt := amtS.toNat?.getD 0
    match deposit v acct asset amt with
    | Except.ok v' => (v', s!"ok\t{showVaultMetrics v' acct asset}")
    | Except.error e => (v, s!"err:{showVaultError e}")
  | ["withdraw", acctS, assetS, amtS] =>
    let acct := acctS.toNat?.getD 0
    let asset := assetS.toNat?.getD 0
    let amt := amtS.toNat?.getD 0
    match withdraw v acct asset amt with
    | Except.ok v' => (v', s!"ok\t{showVaultMetrics v' acct asset}")
    | Except.error e => (v, s!"err:{showVaultError e}")
  | ["open", resS, acctS, assetS, maxS, expS, winS, nowS] =>
    let resId := resS.toNat?.getD 0
    let acct := acctS.toNat?.getD 0
    let asset := assetS.toNat?.getD 0
    let maxAmt := maxS.toNat?.getD 0
    let exp := expS.toNat?.getD 0
    let win := winS.toNat?.getD 0
    let now := nowS.toNat?.getD 0
    match openReservation v resId acct asset maxAmt exp win now with
    | Except.ok v' => (v', s!"ok\t{showVaultMetrics v' acct asset}")
    | Except.error e => (v, s!"err:{showVaultError e}")
  | ["settle", resS, cumS, nowS, acctS, assetS] =>
    let resId := resS.toNat?.getD 0
    let cum := cumS.toNat?.getD 0
    let now := nowS.toNat?.getD 0
    let acct := acctS.toNat?.getD 0
    let asset := assetS.toNat?.getD 0
    match settleCumulative v resId cum now with
    | Except.ok (v', delta) => (v', s!"ok\t{delta}\t{showVaultMetrics v' acct asset}")
    | Except.error e => (v, s!"err:{showVaultError e}")
  | ["close", resS, isOpS, nowS, acctS, assetS] =>
    let resId := resS.toNat?.getD 0
    let isOp := isOpS == "1"
    let now := nowS.toNat?.getD 0
    let acct := acctS.toNat?.getD 0
    let asset := assetS.toNat?.getD 0
    match closeReservation v resId isOp now with
    | Except.ok (v', refunded) => (v', s!"ok\t{refunded}\t{showVaultMetrics v' acct asset}")
    | Except.error e => (v, s!"err:{showVaultError e}")
  | ["standing", acctS] =>
    (v, s!"ok\t{standingOf v (acctS.toNat?.getD 0)}")
  | _ => (v, "err:badCommand")

private def handleRouter (c : TwoTierCache) (args : List String) : TwoTierCache × String :=
  match args with
  | ["route", modeS, fbS, epochS, inImmS, inMutS, kindS, argS] =>
    let st : RouterState := {
      mode := parseNodeMode modeS
      forkBlock := parseOptNat fbS
      epoch := epochS.toNat?.getD 0
      inImmutableCache := inImmS == "1"
      inMutableCache := inMutS == "1"
    }
    let target :=
      match kindS with
      | "finalized_bytecode" => routeNodeRead (ReadKind.finalized_bytecode (parseOptNat argS)) st
      | "historical_block" => routeNodeRead (ReadKind.historical_block (argS.toNat?.getD 0)) st
      | "post_fork_block" => routeNodeRead (ReadKind.post_fork_block (argS.toNat?.getD 0)) st
      | "block_by_number" => routeBlockByNumber (argS.toNat?.getD 0) st
      | "mutable_account" => routeNodeRead ReadKind.mutable_account st
      | _ => routeNodeRead ReadKind.address_history st
    (c, s!"ok\t{showReadTarget target}")
  | ["reset"] =>
    (TwoTierCache.empty, "ok\t0")
  | ["setImm", k, v] =>
    let c' := setImmutable c k v
    (c', s!"ok\t{c'.epoch}")
  | ["getImm", k] =>
    match getImmutable c k with
    | some v => (c, s!"HIT:{v}")
    | none => (c, "MISS")
  | ["setMut", k, v] =>
    let c' := setMutable c k v
    (c', s!"ok\t{c'.epoch}")
  | ["getMut", k] =>
    match getMutable c k with
    | some v => (c, s!"HIT:{v}")
    | none => (c, "MISS")
  | ["advance"] =>
    let c' := advanceEpoch c
    (c', s!"ok\t{c'.epoch}\t{c'.immutable.length}\t{c'.mutable.length}")
  | ["key", chainS, hashS, addrS] =>
    match immutableCacheKey (chainS.toNat?.getD 0) hashS addrS with
    | some k => (c, s!"ok\t{k}")
    | none => (c, "err:invalidBlockHash")
  | ["setImmAt", chainS, hashS, addrS, v] =>
    match immutableCacheKey (chainS.toNat?.getD 0) hashS addrS with
    | some k =>
      let c' := setImmutable c k v
      (c', s!"ok\t{c'.epoch}")
    | none => (c, "err:invalidBlockHash")
  | ["getImmAt", chainS, hashS, addrS] =>
    match immutableCacheKey (chainS.toNat?.getD 0) hashS addrS with
    | some k =>
      match getImmutable c k with
      | some v => (c, s!"HIT:{v}")
      | none => (c, "MISS")
    | none => (c, "err:invalidBlockHash")
  | _ => (c, "err:badCommand")

private def handleSync (genHash : String) (s : JournalState) (args : List String) :
    String × JournalState × String :=
  match args with
  | ["reset", gh] =>
    let s0 := StaxFormal.SyncJournal.initial gh
    (gh, s0, s!"ok\t{showSyncSummary s0}")
  | ["append", curS, genS, bhash, opId, payload] =>
    let f : JournalFrame := {
      cursor := curS.toNat?.getD 0
      generation := genS.toNat?.getD 0
      blockHash := bhash
      operationId := opId
      payload := payload
    }
    match appendFrame s f with
    | Except.ok s' => (genHash, s', s!"ok\t{showSyncSummary s'}\t{showEventPayloads s'}")
    | Except.error e => (genHash, s, s!"err:{showSyncError e}\t{showSyncSummary s}")
  | ["rollback", ancS] =>
    match rollbackTo genHash s (ancS.toNat?.getD 0) with
    | Except.ok s' => (genHash, s', s!"ok\t{showSyncSummary s'}\t{showEventPayloads s'}")
    | Except.error e => (genHash, s, s!"err:{showSyncError e}\t{showSyncSummary s}")
  | ["intent", id, payload] =>
    let s' := enqueueIntent s { intentId := id, payload := payload }
    let ids := String.intercalate "," (s'.pendingIntents.map (·.intentId))
    (genHash, s', s!"ok\t{showSyncSummary s'}\t{ids}")
  | ["state"] =>
    let ids := String.intercalate "," (s.pendingIntents.map (·.intentId))
    (genHash, s, s!"ok\t{showSyncSummary s}\t{showEventPayloads s}\t{ids}")
  | _ => (genHash, s, "err:badCommand")

private def handleAuth (s : AuthState) (args : List String) : AuthState × String :=
  match args with
  | ["reset"] =>
    (StaxFormal.McpAuth.initial, "ok")
  | ["sanitize", tierS, scopesS] =>
    let out := sanitizeScopes (parseTrustTier tierS) (parseScopes scopesS)
    (s, s!"ok\t{showScopes out}")
  | ["mint", isMS, h, issuer, tenant, tierS, scopesS, expS] =>
    match mintOtc s (isMS == "1") h issuer tenant (parseTrustTier tierS) (parseScopes scopesS) (expS.toNat?.getD 0) with
    | Except.ok s' => (s', s!"ok\t{s'.otcStore.length}\t{s'.tokens.length}")
    | Except.error e => (s, s!"err:{showMcpAuthError e}\t{s.otcStore.length}\t{s.tokens.length}")
  | ["redeem", h, tokId, nowS, expS] =>
    match redeemOtc s h tokId (nowS.toNat?.getD 0) (expS.toNat?.getD 0) with
    | Except.ok (s', tok) =>
      (s', s!"ok\t{showTrustTier tok.tier}\t{tok.tenant}\t{tok.expiresAt}\t{showScopes tok.scopes}")
    | Except.error e =>
      (s, s!"err:{showMcpAuthError e}")
  | ["delegate", parentId, childId, reqScopesS, reqTierS, reqExpS, nowS] =>
    match delegateToken s parentId childId (parseScopes reqScopesS) (parseTrustTier reqTierS) (reqExpS.toNat?.getD 0) (nowS.toNat?.getD 0) with
    | Except.ok (s', child) =>
      (s', s!"ok\t{showTrustTier child.tier}\t{child.tenant}\t{child.expiresAt}\t{showScopes child.scopes}")
    | Except.error e =>
      (s, s!"err:{showMcpAuthError e}")
  | ["revoke", tokId] =>
    (revokeToken s tokId, "ok")
  | ["authorize", tokId, scopeS, nowS] =>
    match StaxFormal.McpAuth.authorize s tokId (parseScope scopeS) (nowS.toNat?.getD 0) with
    | Except.ok tok =>
      (s, s!"ok\t{tok.issuer}\t{tok.tenant}\t{showTrustTier tok.tier}")
    | Except.error e =>
      (s, s!"err:{showMcpAuthError e}")
  | _ => (s, "err:badCommand")

private def handleWallet (w : StaxFormal.Wallet.WalletState) (args : List String) :
    StaxFormal.Wallet.WalletState × String :=
  match args with
  | ["reset", acctS, scopeS] =>
    (StaxFormal.Wallet.initial (acctS.toNat?.getD 0) (parseSigningScope scopeS), "ok")
  | ["approve", trigS, nowValidS, nowS, envS, rcptS] =>
    match StaxFormal.Wallet.approve w (parseWalletEnvelope envS) (parseWalletReceipt rcptS)
        (parseWalletTrigger trigS) (nowValidS == "1") (nowS.toNat?.getD 0) with
    | Except.ok (w', a) => (w', s!"ok\t{a.approvalId}\t{a.expiresAt}\t{w'.approvals.length}")
    | Except.error e => (w, s!"err:{showWalletError e}")
  | ["sign", trigS, nowValidS, nowS, envS, claimS, rcptS] =>
    match StaxFormal.Wallet.signApproved w (parseWalletEnvelope envS) (parseWalletClaim claimS)
        (parseWalletReceipt rcptS) (parseWalletTrigger trigS) (nowValidS == "1")
        (nowS.toNat?.getD 0) with
    | Except.ok sig => (w, s!"ok\t{sig.approvalId.getD 0}\t{sig.receiptId}\t{sig.digest}")
    | Except.error e => (w, s!"err:{showWalletError e}")
  | ["direct", trigS, nowValidS, nowS, txS, rcptS] =>
    match StaxFormal.Wallet.directVerdict w (parseWalletTx txS) (parseWalletReceipt rcptS)
        (parseWalletTrigger trigS) (nowValidS == "1") (nowS.toNat?.getD 0) with
    | none => (w, "ok")
    | some e => (w, s!"err:{showWalletError e}")
  | ["raw", payloadS] =>
    match StaxFormal.Wallet.opaqueRawSign (payloadS.toNat?.getD 0) with
    | Except.ok _ => (w, "ok")
    | Except.error e => (w, s!"err:{showWalletError e}")
  | _ => (w, "err:badCommand")

private def stepBatch (st : BatchState) (parts : List String) : BatchState × String :=
  match parts with
  | "integrity" :: rest => (st, handleIntegrity rest)
  | "capability" :: rest => (st, handleCapability rest)
  | "vault" :: rest =>
    let (v', out) := handleVault st.vault rest
    ({ st with vault := v' }, out)
  | "router" :: rest =>
    let (c', out) := handleRouter st.cache rest
    ({ st with cache := c' }, out)
  | "sync" :: rest =>
    let (gh', s', out) := handleSync st.genesisHash st.sync rest
    ({ st with genesisHash := gh', sync := s' }, out)
  | "auth" :: rest =>
    let (a', out) := handleAuth st.auth rest
    ({ st with auth := a' }, out)
  | "wallet" :: rest =>
    if malformedWallet rest then (st, "err:malformedInput") else
    let (w', out) := handleWallet st.wallet rest
    ({ st with wallet := w' }, out)
  | _ => (st, "err:unknownDomain")

private def runLines (defaultDomain : Option String) (lines : List String) : List String :=
  let rec go (st : BatchState) (xs : List String) (acc : List String) : List String :=
    match xs with
    | [] => acc.reverse
    | line :: rest =>
      let rawParts := line.splitOn "\t"
      let parts :=
        match defaultDomain with
        | some d => d :: rawParts
        | none => rawParts
      let (st', out) := stepBatch st parts
      go st' rest (out :: acc)
  go initialBatchState lines []

-- Wallet oracle regression checks, evaluated at build time.
private def guardReceipt : String := "7,1,local_fork_lazy,T1,0,1,1,500,400,9,1,1,1,11,8453,1,13"

-- Malformed digests are rejected instead of both becoming 0, and no approval is recorded.
#guard runLines (some "wallet")
    ["approve\tuser\t1\t100\t1,8453,1,1,1,1,300,9,x,13\t7,1,local_fork_lazy,T1,0,1,1,500,400,9,1,1,1,y,8453,1,13",
     s!"approve\tuser\t1\t100\t1,8453,1,1,1,1,300,9,11,13\t{guardReceipt}"]
  == ["err:malformedInput", "ok\t1\t300\t1"]

-- A malformed optional expiry is rejected, and an omitted one is still accepted.
#guard runLines (some "wallet")
    [s!"direct\tuser\t1\t100\t1,8453,1,1,1,1,x,9,11,13\t{guardReceipt}",
     s!"direct\tuser\t1\t100\t1,8453,1,1,1,1,none,9,11,13\t{guardReceipt}"]
  == ["err:malformedInput", "ok"]

-- A truncated record is rejected. A value flagged invalid keeps its typed refusal.
#guard runLines (some "wallet")
    [s!"approve\tuser\t1\t100\t1,8453,1,1,1,1,300,9,11\t{guardReceipt}",
     s!"approve\tuser\t1\t100\t1,8453,1,0,1,1,x,9,11,13\t{guardReceipt}"]
  == ["err:malformedInput", "err:approvalExpired"]

def main (args : List String) : IO Unit := do
  let stdin ← IO.getStdin
  let input ← stdin.readToEnd
  let lines := (input.splitOn "\n").filter (fun l => l.length > 0)
  let out :=
    match args with
    | [] | ["batch"] => runLines none lines
    | ["integrity"] => runLines (some "integrity") lines
    | ["capability"] => runLines (some "capability") lines
    | ["vault"] => runLines (some "vault") lines
    | ["router"] => runLines (some "router") lines
    | ["sync"] => runLines (some "sync") lines
    | ["auth"] => runLines (some "auth") lines
    | ["wallet"] => runLines (some "wallet") lines
    | _ => ["usage: stax-oracle [batch | integrity | capability | vault | router | sync | auth | wallet]"]
  for line in out do
    IO.println line
