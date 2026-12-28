namespace StaxFormal.McpAuth

/-- Execution trust tier stamped on every OTC record and session token. -/
inductive TrustTier where
  | trusted_maintainer
  | trusted_sandbox
  | untrusted_contributor
  deriving DecidableEq, Repr

/-- Scopes governable by Stax MCP agent credentials. -/
inductive Scope where
  | wiki_read
  | history_read
  | build_read
  | cache_write
  | artifact_write
  | person_only
  deriving DecidableEq, Repr

/-- Typed authorization, redemption, and delegation errors. -/
inductive AuthError where
  | notMaintainer
  | unknownOtc
  | otcAlreadyExists
  | alreadyRedeemed
  | expired
  | unknownToken
  | revoked
  | scopeDenied
  | personOnlyDenied
  | untrustedDenied
  | delegationExpiryExceeded
  | scopeEscalation
  deriving DecidableEq, Repr

/-- Digest-only single-use OTC entry (plaintext code is never stored). -/
structure OtcRecord where
  otcHash : String
  issuer : String
  tenant : String
  scopes : List Scope
  tier : TrustTier
  expiresAt : Nat
  redeemed : Bool
  deriving DecidableEq, Repr

/-- Scoped bearer session token issued via `redeemOtc` or narrowed via `delegateToken`.
    Tracks ancestor `tokenId`s so revoking any ancestor cascades to every delegated descendant. -/
structure SessionToken where
  tokenId : String
  issuer : String
  tenant : String
  scopes : List Scope
  tier : TrustTier
  expiresAt : Nat
  revoked : Bool
  ancestors : List String := []
  deriving DecidableEq, Repr

/-- Full MCP auth control-plane state (digest-only OTC store + issued session tokens). -/
structure AuthState where
  otcStore : List OtcRecord
  tokens : List SessionToken
  deriving DecidableEq, Repr

def initial : AuthState :=
  { otcStore := [], tokens := [] }

/-- Whether a trust tier is permitted privileged write scopes (`cache_write`, `artifact_write`). -/
def isTrusted : TrustTier → Bool
  | TrustTier.trusted_maintainer => true
  | TrustTier.trusted_sandbox => true
  | TrustTier.untrusted_contributor => false

/-- Per-tier scope policy: `person_only` is NEVER allowed for any agent tier, and
    `untrusted_contributor` can NEVER hold `cache_write`, `artifact_write`, or `person_only`. -/
def isAllowedForTier (tier : TrustTier) : Scope → Bool
  | Scope.person_only => false
  | Scope.cache_write => isTrusted tier
  | Scope.artifact_write => isTrusted tier
  | Scope.wiki_read => true
  | Scope.history_read => true
  | Scope.build_read => true

/-- Sanitize requested scopes against the trust-tier policy. -/
def sanitizeScopes (tier : TrustTier) (scopes : List Scope) : List Scope :=
  scopes.filter (isAllowedForTier tier)

/-- Monotonically narrow a child trust tier relative to its parent trust tier (never escalates). -/
def narrowTier : TrustTier → TrustTier → TrustTier
  | TrustTier.untrusted_contributor, _ => TrustTier.untrusted_contributor
  | TrustTier.trusted_sandbox, TrustTier.trusted_maintainer => TrustTier.trusted_sandbox
  | TrustTier.trusted_sandbox, t => t
  | TrustTier.trusted_maintainer, t => t

def trustRank : TrustTier → Nat
  | .untrusted_contributor => 0
  | .trusted_sandbox => 1
  | .trusted_maintainer => 2

/-- Narrowing takes the less privileged of the two tiers, including equal tiers. -/
theorem narrowTier_rank (parent requested : TrustTier) :
    trustRank (narrowTier parent requested) = min (trustRank parent) (trustRank requested) := by
  cases parent <;> cases requested <;> decide

/-- A chain retains a given rank exactly when the original parent and every
    requested tier meet it. Later requests cannot undo an earlier downgrade. -/
theorem narrowTier_chain (parent : TrustTier) (requests : List TrustTier) (rank : Nat) :
    rank ≤ trustRank (requests.foldl narrowTier parent) ↔
      rank ≤ trustRank parent ∧ ∀ t ∈ requests, rank ≤ trustRank t := by
  induction requests generalizing parent with
  | nil => simp
  | cons head tail ih =>
    simp only [List.foldl_cons, ih, narrowTier_rank, Nat.le_min, List.forall_mem_cons, and_assoc]

/-- Mint a digest-only single-use OTC record. Trusted tiers require maintainer authority. -/
def mintOtc
    (s : AuthState)
    (callerIsMaintainer : Bool)
    (otcHash issuer tenant : String)
    (tier : TrustTier)
    (scopes : List Scope)
    (expiresAt : Nat) : Except AuthError AuthState :=
  if isTrusted tier && !callerIsMaintainer then
    Except.error AuthError.notMaintainer
  else if (s.otcStore.find? (fun r => r.otcHash == otcHash)).isSome then
    Except.error AuthError.otcAlreadyExists
  else
    let entry : OtcRecord := {
      otcHash := otcHash
      issuer := issuer
      tenant := tenant
      scopes := sanitizeScopes tier scopes
      tier := tier
      expiresAt := expiresAt
      redeemed := false
    }
    Except.ok { s with otcStore := entry :: s.otcStore }

/-- Atomically redeem a single-use OTC digest into a sanitized bearer session token.
    - Rejects unknown digest (`unknownOtc`), already-redeemed digest (`alreadyRedeemed`),
      and expired OTC (`now > rec.expiresAt`, `expired`).
    - Marks the digest redeemed atomically before issuing the session token. -/
def redeemOtc
    (s : AuthState)
    (otcHash tokenId : String)
    (now tokenExpiresAt : Nat) : Except AuthError (AuthState × SessionToken) :=
  match s.otcStore.find? (fun r => r.otcHash == otcHash) with
  | none => Except.error AuthError.unknownOtc
  | some rec =>
    if rec.redeemed then
      Except.error AuthError.alreadyRedeemed
    else if now > rec.expiresAt then
      Except.error AuthError.expired
    else
      let updatedStore := s.otcStore.map fun item =>
        if item.otcHash == otcHash then { item with redeemed := true } else item
      let tok : SessionToken := {
        tokenId := tokenId
        issuer := rec.issuer
        tenant := rec.tenant
        scopes := sanitizeScopes rec.tier rec.scopes
        tier := rec.tier
        expiresAt := tokenExpiresAt
        revoked := false
        ancestors := []
      }
      Except.ok ({ otcStore := updatedStore, tokens := tok :: s.tokens }, tok)

/-- Delegate a narrowed child session token from an active parent token, aligned with
    `packages/mcp/src/auth.ts`:
    - Rejects unknown, revoked, or expired parent tokens.
    - Rejects any requested expiry exceeding `parent.expiresAt` (`delegationExpiryExceeded`).
    - Rejects any requested scope not in `parent.scopes` (`scopeEscalation`).
    - Strictly narrows trust tier (`narrowTier`), sanitizes scopes for the child tier,
      pins `issuer` and `tenant` to the parent, and records `parent.tokenId :: parent.ancestors`
      for cascade revocation. -/
def delegateToken
    (s : AuthState)
    (parentTokenId childTokenId : String)
    (requestedScopes : List Scope)
    (requestedTier : TrustTier)
    (requestedExpiresAt now : Nat) : Except AuthError (AuthState × SessionToken) :=
  match s.tokens.find? (fun t => t.tokenId == parentTokenId) with
  | none => Except.error AuthError.unknownToken
  | some parent =>
    if parent.revoked then
      Except.error AuthError.revoked
    else if now > parent.expiresAt then
      Except.error AuthError.expired
    else if requestedExpiresAt > parent.expiresAt then
      Except.error AuthError.delegationExpiryExceeded
    else if requestedScopes.any (fun sc => !parent.scopes.contains sc) then
      Except.error AuthError.scopeEscalation
    else
      let childTier := narrowTier parent.tier requestedTier
      let narrowedScopes := sanitizeScopes childTier requestedScopes
      let child : SessionToken := {
        tokenId := childTokenId
        issuer := parent.issuer
        tenant := parent.tenant
        scopes := narrowedScopes
        tier := childTier
        expiresAt := requestedExpiresAt
        revoked := false
        ancestors := parent.tokenId :: parent.ancestors
      }
      Except.ok ({ s with tokens := child :: s.tokens }, child)

/-- Revoke an active session token by `tokenId`, cascading revocation to all delegated descendants. -/
def revokeToken (s : AuthState) (tokenId : String) : AuthState :=
  { s with
    tokens := s.tokens.map fun t =>
      if t.tokenId == tokenId || t.ancestors.contains tokenId then
        { t with revoked := true }
      else t }

/-- Authorize an MCP scope under an issued agent session token.
    `Scope.person_only` is unconditionally denied for all agent tokens. -/
def authorize (s : AuthState) (tokenId : String) (required : Scope) (now : Nat) :
    Except AuthError SessionToken :=
  match required with
  | Scope.person_only => Except.error AuthError.personOnlyDenied
  | _ =>
    match s.tokens.find? (fun t => t.tokenId == tokenId) with
    | none => Except.error AuthError.unknownToken
    | some t =>
      if t.revoked then
        Except.error AuthError.revoked
      else if now > t.expiresAt then
        Except.error AuthError.expired
      else if (required == Scope.cache_write || required == Scope.artifact_write) && !isTrusted t.tier then
        Except.error AuthError.untrustedDenied
      else if t.scopes.contains required then
        Except.ok t
      else
        Except.error AuthError.scopeDenied

-- ---------------------------------------------------------------------------
-- Helper Lemmas
-- ---------------------------------------------------------------------------

private theorem find?_map_mark_redeemed (xs : List OtcRecord) (h : String) (rec : OtcRecord)
    (hfind : xs.find? (fun r => r.otcHash == h) = some rec) :
    (xs.map fun item => if item.otcHash == h then { item with redeemed := true } else item).find?
      (fun r => r.otcHash == h) = some { rec with redeemed := true } := by
  induction xs with
  | nil => simp at hfind
  | cons x rest ih =>
    simp only [List.find?_cons, List.map_cons] at hfind ⊢
    cases hx : (x.otcHash == h) with
    | true =>
      simp only [hx] at hfind
      cases hfind
      simp [hx]
    | false =>
      simp only [hx] at hfind
      simp only [hx, Bool.false_eq_true, ↓reduceIte]
      exact ih hfind

private theorem find?_map_cascade_revoke
    (xs : List SessionToken) (rootId targetId : String) (tok : SessionToken)
    (hfind : xs.find? (fun t => t.tokenId == targetId) = some tok)
    (hinChain : (tok.tokenId == rootId || tok.ancestors.contains rootId) = true) :
    (xs.map fun t =>
      if t.tokenId == rootId || t.ancestors.contains rootId then { t with revoked := true } else t).find?
      (fun t => t.tokenId == targetId) = some { tok with revoked := true } := by
  induction xs with
  | nil => simp at hfind
  | cons x rest ih =>
    simp only [List.find?_cons, List.map_cons] at hfind ⊢
    cases hx : (x.tokenId == targetId) with
    | true =>
      simp only [hx] at hfind
      cases hfind
      simp only [hinChain, ↓reduceIte, hx]
    | false =>
      simp only [hx] at hfind
      cases hcond : (x.tokenId == rootId || x.ancestors.contains rootId) with
      | true =>
        simp only [↓reduceIte, hx]
        exact ih hfind
      | false =>
        simp only [Bool.false_eq_true, ↓reduceIte, hx]
        exact ih hfind

-- ---------------------------------------------------------------------------
-- Formal Security Theorems (0 sorrys)
-- ---------------------------------------------------------------------------

/-- `sanitizeScopes` guarantees `person_only` is NEVER present regardless of tier or requested scopes. -/
theorem sanitizeScopes_never_contains_person_only (tier : TrustTier) (scopes : List Scope) :
    Scope.person_only ∉ sanitizeScopes tier scopes := by
  intro hmem
  unfold sanitizeScopes at hmem
  have hall := (List.mem_filter.mp hmem).2
  simp [isAllowedForTier] at hall

/-- Every scope retained by `sanitizeScopes` belongs to the input scope list. -/
theorem sanitizeScopes_subset_input (tier : TrustTier) (scopes : List Scope) (sc : Scope)
    (hmem : sc ∈ sanitizeScopes tier scopes) :
    sc ∈ scopes :=
  (List.mem_filter.mp hmem).1

/-- `untrusted_contributor` can NEVER hold `cache_write`, `artifact_write`, or `person_only`
    after `sanitizeScopes`. -/
theorem untrusted_sanitizeScopes_forbids_privileged (scopes : List Scope) :
    Scope.cache_write ∉ sanitizeScopes TrustTier.untrusted_contributor scopes ∧
    Scope.artifact_write ∉ sanitizeScopes TrustTier.untrusted_contributor scopes ∧
    Scope.person_only ∉ sanitizeScopes TrustTier.untrusted_contributor scopes := by
  refine ⟨?_, ?_, sanitizeScopes_never_contains_person_only _ _⟩
  · intro hmem
    have hall := (List.mem_filter.mp hmem).2
    simp [isAllowedForTier, isTrusted] at hall
  · intro hmem
    have hall := (List.mem_filter.mp hmem).2
    simp [isAllowedForTier, isTrusted] at hall

/-- `sanitizeScopes` is idempotent for every trust tier and scope list. -/
theorem sanitizeScopes_idempotent (tier : TrustTier) (scopes : List Scope) :
    sanitizeScopes tier (sanitizeScopes tier scopes) = sanitizeScopes tier scopes := by
  unfold sanitizeScopes
  rw [List.filter_eq_self]
  intro sc hmem
  exact (List.mem_filter.mp hmem).2

/-- A non-maintainer can NEVER mint an OTC for any trusted tier (`trusted_maintainer` or `trusted_sandbox`). -/
theorem nonMaintainer_cannot_mint_trusted
    (s : AuthState) (otcHash issuer tenant : String) (tier : TrustTier)
    (scopes : List Scope) (exp : Nat)
    (hTrusted : isTrusted tier = true) :
    mintOtc s false otcHash issuer tenant tier scopes exp = Except.error AuthError.notMaintainer := by
  unfold mintOtc
  simp [hTrusted]

/-- Successful `redeemOtc` marks the digest redeemed atomically in the resulting OTC store. -/
theorem redeemOtc_marks_redeemed_atomically
    (s s' : AuthState) (otcHash tokenId : String) (now tokenExp : Nat) (tok : SessionToken)
    (hok : redeemOtc s otcHash tokenId now tokenExp = Except.ok (s', tok)) :
    ∃ rec', s'.otcStore.find? (fun r => r.otcHash == otcHash) = some rec' ∧ rec'.redeemed = true := by
  unfold redeemOtc at hok
  cases hfind : s.otcStore.find? (fun r => r.otcHash == otcHash) with
  | none =>
    simp [hfind] at hok
  | some rec =>
    simp only [hfind] at hok
    split at hok
    · cases hok
    · split at hok
      · cases hok
      · cases hok
        refine ⟨{ rec with redeemed := true }, ?_, rfl⟩
        exact find?_map_mark_redeemed s.otcStore otcHash rec hfind

/-- Single-use impossibility of replay: after ANY successful `redeemOtc`, a second redemption
    of the same digest ALWAYS fails with `AuthError.alreadyRedeemed`. -/
theorem redeemOtc_single_use_no_replay
    (s s' : AuthState) (otcHash tok1 tok2 : String) (now1 exp1 now2 exp2 : Nat) (t1 : SessionToken)
    (hok : redeemOtc s otcHash tok1 now1 exp1 = Except.ok (s', t1)) :
    redeemOtc s' otcHash tok2 now2 exp2 = Except.error AuthError.alreadyRedeemed := by
  have ⟨rec', hfind', hred'⟩ := redeemOtc_marks_redeemed_atomically s s' otcHash tok1 now1 exp1 t1 hok
  unfold redeemOtc
  simp [hfind', hred']

/-- Any already-redeemed OTC digest unconditionally fails with `AuthError.alreadyRedeemed`. -/
theorem redeemOtc_already_redeemed_rejected
    (s : AuthState) (otcHash tokenId : String) (now tokenExp : Nat) (rec : OtcRecord)
    (hfind : s.otcStore.find? (fun r => r.otcHash == otcHash) = some rec)
    (hred : rec.redeemed = true) :
    redeemOtc s otcHash tokenId now tokenExp = Except.error AuthError.alreadyRedeemed := by
  unfold redeemOtc
  simp [hfind, hred]

/-- Expired OTCs (`now > rec.expiresAt`) can NEVER be redeemed. -/
theorem redeemOtc_expired_rejected
    (s : AuthState) (otcHash tokenId : String) (now tokenExp : Nat) (rec : OtcRecord)
    (hfind : s.otcStore.find? (fun r => r.otcHash == otcHash) = some rec)
    (hfresh : rec.redeemed = false)
    (hexp : now > rec.expiresAt) :
    redeemOtc s otcHash tokenId now tokenExp = Except.error AuthError.expired := by
  unfold redeemOtc
  simp [hfind, hfresh, hexp]

/-- Every token issued by `redeemOtc` NEVER contains `person_only`. -/
theorem redeemOtc_issued_token_never_has_person_only
    (s s' : AuthState) (otcHash tokenId : String) (now tokenExp : Nat) (tok : SessionToken)
    (hok : redeemOtc s otcHash tokenId now tokenExp = Except.ok (s', tok)) :
    Scope.person_only ∉ tok.scopes := by
  unfold redeemOtc at hok
  cases hfind : s.otcStore.find? (fun r => r.otcHash == otcHash) with
  | none => simp [hfind] at hok
  | some rec =>
    simp only [hfind] at hok
    split at hok
    · cases hok
    · split at hok
      · cases hok
      · cases hok
        exact sanitizeScopes_never_contains_person_only rec.tier rec.scopes

/-- Any `untrusted_contributor` token issued by `redeemOtc` can NEVER hold `cache_write`,
    `artifact_write`, or `person_only`. -/
theorem redeemOtc_untrusted_token_forbids_privileged
    (s s' : AuthState) (otcHash tokenId : String) (now tokenExp : Nat) (tok : SessionToken)
    (hok : redeemOtc s otcHash tokenId now tokenExp = Except.ok (s', tok))
    (huntrusted : tok.tier = TrustTier.untrusted_contributor) :
    Scope.cache_write ∉ tok.scopes ∧
    Scope.artifact_write ∉ tok.scopes ∧
    Scope.person_only ∉ tok.scopes := by
  unfold redeemOtc at hok
  cases hfind : s.otcStore.find? (fun r => r.otcHash == otcHash) with
  | none => simp [hfind] at hok
  | some rec =>
    simp only [hfind] at hok
    split at hok
    · cases hok
    · split at hok
      · cases hok
      · cases hok
        dsimp only at huntrusted
        rw [huntrusted]
        exact untrusted_sanitizeScopes_forbids_privileged rec.scopes

/-- `delegateToken` rejects any requested scope not in `parent.scopes` with `AuthError.scopeEscalation`. -/
theorem delegateToken_rejects_scope_escalation
    (s : AuthState) (parentId childId : String) (reqScopes : List Scope)
    (reqTier : TrustTier) (reqExp now : Nat) (parent : SessionToken) (badScope : Scope)
    (hfind : s.tokens.find? (fun t => t.tokenId == parentId) = some parent)
    (hactive : parent.revoked = false)
    (hunexpired : now ≤ parent.expiresAt)
    (hvalidExp : reqExp ≤ parent.expiresAt)
    (hmem : badScope ∈ reqScopes)
    (hnotInParent : badScope ∉ parent.scopes) :
    delegateToken s parentId childId reqScopes reqTier reqExp now =
      Except.error AuthError.scopeEscalation := by
  have hnotExp : ¬ (now > parent.expiresAt) := Nat.not_lt.mpr hunexpired
  have hnotExt : ¬ (reqExp > parent.expiresAt) := Nat.not_lt.mpr hvalidExp
  unfold delegateToken
  simp only [hfind, hactive, Bool.false_eq_true, ↓reduceIte, hnotExp, hnotExt]
  have hany : reqScopes.any (fun sc => !parent.scopes.contains sc) = true :=
    List.any_eq_true.mpr ⟨badScope, hmem, by simp [hnotInParent]⟩
  simp only [hany, ↓reduceIte]

/-- `delegateToken` rejects any attempt to extend expiry strictly beyond `parent.expiresAt`. -/
theorem delegateToken_rejects_expiry_extension
    (s : AuthState) (parentId childId : String) (reqScopes : List Scope)
    (reqTier : TrustTier) (reqExp now : Nat) (parent : SessionToken)
    (hfind : s.tokens.find? (fun t => t.tokenId == parentId) = some parent)
    (hactive : parent.revoked = false)
    (hunexpired : now ≤ parent.expiresAt)
    (hextend : reqExp > parent.expiresAt) :
    delegateToken s parentId childId reqScopes reqTier reqExp now =
      Except.error AuthError.delegationExpiryExceeded := by
  have hnotExp : ¬ (now > parent.expiresAt) := Nat.not_lt.mpr hunexpired
  unfold delegateToken
  simp [hfind, hactive, hnotExp, hextend]

/-- Alias preserving backward compatibility with earlier theorem name. -/
theorem delegateToken_extend_expiry_rejected
    (s : AuthState) (parentId childId : String) (reqScopes : List Scope)
    (reqTier : TrustTier) (reqExp now : Nat) (parent : SessionToken)
    (hfind : s.tokens.find? (fun t => t.tokenId == parentId) = some parent)
    (hactive : parent.revoked = false)
    (hunexpired : now ≤ parent.expiresAt)
    (hextend : reqExp > parent.expiresAt) :
    delegateToken s parentId childId reqScopes reqTier reqExp now =
      Except.error AuthError.delegationExpiryExceeded :=
  delegateToken_rejects_expiry_extension s parentId childId reqScopes reqTier reqExp now parent
    hfind hactive hunexpired hextend

/-- Every scope in a successfully delegated child token belongs to the parent token's scope list. -/
theorem delegateToken_scopes_subset_parent
    (s s' : AuthState) (parentId childId : String) (reqScopes : List Scope)
    (reqTier : TrustTier) (reqExp now : Nat) (parent child : SessionToken)
    (hfind : s.tokens.find? (fun t => t.tokenId == parentId) = some parent)
    (hok : delegateToken s parentId childId reqScopes reqTier reqExp now = Except.ok (s', child)) :
    ∀ sc, sc ∈ child.scopes → sc ∈ parent.scopes := by
  unfold delegateToken at hok
  simp only [hfind] at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · split at hok
      · cases hok
      · split at hok
        · cases hok
        · rename_i hnoEsc
          cases hok
          intro sc hmem
          have hscReq : sc ∈ reqScopes := sanitizeScopes_subset_input _ _ sc hmem
          by_cases hIn : sc ∈ parent.scopes
          · exact hIn
          · exfalso
            apply hnoEsc
            exact List.any_eq_true.mpr ⟨sc, hscReq, by simp [hIn]⟩

/-- Alias preserving backward compatibility with earlier theorem name. -/
theorem delegateToken_strictly_narrows_scopes
    (s s' : AuthState) (parentId childId : String) (reqScopes : List Scope)
    (reqTier : TrustTier) (reqExp now : Nat) (parent child : SessionToken)
    (hfind : s.tokens.find? (fun t => t.tokenId == parentId) = some parent)
    (hok : delegateToken s parentId childId reqScopes reqTier reqExp now = Except.ok (s', child)) :
    ∀ sc, sc ∈ child.scopes → sc ∈ parent.scopes :=
  delegateToken_scopes_subset_parent s s' parentId childId reqScopes reqTier reqExp now parent child hfind hok

/-- Every successfully delegated token has `child.expiresAt ≤ parent.expiresAt`, preserves the
    parent's `tenant`, and NEVER contains `person_only`. -/
theorem delegateToken_bounds_expiry_tenant_and_person_only
    (s s' : AuthState) (parentId childId : String) (reqScopes : List Scope)
    (reqTier : TrustTier) (reqExp now : Nat) (parent child : SessionToken)
    (hfind : s.tokens.find? (fun t => t.tokenId == parentId) = some parent)
    (hok : delegateToken s parentId childId reqScopes reqTier reqExp now = Except.ok (s', child)) :
    child.expiresAt ≤ parent.expiresAt ∧
    child.tenant = parent.tenant ∧
    Scope.person_only ∉ child.scopes := by
  unfold delegateToken at hok
  simp only [hfind] at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · split at hok
      · cases hok
      · rename_i hnotGt
        split at hok
        · cases hok
        · cases hok
          refine ⟨Nat.le_of_not_gt hnotGt, rfl, ?_⟩
          exact sanitizeScopes_never_contains_person_only _ _

/-- Successful delegation implements the same minimum as the pure tier policy. -/
theorem delegateToken_child_rank
    (s s' : AuthState) (parentId childId : String) (reqScopes : List Scope)
    (reqTier : TrustTier) (reqExp now : Nat) (parent child : SessionToken)
    (hfind : s.tokens.find? (fun t => t.tokenId == parentId) = some parent)
    (hok : delegateToken s parentId childId reqScopes reqTier reqExp now = Except.ok (s', child)) :
    trustRank child.tier = min (trustRank parent.tier) (trustRank reqTier) := by
  unfold delegateToken at hok
  simp only [hfind] at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · split at hok
      · cases hok
      · split at hok
        · cases hok
        · cases hok
          exact narrowTier_rank _ _

/-- Delegating from an `untrusted_contributor` parent NEVER escalates trust tier and NEVER
    grants `cache_write`, `artifact_write`, or `person_only`. -/
theorem delegateToken_untrusted_parent_locked
    (s s' : AuthState) (parentId childId : String) (reqScopes : List Scope)
    (reqTier : TrustTier) (reqExp now : Nat) (parent child : SessionToken)
    (hfind : s.tokens.find? (fun t => t.tokenId == parentId) = some parent)
    (huntrusted : parent.tier = TrustTier.untrusted_contributor)
    (hok : delegateToken s parentId childId reqScopes reqTier reqExp now = Except.ok (s', child)) :
    child.tier = TrustTier.untrusted_contributor ∧
    Scope.cache_write ∉ child.scopes ∧
    Scope.artifact_write ∉ child.scopes ∧
    Scope.person_only ∉ child.scopes := by
  unfold delegateToken at hok
  simp only [hfind] at hok
  split at hok
  · cases hok
  · split at hok
    · cases hok
    · split at hok
      · cases hok
      · split at hok
        · cases hok
        · cases hok
          have htier : narrowTier parent.tier reqTier = TrustTier.untrusted_contributor := by
            rw [huntrusted]
            rfl
          have hforbid := untrusted_sanitizeScopes_forbids_privileged reqScopes
          refine ⟨htier, ?_, ?_, ?_⟩
          · rw [htier]; exact hforbid.1
          · rw [htier]; exact hforbid.2.1
          · rw [htier]; exact hforbid.2.2

/-- Revoking an ancestor token cascades revocation to every descendant whose `ancestors` list
    contains `rootId`, causing any non-`person_only` authorization to fail with `AuthError.revoked`. -/
theorem revokeToken_cascades_to_descendants
    (s : AuthState) (rootId targetId : String) (required : Scope) (now : Nat) (tok : SessionToken)
    (hNotPerson : required ≠ Scope.person_only)
    (hfind : s.tokens.find? (fun t => t.tokenId == targetId) = some tok)
    (hdesc : tok.tokenId = rootId ∨ rootId ∈ tok.ancestors) :
    authorize (revokeToken s rootId) targetId required now = Except.error AuthError.revoked := by
  have hinChain : (tok.tokenId == rootId || tok.ancestors.contains rootId) = true := by
    simp [hdesc]
  have hfindRev :
      (revokeToken s rootId).tokens.find? (fun t => t.tokenId == targetId) =
        some { tok with revoked := true } :=
    find?_map_cascade_revoke s.tokens rootId targetId tok hfind hinChain
  cases required <;> simp [authorize, hfindRev] at hNotPerson ⊢

/-- No agent token can EVER authorize `Scope.person_only`. -/
theorem authorize_person_only_always_denied (s : AuthState) (tokenId : String) (now : Nat) :
    authorize s tokenId Scope.person_only now = Except.error AuthError.personOnlyDenied :=
  rfl

/-- An `untrusted_contributor` token can NEVER authorize `cache_write` or `artifact_write`. -/
theorem authorize_untrusted_forbids_writes
    (s : AuthState) (tokenId : String) (now : Nat) (t : SessionToken)
    (hfind : s.tokens.find? (fun x => x.tokenId == tokenId) = some t)
    (hactive : t.revoked = false)
    (hunexpired : now ≤ t.expiresAt)
    (huntrusted : t.tier = TrustTier.untrusted_contributor) :
    authorize s tokenId Scope.cache_write now = Except.error AuthError.untrustedDenied ∧
    authorize s tokenId Scope.artifact_write now = Except.error AuthError.untrustedDenied := by
  have hnotExp : ¬ (now > t.expiresAt) := Nat.not_lt.mpr hunexpired
  constructor <;> simp [authorize, hfind, hactive, hnotExp, huntrusted, isTrusted]

/-- A revoked or expired (`now > t.expiresAt`) token can NEVER authorize any non-`person_only` scope. -/
theorem authorize_revoked_or_expired_denied
    (s : AuthState) (tokenId : String) (required : Scope) (now : Nat) (t : SessionToken)
    (hNotPerson : required ≠ Scope.person_only)
    (hfind : s.tokens.find? (fun x => x.tokenId == tokenId) = some t) :
    (t.revoked = true → authorize s tokenId required now = Except.error AuthError.revoked) ∧
    (t.revoked = false → now > t.expiresAt → authorize s tokenId required now = Except.error AuthError.expired) := by
  constructor
  · intro hrev
    cases required <;> simp [authorize, hfind, hrev] at hNotPerson ⊢
  · intro hact hexp
    cases required <;> simp [authorize, hfind, hact, hexp] at hNotPerson ⊢

end StaxFormal.McpAuth
