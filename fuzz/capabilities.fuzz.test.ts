// Seeded adversarial fuzzer for capability intersection and the runtime data broker grant lifecycle.
//
// Covers:
//   - packages/services/src/registry.ts: intersectCapabilities against a Set-based reference
//     (subset of both inputs, sorted, duplicate-free, idempotent, order-insensitive, monotone in
//     the grant, exact revocation) and requireCapability (succeeds exactly when the capability is
//     granted, otherwise fails with CapabilityDeniedError).
//   - packages/services/src/broker.ts: a stateful campaign over makeDataBrokerService with a
//     recording stub transport. registerReleaseOps (valid, every invalid declaration class that
//     validateOpDeclaration rejects, identical and conflicting re-registration), grantOp (with,
//     without and hostile expiresAtMs), revokeOp, hasGrant and invoke (letter case of the user
//     address, wrong release digest, undeclared op, hostile nowMs, a moving clock that exercises
//     the 60 s sliding rate window) are checked against a reference model on every step:
//       1. The transport is called only when the op is declared for exactly (appId, releaseDigest),
//          an unexpired grant exists for exactly (lowercased user, appId, releaseDigest, opId), and
//          the rate window has room.
//       2. Every refusal carries the typed error the model predicts.
//       3. A grant for one release digest never authorizes another.
//       4. After revokeOp the next invoke is refused without a transport call.
//       5. A rejected registerReleaseOps batch changes nothing (atomic staging).
//     Liveness: a meaningful share of invokes succeeds and reaches the transport.
//   - resolveBrokerTargetUrl (not exported), reached through invoke with hostile templateParams and
//     url values: the transport never sees an origin other than the declared endpointTemplate
//     origin, a parameter never adds a path segment, query or fragment, and every value class the
//     function promises to refuse is refused.
//
// Reproduce a failure: STAX_FUZZ_SEED=<seed> bun test fuzz/capabilities.fuzz.test.ts

import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { ALL_CAPABILITIES, type Capability } from "../packages/core/src/index.ts"
import {
  intersectCapabilities,
  makeDataBrokerService,
  requireCapability,
  type BrokerGrantKey,
  type BrokerInvokeRequest,
  type BrokerOpDeclaration,
  type BrokerTransportRequest,
  type DataBrokerServiceShape,
} from "../packages/services/src/index.ts"
import { FUZZ_SEED, HOSTILE_NUMBERS, Rng, VectorCounter, fuzzCase, iterations } from "./_harness.ts"

setDefaultTimeout(60_000)

const counter = new VectorCounter("capabilities")
afterAll(() => counter.report())

type Outcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly tag: string; readonly error: unknown }

async function settle<A, E>(effect: Effect.Effect<A, E>): Promise<Outcome<A>> {
  const exit = await Effect.runPromiseExit(effect)
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
  const error = Cause.squash(exit.cause)
  const tag =
    typeof error === "object" && error !== null && "_tag" in error
      ? String((error as { readonly _tag: unknown })._tag)
      : `untyped:${String(error)}`
  return { ok: false, tag, error }
}

function errorReason(error: unknown): string {
  if (typeof error === "object" && error !== null && "reason" in error) {
    return String((error as { readonly reason: unknown }).reason)
  }
  return ""
}

// ---------------------------------------------------------------------------------------------
// Part a: intersectCapabilities / requireCapability
// ---------------------------------------------------------------------------------------------

const FAKE_CAPABILITIES: ReadonlyArray<string> = [
  "",
  "wallet:READ",
  "wallet:read ",
  " node:read",
  "admin:*",
  "*",
  "__proto__",
  "constructor",
  "toString",
  "wallet:sign\u0000",
  "app:publish\n",
  "vfs:write‮",
  "mcp:invoke:extra",
]

function randomCapabilityLike(rng: Rng): Capability {
  if (rng.bool(0.7)) return rng.pick(ALL_CAPABILITIES)
  if (rng.bool(0.6)) return rng.pick(FAKE_CAPABILITIES) as unknown as Capability
  return rng.string(10) as unknown as Capability
}

function randomCapList(rng: Rng): Array<Capability> {
  const length = rng.bool(0.1) ? 0 : rng.int(0, 16)
  const out: Array<Capability> = []
  for (let i = 0; i < length; i++) {
    // Duplicates on purpose: repeat a prior element 20% of the time.
    if (out.length > 0 && rng.bool(0.2)) out.push(rng.pick(out))
    else out.push(randomCapabilityLike(rng))
  }
  return out
}

function shuffled<T>(rng: Rng, items: ReadonlyArray<T>): Array<T> {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(0, i)
    const tmp = out[i] as T
    out[i] = out[j] as T
    out[j] = tmp
  }
  return out
}

function referenceIntersection(a: ReadonlyArray<string>, b: ReadonlyArray<string>): Array<string> {
  const setA = new Set(a)
  const setB = new Set(b)
  const out: Array<string> = []
  for (const x of setA) if (setB.has(x)) out.push(x)
  // Default sort compares UTF-16 code units, the order Array.prototype.sort promises.
  return out.sort()
}

function isStrictlySorted(items: ReadonlyArray<string>): boolean {
  for (let i = 1; i < items.length; i++) {
    if (!((items[i - 1] as string) < (items[i] as string))) return false
  }
  return true
}

describe("fuzz: capability intersection (manifest ∩ userGrant)", () => {
  it("matches a Set reference and keeps every algebraic law", async () => {
    const rng = new Rng(FUZZ_SEED).fork(1)
    const n = iterations(2_000)
    let nonEmpty = 0
    for (let i = 0; i < n; i++) {
      await fuzzCase("intersect", i, () => {
        const manifest = randomCapList(rng)
        const grant = rng.bool(0.3) ? [...manifest.filter(() => rng.bool(0.6)), ...randomCapList(rng)] : randomCapList(rng)
        const manifestSnapshot = [...manifest]
        const grantSnapshot = [...grant]
        const result = intersectCapabilities(manifest, grant)
        counter.tick()

        // Inputs are never mutated.
        expect(manifest).toEqual(manifestSnapshot)
        expect(grant).toEqual(grantSnapshot)

        // Differential against the Set reference (this also pins sorted + duplicate-free).
        const resultStrings: Array<string> = [...result]
        expect(resultStrings).toEqual(referenceIntersection(manifest, grant))
        expect(isStrictlySorted(result)).toBe(true)
        const manifestSet = new Set<string>(manifest)
        const grantSet = new Set<string>(grant)
        for (const c of result) {
          expect(manifestSet.has(c)).toBe(true)
          expect(grantSet.has(c)).toBe(true)
        }
        if (result.length > 0) nonEmpty += 1

        // Idempotent: intersecting the result with either input again changes nothing.
        expect([...intersectCapabilities(result, grant)]).toEqual([...result])
        expect([...intersectCapabilities(manifest, result)]).toEqual([...result])
        expect([...intersectCapabilities(result, result)]).toEqual([...result])

        // Commutative and order-insensitive.
        expect([...intersectCapabilities(grant, manifest)]).toEqual([...result])
        expect([...intersectCapabilities(shuffled(rng, manifest), shuffled(rng, grant))]).toEqual([...result])

        // Monotone in the grant: a sub-grant never yields a larger or different-element result.
        const smallerGrant = rng.subset(grant, 0.6)
        const smaller = intersectCapabilities(manifest, smallerGrant)
        const resultSet = new Set<string>(result)
        expect(smaller.length).toBeLessThanOrEqual(result.length)
        for (const c of smaller) expect(resultSet.has(c)).toBe(true)

        // Revoking one capability removes exactly that capability and nothing else.
        const revoked = grant.length > 0 && rng.bool(0.8) ? rng.pick(grant) : randomCapabilityLike(rng)
        const afterRevoke = intersectCapabilities(
          manifest,
          grant.filter((c) => c !== revoked),
        )
        expect([...afterRevoke]).toEqual(result.filter((c) => c !== revoked))
      })
    }
    // Liveness: the generator must produce overlapping inputs, not only disjoint ones.
    expect(nonEmpty).toBeGreaterThan(n / 4)
  })

  it("requireCapability succeeds exactly for granted capabilities and otherwise fails typed", async () => {
    const rng = new Rng(FUZZ_SEED).fork(2)
    const n = iterations(1_200)
    let granted = 0
    let denied = 0
    for (let i = 0; i < n; i++) {
      await fuzzCase("require", i, async () => {
        const manifest = randomCapList(rng)
        const grant = randomCapList(rng)
        const effective = intersectCapabilities(manifest, grant)
        const pool = [...effective, ...manifest, ...grant]
        const required = pool.length > 0 && rng.bool(0.6) ? rng.pick(pool) : randomCapabilityLike(rng)
        const res = await settle(requireCapability(effective, required))
        counter.tick()
        const expected = effective.includes(required)
        if (expected) {
          expect(res.ok).toBe(true)
          granted += 1
        } else {
          expect(res.ok).toBe(false)
          if (!res.ok) {
            expect(res.tag).toBe("CapabilityDeniedError")
            expect((res.error as { readonly capability: unknown }).capability).toBe(required)
          }
          denied += 1
        }
        // Granted in the effective set implies present in both manifest and grant.
        if (expected) {
          expect(manifest.includes(required)).toBe(true)
          expect(grant.includes(required)).toBe(true)
        }
      })
    }
    expect(granted).toBeGreaterThan(n / 10)
    expect(denied).toBeGreaterThan(n / 10)
  })
})

// ---------------------------------------------------------------------------------------------
// Part b: broker grant lifecycle against a reference model
// ---------------------------------------------------------------------------------------------

const USERS: ReadonlyArray<string> = [
  "0xabcdef00000000000000000000000000000a1b2c",
  "0x00000000000000000000000000000000deadbeef",
  "0xfacefacefacefacefacefacefacefacefaceface",
]
const APPS: ReadonlyArray<string> = ["app.alpha", "app.beta"]
const RELEASES: ReadonlyArray<string> = [
  "sha384-releaseAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "sha384-releaseBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
  "sha384-releaseCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
]
const OP_IDS: ReadonlyArray<string> = ["op.price", "op.feed", "op.static"]
const UNDECLARED_OP = "op.undeclared"
const DEFAULT_RATE_LIMIT = 4
const SYMBOLS: ReadonlyArray<string> = ["ETH", "BTC", "usdc", "a-b_c", "x y", "é"]
const SCHEMA_DIGEST = "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="
const T0 = 1_765_000_000_000

function validDecl(opId: string, variant: 0 | 1): BrokerOpDeclaration {
  switch (opId) {
    case "op.price":
      return {
        opId,
        kind: "indexer",
        endpointTemplate: variant === 0 ? "https://api.example.com/v1/price/{symbol}" : "https://api.example.com/v2/price/{symbol}",
        method: "GET",
        maxBytes: 4_096,
        timeoutMs: 2_000,
        schemaDigest: SCHEMA_DIGEST,
        rateLimitPerMinute: 3,
      }
    case "op.feed":
      return {
        opId,
        kind: "external_api",
        endpointTemplate: "https://feed.example.org/{symbol}/latest",
        method: "GET",
        maxBytes: variant === 0 ? 2_048 : 8_192,
        timeoutMs: 2_000,
        schemaDigest: SCHEMA_DIGEST,
      }
    default:
      return {
        opId,
        kind: "storage",
        endpointTemplate: "https://static.example.net/data.json",
        method: "GET",
        maxBytes: 1_024,
        timeoutMs: 2_000,
        schemaDigest: SCHEMA_DIGEST,
        rateLimitPerMinute: variant === 0 ? 2 : 5,
      }
  }
}

/** Every declaration class that validateOpDeclaration rejects. Each one is invalid unconditionally. */
function invalidDecl(rng: Rng): { readonly decl: BrokerOpDeclaration; readonly label: string } {
  const base = validDecl(rng.pick(OP_IDS), rng.bool() ? 0 : 1)
  const hostile = rng.pick(HOSTILE_NUMBERS.filter((x) => !(Number.isSafeInteger(x) && x > 0)))
  const choices: ReadonlyArray<() => { readonly decl: BrokerOpDeclaration; readonly label: string }> = [
    () => ({ decl: { ...base, opId: "" }, label: "opId-empty" }),
    () => ({ decl: { ...base, opId: "   \t" }, label: "opId-blank" }),
    () => ({ decl: { ...base, opId: 42 as unknown as string }, label: "opId-number" }),
    () => ({ decl: { ...base, endpointTemplate: "" }, label: "template-empty" }),
    () => ({ decl: { ...base, endpointTemplate: "  " }, label: "template-blank" }),
    () => ({ decl: { ...base, endpointTemplate: undefined as unknown as string }, label: "template-undefined" }),
    () => ({ decl: { ...base, maxBytes: rng.pick([0, -5, hostile]) }, label: "maxBytes" }),
    () => ({ decl: { ...base, timeoutMs: rng.pick([0, -1, hostile]) }, label: "timeoutMs" }),
    () => ({ decl: { ...base, rateLimitPerMinute: rng.pick([0, -3, hostile]) }, label: "rateLimit" }),
    () => ({
      decl: {
        ...base,
        endpointTemplate: rng.pick([
          "https://api.example.com/{bad-name}",
          "https://api.example.com/{",
          "https://api.example.com/x}",
          "https://api.example.com/{}",
          "https://api.example.com/{a.b}",
          "https://api.example.com/{{symbol}}",
        ]),
      },
      label: "template-placeholder",
    }),
    () => ({
      decl: {
        ...base,
        endpointTemplate: rng.pick([
          "http://api.example.com/x",
          "https://127.0.0.1/x",
          "https://localhost/x",
          "https://user@api.example.com/x",
          "https://api.example.com:8443/x",
          "not a url",
          "https://intranet/x",
          "https://169.254.169.254/latest/meta-data",
          "https://[::1]/x",
          "https://10.0.0.1/{symbol}",
          "file:///etc/passwd",
          "https://metadata.google.internal/computeMetadata/v1/",
        ]),
      },
      label: "template-unsafe-url",
    }),
  ]
  return rng.pick(choices)()
}

function fingerprint(op: BrokerOpDeclaration): string {
  return JSON.stringify([
    op.opId,
    op.kind,
    op.endpointTemplate,
    op.method ?? "GET",
    op.maxBytes,
    op.timeoutMs,
    op.schemaDigest,
    op.rateLimitPerMinute ?? null,
  ])
}

function releaseKeyOf(appId: string, releaseDigest: string): string {
  return `${appId}\u0001${releaseDigest}`
}

function grantKeyOf(user: string, appId: string, releaseDigest: string, opId: string): string {
  return JSON.stringify([user.toLowerCase(), appId, releaseDigest, opId])
}

function randomCase(rng: Rng, s: string): string {
  let out = ""
  for (const ch of s) out += rng.bool() ? ch.toUpperCase() : ch.toLowerCase()
  // Keep the "0x" prefix shape realistic most of the time.
  return rng.bool(0.8) ? `0x${out.slice(2)}` : out
}

function grantIsLive(expiresAtMs: number | undefined, now: number): boolean {
  if (!Number.isSafeInteger(now) || now < 0) return false
  if (expiresAtMs === undefined) return true
  return Number.isSafeInteger(expiresAtMs) && now <= expiresAtMs
}

interface UrlPlan {
  readonly params: Readonly<Record<string, string>> | undefined
  readonly url: string | undefined
  /** undefined when the resolution must succeed, else the refusal tag. */
  readonly failTag: string | undefined
  readonly expectedUrl: string | undefined
}

function planUrl(rng: Rng, decl: BrokerOpDeclaration | undefined): UrlPlan {
  const template = decl?.endpointTemplate ?? "https://api.example.com/v1/price/{symbol}"
  const hasPlaceholder = template.includes("{symbol}")
  const mode = rng.int(0, 99)
  let params: Readonly<Record<string, string>> | undefined
  let paramFail: string | undefined
  if (mode < 5) {
    params = undefined
    if (hasPlaceholder) paramFail = "BrokerUpstreamError"
  } else if (mode < 10) {
    params = { symbol: rng.pick(["..", "a/b", ".", "%2F", "x?y", "a#b", "u@h", "\r\n"]) }
    if (hasPlaceholder) paramFail = "SsrfViolationError"
  } else {
    params = { symbol: rng.pick(SYMBOLS) }
  }
  const symbol = params?.symbol
  const expanded =
    symbol !== undefined && paramFail === undefined
      ? template.replace("{symbol}", encodeURIComponent(symbol))
      : hasPlaceholder
        ? undefined
        : template
  let url: string | undefined
  let urlFail: string | undefined
  const urlMode = rng.int(0, 99)
  if (urlMode < 10 && expanded !== undefined) url = expanded
  else if (urlMode < 16) {
    url = rng.pick(["https://evil.example.org/v1/price/ETH", `${template}x`, "https://api.example.com/", "https://api.example.com@evil.example.org/"])
    urlFail = "SsrfViolationError"
  }
  const failTag = paramFail ?? urlFail
  return {
    params,
    url,
    failTag,
    expectedUrl: failTag === undefined && expanded !== undefined ? new URL(expanded).toString() : undefined,
  }
}

class BrokerModel {
  readonly ops = new Map<string, Map<string, BrokerOpDeclaration>>()
  readonly grants = new Map<string, { readonly releaseDigest: string; readonly expiresAtMs: number | undefined }>()
  readonly windows = new Map<string, Array<number>>()

  decl(appId: string, releaseDigest: string, opId: string): BrokerOpDeclaration | undefined {
    return this.ops.get(releaseKeyOf(appId, releaseDigest))?.get(opId)
  }

  /** Returns true when the batch must be accepted, and commits it to the model in that case. */
  register(appId: string, releaseDigest: string, batch: ReadonlyArray<{ readonly decl: BrokerOpDeclaration; readonly valid: boolean }>): boolean {
    const key = releaseKeyOf(appId, releaseDigest)
    const staged = new Map(this.ops.get(key) ?? [])
    for (const entry of batch) {
      if (!entry.valid) return false
      const prev = staged.get(entry.decl.opId)
      if (prev !== undefined && fingerprint(prev) !== fingerprint(entry.decl)) return false
      staged.set(entry.decl.opId, entry.decl)
    }
    this.ops.set(key, staged)
    return true
  }
}

interface InvokeExpectation {
  readonly kind: "ok" | "fail"
  readonly tag?: string
  readonly stage: "timestamp" | "declared" | "grant" | "rate" | "url" | "transport"
}

describe("fuzz: DataBrokerService grant lifecycle", () => {
  it("transport calls, refusals and grants match the reference model on every step", async () => {
    const root = new Rng(FUZZ_SEED).fork(3)
    const sessions = iterations(30)
    const steps = 90
    const stats = {
      register: 0,
      registerRejected: 0,
      invoke: 0,
      invokeOk: 0,
      grant: 0,
      revoke: 0,
      hasGrant: 0,
      rateRefusals: 0,
      crossReleaseRefusals: 0,
      revokeFollowUps: 0,
      atomicProbes: 0,
    }
    const stageCounts = new Map<string, number>()

    for (let s = 0; s < sessions; s++) {
      const rng = root.fork(s)
      const calls: Array<BrokerTransportRequest> = []
      const broker: DataBrokerServiceShape = makeDataBrokerService({
        defaultRateLimitPerMinute: DEFAULT_RATE_LIMIT,
        transport: async (req) => {
          calls.push(req)
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: new TextEncoder().encode('{"ok":true}'),
          }
        },
      })
      const model = new BrokerModel()
      let clock = T0 + rng.int(0, 1_000_000)

      // Seed most releases with valid declarations and some grants, so invokes reach every stage.
      for (const seedApp of APPS) {
        for (const seedRelease of RELEASES) {
          if (!rng.bool(0.7)) continue
          const batch = rng
            .subset(OP_IDS, 0.7)
            .map((opId) => ({ decl: validDecl(opId, rng.bool() ? 0 : 1), valid: true }))
          expect(model.register(seedApp, seedRelease, batch)).toBe(true)
          const res = await settle(
            broker.registerReleaseOps({ appId: seedApp, releaseDigest: seedRelease, brokerOps: batch.map((b) => b.decl) }),
          )
          counter.tick()
          expect(res.ok).toBe(true)
          for (const entry of batch) {
            if (!rng.bool(0.6)) continue
            const user = rng.pick(USERS)
            await Effect.runPromise(
              broker.grantOp({ user, appId: seedApp, releaseDigest: seedRelease, opId: entry.decl.opId }, { nowMs: clock }),
            )
            model.grants.set(grantKeyOf(user, seedApp, seedRelease, entry.decl.opId), {
              releaseDigest: seedRelease,
              expiresAtMs: undefined,
            })
          }
        }
      }

      const doInvoke = async (index: number, request: BrokerInvokeRequest, plan: UrlPlan): Promise<InvokeExpectation> => {
        const now = request.nowMs
        let expected: InvokeExpectation
        let rateCommit: (() => void) | undefined
        if (now === undefined || !Number.isSafeInteger(now) || now < 0) {
          expected = { kind: "fail", tag: "BrokerUpstreamError", stage: "timestamp" }
        } else {
          const decl = model.decl(request.appId, request.releaseDigest, request.opId)
          const gk = grantKeyOf(request.user, request.appId, request.releaseDigest, request.opId)
          const grant = model.grants.get(gk)
          if (decl === undefined) {
            expected = { kind: "fail", tag: "BrokerOpNotDeclaredError", stage: "declared" }
          } else if (grant === undefined || !grantIsLive(grant.expiresAtMs, now)) {
            expected = { kind: "fail", tag: "BrokerGrantMissingError", stage: "grant" }
          } else {
            const limit = decl.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT
            const recent = (model.windows.get(gk) ?? []).filter((ts) => ts > now - 60_000)
            if (recent.length >= limit) {
              rateCommit = () => model.windows.set(gk, recent)
              expected = { kind: "fail", tag: "BrokerRateLimitError", stage: "rate" }
            } else {
              // The slot is consumed before URL resolution, so a URL refusal still uses it.
              rateCommit = () => model.windows.set(gk, [...recent, now])
              expected =
                plan.failTag !== undefined
                  ? { kind: "fail", tag: plan.failTag, stage: "url" }
                  : { kind: "ok", stage: "transport" }
            }
          }
        }

        const callsBefore = calls.length
        const res = await settle(broker.invoke(request))
        counter.tick()
        rateCommit?.()
        stats.invoke += 1
        stageCounts.set(expected.stage, (stageCounts.get(expected.stage) ?? 0) + 1)
        const context = `invoke#${index} stage=${expected.stage} req=${JSON.stringify({ ...request, nowMs: String(request.nowMs) })}`

        if (expected.kind === "ok") {
          if (!res.ok) throw new Error(`${context}: expected success, got ${res.tag} ${errorReason(res.error)}`)
          // Property 1: exactly one transport call, to exactly the expanded declared URL.
          expect(calls.length).toBe(callsBefore + 1)
          const call = calls[calls.length - 1] as BrokerTransportRequest
          expect(call.url).toBe(plan.expectedUrl as string)
          expect(call.opId).toBe(request.opId)
          const provenance = (res.value as { readonly provenance: { readonly releaseDigest: string; readonly opId: string; readonly targetOrigin: string } }).provenance
          expect(provenance.releaseDigest).toBe(request.releaseDigest)
          expect(provenance.opId).toBe(request.opId)
          expect(provenance.targetOrigin).toBe(new URL(call.url).origin)
          // Property 3: success implies a grant for exactly this release digest.
          const g = model.grants.get(grantKeyOf(request.user, request.appId, request.releaseDigest, request.opId))
          expect(g?.releaseDigest).toBe(request.releaseDigest)
          stats.invokeOk += 1
        } else {
          if (res.ok) throw new Error(`${context}: expected ${expected.tag}, but invoke succeeded`)
          // Property 1 (refusal side): no transport call on any refusal.
          if (calls.length !== callsBefore) throw new Error(`${context}: refused call still reached the transport`)
          // Property 2: the typed failure matches the model.
          if (res.tag !== expected.tag) {
            throw new Error(`${context}: expected ${expected.tag}, got ${res.tag} (${errorReason(res.error)})`)
          }
          if (expected.stage === "timestamp") expect(errorReason(res.error)).toContain("timestamp")
          if (expected.stage === "rate") stats.rateRefusals += 1
        }
        return expected
      }

      for (let i = 0; i < steps; i++) {
        await fuzzCase("broker-session", s * steps + i, async () => {
          // Moving clock: usually small steps, sometimes a jump past the 60 s window.
          clock += rng.bool(0.1) ? 61_000 + rng.int(0, 5_000) : rng.int(0, 12_000)
          const op = rng.int(0, 99)
          const appId = rng.pick(APPS)
          const releaseDigest = rng.pick(RELEASES)

          if (op < 18) {
            // registerReleaseOps
            const size = rng.int(0, 3)
            const batch: Array<{ decl: BrokerOpDeclaration; valid: boolean }> = []
            for (let k = 0; k < size; k++) {
              if (rng.bool(0.2)) {
                batch.push({ decl: invalidDecl(rng).decl, valid: false })
              } else {
                const opId = rng.pick(OP_IDS)
                const existing = model.decl(appId, releaseDigest, opId)
                // Prefer identical re-registration of an existing op; sometimes conflict on purpose.
                const variant: 0 | 1 =
                  existing !== undefined && rng.bool(0.75)
                    ? (fingerprint(existing) === fingerprint(validDecl(opId, 0)) ? 0 : 1)
                    : rng.bool() ? 0 : 1
                // A fresh object every time, so identity never matters, only content.
                batch.push({ decl: { ...validDecl(opId, variant) }, valid: true })
              }
            }
            const before = new Map([...model.ops].map(([k, v]) => [k, new Map(v)] as const))
            const expectAccept = model.register(appId, releaseDigest, batch)
            const res = await settle(broker.registerReleaseOps({ appId, releaseDigest, brokerOps: batch.map((b) => b.decl) }))
            counter.tick()
            stats.register += 1
            if (expectAccept) {
              if (!res.ok) throw new Error(`registration of a valid batch was refused: ${res.tag} ${errorReason(res.error)}`)
            } else {
              expect(res.ok).toBe(false)
              if (!res.ok) expect(res.tag).toBe("BrokerOpRegistrationError")
              stats.registerRejected += 1
              // Model must be unchanged on refusal.
              expect([...model.ops.keys()]).toEqual([...before.keys()])
              // Property 5 probe: an op newly introduced by the rejected batch must stay undeclared.
              const fresh = batch.find((b) => b.valid && model.decl(appId, releaseDigest, b.decl.opId) === undefined)
              if (fresh !== undefined) {
                const user = rng.pick(USERS)
                await Effect.runPromise(
                  broker.grantOp({ user, appId, releaseDigest, opId: fresh.decl.opId }, { nowMs: clock }),
                )
                model.grants.set(grantKeyOf(user, appId, releaseDigest, fresh.decl.opId), { releaseDigest, expiresAtMs: undefined })
                const plan = planUrl(rng, fresh.decl)
                const exp = await doInvoke(i, {
                  user,
                  appId,
                  releaseDigest,
                  opId: fresh.decl.opId,
                  nowMs: clock,
                  ...(plan.params !== undefined ? { templateParams: plan.params } : {}),
                  ...(plan.url !== undefined ? { url: plan.url } : {}),
                }, plan)
                expect(exp.stage).toBe("declared")
                stats.atomicProbes += 1
              }
            }
          } else if (op < 36) {
            // grantOp
            const user = randomCase(rng, rng.pick(USERS))
            const opId = rng.bool(0.9) ? rng.pick(OP_IDS) : UNDECLARED_OP
            const r = rng.int(0, 99)
            const expiresAtMs: number | undefined =
              r < 40 ? undefined : r < 72 ? clock + rng.int(0, 120_000) : r < 82 ? clock - rng.int(1, 50_000) : rng.pick(HOSTILE_NUMBERS)
            const key: BrokerGrantKey = { user, appId, releaseDigest, opId }
            const record = await Effect.runPromise(
              broker.grantOp(key, expiresAtMs === undefined ? { nowMs: clock } : { nowMs: clock, expiresAtMs }),
            )
            counter.tick()
            stats.grant += 1
            expect(record.user).toBe(user.toLowerCase())
            expect(record.releaseDigest).toBe(releaseDigest)
            model.grants.set(grantKeyOf(user, appId, releaseDigest, opId), { releaseDigest, expiresAtMs })
          } else if (op < 44) {
            // revokeOp, then an immediate invoke for the same key must be refused (property 4).
            const live = [...model.grants.keys()]
            let key: BrokerGrantKey
            if (live.length > 0 && rng.bool(0.8)) {
              const [u, a, r, o] = JSON.parse(rng.pick(live)) as [string, string, string, string]
              key = { user: randomCase(rng, u), appId: a, releaseDigest: r, opId: o }
            } else {
              key = { user: rng.pick(USERS), appId, releaseDigest, opId: rng.pick(OP_IDS) }
            }
            const gk = grantKeyOf(key.user, key.appId, key.releaseDigest, key.opId)
            const removed = await Effect.runPromise(broker.revokeOp(key))
            counter.tick()
            stats.revoke += 1
            expect(removed).toBe(model.grants.has(gk))
            model.grants.delete(gk)
            const decl = model.decl(key.appId, key.releaseDigest, key.opId)
            const plan = planUrl(rng, decl)
            const exp = await doInvoke(i, {
              user: randomCase(rng, key.user),
              appId: key.appId,
              releaseDigest: key.releaseDigest,
              opId: key.opId,
              nowMs: clock,
              ...(plan.params !== undefined ? { templateParams: plan.params } : {}),
              ...(plan.url !== undefined ? { url: plan.url } : {}),
            }, plan)
            expect(exp.kind).toBe("fail")
            expect(["declared", "grant"]).toContain(exp.stage)
            stats.revokeFollowUps += 1
          } else if (op < 52) {
            // hasGrant
            const keys = [...model.grants.keys()]
            let key: BrokerGrantKey
            if (keys.length > 0 && rng.bool(0.7)) {
              const [u, a, r, o] = JSON.parse(rng.pick(keys)) as [string, string, string, string]
              key = { user: randomCase(rng, u), appId: a, releaseDigest: rng.bool(0.85) ? r : rng.pick(RELEASES), opId: o }
            } else {
              key = { user: rng.pick(USERS), appId, releaseDigest, opId: rng.pick(OP_IDS) }
            }
            const nowMs = rng.bool(0.85) ? clock : rng.pick(HOSTILE_NUMBERS)
            const actual = await Effect.runPromise(broker.hasGrant(key, nowMs))
            counter.tick()
            stats.hasGrant += 1
            const g = model.grants.get(grantKeyOf(key.user, key.appId, key.releaseDigest, key.opId))
            expect(actual).toBe(g !== undefined && grantIsLive(g.expiresAtMs, nowMs))
          } else {
            // invoke
            const allKeys = [...model.grants.keys()]
            const declaredKeys = allKeys.filter((k) => {
              const [, ka, kr, ko] = JSON.parse(k) as [string, string, string, string]
              return model.decl(ka, kr, ko) !== undefined
            })
            const keys = declaredKeys.length > 0 && rng.bool(0.85) ? declaredKeys : allKeys
            let user = rng.pick(USERS)
            let a = appId
            let r = releaseDigest
            let o = rng.bool(0.92) ? rng.pick(OP_IDS) : UNDECLARED_OP
            if (keys.length > 0 && rng.bool(0.8)) {
              ;[user, a, r, o] = JSON.parse(rng.pick(keys)) as [string, string, string, string]
            }
            let crossRelease = false
            if (rng.bool(0.12)) {
              const other = rng.pick(RELEASES.filter((x) => x !== r))
              crossRelease = !model.grants.has(grantKeyOf(user, a, other, o)) && model.decl(a, other, o) !== undefined
              r = other
            }
            const nowMs = rng.bool(0.93) ? clock : rng.pick(HOSTILE_NUMBERS)
            const plan = planUrl(rng, model.decl(a, r, o))
            const exp = await doInvoke(i, {
              user: randomCase(rng, user),
              appId: a,
              releaseDigest: r,
              opId: o,
              nowMs,
              ...(plan.params !== undefined ? { templateParams: plan.params } : {}),
              ...(plan.url !== undefined ? { url: plan.url } : {}),
            }, plan)
            if (crossRelease && Number.isSafeInteger(nowMs) && nowMs >= 0) {
              // Property 3: a grant on another release digest never authorizes this one.
              expect(exp.stage).toBe("grant")
              stats.crossReleaseRefusals += 1
            }
          }
        })
      }
    }

    console.log(
      `[stax-fuzz] capabilities broker detail ${JSON.stringify(stats)} stages=${JSON.stringify(Object.fromEntries(stageCounts))}`,
    )
    // Liveness: the campaign must reach every refusal stage and also succeed often.
    expect(stats.invokeOk).toBeGreaterThan(stats.invoke / 8)
    expect(stats.registerRejected).toBeGreaterThan(0)
    expect(stats.register - stats.registerRejected).toBeGreaterThan(0)
    expect(stats.rateRefusals).toBeGreaterThan(0)
    expect(stats.crossReleaseRefusals).toBeGreaterThan(0)
    expect(stats.revokeFollowUps).toBeGreaterThan(0)
    for (const stage of ["timestamp", "declared", "grant", "rate", "url", "transport"]) {
      expect(stageCounts.get(stage) ?? 0).toBeGreaterThan(0)
    }
  })

  it("every invalid declaration class is refused and leaves the release untouched", async () => {
    const rng = new Rng(FUZZ_SEED).fork(4)
    const n = iterations(400)
    const labels = new Set<string>()
    for (let i = 0; i < n; i++) {
      await fuzzCase("invalid-decl", i, async () => {
        let calls = 0
        const broker = makeDataBrokerService({
          transport: async () => {
            calls += 1
            return { status: 200, headers: {}, body: new Uint8Array(0) }
          },
        })
        const appId = rng.pick(APPS)
        const releaseDigest = rng.pick(RELEASES)
        const { decl, label } = invalidDecl(rng)
        labels.add(label)
        // Valid ops before and after the invalid one, all in one batch.
        const validOpId = rng.pick(OP_IDS)
        const batch = rng.bool() ? [validDecl(validOpId, 0), decl] : [decl, validDecl(validOpId, 0)]
        const res = await settle(broker.registerReleaseOps({ appId, releaseDigest, brokerOps: batch }))
        counter.tick()
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.tag).toBe("BrokerOpRegistrationError")
        // Atomic staging: the valid op of the refused batch is not declared.
        await Effect.runPromise(broker.grantOp({ user: USERS[0] as string, appId, releaseDigest, opId: validOpId }, { nowMs: T0 }))
        const inv = await settle(
          broker.invoke({ user: USERS[0] as string, appId, releaseDigest, opId: validOpId, templateParams: { symbol: "ETH" }, nowMs: T0 }),
        )
        expect(inv.ok).toBe(false)
        if (!inv.ok) expect(inv.tag).toBe("BrokerOpNotDeclaredError")
        expect(calls).toBe(0)
        // The same release still accepts the valid op alone afterwards (no poisoned state).
        const ok = await settle(broker.registerReleaseOps({ appId, releaseDigest, brokerOps: [validDecl(validOpId, 0)] }))
        expect(ok.ok).toBe(true)
      })
    }
    expect(labels.size).toBe(11)
  })
})

// ---------------------------------------------------------------------------------------------
// Part c: resolveBrokerTargetUrl through invoke
// ---------------------------------------------------------------------------------------------

const INJECTION_TEMPLATE = "https://api.example.com/v1/{a}/x/{b}"
const INJECTION_ORIGIN = "https://api.example.com"
const INJECTION_PIECES: ReadonlyArray<string> = [
  "/",
  "..",
  ".",
  "@",
  "#",
  "?",
  "%2f",
  "%2F",
  "%2e",
  "%2E",
  "%5c",
  "%5C",
  "\\",
  "\r",
  "\n",
  "\r\n",
  "\u0000",
  "https://evil.example.org/",
  "//evil.example.org",
  "evil.example.org",
  "api.example.com.evil.org",
  "localhost",
  "127.0.0.1",
  "[::1]",
  ":8443",
  ":",
  ";",
  "&",
  "=",
  "+",
  "'",
  "~",
  "%",
  "%00",
  "%252f",
  " ",
  "\t",
  "é",
  "𝔘",
  "\uD800",
  "a",
  "b",
  "z9",
  "ETH",
  "-_",
  "{a}",
  "*",
]

function hostileParam(rng: Rng): string {
  if (rng.bool(0.15)) return rng.string(8)
  const parts = rng.int(1, 3)
  let out = ""
  for (let i = 0; i < parts; i++) out += rng.pick(INJECTION_PIECES)
  return out
}

/** The refusal classes resolveBrokerTargetUrl documents in its guard. */
function mustRefuseParam(val: string): boolean {
  const trimmed = val.trim()
  return (
    val.length === 0 ||
    trimmed === "." ||
    trimmed === ".." ||
    /[\r\n\u0000\\@/?#]/.test(val) ||
    val.includes("..") ||
    /%2e|%2f|%5c/i.test(val)
  )
}

function encodable(val: string): boolean {
  try {
    encodeURIComponent(val)
    return true
  } catch {
    return false
  }
}

describe("fuzz: broker target URL resolution cannot leave the declared origin", () => {
  it("template parameters and explicit urls never change origin, segments, query or fragment", async () => {
    const rng = new Rng(FUZZ_SEED).fork(5)
    const n = iterations(1_500)
    const calls: Array<BrokerTransportRequest> = []
    const broker = makeDataBrokerService({
      transport: async (req) => {
        calls.push(req)
        return { status: 200, headers: { "content-type": "text/plain" }, body: new TextEncoder().encode("ok") }
      },
    })
    const appId = "app.inject"
    const releaseDigest = "sha384-injectDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD"
    const opId = "op.inject"
    await Effect.runPromise(
      broker.registerReleaseOps({
        appId,
        releaseDigest,
        brokerOps: [
          {
            opId,
            kind: "external_api",
            endpointTemplate: INJECTION_TEMPLATE,
            maxBytes: 1_024,
            timeoutMs: 2_000,
            schemaDigest: SCHEMA_DIGEST,
            rateLimitPerMinute: 1_000_000,
          },
        ],
      }),
    )
    const user = USERS[1] as string
    await Effect.runPromise(broker.grantOp({ user, appId, releaseDigest, opId }, { nowMs: T0 }))

    let accepted = 0
    let refused = 0
    let clock = T0
    for (let i = 0; i < n; i++) {
      await fuzzCase("url-injection", i, async () => {
        clock += 61_000
        const a = rng.bool(0.3) ? rng.pick(["ETH", "x", "abc-1"]) : hostileParam(rng)
        const b = rng.bool(0.3) ? rng.pick(["latest", "0", "q_r"]) : hostileParam(rng)
        const params: Record<string, string> = rng.bool(0.05) ? { a } : { a, b }
        if (rng.bool(0.1)) params.extra = hostileParam(rng)
        const paramsOk =
          params.b !== undefined && !mustRefuseParam(a) && !mustRefuseParam(b) && encodable(a) && encodable(b)
        const expanded = paramsOk
          ? INJECTION_TEMPLATE.replace("{a}", encodeURIComponent(a)).replace("{b}", encodeURIComponent(b))
          : undefined
        const urlMode = rng.int(0, 99)
        let url: string | undefined
        if (urlMode < 15 && expanded !== undefined) url = expanded
        else if (urlMode < 30) {
          url = rng.pick([
            "https://evil.example.org/v1/a/x/b",
            "https://api.example.com.evil.org/v1/a/x/b",
            "https://api.example.com@evil.example.org/v1/a/x/b",
            `https://api.example.com/v1/${a}/x/${b}`,
            "https://API.example.com/v1/a/x/b",
            "//evil.example.org/v1/a/x/b",
          ])
        }
        const callsBefore = calls.length
        const res = await settle(
          broker.invoke({
            user,
            appId,
            releaseDigest,
            opId,
            templateParams: params,
            nowMs: clock,
            ...(url !== undefined ? { url } : {}),
          }),
        )
        counter.tick()
        const context = `a=${JSON.stringify(a)} b=${JSON.stringify(params.b)} url=${JSON.stringify(url)}`
        if (res.ok) {
          accepted += 1
          if (calls.length !== callsBefore + 1) throw new Error(`${context}: success without exactly one transport call`)
          const seen = new URL((calls[calls.length - 1] as BrokerTransportRequest).url)
          if (seen.origin !== INJECTION_ORIGIN) throw new Error(`${context}: transport saw origin ${seen.origin}`)
          expect(seen.username).toBe("")
          expect(seen.password).toBe("")
          expect(seen.search).toBe("")
          expect(seen.hash).toBe("")
          const segments = seen.pathname.split("/")
          expect(segments.length).toBe(5)
          expect(segments[1]).toBe("v1")
          expect(segments[3]).toBe("x")
          expect(decodeURIComponent(segments[2] as string)).toBe(a)
          expect(decodeURIComponent(segments[4] as string)).toBe(params.b as string)
          // Refusal completeness: a value from a documented refusal class never gets through.
          expect(paramsOk).toBe(true)
          if (url !== undefined) expect(url).toBe(expanded as string)
        } else {
          refused += 1
          if (calls.length !== callsBefore) throw new Error(`${context}: refused call reached the transport`)
          expect(["SsrfViolationError", "BrokerUpstreamError"]).toContain(res.tag)
          // Liveness of the resolver: a fully clean request is never refused.
          if (paramsOk && (url === undefined || url === expanded)) {
            throw new Error(`${context}: clean request refused with ${res.tag} ${errorReason(res.error)}`)
          }
        }
      })
    }
    console.log(`[stax-fuzz] capabilities url-injection accepted=${accepted} refused=${refused}`)
    expect(accepted).toBeGreaterThan(n / 10)
    expect(refused).toBeGreaterThan(n / 10)
  })
})
