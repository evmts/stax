namespace StaxFormal.Capabilities

/-- Invocation trigger axis: human user action vs connected AI agent. -/
inductive Trigger where
  | user
  | agent
  deriving DecidableEq, Repr

/-- Flow specification declaring whether the flow is strictly `personOnly`. -/
structure FlowSpec where
  name : String
  personOnly : Bool
  deriving DecidableEq, Repr

inductive AuthError where
  | personOnlyRejected (flow : String)
  deriving DecidableEq, Repr

/-- Authorize a flow invocation under the Stax personOnly law. -/
def authorize (spec : FlowSpec) (trigger : Trigger) : Except AuthError Unit :=
  if spec.personOnly && trigger == Trigger.agent then
    Except.error (AuthError.personOnlyRejected spec.name)
  else
    Except.ok ()

/-- Capability intersection (`manifest ∩ userApproved`). -/
def intersectCaps (manifest userApproved : List String) : List String :=
  manifest.filter (fun c => userApproved.contains c)

/-- Revoke a single capability from a user approval list. -/
def revokeCap (userApproved : List String) (cap : String) : List String :=
  userApproved.filter (fun c => c != cap)

-- ---------------------------------------------------------------------------
-- Formal Theorems (0 sorrys)
-- ---------------------------------------------------------------------------

/-- `personOnly` flows can NEVER be executed by `Trigger.agent`. -/
theorem personOnly_rejects_agent (spec : FlowSpec) (hp : spec.personOnly = true) :
    authorize spec Trigger.agent = Except.error (AuthError.personOnlyRejected spec.name) := by
  simp [authorize, hp]

/-- Human user triggers are always permitted by the personOnly trigger guard. -/
theorem user_always_authorized (spec : FlowSpec) :
    authorize spec Trigger.user = Except.ok () := by
  simp [authorize]

/-- Every granted capability belongs to the app's declared `manifest` capabilities. -/
theorem intersect_subset_manifest (manifest userApproved : List String) (c : String)
    (hmem : c ∈ intersectCaps manifest userApproved) :
    c ∈ manifest := by
  unfold intersectCaps at hmem
  exact (List.mem_filter.mp hmem).1

/-- Every granted capability belongs to the user's `userApproved` grant set. -/
theorem intersect_subset_userApproved (manifest userApproved : List String) (c : String)
    (hmem : c ∈ intersectCaps manifest userApproved) :
    c ∈ userApproved := by
  unfold intersectCaps at hmem
  have hcontains : userApproved.contains c = true := (List.mem_filter.mp hmem).2
  exact List.elem_iff.mp hcontains

/-- Exact membership characterization: `c ∈ manifest ∩ userApproved ↔ c ∈ manifest ∧ c ∈ userApproved`. -/
theorem intersect_mem_iff (manifest userApproved : List String) (c : String) :
    c ∈ intersectCaps manifest userApproved ↔ c ∈ manifest ∧ c ∈ userApproved := by
  constructor
  · intro h
    exact ⟨intersect_subset_manifest manifest userApproved c h,
           intersect_subset_userApproved manifest userApproved c h⟩
  · intro ⟨hm, hu⟩
    unfold intersectCaps
    exact List.mem_filter.mpr ⟨hm, List.elem_iff.mpr hu⟩

/-- Capability intersection is idempotent with respect to membership. -/
theorem intersect_idempotent_mem (caps : List String) (c : String) :
    c ∈ intersectCaps caps caps ↔ c ∈ caps := by
  rw [intersect_mem_iff]
  exact ⟨And.left, fun h => ⟨h, h⟩⟩

/-- Capability intersection is commutative with respect to membership. -/
theorem intersect_comm_mem (a b : List String) (c : String) :
    c ∈ intersectCaps a b ↔ c ∈ intersectCaps b a := by
  rw [intersect_mem_iff, intersect_mem_iff]
  exact And.comm

/-- Revoking a capability guarantees it cannot remain in `manifest ∩ userApproved`. -/
theorem revoke_removes_capability (manifest userApproved : List String) (cap : String) :
    cap ∉ intersectCaps manifest (revokeCap userApproved cap) := by
  intro hmem
  have hu := intersect_subset_userApproved manifest (revokeCap userApproved cap) cap hmem
  unfold revokeCap at hu
  have hneq := (List.mem_filter.mp hu).2
  simp at hneq

end StaxFormal.Capabilities
