import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Cause, Effect, Exit } from "effect"
import {
  DEFAULT_BEARER_TTL_MS,
  DelegationDepthExceededError,
  DelegationExpiryExceededError,
  MAX_DELEGATION_DEPTH,
  MAX_HTTP_BODY_BYTES,
  MAX_JSON_ARRAY_LENGTH,
  MAX_JSON_DEPTH,
  McpAuthService,
  McpAuthServiceMemory,
  OtcExpiredError,
  OtcInvalidError,
  OtcReplayError,
  ScopeEscalationError,
  UnsafeJsonBoundaryError,
  assertSafeJsonValue,
  createStaxMcpServer,
  makeMcpAuthService,
  sanitizeMcpScopes,
  sha256Hex,
  type McpTrustTier,
} from "./index.ts"

const ROOT = resolve(import.meta.dir, "../../..")

describe("@stax/mcp Hardened OTC Auth & Primitive-JSON Boundary", () => {
  it("keeps packages/mcp/src/auth.ts 100% browser-pure (zero node:* imports)", () => {
    const authSource = readFileSync(resolve(import.meta.dir, "auth.ts"), "utf8")
    expect(authSource).not.toMatch(/from\s+["']node:/)
    expect(authSource).not.toMatch(/require\s*\(\s*["']node:/)
  })

  it("mints single-use smotc_ codes stored only by SHA-256 digest and enforces atomic 409 replay protection", async () => {
    const auth = makeMcpAuthService()
    const t0 = 1_765_000_000_000

    const minted = await Effect.runPromise(
      auth.mintOtc({
        issuer: "will@tevm.sh",
        tenant: "tevm-inc",
        tier: "trusted:agent",
        scopes: ["mcp:run", "wiki:read", "person:only", "cache:write"],
        ttlMs: 60_000,
        nowMs: t0,
      }),
    )

    expect(minted.code.startsWith("smotc_")).toBe(true)
    expect(minted.codeDigest).toBe(await sha256Hex(minted.code))
    // person:only stripped even for trusted:agent
    expect(minted.scopes).toEqual(["cache:write", "mcp:run", "wiki:read"])

    // Concurrent race against the exact same OTC: strictly ONE succeeds, ONE fails with OtcReplayError (409)
    const [r1, r2] = await Promise.all([
      Effect.runPromiseExit(auth.redeemOtc(minted.code, t0 + 1_000)),
      Effect.runPromiseExit(auth.redeemOtc(minted.code, t0 + 1_000)),
    ])

    const successes = [r1, r2].filter(Exit.isSuccess)
    const failures = [r1, r2].filter(Exit.isFailure)
    expect(successes).toHaveLength(1)
    expect(failures).toHaveLength(1)

    const replayErr = Cause.squash(failures[0]!.cause)
    expect(replayErr).toBeInstanceOf(OtcReplayError)
    expect((replayErr as OtcReplayError).httpStatus).toBe(409)

    const issued = successes[0]!.value
    expect(issued.token.startsWith("sme_")).toBe(true)
    expect(issued.tokenDigest).toBe(await sha256Hex(issued.token))
    expect(issued.expiresAtMs).toBe(t0 + 1_000 + DEFAULT_BEARER_TTL_MS)
    expect(issued.scopes).not.toContain("person:only")

    // Third replay also fails with 409 OtcReplayError
    const r3 = await Effect.runPromiseExit(auth.redeemOtc(minted.code, t0 + 2_000))
    expect(Exit.isFailure(r3)).toBe(true)
    if (Exit.isFailure(r3)) {
      expect(Cause.squash(r3.cause)).toBeInstanceOf(OtcReplayError)
    }
  })

  it("rejects expired OTCs, unknown OTCs, delegation expiry extension, depth > 8, expired bearers, and cascades revocation", async () => {
    const t0 = 1_765_000_000_000
    await Effect.runPromise(
      Effect.gen(function* () {
        const auth = yield* McpAuthService

        // Unknown OTC
        const badOtc = yield* Effect.exit(auth.redeemOtc("smotc_00000000000000000000000000000000", t0))
        expect(Exit.isFailure(badOtc)).toBe(true)
        if (Exit.isFailure(badOtc)) {
          expect(Cause.squash(badOtc.cause)).toBeInstanceOf(OtcInvalidError)
        }

        // Expired OTC
        const shortOtc = yield* auth.mintOtc({
          issuer: "issuer-1",
          tenant: "tenant-1",
          tier: "trusted:owner",
          scopes: ["mcp:run"],
          ttlMs: 1_000,
          nowMs: t0,
        })
        const expiredExit = yield* Effect.exit(auth.redeemOtc(shortOtc.code, t0 + 1_001))
        expect(Exit.isFailure(expiredExit)).toBe(true)
        if (Exit.isFailure(expiredExit)) {
          expect(Cause.squash(expiredExit.cause)).toBeInstanceOf(OtcExpiredError)
        }

        // Exact Lean 4 alignment (L3): requesting TTL extending past parent expiry MUST REJECT (not clamp!)
        const otc = yield* auth.mintOtc({
          issuer: "root-issuer",
          tenant: "acme-tenant",
          tier: "trusted:agent",
          scopes: ["mcp:run", "wiki:read", "node:read", "cache:write"],
          ttlMs: 60_000,
          nowMs: t0,
        })
        const parent = yield* auth.redeemOtc(otc.code, t0)

        const extendExit = yield* Effect.exit(
          auth.delegateToken(
            parent.token,
            ["mcp:run", "wiki:read"],
            100 * 60 * 60_000,
            t0 + 1_000,
          ),
        )
        expect(Exit.isFailure(extendExit)).toBe(true)
        if (Exit.isFailure(extendExit)) {
          expect(Cause.squash(extendExit.cause)).toBeInstanceOf(DelegationExpiryExceededError)
        }

        // Valid delegation strictly within parent's remaining lifetime succeeds
        const validTtl = 60 * 60_000 // 1 hour (< 8h parent TTL)
        const child = yield* auth.delegateToken(
          parent.token,
          ["mcp:run", "wiki:read"],
          validTtl,
          t0 + 1_000,
        )
        expect(child.expiresAtMs).toBe(t0 + 1_000 + validTtl)
        expect(child.expiresAtMs).toBeLessThanOrEqual(parent.expiresAtMs)
        expect(child.issuer).toBe("root-issuer")
        expect(child.tenant).toBe("acme-tenant")
        expect(child.tier).toBe("trusted:agent")
        expect(child.parentTokenId).toBe(parent.tokenId)
        expect(child.delegationDepth).toBe(1)

        // Child can use granted scope, rejected on parent-only scope
        const okSession = yield* auth.verifyBearer(child.token, "wiki:read", t0 + 5_000)
        expect(okSession.tokenId).toBe(child.tokenId)
        const deniedScope = yield* Effect.exit(auth.verifyBearer(child.token, "cache:write", t0 + 5_000))
        expect(Exit.isFailure(deniedScope)).toBe(true)

        // Depth cap: chain up to MAX_DELEGATION_DEPTH (8) succeeds; depth 9 fails with DelegationDepthExceededError
        let currentToken = child.token
        for (let depth = 2; depth <= MAX_DELEGATION_DEPTH; depth++) {
          const next = yield* auth.delegateToken(currentToken, ["mcp:run"], 30 * 60_000, t0 + 2_000)
          expect(next.delegationDepth).toBe(depth)
          currentToken = next.token
        }
        const tooDeepExit = yield* Effect.exit(
          auth.delegateToken(currentToken, ["mcp:run"], 10 * 60_000, t0 + 2_000),
        )
        expect(Exit.isFailure(tooDeepExit)).toBe(true)
        if (Exit.isFailure(tooDeepExit)) {
          expect(Cause.squash(tooDeepExit.cause)).toBeInstanceOf(DelegationDepthExceededError)
        }

        // Revoking parent cascades to child and deep descendants
        expect(yield* auth.revokeToken(parent.tokenId)).toBe(true)
        const revokedChild = yield* Effect.exit(auth.verifyBearer(child.token, "mcp:run", t0 + 5_000))
        expect(Exit.isFailure(revokedChild)).toBe(true)
        const revokedLeaf = yield* Effect.exit(auth.verifyBearer(currentToken, "mcp:run", t0 + 5_000))
        expect(Exit.isFailure(revokedLeaf)).toBe(true)

        // Separate token checks expiry enforcement
        const otc2 = yield* auth.mintOtc({
          issuer: "root-issuer",
          tenant: "acme-tenant",
          tier: "trusted:agent",
          scopes: ["mcp:run"],
          ttlMs: 60_000,
          nowMs: t0,
        })
        const tok2 = yield* auth.redeemOtc(otc2.code, t0)
        const expiredBearer = yield* Effect.exit(
          auth.verifyBearer(tok2.token, "mcp:run", tok2.expiresAtMs + 1),
        )
        expect(Exit.isFailure(expiredBearer)).toBe(true)
      }).pipe(Effect.provide(McpAuthServiceMemory)),
    )
  })

  it("lazily evicts expired OTC and bearer records so auth maps stay bounded", async () => {
    const auth = makeMcpAuthService({ defaultOtcTtlMs: 1_000, bearerTtlMs: 2_000 })
    const t0 = 1_765_000_000_000

    for (let i = 0; i < 25; i++) {
      const minted = await Effect.runPromise(
        auth.mintOtc({
          issuer: `issuer-${i}`,
          tenant: "tenant",
          tier: "trusted:agent",
          scopes: ["mcp:run"],
          ttlMs: 1_000,
          nowMs: t0,
        }),
      )
      if (i % 2 === 0) {
        await Effect.runPromise(auth.redeemOtc(minted.code, t0 + 100))
      }
    }
    expect(auth.stats?.().otcCount).toBe(25)
    expect(auth.stats?.().bearerCount).toBe(13)

    // Advance past both OTC and bearer TTLs and mint one fresh OTC -> all 25 expired OTCs and 13 expired bearers evicted!
    const fresh = await Effect.runPromise(
      auth.mintOtc({
        issuer: "fresh",
        tenant: "tenant",
        tier: "trusted:agent",
        scopes: ["mcp:run"],
        ttlMs: 5_000,
        nowMs: t0 + 10_000,
      }),
    )
    expect(auth.stats?.().otcCount).toBe(1)
    expect(auth.stats?.().bearerCount).toBe(0)

    const freshBearer = await Effect.runPromise(auth.redeemOtc(fresh.code, t0 + 10_100))
    expect(auth.stats?.().bearerCount).toBe(1)

    // Verify after expiry evicts the expired bearer
    const expExit = await Effect.runPromiseExit(
      auth.verifyBearer(freshBearer.token, "mcp:run", freshBearer.expiresAtMs + 10),
    )
    expect(Exit.isFailure(expExit)).toBe(true)
    expect(auth.stats?.().bearerCount).toBe(0)
  })

  it("property (200 cases): delegation NEVER escalates scopes/expiry and contributor NEVER gains cache:write, artifact:write, or person:only", async () => {
    const auth = makeMcpAuthService()
    const tiers: ReadonlyArray<McpTrustTier> = [
      "trusted:owner",
      "trusted:agent",
      "untrusted:contributor",
    ]
    const scopePool = [
      "mcp:run",
      "mcp:read",
      "wiki:read",
      "node:read",
      "integrity:verify",
      "cache:write",
      "artifact:write",
      "person:only",
      "PERSON:ONLY",
      "  cache:write ",
      "artifact:write ",
    ]

    let seed = 0x51a7c0de
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed
    }

    const baseNow = 1_765_000_000_000

    for (let i = 0; i < 200; i++) {
      const tier = tiers[next() % tiers.length]!
      const mintedScopes = scopePool.filter(() => (next() & 1) === 1)
      // Always include at least one benign scope alongside randomized set
      mintedScopes.push("mcp:run")

      const sanitized = sanitizeMcpScopes(tier, mintedScopes)
      expect(sanitized).not.toContain("person:only")
      if (tier === "untrusted:contributor") {
        expect(sanitized).not.toContain("cache:write")
        expect(sanitized).not.toContain("artifact:write")
      }

      const otc = await Effect.runPromise(
        auth.mintOtc({
          issuer: `issuer-${i}`,
          tenant: `tenant-${i % 7}`,
          tier,
          scopes: mintedScopes,
          ttlMs: 30_000,
          nowMs: baseNow,
        }),
      )
      const parent = await Effect.runPromise(auth.redeemOtc(otc.code, baseNow + 10))
      expect(parent.scopes).toEqual(sanitized)
      expect(parent.scopes).not.toContain("person:only")
      if (tier === "untrusted:contributor") {
        expect(parent.scopes).not.toContain("cache:write")
        expect(parent.scopes).not.toContain("artifact:write")
      }

      // Build arbitrary requested subset/superset & TTL (both within and exceeding parent expiry)
      const reqScopes = scopePool.filter(() => (next() & 1) === 1)
      const requestedTtl = ((next() % 14) + 1) * 3_600_000 // 1h..14h (parent is 8h)
      const nowDelegate = baseNow + 1_000
      const delegateExit = await Effect.runPromiseExit(
        auth.delegateToken(parent.token, reqScopes, requestedTtl, nowDelegate),
      )

      const parentSet = new Set(parent.scopes)
      const normalizedReq = reqScopes
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0)
      const exceedsExpiry = nowDelegate + requestedTtl > parent.expiresAtMs
      const hasEscalation = normalizedReq.some((s) => !parentSet.has(s))

      if (exceedsExpiry) {
        expect(Exit.isFailure(delegateExit)).toBe(true)
        if (Exit.isFailure(delegateExit)) {
          expect(Cause.squash(delegateExit.cause)).toBeInstanceOf(DelegationExpiryExceededError)
        }
      } else if (hasEscalation) {
        expect(Exit.isFailure(delegateExit)).toBe(true)
        if (Exit.isFailure(delegateExit)) {
          expect(Cause.squash(delegateExit.cause)).toBeInstanceOf(ScopeEscalationError)
        }
      } else {
        expect(Exit.isSuccess(delegateExit)).toBe(true)
        if (Exit.isSuccess(delegateExit)) {
          const child = delegateExit.value
          for (const s of child.scopes) {
            expect(parentSet.has(s)).toBe(true)
          }
          expect(child.scopes).not.toContain("person:only")
          if (tier === "untrusted:contributor") {
            expect(child.scopes).not.toContain("cache:write")
            expect(child.scopes).not.toContain("artifact:write")
          }
          expect(child.expiresAtMs).toBe(nowDelegate + requestedTtl)
          expect(child.expiresAtMs).toBeLessThanOrEqual(parent.expiresAtMs)
          expect(child.issuer).toBe(parent.issuer)
          expect(child.tenant).toBe(parent.tenant)
          expect(child.tier).toBe(parent.tier)
        }
      }
    }
  })

  it("wires HTTP fail-closed auth, disabled OTC without admin token, policy ceilings, streaming 413 caps, and 400 on JSON null", async () => {
    // 1. Fail closed by default when options.auth is absent (and allowUnauthenticatedLocalDev is NOT set)
    const noAuthServer = createStaxMcpServer({ workspaceRoot: ROOT })
    let noAuthBodyPulled = false
    const unauthNoAuthReq = new Request("https://stack.tevm.sh/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream(
        {
          pull(controller) {
            noAuthBodyPulled = true
            controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"ping"}'))
            controller.close()
          },
        },
        { highWaterMark: 0 },
      ),
    })
    const unauthNoAuthRes = await noAuthServer.handleHttpRequest(unauthNoAuthReq)
    expect(unauthNoAuthRes.status).toBe(401)
    expect(noAuthBodyPulled).toBe(false)
    expect(unauthNoAuthReq.bodyUsed).toBe(false)

    // 2. POST /mcp/auth/otc disabled (403) when otcAdminToken is missing or empty
    const authNoAdmin = makeMcpAuthService()
    const serverNoAdmin = createStaxMcpServer({ workspaceRoot: ROOT, auth: authNoAdmin })
    const otcDisabledRes = await serverNoAdmin.handleHttpRequest(
      new Request("https://stack.tevm.sh/mcp/auth/otc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          issuer: "will",
          tenant: "stax",
          tier: "untrusted:contributor",
          scopes: ["mcp:run"],
        }),
      }),
    )
    expect(otcDisabledRes.status).toBe(403)

    const serverEmptyAdmin = createStaxMcpServer({
      workspaceRoot: ROOT,
      auth: authNoAdmin,
      otcAdminToken: "   ",
    })
    const otcEmptyAdminRes = await serverEmptyAdmin.handleHttpRequest(
      new Request("https://stack.tevm.sh/mcp/auth/otc", {
        method: "POST",
        headers: { "content-type": "application/json", "x-stax-admin-token": "   " },
        body: JSON.stringify({
          issuer: "will",
          tenant: "stax",
          tier: "untrusted:contributor",
          scopes: ["mcp:run"],
        }),
      }),
    )
    expect(otcEmptyAdminRes.status).toBe(403)

    // 3. Full auth server with maxOtcTier & allowedOtcScopes policy ceilings
    let now = 1_765_000_000_000
    const auth = makeMcpAuthService()
    const server = createStaxMcpServer({
      workspaceRoot: ROOT,
      auth,
      otcAdminToken: "admin-secret-xyz",
      maxOtcTier: "trusted:agent",
      allowedOtcScopes: ["mcp:run", "wiki:read", "cache:write", "artifact:write", "person:only"],
      nowMs: () => now,
    })

    // Unauthenticated MCP call rejected with 401 BEFORE reading body stream!
    let unauthBodyPulled = false
    const unauthReq = new Request("https://stack.tevm.sh/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream(
        {
          pull(controller) {
            unauthBodyPulled = true
            controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"ping"}'))
            controller.close()
          },
        },
        { highWaterMark: 0 },
      ),
    })
    const unauth = await server.handleHttpRequest(unauthReq)
    expect(unauth.status).toBe(401)
    expect(unauthBodyPulled).toBe(false)
    expect(unauthReq.bodyUsed).toBe(false)

    // Invalid Bearer token rejected BEFORE reading body stream!
    let badBearerBodyPulled = false
    const badBearerReq = new Request("https://stack.tevm.sh/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sme_00000000000000000000000000000000",
      },
      body: new ReadableStream(
        {
          pull(controller) {
            badBearerBodyPulled = true
            controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"ping"}'))
            controller.close()
          },
        },
        { highWaterMark: 0 },
      ),
    })
    const badBearer = await server.handleHttpRequest(badBearerReq)
    expect(badBearer.status).toBe(401)
    expect(badBearerBodyPulled).toBe(false)
    expect(badBearerReq.bodyUsed).toBe(false)

    // OTC mint requires constant-time matching admin token (different length & wrong value -> 401 before reading body)
    let badAdminBodyPulled = false
    const badAdminReq = new Request("https://stack.tevm.sh/mcp/auth/otc", {
      method: "POST",
      headers: { "content-type": "application/json", "x-stax-admin-token": "short" },
      body: new ReadableStream(
        {
          pull(controller) {
            badAdminBodyPulled = true
            controller.enqueue(new TextEncoder().encode("{}"))
            controller.close()
          },
        },
        { highWaterMark: 0 },
      ),
    })
    const badAdmin = await server.handleHttpRequest(badAdminReq)
    expect(badAdmin.status).toBe(401)
    expect(badAdminBodyPulled).toBe(false)
    expect(badAdminReq.bodyUsed).toBe(false)

    // Policy ceiling: requesting trusted:owner when maxOtcTier is trusted:agent -> 403
    const overTier = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/mcp/auth/otc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-stax-admin-token": "admin-secret-xyz",
        },
        body: JSON.stringify({
          issuer: "will",
          tenant: "stax",
          tier: "trusted:owner",
          scopes: ["mcp:run"],
        }),
      }),
    )
    expect(overTier.status).toBe(403)

    // Policy ceiling: requesting disallowed scope -> 403
    const overScope = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/mcp/auth/otc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-stax-admin-token": "admin-secret-xyz",
        },
        body: JSON.stringify({
          issuer: "will",
          tenant: "stax",
          tier: "trusted:agent",
          scopes: ["mcp:run", "admin:super"],
        }),
      }),
    )
    expect(overScope.status).toBe(403)

    // JSON `null` on /mcp/auth/otc and /mcp/auth/redeem -> clean 400 BadRequest (never TypeError!)
    const otcNull = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/mcp/auth/otc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-stax-admin-token": "admin-secret-xyz",
        },
        body: "null",
      }),
    )
    expect(otcNull.status).toBe(400)

    const redeemNull = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/mcp/auth/redeem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "null",
      }),
    )
    expect(redeemNull.status).toBe(400)

    // Mint OTC via HTTP
    const otcRes = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/mcp/auth/otc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-stax-admin-token": "admin-secret-xyz",
        },
        body: JSON.stringify({
          issuer: "will",
          tenant: "stax",
          tier: "untrusted:contributor",
          scopes: ["mcp:run", "cache:write", "artifact:write", "person:only"],
          ttlMs: 60_000,
        }),
      }),
    )
    expect(otcRes.status).toBe(201)
    const minted = (await otcRes.json()) as { code: string; scopes: Array<string> }
    expect(minted.code.startsWith("smotc_")).toBe(true)
    expect(minted.scopes).toEqual(["mcp:run"])

    // Redeem OTC via HTTP -> 200 with Bearer sme_ token
    const redeem1 = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/mcp/auth/redeem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: minted.code }),
      }),
    )
    expect(redeem1.status).toBe(200)
    const redeemed = (await redeem1.json()) as { tokenId: string; token: string; scopes: Array<string> }
    expect(redeemed.token.startsWith("sme_")).toBe(true)
    expect(redeemed.scopes).toEqual(["mcp:run"])

    // Replay OTC via HTTP -> 409 Conflict!
    const redeemReplay = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/mcp/auth/redeem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: minted.code }),
      }),
    )
    expect(redeemReplay.status).toBe(409)
    const replayBody = (await redeemReplay.json()) as { error: string }
    expect(replayBody.error).toBe("OtcReplayError")

    // JSON `null` on authenticated /api/mcp -> clean 400 BadRequest (never TypeError!)
    const mcpNull = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${redeemed.token}`,
        },
        body: "null",
      }),
    )
    expect(mcpNull.status).toBe(400)

    // Oversized body (> 256 KiB) via streaming ReadableStream WITHOUT content-length -> 413 & cancels stream early!
    let chunksPulled = 0
    let streamCanceled = false
    const hugeChunk = new Uint8Array(64 * 1024).fill(0x61) // 64 KiB per chunk
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1
        if (chunksPulled <= 100) {
          controller.enqueue(hugeChunk)
        } else {
          controller.close()
        }
      },
      cancel() {
        streamCanceled = true
      },
    })
    const tooLargeStreamRes = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${redeemed.token}`,
        },
        body: hugeStream,
      }),
    )
    expect(tooLargeStreamRes.status).toBe(413)
    expect(streamCanceled).toBe(true)
    // 256 KiB / 64 KiB = 4 chunks allowed; 5th chunk crosses cap and cancels immediately (nowhere near 100 chunks!)
    expect(chunksPulled).toBeLessThanOrEqual(6)

    // Oversized body via content-length header on /mcp/auth/redeem -> 413
    const tooLargeHeaderRes = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/mcp/auth/redeem", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(MAX_HTTP_BODY_BYTES + 1),
        },
        body: "x".repeat(MAX_HTTP_BODY_BYTES + 1),
      }),
    )
    expect(tooLargeHeaderRes.status).toBe(413)

    // Authorized MCP tools/call succeeds with Bearer token
    const okRun = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${redeemed.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "run", arguments: { code: "return done({ ok: 42 });" } },
        }),
      }),
    )
    expect(okRun.status).toBe(200)
    const runJson = (await okRun.json()) as { result: { content: Array<{ text: string }> } }
    expect(JSON.parse(runJson.result.content[0]!.text)).toEqual({ ok: 42 })

    // Delegated token lacking mcp:run receives 403 on tools/call
    const noRunChild = await Effect.runPromise(auth.delegateToken(redeemed.token, [], 60_000, now))
    const forbiddenRun = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${noRunChild.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 100,
          method: "tools/call",
          params: { name: "run", arguments: { code: "return done(1);" } },
        }),
      }),
    )
    expect(forbiddenRun.status).toBe(403)

    // Advance past 8-hour bearer expiry -> 401
    now += DEFAULT_BEARER_TTL_MS + 1
    const expiredRun = await server.handleHttpRequest(
      new Request("https://stack.tevm.sh/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${redeemed.token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 101, method: "ping" }),
      }),
    )
    expect(expiredRun.status).toBe(401)

    await server.close()
  })

  it("enforces strict primitive-JSON-only boundary validation (including huge arrays, array expandos, and post-parse forbidden keys)", async () => {
    // 1. Direct validator unit checks
    const pollutedProto = JSON.parse('{"__proto__":{"isAdmin":true}}')
    const pollutedCtor = JSON.parse('{"constructor":{"prototype":{}}}')
    const pollutedPrototype = JSON.parse('{"prototype":{"x":1}}')
    expect(() => assertSafeJsonValue(pollutedProto)).toThrow(UnsafeJsonBoundaryError)
    expect(() => assertSafeJsonValue(pollutedCtor)).toThrow(UnsafeJsonBoundaryError)
    expect(() => assertSafeJsonValue(pollutedPrototype)).toThrow(UnsafeJsonBoundaryError)
    expect(() => assertSafeJsonValue({ fn: () => 1 })).toThrow(UnsafeJsonBoundaryError)
    expect(() => assertSafeJsonValue({ sym: Symbol("x") })).toThrow(UnsafeJsonBoundaryError)
    expect(() => assertSafeJsonValue({ [Symbol("k")]: 1 })).toThrow(UnsafeJsonBoundaryError)
    expect(() => assertSafeJsonValue({ big: 1n })).toThrow(UnsafeJsonBoundaryError)
    expect(() => assertSafeJsonValue({ badNum: Number.NaN })).toThrow(UnsafeJsonBoundaryError)
    expect(() => assertSafeJsonValue({ inf: Number.POSITIVE_INFINITY })).toThrow(UnsafeJsonBoundaryError)
    expect(() => assertSafeJsonValue({ map: new Map() })).toThrow(UnsafeJsonBoundaryError)
    expect(() => assertSafeJsonValue({ date: new Date() })).toThrow(UnsafeJsonBoundaryError)

    // Huge array length capped BEFORE iterating (`new Array(2**32 - 1)` fails immediately in O(1))
    const tHuge0 = performance.now()
    expect(() => assertSafeJsonValue(new Array(2 ** 32 - 1))).toThrow(UnsafeJsonBoundaryError)
    expect(performance.now() - tHuge0).toBeLessThan(100)
    expect(() => assertSafeJsonValue(new Array(MAX_JSON_ARRAY_LENGTH + 1).fill(0))).toThrow(
      UnsafeJsonBoundaryError,
    )
    // Dense array right at MAX_JSON_ARRAY_LENGTH succeeds
    expect(() => assertSafeJsonValue(new Array(MAX_JSON_ARRAY_LENGTH).fill(0))).not.toThrow()

    // Array expandos (enumerable & non-enumerable) and sparse arrays rejected
    const arrWithExpando = Object.assign([1, 2], { extra: "evil" })
    expect(() => assertSafeJsonValue(arrWithExpando)).toThrow(UnsafeJsonBoundaryError)
    const arrWithHiddenExpando = [1, 2]
    Object.defineProperty(arrWithHiddenExpando, "hidden", { value: 1, enumerable: false })
    expect(() => assertSafeJsonValue(arrWithHiddenExpando)).toThrow(UnsafeJsonBoundaryError)
    expect(() => assertSafeJsonValue(new Array(5))).toThrow(UnsafeJsonBoundaryError)

    // Getter trap rejected
    const withGetter = {}
    Object.defineProperty(withGetter, "trap", {
      enumerable: true,
      get() {
        throw new Error("getter executed!")
      },
    })
    expect(() => assertSafeJsonValue(withGetter)).toThrow(UnsafeJsonBoundaryError)

    // Depth > 16 rejected; depth == 16 accepted
    let deep16: unknown = "leaf"
    for (let i = 0; i < MAX_JSON_DEPTH; i++) deep16 = { n: deep16 }
    expect(() => assertSafeJsonValue(deep16)).not.toThrow()
    const deep17 = { n: deep16 }
    expect(() => assertSafeJsonValue(deep17)).toThrow(UnsafeJsonBoundaryError)

    // Size limit enforced
    expect(() => assertSafeJsonValue({ s: "a".repeat(1024) }, { maxBytes: 512 })).toThrow(
      UnsafeJsonBoundaryError,
    )

    // 2. End-to-end MCP server rejects prototype pollution in incoming JSON-RPC params
    const server = createStaxMcpServer({ workspaceRoot: ROOT })
    const rawPollutedLine =
      '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"run","arguments":{"code":"return done(1);","__proto__":{"polluted":true}}}}'
    const respLine = await server.handleJsonRpcLine(rawPollutedLine)
    const resp = JSON.parse(respLine!) as { error?: { code: number; message: string } }
    expect(resp.error?.code).toBe(-32602)
    expect(resp.error?.message).toContain("UnsafeJsonBoundaryError")

    // 3. Outgoing cell results containing function / __proto__ / depth>16 / huge array / array expando are rejected
    const fnRes = await server.handleJsonRpc({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "run", arguments: { code: "return done({ fn: () => 42 });" } },
    })
    expect((fnRes?.result as { isError?: boolean; content: Array<{ text: string }> }).isError).toBe(true)
    expect((fnRes?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain(
      "UnsafeJsonBoundaryError",
    )

    const protoOutRes = await server.handleJsonRpc({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "run",
        arguments: { code: 'return done(JSON.parse(\'{"__proto__":{"x":1}}\'));' },
      },
    })
    expect((protoOutRes?.result as { isError?: boolean }).isError).toBe(true)

    const deepOutRes = await server.handleJsonRpc({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "run",
        arguments: { code: "let x = 1; for (let i = 0; i < 20; i++) x = { a: x }; return done(x);" },
      },
    })
    expect((deepOutRes?.result as { isError?: boolean }).isError).toBe(true)

    const hugeArrOutRes = await server.handleJsonRpc({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "run",
        arguments: { code: "return done(new Array(2 ** 32 - 1));" },
      },
    })
    expect((hugeArrOutRes?.result as { isError?: boolean; content: Array<{ text: string }> }).isError).toBe(
      true,
    )
    expect((hugeArrOutRes?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain(
      "UnsafeJsonBoundaryError",
    )

    const expandoArrOutRes = await server.handleJsonRpc({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "run",
        arguments: { code: "const a = [1, 2]; a.expando = true; return done(a);" },
      },
    })
    expect(
      (expandoArrOutRes?.result as { isError?: boolean; content: Array<{ text: string }> }).isError,
    ).toBe(true)
    expect((expandoArrOutRes?.result as { content: Array<{ text: string }> }).content[0]!.text).toContain(
      "UnsafeJsonBoundaryError",
    )

    await server.close()
  })
})

describe("@stax/mcp delegated tokens never outlive their revoker (regression)", () => {
  // With a small bearer store, capacity eviction used to drop a parent token while its
  // delegated child stayed valid. `revokeToken(parentId)` then returned false and the child
  // kept passing `verifyBearer` until it expired.
  async function redeem(auth: ReturnType<typeof makeMcpAuthService>, now: number) {
    const otc = await Effect.runPromise(
      auth.mintOtc({
        issuer: "host",
        tenant: "tenant-a",
        tier: "trusted:agent",
        scopes: ["wiki:read", "node:read"],
        nowMs: now,
      }),
    )
    return Effect.runPromise(auth.redeemOtc(otc.code, now))
  }

  it("evicting a parent under capacity pressure also invalidates its delegated child", async () => {
    const auth = makeMcpAuthService({ maxBearerRecords: 2 })
    const t0 = 1_765_000_000_000
    const parent = await redeem(auth, t0)
    const child = await Effect.runPromise(auth.delegateToken(parent.token, ["wiki:read"], 60_000, t0 + 1))
    expect((await Effect.runPromise(auth.verifyBearer(child.token, "wiki:read", t0 + 2))).tokenId).toBe(
      child.tokenId,
    )

    // A third token overflows the store. The oldest record (the parent) is evicted.
    const other = await redeem(auth, t0 + 3)
    expect(auth.stats?.().bearerCount ?? 0).toBeLessThanOrEqual(2)

    const parentExit = await Effect.runPromiseExit(auth.verifyBearer(parent.token, "wiki:read", t0 + 4))
    expect(Exit.isFailure(parentExit)).toBe(true)

    // The child must not survive the ancestor that could revoke it.
    const childExit = await Effect.runPromiseExit(auth.verifyBearer(child.token, "wiki:read", t0 + 4))
    expect(Exit.isFailure(childExit)).toBe(true)
    const delegateExit = await Effect.runPromiseExit(
      auth.delegateToken(child.token, ["wiki:read"], 1_000, t0 + 4),
    )
    expect(Exit.isFailure(delegateExit)).toBe(true)

    // The unrelated token is unaffected.
    expect((await Effect.runPromise(auth.verifyBearer(other.token, "wiki:read", t0 + 4))).tokenId).toBe(
      other.tokenId,
    )
  })

  it("a freshly delegated token and its ancestors survive the eviction that issuing it triggers", async () => {
    const auth = makeMcpAuthService({ maxBearerRecords: 2 })
    const t0 = 1_765_000_000_000
    const unrelated = await redeem(auth, t0)
    const parent = await redeem(auth, t0 + 1)
    // Issuing the child overflows the store. The unrelated oldest token goes, not the parent.
    const child = await Effect.runPromise(auth.delegateToken(parent.token, ["wiki:read"], 60_000, t0 + 2))
    expect((await Effect.runPromise(auth.verifyBearer(child.token, "wiki:read", t0 + 3))).tokenId).toBe(
      child.tokenId,
    )
    expect((await Effect.runPromise(auth.verifyBearer(parent.token, "wiki:read", t0 + 3))).tokenId).toBe(
      parent.tokenId,
    )
    expect(Exit.isFailure(await Effect.runPromiseExit(auth.verifyBearer(unrelated.token, undefined, t0 + 3)))).toBe(true)

    // Revoking the parent still reaches the child.
    expect(await Effect.runPromise(auth.revokeToken(parent.tokenId))).toBe(true)
    expect(Exit.isFailure(await Effect.runPromiseExit(auth.verifyBearer(child.token, "wiki:read", t0 + 4)))).toBe(true)
  })
})
