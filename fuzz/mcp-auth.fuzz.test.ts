// Stateful model-based fuzzer for the MCP auth service (packages/mcp/src/auth.ts).
//
// A reference model written here predicts every mintOtc, redeemOtc,
// delegateToken, verifyBearer and revokeToken result. Properties checked on
// every step:
//
//   1. Accept or refuse matches the model, and a refusal carries a typed error
//      the model allows.
//   2. An OTC redeems at most once.
//   3. No issued token ever holds person:only. An untrusted:contributor token
//      never holds cache:write or artifact:write.
//   4. Delegation only narrows: child scopes are a subset of the parent's, the
//      child never outlives the parent, and depth stays within the bound.
//   5. verifyBearer never accepts a revoked or expired token, an absent scope,
//      or person:only.
//   6. Revocation cascades to every descendant and is permanent.
//   7. Raw codes and tokens are stored by SHA-256 digest only.
//
// A second campaign runs with tiny store limits to exercise capacity eviction:
// a delegated token must never stay valid once any ancestor record is gone.
//
// Reproduce a failure: STAX_FUZZ_SEED=<seed> bun test fuzz/mcp-auth.fuzz.test.ts

import { afterAll, describe, expect, it } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import {
  MAX_DELEGATION_DEPTH,
  makeMcpAuthService,
  sanitizeMcpScopes,
  sha256Hex,
  type McpTrustTier,
} from "../packages/mcp/src/index.ts"
import { FUZZ_SEED, HOSTILE_NUMBERS, Rng, VectorCounter, fuzzCase, iterations } from "./_harness.ts"

const counter = new VectorCounter("mcp-auth")
afterAll(() => counter.report())

const TIERS: ReadonlyArray<McpTrustTier> = ["trusted:owner", "trusted:agent", "untrusted:contributor"]
const SCOPE_POOL: ReadonlyArray<string> = [
  "wiki:read",
  "node:read",
  "history:read",
  "build:read",
  "mcp:run",
  "cache:write",
  "artifact:write",
  "person:only",
]
// Spellings that must normalize to pool scopes.
const NOISY: ReadonlyArray<(s: string) => string> = [
  (s) => s,
  (s) => s.toUpperCase(),
  (s) => `  ${s} `,
  (s) => `\t${s}\n`,
]
const BEARER_TTL_MS = 8 * 60 * 60_000

interface Outcome<T> {
  readonly value: T | undefined
  readonly tag: string | undefined
  readonly text: string
}

async function settle<T, E>(effect: Effect.Effect<T, E>): Promise<Outcome<T>> {
  const exit = await Effect.runPromiseExit(effect)
  if (Exit.isSuccess(exit)) return { value: exit.value, tag: undefined, text: JSON.stringify(exit.value) }
  const err = Cause.squash(exit.cause) as { readonly _tag?: unknown; readonly message?: unknown }
  if (typeof err._tag !== "string") {
    throw new Error(`auth service failed with an untyped defect: ${String(err.message ?? err)}`)
  }
  return { value: undefined, tag: err._tag, text: `${JSON.stringify(err)} ${String(err.message ?? "")}` }
}

function normalize(scope: string): string {
  return scope.trim().toLowerCase()
}

/** Reference implementation of the scope policy, independent of sanitizeMcpScopes. */
function modelSanitize(tier: McpTrustTier, scopes: ReadonlyArray<string>): Array<string> {
  const out = new Set<string>()
  for (const raw of scopes) {
    const s = normalize(raw)
    if (s === "" || s === "person:only") continue
    if (tier === "untrusted:contributor" && (s === "cache:write" || s === "artifact:write")) continue
    out.add(s)
  }
  return [...out].sort()
}

interface ModelOtc {
  readonly code: string
  readonly tier: McpTrustTier
  readonly scopes: ReadonlyArray<string>
  readonly expiresAt: number
  redeemed: boolean
}

interface ModelToken {
  readonly token: string
  readonly tokenId: string
  readonly tier: McpTrustTier
  readonly scopes: ReadonlyArray<string>
  readonly expiresAt: number
  readonly parent: ModelToken | undefined
  readonly depth: number
  revoked: boolean
}

function revokedInChain(t: ModelToken): boolean {
  for (let c: ModelToken | undefined = t; c !== undefined; c = c.parent) {
    if (c.revoked) return true
  }
  return false
}

function assertIssuedTokenPolicy(t: ModelToken, actualScopes: ReadonlyArray<string>): void {
  if (actualScopes.includes("person:only")) throw new Error(`token ${t.tokenId} holds person:only`)
  if (
    t.tier === "untrusted:contributor" &&
    (actualScopes.includes("cache:write") || actualScopes.includes("artifact:write"))
  ) {
    throw new Error(`contributor token ${t.tokenId} holds a write scope`)
  }
  if (t.parent !== undefined) {
    for (const s of actualScopes) {
      if (!t.parent.scopes.includes(s)) throw new Error(`child ${t.tokenId} widened scope "${s}"`)
    }
    if (t.expiresAt > t.parent.expiresAt) throw new Error(`child ${t.tokenId} outlives its parent`)
    if (t.depth !== t.parent.depth + 1) throw new Error(`child ${t.tokenId} has a wrong depth`)
  }
  if (t.depth > MAX_DELEGATION_DEPTH) throw new Error(`token ${t.tokenId} exceeds the depth bound`)
}

describe("fuzz: MCP auth service", () => {
  it("matches the reference model across mint, redeem, delegate, verify and revoke", async () => {
    const root = new Rng(FUZZ_SEED).fork(21)
    const sessions = iterations(40)
    const steps = 120
    const stats = { mint: 0, redeem: 0, delegate: 0, verify: 0, revoke: 0, ok: 0, refused: 0 }

    for (let s = 0; s < sessions; s++) {
      const rng = root.fork(s)
      const auth = makeMcpAuthService()
      const otcs: Array<ModelOtc> = []
      const tokens: Array<ModelToken> = []
      const rawSecrets: Array<string> = []
      let now = 1_765_000_000_000 + rng.int(0, 1_000_000)

      const requestScopes = (): Array<string> =>
        rng.subset(SCOPE_POOL, rng.pick([0.2, 0.5, 0.8])).map((sc) => rng.pick(NOISY)(sc))

      for (let i = 0; i < steps; i++) {
        await fuzzCase("mcp-auth-session", s * steps + i, async () => {
          // Time moves forward. Occasionally it jumps past OTC and bearer lifetimes.
          now += rng.pick([0, 1, 50, 5_000, 120_000, rng.bool(0.03) ? 10 * 60 * 60_000 : 1])
          const roll = rng.int(0, 99)
          counter.tick()

          if (roll < 18 || tokens.length === 0) {
            if (otcs.length === 0 || rng.bool(0.6)) {
              // ---- mintOtc
              stats.mint += 1
              const tier = rng.bool(0.05) ? ("root" as unknown as McpTrustTier) : rng.pick(TIERS)
              const scopes = requestScopes()
              const ttlMs = rng.bool(0.1) ? rng.pick([0, -5, Number.NaN, Number.POSITIVE_INFINITY, 25 * 60 * 60_000]) : rng.int(1_000, 600_000)
              const issuer = rng.bool(0.04) ? "   " : "host"
              const res = await settle(auth.mintOtc({ issuer, tenant: "tenant-a", tier, scopes, ttlMs, nowMs: now }))
              const valid =
                issuer.trim() !== "" && TIERS.includes(tier) && Number.isFinite(ttlMs) && ttlMs > 0 && ttlMs <= 24 * 60 * 60_000
              if (valid !== (res.value !== undefined)) {
                throw new Error(`mintOtc accept mismatch: valid=${valid} tag=${res.tag}`)
              }
              if (res.value === undefined) {
                expect(res.tag).toBe("AuthConfigurationError")
                stats.refused += 1
                return
              }
              stats.ok += 1
              expect(res.value.code.startsWith("smotc_")).toBe(true)
              expect(res.value.codeDigest).toBe(await sha256Hex(res.value.code))
              expect([...res.value.scopes]).toEqual(modelSanitize(tier, scopes))
              expect([...res.value.scopes]).toEqual([...sanitizeMcpScopes(tier, scopes)])
              expect(res.value.expiresAtMs).toBe(now + ttlMs)
              otcs.push({ code: res.value.code, tier, scopes, expiresAt: now + ttlMs, redeemed: false })
              rawSecrets.push(res.value.code)
              return
            }
            // ---- redeemOtc
            stats.redeem += 1
            const malformed = rng.bool(0.08)
            const otc = rng.pick(otcs)
            const code = malformed ? rng.pick(["", "smotc_", "sme_abcdef0123456789", `smotc_${rng.hex(32).slice(2)}`]) : otc.code
            const res = await settle(auth.redeemOtc(code, now))
            if (malformed) {
              expect(res.tag).toBe("OtcInvalidError")
              stats.refused += 1
              return
            }
            const expired = now > otc.expiresAt
            const shouldSucceed = !otc.redeemed && !expired
            if (shouldSucceed !== (res.value !== undefined)) {
              throw new Error(`redeemOtc accept mismatch: redeemed=${otc.redeemed} expired=${expired} tag=${res.tag}`)
            }
            if (res.value === undefined) {
              // An expired record may already be evicted, which reports it as unknown.
              const allowed = otc.redeemed
                ? ["OtcReplayError", ...(expired ? ["OtcInvalidError"] : [])]
                : ["OtcExpiredError", "OtcInvalidError"]
              expect(allowed).toContain(res.tag ?? "")
              stats.refused += 1
              return
            }
            stats.ok += 1
            otc.redeemed = true
            const t: ModelToken = {
              token: res.value.token,
              tokenId: res.value.tokenId,
              tier: otc.tier,
              scopes: modelSanitize(otc.tier, otc.scopes),
              expiresAt: now + BEARER_TTL_MS,
              parent: undefined,
              depth: 0,
              revoked: false,
            }
            expect(res.value.token.startsWith("sme_")).toBe(true)
            expect(res.value.tokenDigest).toBe(await sha256Hex(res.value.token))
            expect([...res.value.scopes]).toEqual([...t.scopes])
            expect(res.value.expiresAtMs).toBe(t.expiresAt)
            expect(res.value.delegationDepth).toBe(0)
            assertIssuedTokenPolicy(t, res.value.scopes)
            tokens.push(t)
            rawSecrets.push(res.value.token)
            return
          }

          if (roll < 48) {
            // ---- delegateToken
            stats.delegate += 1
            const parent = rng.pick(tokens)
            const widen = rng.bool(0.25)
            const requested = widen
              ? [...rng.subset(parent.scopes, 0.6), rng.pick(SCOPE_POOL)].map((sc) => rng.pick(NOISY)(sc))
              : rng.subset(parent.scopes, rng.pick([0.3, 0.7, 1])).map((sc) => rng.pick(NOISY)(sc))
            const remaining = parent.expiresAt - now
            const ttlMs = rng.bool(0.08)
              ? rng.pick([0, -1, Number.NaN, Number.POSITIVE_INFINITY])
              : rng.bool(0.15)
                ? Math.max(1, remaining) + rng.int(1, 60_000)
                : rng.int(1, Math.max(1, Math.min(remaining, 0x7fff_ffff)))
            const res = await settle(auth.delegateToken(parent.token, requested, ttlMs, now))

            const ttlValid = Number.isFinite(ttlMs) && ttlMs > 0
            const revoked = revokedInChain(parent)
            const expired = now > parent.expiresAt
            const tooDeep = parent.depth + 1 > MAX_DELEGATION_DEPTH
            const outlives = now + ttlMs > parent.expiresAt
            const escalates = requested.some((sc) => normalize(sc) !== "" && !parent.scopes.includes(normalize(sc)))
            const shouldSucceed = ttlValid && !revoked && !expired && !tooDeep && !outlives && !escalates
            if (shouldSucceed !== (res.value !== undefined)) {
              throw new Error(
                `delegateToken accept mismatch: ttlValid=${ttlValid} revoked=${revoked} expired=${expired} tooDeep=${tooDeep} outlives=${outlives} escalates=${escalates} tag=${res.tag}`,
              )
            }
            if (res.value === undefined) {
              // First failing guard in source order. An expired parent may already be evicted.
              const expectedTag = !ttlValid
                ? ["AuthConfigurationError"]
                : revoked
                  ? ["BearerRevokedError", ...(expired ? ["BearerInvalidError"] : [])]
                  : expired
                    ? ["BearerExpiredError", "BearerInvalidError"]
                    : tooDeep
                      ? ["DelegationDepthExceededError"]
                      : outlives
                        ? ["DelegationExpiryExceededError"]
                        : ["ScopeEscalationError"]
              expect(expectedTag).toContain(res.tag ?? "")
              stats.refused += 1
              return
            }
            stats.ok += 1
            const child: ModelToken = {
              token: res.value.token,
              tokenId: res.value.tokenId,
              tier: parent.tier,
              scopes: modelSanitize(parent.tier, requested),
              expiresAt: now + ttlMs,
              parent,
              depth: parent.depth + 1,
              revoked: false,
            }
            expect([...res.value.scopes]).toEqual([...child.scopes])
            expect(res.value.expiresAtMs).toBe(child.expiresAt)
            expect(res.value.delegationDepth).toBe(child.depth)
            expect(res.value.parentTokenId).toBe(parent.tokenId)
            expect(res.value.tier).toBe(parent.tier)
            assertIssuedTokenPolicy(child, res.value.scopes)
            tokens.push(child)
            rawSecrets.push(res.value.token)
            return
          }

          if (roll < 88) {
            // ---- verifyBearer
            stats.verify += 1
            const t = rng.pick(tokens)
            const malformed = rng.bool(0.05)
            const tokenText = malformed ? rng.pick(["", "sme_", "Bearer x", `sme_${rng.hex(32).slice(2)}`]) : t.token
            const required = rng.bool(0.2) ? undefined : rng.pick(NOISY)(rng.pick(SCOPE_POOL))
            const res = await settle(auth.verifyBearer(tokenText, required, now))
            if (malformed) {
              expect(res.tag).toBe("BearerInvalidError")
              stats.refused += 1
              return
            }
            const revoked = revokedInChain(t)
            const expired = now > t.expiresAt
            const scopeOk = required === undefined || (normalize(required) !== "person:only" && t.scopes.includes(normalize(required)))
            const shouldSucceed = !revoked && !expired && scopeOk
            if (shouldSucceed !== (res.value !== undefined)) {
              throw new Error(
                `verifyBearer accept mismatch: revoked=${revoked} expired=${expired} scopeOk=${scopeOk} required=${String(required)} tag=${res.tag}`,
              )
            }
            if (res.value === undefined) {
              const expectedTag = revoked
                ? ["BearerRevokedError", ...(expired ? ["BearerInvalidError"] : [])]
                : expired
                  ? ["BearerExpiredError", "BearerInvalidError"]
                  : ["ScopeEscalationError"]
              expect(expectedTag).toContain(res.tag ?? "")
              stats.refused += 1
              return
            }
            stats.ok += 1
            expect(res.value.tokenId).toBe(t.tokenId)
            expect([...res.value.scopes]).toEqual([...t.scopes])
            if (required !== undefined) expect(normalize(required)).not.toBe("person:only")
            return
          }

          // ---- revokeToken
          stats.revoke += 1
          const unknown = rng.bool(0.15)
          const t = rng.pick(tokens)
          const res = await settle(auth.revokeToken(unknown ? `tok_999999_${rng.hex(3).slice(2)}` : t.tokenId))
          if (unknown) {
            expect(res.value).toBe(false)
            return
          }
          // A record evicted after expiry is unknown to revokeToken. Before expiry it must exist.
          if (now <= t.expiresAt) expect(res.value).toBe(true)
          if (res.value === true) t.revoked = true
          if (res.value === true || now > t.expiresAt) {
            // Permanent and cascading: the token and every descendant now fail verification.
            for (const d of tokens) {
              if (d !== t && !revokedInChain(d)) continue
              if (d === t || revokedInChain(d)) {
                const check = await settle(auth.verifyBearer(d.token, undefined, now))
                if (check.value !== undefined) {
                  throw new Error(`token ${d.tokenId} still verifies after revocation of ${t.tokenId}`)
                }
              }
            }
          }
          stats.ok += 1
        })
      }

      // Raw codes and tokens are never retained: the only stats exposed are counts.
      const exposed = JSON.stringify(auth.stats?.() ?? {})
      for (const secret of rawSecrets) {
        if (exposed.includes(secret)) throw new Error("auth stats expose a raw code or token")
      }
    }

    expect(stats.ok).toBeGreaterThan(sessions * 10)
    expect(stats.refused).toBeGreaterThan(sessions * 5)
    for (const key of ["mint", "redeem", "delegate", "verify", "revoke"] as const) {
      expect(stats[key]).toBeGreaterThan(0)
    }
    console.log(
      `[stax-fuzz] mcp-auth detail sessions=${sessions} ok=${stats.ok} refused=${stats.refused} mint=${stats.mint} redeem=${stats.redeem} delegate=${stats.delegate} verify=${stats.verify} revoke=${stats.revoke}`,
    )
  })

  it("under capacity eviction a delegated token never stays valid without all of its ancestors", async () => {
    const root = new Rng(FUZZ_SEED).fork(22)
    const sessions = iterations(60)
    const steps = 80
    let checks = 0
    let liveChildren = 0

    for (let s = 0; s < sessions; s++) {
      const rng = root.fork(s)
      const maxBearerRecords = rng.int(1, 6)
      const auth = makeMcpAuthService({ maxBearerRecords, maxOtcRecords: rng.int(1, 6) })
      const tokens: Array<{ readonly token: string; readonly tokenId: string; readonly parent: number | undefined }> = []
      let now = 1_765_000_000_000

      const verifies = async (token: string): Promise<boolean> =>
        (await settle(auth.verifyBearer(token, undefined, now))).value !== undefined

      for (let i = 0; i < steps; i++) {
        await fuzzCase("mcp-auth-eviction", s * steps + i, async () => {
          now += rng.int(0, 5)
          counter.tick()
          if (tokens.length === 0 || rng.bool(0.35)) {
            const otc = await settle(
              auth.mintOtc({ issuer: "host", tenant: "t", tier: "trusted:agent", scopes: ["wiki:read"], nowMs: now }),
            )
            if (otc.value === undefined) throw new Error(`mintOtc refused a valid request: ${otc.tag}`)
            const redeemed = await settle(auth.redeemOtc(otc.value.code, now))
            // The OTC store is tiny, but the OTC just minted is preserved through eviction.
            if (redeemed.value === undefined) throw new Error(`fresh OTC was not redeemable: ${redeemed.tag}`)
            tokens.push({ token: redeemed.value.token, tokenId: redeemed.value.tokenId, parent: undefined })
          } else if (rng.bool(0.8)) {
            const parentIdx = rng.int(0, tokens.length - 1)
            const parent = tokens[parentIdx]
            if (parent === undefined) return
            const child = await settle(auth.delegateToken(parent.token, ["wiki:read"], 60_000, now))
            if (child.value !== undefined) {
              tokens.push({ token: child.value.token, tokenId: child.value.tokenId, parent: parentIdx })
              // A token returned to the caller must work right away, with its whole chain.
              if (!(await verifies(child.value.token))) throw new Error("freshly delegated token does not verify")
            }
          } else {
            const victim = rng.pick(tokens)
            await settle(auth.revokeToken(victim.tokenId))
          }

          // Invariant: a valid token implies every ancestor is valid too.
          for (const t of tokens) {
            if (t.parent === undefined) continue
            checks += 1
            if (!(await verifies(t.token))) continue
            liveChildren += 1
            for (let p: number | undefined = t.parent; p !== undefined; ) {
              const ancestor: (typeof tokens)[number] | undefined = tokens[p]
              if (ancestor === undefined) break
              if (!(await verifies(ancestor.token))) {
                throw new Error(
                  `delegated token ${t.tokenId} is valid but its ancestor ${ancestor.tokenId} is not (maxBearerRecords=${maxBearerRecords})`,
                )
              }
              p = ancestor.parent
            }
          }
          // The store stays bounded: the limit, plus the chain kept alive for the newest token.
          const count = auth.stats?.().bearerCount ?? 0
          expect(count).toBeLessThanOrEqual(maxBearerRecords + MAX_DELEGATION_DEPTH + 1)
        })
      }
    }
    counter.tick(checks)
    expect(liveChildren).toBeGreaterThan(0)
    console.log(`[stax-fuzz] mcp-auth detail eviction-sessions=${sessions} chain-checks=${checks} live-children=${liveChildren}`)
  })

  it("sanitizeMcpScopes is the least-privilege fixed point for hostile scope lists", () => {
    const rng = new Rng(FUZZ_SEED).fork(23)
    const n = iterations(4_000)
    for (let i = 0; i < n; i++) {
      const tier = rng.pick(TIERS)
      const hostile: Array<unknown> = []
      const len = rng.int(0, 12)
      for (let k = 0; k < len; k++) {
        const roll = rng.int(0, 9)
        if (roll < 6) hostile.push(rng.pick(NOISY)(rng.pick(SCOPE_POOL)))
        else if (roll < 8) hostile.push(rng.string(12))
        else hostile.push(rng.pick([null, undefined, 7, {}, [], rng.pick(HOSTILE_NUMBERS)]))
      }
      const input = hostile as unknown as ReadonlyArray<string>
      const out = sanitizeMcpScopes(tier, input)
      counter.tick()
      expect(out.includes("person:only")).toBe(false)
      if (tier === "untrusted:contributor") {
        expect(out.includes("cache:write")).toBe(false)
        expect(out.includes("artifact:write")).toBe(false)
      }
      expect([...out]).toEqual([...out].sort())
      expect(new Set(out).size).toBe(out.length)
      expect([...sanitizeMcpScopes(tier, out)]).toEqual([...out])
      for (const scope of out) {
        expect(hostile.some((h) => typeof h === "string" && normalize(h) === scope)).toBe(true)
      }
      expect([...out]).toEqual(modelSanitize(tier, hostile.filter((h): h is string => typeof h === "string")))
    }
  })
})
