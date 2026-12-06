import { Context, Data, Effect, Layer } from "effect"

export const DEFAULT_OTC_TTL_MS = 5 * 60_000
export const MAX_OTC_TTL_MS = 24 * 60 * 60_000
export const DEFAULT_BEARER_TTL_MS = 8 * 60 * 60_000 // 8 hours
export const MAX_DELEGATION_DEPTH = 8
export const MAX_OTC_RECORDS = 10_000
export const MAX_BEARER_RECORDS = 10_000

export type McpTrustTier = "trusted:owner" | "trusted:agent" | "untrusted:contributor"

export const PERSON_ONLY_SCOPE = "person:only" as const
export const CONTRIBUTOR_FORBIDDEN_SCOPES: ReadonlyArray<string> = [
  PERSON_ONLY_SCOPE,
  "cache:write",
  "artifact:write",
]

export class AuthConfigurationError extends Data.TaggedError("AuthConfigurationError")<{
  readonly httpStatus: 400
  readonly reason: string
}> {}

export class OtcInvalidError extends Data.TaggedError("OtcInvalidError")<{
  readonly httpStatus: 401
  readonly reason: string
}> {}

export class OtcReplayError extends Data.TaggedError("OtcReplayError")<{
  readonly httpStatus: 409
  readonly otcId: string
  readonly redeemedAtMs: number
  readonly reason: string
}> {}

export class OtcExpiredError extends Data.TaggedError("OtcExpiredError")<{
  readonly httpStatus: 401
  readonly otcId: string
  readonly expiresAtMs: number
  readonly nowMs: number
  readonly reason: string
}> {}

export class BearerInvalidError extends Data.TaggedError("BearerInvalidError")<{
  readonly httpStatus: 401
  readonly reason: string
}> {}

export class BearerExpiredError extends Data.TaggedError("BearerExpiredError")<{
  readonly httpStatus: 401
  readonly tokenId: string
  readonly expiresAtMs: number
  readonly nowMs: number
  readonly reason: string
}> {}

export class BearerRevokedError extends Data.TaggedError("BearerRevokedError")<{
  readonly httpStatus: 401
  readonly tokenId: string
  readonly reason: string
}> {}

export class ScopeEscalationError extends Data.TaggedError("ScopeEscalationError")<{
  readonly httpStatus: 403
  readonly requestedScopes: ReadonlyArray<string>
  readonly allowedScopes: ReadonlyArray<string>
  readonly reason: string
}> {}

export class DelegationExpiryExceededError extends Data.TaggedError(
  "DelegationExpiryExceededError",
)<{
  readonly httpStatus: 403
  readonly parentTokenId: string
  readonly requestedExpiresAtMs: number
  readonly parentExpiresAtMs: number
  readonly reason: string
}> {}

export class DelegationDepthExceededError extends Data.TaggedError(
  "DelegationDepthExceededError",
)<{
  readonly httpStatus: 403
  readonly parentTokenId: string
  readonly delegationDepth: number
  readonly maxDelegationDepth: number
  readonly reason: string
}> {}

export type McpAuthError =
  | AuthConfigurationError
  | OtcInvalidError
  | OtcReplayError
  | OtcExpiredError
  | BearerInvalidError
  | BearerExpiredError
  | BearerRevokedError
  | ScopeEscalationError
  | DelegationExpiryExceededError
  | DelegationDepthExceededError

export interface MintOtcInput {
  readonly issuer: string
  readonly tenant: string
  readonly tier: McpTrustTier
  readonly scopes: ReadonlyArray<string>
  readonly ttlMs?: number
  readonly nowMs?: number
}

export interface MintedOtc {
  readonly otcId: string
  readonly code: string
  readonly codeDigest: string
  readonly issuer: string
  readonly tenant: string
  readonly tier: McpTrustTier
  readonly scopes: ReadonlyArray<string>
  readonly issuedAtMs: number
  readonly expiresAtMs: number
}

export interface IssuedBearerToken {
  readonly tokenId: string
  readonly token: string
  readonly tokenDigest: string
  readonly issuer: string
  readonly tenant: string
  readonly tier: McpTrustTier
  readonly scopes: ReadonlyArray<string>
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  readonly parentTokenId?: string
  readonly delegationDepth: number
}

export interface VerifiedBearerSession {
  readonly tokenId: string
  readonly issuer: string
  readonly tenant: string
  readonly tier: McpTrustTier
  readonly scopes: ReadonlyArray<string>
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  readonly parentTokenId?: string
  readonly delegationDepth: number
}

export interface McpAuthStoreStats {
  readonly otcCount: number
  readonly bearerCount: number
}

export interface McpAuthServiceShape {
  readonly mintOtc: (input: MintOtcInput) => Effect.Effect<MintedOtc, AuthConfigurationError>
  readonly redeemOtc: (
    rawCode: string,
    nowMs?: number,
  ) => Effect.Effect<IssuedBearerToken, OtcInvalidError | OtcReplayError | OtcExpiredError>
  readonly delegateToken: (
    parentRawToken: string,
    requestedScopes: ReadonlyArray<string>,
    ttlMs: number,
    nowMs?: number,
  ) => Effect.Effect<
    IssuedBearerToken,
    | BearerInvalidError
    | BearerExpiredError
    | BearerRevokedError
    | ScopeEscalationError
    | DelegationExpiryExceededError
    | DelegationDepthExceededError
    | AuthConfigurationError
  >
  readonly verifyBearer: (
    rawToken: string,
    requiredScope?: string,
    nowMs?: number,
  ) => Effect.Effect<
    VerifiedBearerSession,
    BearerInvalidError | BearerExpiredError | BearerRevokedError | ScopeEscalationError
  >
  readonly revokeToken: (tokenId: string) => Effect.Effect<boolean>
  readonly stats?: () => McpAuthStoreStats
}

export class McpAuthService extends Context.Service<McpAuthService, McpAuthServiceShape>()(
  "@stax/mcp/McpAuthService",
) {}

const encoder = new TextEncoder()

function bytesToHex(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0")
  }
  return out
}

function randomHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return bytesToHex(bytes)
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value))
  return bytesToHex(new Uint8Array(digest))
}

function normalizeScope(scope: string): string {
  return scope.trim().toLowerCase()
}

/**
 * Mathematically sanitizes MCP scopes for any issued agent token:
 * 1. Unconditionally strips `person:only` from ALL agent tokens regardless of trust tier.
 * 2. Strips `cache:write` and `artifact:write` from `untrusted:contributor`.
 * 3. Deduplicates and returns a canonical sorted readonly list.
 */
export function sanitizeMcpScopes(
  tier: McpTrustTier,
  scopes: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const seen = new Set<string>()
  for (const raw of scopes) {
    if (typeof raw !== "string") continue
    const normalized = normalizeScope(raw)
    if (normalized.length === 0) continue
    if (normalized === PERSON_ONLY_SCOPE) continue
    if (
      tier === "untrusted:contributor" &&
      (normalized === "cache:write" || normalized === "artifact:write")
    ) {
      continue
    }
    seen.add(normalized)
  }
  return [...seen].sort()
}

interface StoredOtcRecord {
  readonly otcId: string
  readonly codeDigest: string
  readonly issuer: string
  readonly tenant: string
  readonly tier: McpTrustTier
  readonly requestedScopes: ReadonlyArray<string>
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  redeemedAtMs: number | undefined
}

interface StoredBearerRecord {
  readonly tokenId: string
  readonly tokenDigest: string
  readonly issuer: string
  readonly tenant: string
  readonly tier: McpTrustTier
  readonly scopes: ReadonlyArray<string>
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  readonly parentTokenId: string | undefined
  readonly delegationDepth: number
  revoked: boolean
}

const VALID_TIERS = new Set<McpTrustTier>([
  "trusted:owner",
  "trusted:agent",
  "untrusted:contributor",
])

export function makeMcpAuthService(options?: {
  readonly defaultOtcTtlMs?: number
  readonly bearerTtlMs?: number
  readonly maxDelegationDepth?: number
  readonly maxOtcRecords?: number
  readonly maxBearerRecords?: number
}): McpAuthServiceShape {
  const defaultOtcTtlMs = options?.defaultOtcTtlMs ?? DEFAULT_OTC_TTL_MS
  const bearerTtlMs = options?.bearerTtlMs ?? DEFAULT_BEARER_TTL_MS
  const maxDelegationDepth = options?.maxDelegationDepth ?? MAX_DELEGATION_DEPTH
  const maxOtcRecords = options?.maxOtcRecords ?? MAX_OTC_RECORDS
  const maxBearerRecords = options?.maxBearerRecords ?? MAX_BEARER_RECORDS

  // Security invariant: raw `smotc_*` codes and raw `sme_*` bearer tokens are NEVER stored.
  // Only SHA-256 digests are kept in memory.
  const otcByDigest = new Map<string, StoredOtcRecord>()
  const bearerByDigest = new Map<string, StoredBearerRecord>()
  const bearerById = new Map<string, StoredBearerRecord>()

  let otcSeq = 0
  let tokenSeq = 0

  function isRevokedInChain(record: StoredBearerRecord): boolean {
    let cursor: StoredBearerRecord | undefined = record
    const visited = new Set<string>()
    while (cursor !== undefined) {
      if (cursor.revoked) return true
      if (visited.has(cursor.tokenId)) break
      visited.add(cursor.tokenId)
      if (cursor.parentTokenId === undefined) return false
      const parent = bearerById.get(cursor.parentTokenId)
      // Fail closed: a delegated token whose ancestor record is gone can no longer be reached by
      // `revokeToken(ancestorId)`, so it must not stay valid. Treat the orphan as revoked.
      if (parent === undefined) return true
      cursor = parent
    }
    return false
  }

  /** Token ids on the parent chain of `record`, including `record` itself. */
  function chainTokenIds(record: StoredBearerRecord | undefined): Set<string> {
    const ids = new Set<string>()
    let cursor = record
    while (cursor !== undefined && !ids.has(cursor.tokenId)) {
      ids.add(cursor.tokenId)
      cursor = cursor.parentTokenId !== undefined ? bearerById.get(cursor.parentTokenId) : undefined
    }
    return ids
  }

  /** Deletes `record` and every token delegated from it, directly or transitively. */
  function deleteBearerWithDescendants(record: StoredBearerRecord): void {
    const doomed = new Set<string>([record.tokenId])
    let grew = true
    while (grew) {
      grew = false
      for (const candidate of bearerById.values()) {
        if (
          candidate.parentTokenId !== undefined &&
          doomed.has(candidate.parentTokenId) &&
          !doomed.has(candidate.tokenId)
        ) {
          doomed.add(candidate.tokenId)
          grew = true
        }
      }
    }
    for (const tokenId of doomed) {
      const victim = bearerById.get(tokenId)
      if (victim === undefined) continue
      bearerById.delete(tokenId)
      bearerByDigest.delete(victim.tokenDigest)
    }
  }

  function evictExpiredOtcs(now: number, preserveDigest?: string): void {
    for (const [digest, rec] of otcByDigest) {
      if (digest === preserveDigest) continue
      if (now > rec.expiresAtMs) {
        otcByDigest.delete(digest)
      }
    }
    if (otcByDigest.size > maxOtcRecords) {
      for (const [digest, rec] of otcByDigest) {
        if (otcByDigest.size <= maxOtcRecords) break
        if (digest === preserveDigest) continue
        if (rec.redeemedAtMs !== undefined) {
          otcByDigest.delete(digest)
        }
      }
      for (const digest of otcByDigest.keys()) {
        if (otcByDigest.size <= maxOtcRecords) break
        if (digest === preserveDigest) continue
        otcByDigest.delete(digest)
      }
    }
  }

  function evictExpiredBearers(now: number, preserveDigest?: string): void {
    for (const [digest, rec] of bearerByDigest) {
      if (digest === preserveDigest) continue
      if (now > rec.expiresAtMs) {
        bearerByDigest.delete(digest)
        bearerById.delete(rec.tokenId)
      }
    }
    if (bearerByDigest.size > maxBearerRecords) {
      // Capacity eviction removes a token together with everything delegated from it, so no
      // delegated token ever outlives the ancestor that could revoke it. The token being
      // issued right now and its own ancestors are kept: evicting them would hand the caller a
      // token that is already dead.
      const preserved = chainTokenIds(
        preserveDigest !== undefined ? bearerByDigest.get(preserveDigest) : undefined,
      )
      for (const rec of [...bearerByDigest.values()]) {
        if (bearerByDigest.size <= maxBearerRecords) break
        if (preserved.has(rec.tokenId) || !bearerById.has(rec.tokenId)) continue
        if (rec.revoked) deleteBearerWithDescendants(rec)
      }
      for (const rec of [...bearerByDigest.values()]) {
        if (bearerByDigest.size <= maxBearerRecords) break
        if (preserved.has(rec.tokenId) || !bearerById.has(rec.tokenId)) continue
        deleteBearerWithDescendants(rec)
      }
    }
  }

  return {
    mintOtc: (input) =>
      Effect.gen(function* () {
        if (!input.issuer || input.issuer.trim().length === 0) {
          return yield* Effect.fail(
            new AuthConfigurationError({ httpStatus: 400, reason: "OTC issuer must be non-empty" }),
          )
        }
        if (!input.tenant || input.tenant.trim().length === 0) {
          return yield* Effect.fail(
            new AuthConfigurationError({ httpStatus: 400, reason: "OTC tenant must be non-empty" }),
          )
        }
        if (!VALID_TIERS.has(input.tier)) {
          return yield* Effect.fail(
            new AuthConfigurationError({
              httpStatus: 400,
              reason: `Unsupported trust tier: ${String(input.tier)}`,
            }),
          )
        }
        const ttlMs = input.ttlMs ?? defaultOtcTtlMs
        if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_OTC_TTL_MS) {
          return yield* Effect.fail(
            new AuthConfigurationError({
              httpStatus: 400,
              reason: `OTC ttlMs must be in (0, ${MAX_OTC_TTL_MS}]`,
            }),
          )
        }

        const now = input.nowMs ?? Date.now()
        evictExpiredOtcs(now)
        evictExpiredBearers(now)

        const rawCode = `smotc_${randomHex(32)}`
        const codeDigest = yield* Effect.promise(() => sha256Hex(rawCode))
        const otcId = `otc_${++otcSeq}_${randomHex(6)}`
        const expiresAtMs = now + ttlMs
        const requestedScopes = [...input.scopes]

        otcByDigest.set(codeDigest, {
          otcId,
          codeDigest,
          issuer: input.issuer.trim(),
          tenant: input.tenant.trim(),
          tier: input.tier,
          requestedScopes,
          issuedAtMs: now,
          expiresAtMs,
          redeemedAtMs: undefined,
        })
        evictExpiredOtcs(now, codeDigest)

        return {
          otcId,
          code: rawCode,
          codeDigest,
          issuer: input.issuer.trim(),
          tenant: input.tenant.trim(),
          tier: input.tier,
          scopes: sanitizeMcpScopes(input.tier, requestedScopes),
          issuedAtMs: now,
          expiresAtMs,
        }
      }),

    redeemOtc: (rawCode, nowMs) =>
      Effect.gen(function* () {
        const now = nowMs ?? Date.now()
        if (typeof rawCode !== "string" || !rawCode.startsWith("smotc_") || rawCode.length < 16) {
          evictExpiredOtcs(now)
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new OtcInvalidError({ httpStatus: 401, reason: "Malformed or missing single-use OTC" }),
          )
        }
        const codeDigest = yield* Effect.promise(() => sha256Hex(rawCode))
        const record = otcByDigest.get(codeDigest)
        if (record === undefined) {
          evictExpiredOtcs(now)
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new OtcInvalidError({ httpStatus: 401, reason: "Unknown single-use OTC" }),
          )
        }

        // Atomic single-use transition before any subsequent await so concurrent redemptions
        // deterministically fail with 409 Conflict.
        if (record.redeemedAtMs !== undefined) {
          evictExpiredOtcs(now, codeDigest)
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new OtcReplayError({
              httpStatus: 409,
              otcId: record.otcId,
              redeemedAtMs: record.redeemedAtMs,
              reason: `Single-use OTC ${record.otcId} has already been redeemed`,
            }),
          )
        }
        if (now > record.expiresAtMs) {
          evictExpiredOtcs(now, codeDigest)
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new OtcExpiredError({
              httpStatus: 401,
              otcId: record.otcId,
              expiresAtMs: record.expiresAtMs,
              nowMs: now,
              reason: `Single-use OTC ${record.otcId} expired`,
            }),
          )
        }
        record.redeemedAtMs = now
        evictExpiredOtcs(now, codeDigest)
        evictExpiredBearers(now)

        const effectiveScopes = sanitizeMcpScopes(record.tier, record.requestedScopes)
        const rawToken = `sme_${randomHex(32)}`
        const tokenDigest = yield* Effect.promise(() => sha256Hex(rawToken))
        const tokenId = `tok_${++tokenSeq}_${randomHex(6)}`
        const expiresAtMs = now + bearerTtlMs

        const stored: StoredBearerRecord = {
          tokenId,
          tokenDigest,
          issuer: record.issuer,
          tenant: record.tenant,
          tier: record.tier,
          scopes: effectiveScopes,
          issuedAtMs: now,
          expiresAtMs,
          parentTokenId: undefined,
          delegationDepth: 0,
          revoked: false,
        }
        bearerByDigest.set(tokenDigest, stored)
        bearerById.set(tokenId, stored)
        evictExpiredBearers(now, tokenDigest)

        return {
          tokenId,
          token: rawToken,
          tokenDigest,
          issuer: stored.issuer,
          tenant: stored.tenant,
          tier: stored.tier,
          scopes: stored.scopes,
          issuedAtMs: stored.issuedAtMs,
          expiresAtMs: stored.expiresAtMs,
          delegationDepth: stored.delegationDepth,
        }
      }),

    delegateToken: (parentRawToken, requestedScopes, ttlMs, nowMs) =>
      Effect.gen(function* () {
        if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
          return yield* Effect.fail(
            new AuthConfigurationError({
              httpStatus: 400,
              reason: "Delegated token ttlMs must be a positive finite number",
            }),
          )
        }
        if (typeof parentRawToken !== "string" || !parentRawToken.startsWith("sme_")) {
          return yield* Effect.fail(
            new BearerInvalidError({ httpStatus: 401, reason: "Invalid parent bearer token format" }),
          )
        }

        const now = nowMs ?? Date.now()
        const parentDigest = yield* Effect.promise(() => sha256Hex(parentRawToken))
        const parent = bearerByDigest.get(parentDigest)
        if (parent === undefined) {
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new BearerInvalidError({ httpStatus: 401, reason: "Unknown parent bearer token" }),
          )
        }
        if (isRevokedInChain(parent)) {
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new BearerRevokedError({
              httpStatus: 401,
              tokenId: parent.tokenId,
              reason: `Parent token ${parent.tokenId} has been revoked`,
            }),
          )
        }
        if (now > parent.expiresAtMs) {
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new BearerExpiredError({
              httpStatus: 401,
              tokenId: parent.tokenId,
              expiresAtMs: parent.expiresAtMs,
              nowMs: now,
              reason: `Parent token ${parent.tokenId} is expired`,
            }),
          )
        }

        const nextDepth = parent.delegationDepth + 1
        if (nextDepth > maxDelegationDepth) {
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new DelegationDepthExceededError({
              httpStatus: 403,
              parentTokenId: parent.tokenId,
              delegationDepth: nextDepth,
              maxDelegationDepth,
              reason: `Delegation depth ${nextDepth} exceeds maximum of ${maxDelegationDepth}`,
            }),
          )
        }

        // Exact Lean 4 alignment (`formal/StaxFormal/McpAuth.lean`):
        // Reject any requested expiry exceeding `parent.expiresAtMs` rather than silently clamping.
        const requestedExpiresAtMs = now + ttlMs
        if (requestedExpiresAtMs > parent.expiresAtMs) {
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new DelegationExpiryExceededError({
              httpStatus: 403,
              parentTokenId: parent.tokenId,
              requestedExpiresAtMs,
              parentExpiresAtMs: parent.expiresAtMs,
              reason: `Delegated expiry ${requestedExpiresAtMs} exceeds parent token expiry ${parent.expiresAtMs}`,
            }),
          )
        }

        const parentScopeSet = new Set(parent.scopes)
        const normalizedRequested: Array<string> = []
        for (const rawScope of requestedScopes) {
          if (typeof rawScope !== "string") {
            return yield* Effect.fail(
              new ScopeEscalationError({
                httpStatus: 403,
                requestedScopes: [],
                allowedScopes: parent.scopes,
                reason: "Requested delegation scope must be a string",
              }),
            )
          }
          const norm = normalizeScope(rawScope)
          if (norm.length === 0) continue
          if (!parentScopeSet.has(norm)) {
            return yield* Effect.fail(
              new ScopeEscalationError({
                httpStatus: 403,
                requestedScopes: [norm],
                allowedScopes: parent.scopes,
                reason: `Delegation scope "${norm}" exceeds parent token scopes`,
              }),
            )
          }
          normalizedRequested.push(norm)
        }

        const delegatedScopes = sanitizeMcpScopes(parent.tier, normalizedRequested)
        for (const s of delegatedScopes) {
          if (!parentScopeSet.has(s)) {
            return yield* Effect.fail(
              new ScopeEscalationError({
                httpStatus: 403,
                requestedScopes: delegatedScopes,
                allowedScopes: parent.scopes,
                reason: `Delegated scope "${s}" is not present in parent token`,
              }),
            )
          }
        }

        evictExpiredBearers(now)

        const rawChildToken = `sme_${randomHex(32)}`
        const childDigest = yield* Effect.promise(() => sha256Hex(rawChildToken))
        const childId = `tok_${++tokenSeq}_${randomHex(6)}`

        const stored: StoredBearerRecord = {
          tokenId: childId,
          tokenDigest: childDigest,
          issuer: parent.issuer,
          tenant: parent.tenant,
          tier: parent.tier,
          scopes: delegatedScopes,
          issuedAtMs: now,
          expiresAtMs: requestedExpiresAtMs,
          parentTokenId: parent.tokenId,
          delegationDepth: nextDepth,
          revoked: false,
        }
        bearerByDigest.set(childDigest, stored)
        bearerById.set(childId, stored)
        evictExpiredBearers(now, childDigest)

        return {
          tokenId: childId,
          token: rawChildToken,
          tokenDigest: childDigest,
          issuer: stored.issuer,
          tenant: stored.tenant,
          tier: stored.tier,
          scopes: stored.scopes,
          issuedAtMs: stored.issuedAtMs,
          expiresAtMs: stored.expiresAtMs,
          parentTokenId: parent.tokenId,
          delegationDepth: stored.delegationDepth,
        }
      }),

    verifyBearer: (rawToken, requiredScope, nowMs) =>
      Effect.gen(function* () {
        const now = nowMs ?? Date.now()
        if (typeof rawToken !== "string" || !rawToken.startsWith("sme_") || rawToken.length < 16) {
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new BearerInvalidError({ httpStatus: 401, reason: "Malformed or missing Bearer token" }),
          )
        }
        const digest = yield* Effect.promise(() => sha256Hex(rawToken))
        const record = bearerByDigest.get(digest)
        if (record === undefined) {
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new BearerInvalidError({ httpStatus: 401, reason: "Unknown Bearer token" }),
          )
        }
        if (isRevokedInChain(record)) {
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new BearerRevokedError({
              httpStatus: 401,
              tokenId: record.tokenId,
              reason: `Bearer token ${record.tokenId} has been revoked`,
            }),
          )
        }
        if (now > record.expiresAtMs) {
          evictExpiredBearers(now)
          return yield* Effect.fail(
            new BearerExpiredError({
              httpStatus: 401,
              tokenId: record.tokenId,
              expiresAtMs: record.expiresAtMs,
              nowMs: now,
              reason: `Bearer token ${record.tokenId} has expired`,
            }),
          )
        }

        evictExpiredBearers(now)

        if (requiredScope !== undefined) {
          const normalizedRequired = normalizeScope(requiredScope)
          if (normalizedRequired === PERSON_ONLY_SCOPE || !record.scopes.includes(normalizedRequired)) {
            return yield* Effect.fail(
              new ScopeEscalationError({
                httpStatus: 403,
                requestedScopes: [normalizedRequired],
                allowedScopes: record.scopes,
                reason: `Bearer token ${record.tokenId} lacks required scope "${normalizedRequired}"`,
              }),
            )
          }
        }

        return {
          tokenId: record.tokenId,
          issuer: record.issuer,
          tenant: record.tenant,
          tier: record.tier,
          scopes: record.scopes,
          issuedAtMs: record.issuedAtMs,
          expiresAtMs: record.expiresAtMs,
          ...(record.parentTokenId !== undefined ? { parentTokenId: record.parentTokenId } : {}),
          delegationDepth: record.delegationDepth,
        }
      }),

    revokeToken: (tokenId) =>
      Effect.sync(() => {
        const record = bearerById.get(tokenId)
        if (record === undefined) return false
        record.revoked = true
        for (const candidate of bearerById.values()) {
          if (!candidate.revoked && isRevokedInChain(candidate)) {
            candidate.revoked = true
          }
        }
        return true
      }),

    stats: () => ({
      otcCount: otcByDigest.size,
      bearerCount: bearerByDigest.size,
    }),
  }
}

export const McpAuthServiceMemory: Layer.Layer<McpAuthService> = Layer.sync(McpAuthService, () =>
  makeMcpAuthService(),
)
