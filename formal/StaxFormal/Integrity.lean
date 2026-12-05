namespace StaxFormal.Integrity

/-- Closed manifest mapping resource paths to pinned SRI digests. -/
structure Manifest where
  appName : String
  manifestDigest : String
  resources : List (String × String)
  deriving DecidableEq, Repr

/-- Hard-fail verification errors matching `@stax/integrity` (zero soft-fail paths). -/
inductive VerifyError where
  | unlistedResource (path : String)
  | digestMismatch (path expected actual : String)
  | selfClaimMismatch (expectedApp actualApp : String)
  | manifestDigestMismatch (expectedDigest actualDigest : String)
  deriving DecidableEq, Repr

/-- Lookup pinned digest in the closed `resources` table. -/
def lookupDigest (m : Manifest) (path : String) : Option String :=
  match m.resources.find? (fun entry => entry.1 == path) with
  | some (_, digest) => some digest
  | none => none

/-- Hard-fail verification of a manifest's self-claimed name and canonical digest. -/
def verifyManifest (m : Manifest) (expectedAppName expectedDigest : String) :
    Except VerifyError Manifest :=
  if m.appName != expectedAppName then
    Except.error (VerifyError.selfClaimMismatch expectedAppName m.appName)
  else if m.manifestDigest != expectedDigest then
    Except.error (VerifyError.manifestDigestMismatch expectedDigest m.manifestDigest)
  else
    Except.ok m

/-- Hard-fail verification of resource bytes against the closed manifest table. -/
def verifyResource (hash : String → String) (m : Manifest) (path bytes : String) :
    Except VerifyError String :=
  match lookupDigest m path with
  | none => Except.error (VerifyError.unlistedResource path)
  | some expected =>
    let actual := hash bytes
    if actual == expected then
      Except.ok bytes
    else
      Except.error (VerifyError.digestMismatch path expected actual)

/-- Cache storing `(path, verifiedBytes)` entries populated only through `insertVerified`. -/
abbrev VerifiedCache := List (String × String)

/-- Cache soundness invariant: every cached `(path, bytes)` satisfies `verifyResource`. -/
def CacheSound (hash : String → String) (m : Manifest) (cache : VerifiedCache) : Prop :=
  ∀ p b, (p, b) ∈ cache → verifyResource hash m p b = Except.ok b

/-- Insert bytes into the cache only after hard-fail `verifyResource` succeeds. -/
def insertVerified (hash : String → String) (m : Manifest) (cache : VerifiedCache)
    (path bytes : String) : Except VerifyError VerifiedCache := do
  let verified ← verifyResource hash m path bytes
  Except.ok ((path, verified) :: cache)

/-- Lookup cached bytes by path. -/
def lookupCache (cache : VerifiedCache) (path : String) : Option String :=
  match cache.find? (fun entry => entry.1 == path) with
  | some (_, bytes) => some bytes
  | none => none

-- ---------------------------------------------------------------------------
-- Formal Theorems (0 sorrys)
-- ---------------------------------------------------------------------------

/-- Any path absent from `manifest.resources` is deterministically rejected. -/
theorem unlisted_path_rejected (hash : String → String) (m : Manifest) (path bytes : String)
    (hnone : lookupDigest m path = none) :
    verifyResource hash m path bytes = Except.error (VerifyError.unlistedResource path) := by
  simp [verifyResource, hnone]

/-- Any byte payload whose digest differs from the pinned digest is deterministically rejected. -/
theorem digest_mismatch_rejected (hash : String → String) (m : Manifest) (path bytes expected : String)
    (hsome : lookupDigest m path = some expected)
    (hne : hash bytes ≠ expected) :
    verifyResource hash m path bytes = Except.error (VerifyError.digestMismatch path expected (hash bytes)) := by
  have hbeq : (hash bytes == expected) = false := beq_false_of_ne hne
  simp [verifyResource, hsome, hbeq]

/-- Successful verification proves exact byte equality and closed-map digest agreement. -/
theorem verified_implies_listed_and_matching (hash : String → String) (m : Manifest)
    (path bytes out : String)
    (hok : verifyResource hash m path bytes = Except.ok out) :
    out = bytes ∧ lookupDigest m path = some (hash bytes) := by
  unfold verifyResource at hok
  cases hlook : lookupDigest m path with
  | none =>
    simp [hlook] at hok
  | some expected =>
    simp only [hlook] at hok
    by_cases heq : hash bytes = expected
    · simp [heq] at hok
      exact ⟨hok.symm, by rw [heq]⟩
    · have hfalse : (hash bytes == expected) = false := beq_false_of_ne heq
      simp [hfalse] at hok

/-- Manifest self-claim mismatch is unconditionally rejected. -/
theorem selfClaim_mismatch_rejected (m : Manifest) (expectedApp expectedDigest : String)
    (hne : m.appName ≠ expectedApp) :
    verifyManifest m expectedApp expectedDigest =
      Except.error (VerifyError.selfClaimMismatch expectedApp m.appName) := by
  have hneB : (m.appName != expectedApp) = true := bne_iff_ne.mpr hne
  simp [verifyManifest, hneB]

/-- Manifest canonical digest mismatch is unconditionally rejected. -/
theorem manifest_digest_mismatch_rejected (m : Manifest) (expectedApp expectedDigest : String)
    (hname : m.appName = expectedApp)
    (hne : m.manifestDigest ≠ expectedDigest) :
    verifyManifest m expectedApp expectedDigest =
      Except.error (VerifyError.manifestDigestMismatch expectedDigest m.manifestDigest) := by
  have hnameB : (m.appName != expectedApp) = false := by simp [hname]
  have hdigB : (m.manifestDigest != expectedDigest) = true := bne_iff_ne.mpr hne
  simp [verifyManifest, hnameB, hdigB]

/-- The empty cache trivially satisfies `CacheSound`. -/
theorem empty_cache_sound (hash : String → String) (m : Manifest) :
    CacheSound hash m [] := by
  intro p b hmem
  cases hmem

/-- Inserting through `insertVerified` strictly preserves `CacheSound`. -/
theorem insert_verified_preserves_cache_sound (hash : String → String) (m : Manifest)
    (cache cache' : VerifiedCache) (path bytes : String)
    (hsound : CacheSound hash m cache)
    (hok : insertVerified hash m cache path bytes = Except.ok cache') :
    CacheSound hash m cache' := by
  unfold insertVerified at hok
  cases hv : verifyResource hash m path bytes with
  | error e =>
    simp [hv, bind, Except.bind] at hok
  | ok verified =>
    simp [hv, bind, Except.bind] at hok
    subst hok
    have ⟨heq, _⟩ := verified_implies_listed_and_matching hash m path bytes verified hv
    subst heq
    intro p b hmem
    simp only [List.mem_cons] at hmem
    cases hmem with
    | inl hhead =>
      rcases Prod.mk.inj hhead with ⟨rfl, rfl⟩
      exact hv
    | inr htail =>
      exact hsound p b htail

/-- Any entry served from a sound verified cache satisfies the exact `verifyResource` invariant. -/
theorem cached_bytes_satisfy_verifyResource (hash : String → String) (m : Manifest)
    (cache : VerifiedCache) (path bytes : String)
    (hsound : CacheSound hash m cache)
    (hhit : lookupCache cache path = some bytes) :
    verifyResource hash m path bytes = Except.ok bytes := by
  unfold lookupCache at hhit
  cases hfind : cache.find? (fun entry => entry.1 == path) with
  | none =>
    simp [hfind] at hhit
  | some entry =>
    simp [hfind] at hhit
    have hmem : entry ∈ cache := List.mem_of_find?_eq_some hfind
    have hpred := List.find?_some hfind
    have hp : entry.1 = path := beq_iff_eq.mp hpred
    rcases entry with ⟨ep, eb⟩
    dsimp only at hp hhit
    subst hp
    subst hhit
    exact hsound ep eb hmem

end StaxFormal.Integrity
