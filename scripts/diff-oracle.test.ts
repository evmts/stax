import { beforeAll, describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { Effect, Exit } from "effect"
import {
  ALL_CAPABILITIES,
  PersonOnlyViolationError,
  type AppManifest,
  type Capability,
  type NodeMode,
} from "../packages/core/src/index.ts"
import {
  canonicalManifestJson,
  computeSri,
  sealManifest,
  verifyManifest,
  verifyResourceBytes,
  type SriAlgorithm,
} from "../packages/integrity/src/index.ts"
import {
  EpochStateCache,
  formatImmutableCacheKey,
  routeNodeRead,
  type NodeReadRequest,
} from "../packages/node/src/index.ts"
import {
  intersectCapabilities,
  makeInMemorySyncService,
  requireCapability,
} from "../packages/services/src/index.ts"
import {
  openSqliteSyncStore,
  stableStringify,
  type SqliteSyncSnapshot,
} from "../packages/services/src/sqlite-sync.ts"
import {
  BUILTIN_FLOWS,
  createStaxMcpServer,
  makeMcpAuthService,
  sanitizeMcpScopes,
  type McpTrustTier,
} from "../packages/mcp/src/index.ts"

const REPO_ROOT = resolve(import.meta.dir, "..")
const ORACLE_BIN = resolve(REPO_ROOT, "formal/.lake/build/bin/stax-oracle")

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (Mulberry32)
// ---------------------------------------------------------------------------

class Rng {
  private state: number

  constructor(seed: number) {
    this.state = seed >>> 0
  }

  nextU32(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return (t ^ (t >>> 14)) >>> 0
  }

  int(min: number, maxInclusive: number): number {
    const span = maxInclusive - min + 1
    return min + (this.nextU32() % span)
  }

  bool(probTrue = 0.5): boolean {
    return this.nextU32() / 0x1_0000_0000 < probTrue
  }

  pick<T>(items: ReadonlyArray<T>): T {
    return items[this.nextU32() % items.length]!
  }
}

// ---------------------------------------------------------------------------
// Batch Collector + Single-Subprocess Native Lean 4 Oracle Executor
// ---------------------------------------------------------------------------

interface VectorCheck {
  readonly domain: "integrity" | "capability" | "router" | "sync" | "vault" | "auth"
  readonly label: string
  readonly command: string
  readonly expected: string
  readonly isVector: boolean
}

function runOracleBatch(commands: ReadonlyArray<string>): {
  readonly outputs: ReadonlyArray<string>
  readonly elapsedMs: number
} {
  if (!existsSync(ORACLE_BIN)) {
    throw new Error(`Compiled Lean 4 oracle binary not found at ${ORACLE_BIN}. Run lake --dir formal build stax-oracle first.`)
  }
  const stdinBytes = Buffer.from(`${commands.join("\n")}\n`, "utf8")
  const start = performance.now()
  const proc = Bun.spawnSync([ORACLE_BIN, "batch"], {
    stdin: stdinBytes,
    stdout: "pipe",
    stderr: "pipe",
  })
  const elapsedMs = performance.now() - start
  if (proc.exitCode !== 0) {
    const stderr = Buffer.from(proc.stderr).toString("utf8")
    throw new Error(`stax-oracle exited with code ${proc.exitCode}: ${stderr}`)
  }
  const stdout = Buffer.from(proc.stdout).toString("utf8")
  const outputs = stdout.split("\n").filter((l) => l.length > 0)
  if (outputs.length !== commands.length) {
    throw new Error(
      `stax-oracle output line count mismatch: expected ${commands.length}, got ${outputs.length}`,
    )
  }
  return { outputs, elapsedMs }
}

// ---------------------------------------------------------------------------
// Reference Mirrors for Stateful Formal Models (Vault, SyncJournal, McpAuth)
// ---------------------------------------------------------------------------

interface TsReservation {
  readonly account: number
  readonly asset: number
  readonly maxAmount: number
  settledAmount: number
  readonly expiry: number
  readonly claimWindowEnd: number
  closed: boolean
}

class TsBillingVault {
  private readonly free = new Map<string, number>()
  private readonly reserved = new Map<string, number>()
  private readonly totalFree = new Map<number, number>()
  private readonly totalReserved = new Map<number, number>()
  private readonly claimable = new Map<number, number>()
  private readonly paidHistory = new Set<number>()
  private readonly enterprise: Set<number>
  private readonly supportedAssets: Set<number>
  private readonly reservations = new Map<number, TsReservation>()

  constructor(supportedAssets: ReadonlyArray<number>, enterprises: ReadonlyArray<number>) {
    this.supportedAssets = new Set(supportedAssets)
    this.enterprise = new Set(enterprises)
  }

  private k(acct: number, asset: number): string {
    return `${acct}:${asset}`
  }

  getFree(acct: number, asset: number): number {
    return this.free.get(this.k(acct, asset)) ?? 0
  }

  getReserved(acct: number, asset: number): number {
    return this.reserved.get(this.k(acct, asset)) ?? 0
  }

  getTotalFree(asset: number): number {
    return this.totalFree.get(asset) ?? 0
  }

  getTotalReserved(asset: number): number {
    return this.totalReserved.get(asset) ?? 0
  }

  getClaimable(asset: number): number {
    return this.claimable.get(asset) ?? 0
  }

  standingOf(acct: number): number {
    if (this.enterprise.has(acct)) return 2
    if (this.paidHistory.has(acct)) return 1
    return 0
  }

  metrics(acct: number, asset: number): string {
    const f = this.getFree(acct, asset)
    const r = this.getReserved(acct, asset)
    const tf = this.getTotalFree(asset)
    const tr = this.getTotalReserved(asset)
    const cl = this.getClaimable(asset)
    const tot = tf + tr + cl
    const st = this.standingOf(acct)
    return `${f}\t${r}\t${tf}\t${tr}\t${cl}\t${tot}\t${st}`
  }

  deposit(acct: number, asset: number, amount: number): string {
    if (!this.supportedAssets.has(asset)) return "err:unsupportedAsset"
    if (amount === 0) return "err:zeroAmount"
    this.free.set(this.k(acct, asset), this.getFree(acct, asset) + amount)
    this.totalFree.set(asset, this.getTotalFree(asset) + amount)
    this.paidHistory.add(acct)
    return `ok\t${this.metrics(acct, asset)}`
  }

  withdraw(acct: number, asset: number, amount: number): string {
    if (amount === 0) return "err:zeroAmount"
    if (amount > this.getFree(acct, asset) || amount > this.getTotalFree(asset)) {
      return "err:insufficientFreeBalance"
    }
    this.free.set(this.k(acct, asset), this.getFree(acct, asset) - amount)
    this.totalFree.set(asset, this.getTotalFree(asset) - amount)
    return `ok\t${this.metrics(acct, asset)}`
  }

  openReservation(
    resId: number,
    acct: number,
    asset: number,
    maxAmount: number,
    expiry: number,
    claimWindow: number,
    now: number,
  ): string {
    if (!this.supportedAssets.has(asset)) return "err:unsupportedAsset"
    if (maxAmount === 0) return "err:zeroAmount"
    if (claimWindow < 300) return "err:claimWindowTooShort"
    if (expiry < now + 300) return "err:invalidExpiry"
    if (this.reservations.has(resId)) return "err:reservationAlreadyExists"
    if (maxAmount > this.getFree(acct, asset) || maxAmount > this.getTotalFree(asset)) {
      return "err:insufficientFreeBalance"
    }
    this.free.set(this.k(acct, asset), this.getFree(acct, asset) - maxAmount)
    this.reserved.set(this.k(acct, asset), this.getReserved(acct, asset) + maxAmount)
    this.totalFree.set(asset, this.getTotalFree(asset) - maxAmount)
    this.totalReserved.set(asset, this.getTotalReserved(asset) + maxAmount)
    this.paidHistory.add(acct)
    this.reservations.set(resId, {
      account: acct,
      asset,
      maxAmount,
      settledAmount: 0,
      expiry,
      claimWindowEnd: expiry + claimWindow,
      closed: false,
    })
    return `ok\t${this.metrics(acct, asset)}`
  }

  settleCumulative(
    resId: number,
    newCumulative: number,
    now: number,
    reportAcct: number,
    reportAsset: number,
  ): string {
    const r = this.reservations.get(resId)
    if (!r) return "err:reservationNotFound"
    if (r.closed) return "err:reservationAlreadyClosed"
    if (now > r.claimWindowEnd) return "err:claimWindowClosed"
    if (newCumulative > r.maxAmount) return "err:exceedsReservationMax"
    if (newCumulative < r.settledAmount) return "err:nonMonotonicSettlement"
    if (newCumulative === r.settledAmount) {
      return `ok\t0\t${this.metrics(reportAcct, reportAsset)}`
    }
    const delta = newCumulative - r.settledAmount
    if (delta > this.getReserved(r.account, r.asset) || delta > this.getTotalReserved(r.asset)) {
      return "err:insufficientReservedBalance"
    }
    r.settledAmount = newCumulative
    this.reserved.set(this.k(r.account, r.asset), this.getReserved(r.account, r.asset) - delta)
    this.totalReserved.set(r.asset, this.getTotalReserved(r.asset) - delta)
    this.claimable.set(r.asset, this.getClaimable(r.asset) + delta)
    return `ok\t${delta}\t${this.metrics(reportAcct, reportAsset)}`
  }

  closeReservation(
    resId: number,
    isOperator: boolean,
    now: number,
    reportAcct: number,
    reportAsset: number,
  ): string {
    const r = this.reservations.get(resId)
    if (!r) return "err:reservationNotFound"
    if (r.closed) return "err:reservationAlreadyClosed"
    if (!isOperator && now <= r.claimWindowEnd) return "err:claimWindowStillOpen"
    if (r.settledAmount > r.maxAmount) return "err:insufficientReservedBalance"
    const refunded = r.maxAmount - r.settledAmount
    if (refunded > this.getReserved(r.account, r.asset) || refunded > this.getTotalReserved(r.asset)) {
      return "err:insufficientReservedBalance"
    }
    r.closed = true
    this.free.set(this.k(r.account, r.asset), this.getFree(r.account, r.asset) + refunded)
    this.reserved.set(this.k(r.account, r.asset), this.getReserved(r.account, r.asset) - refunded)
    this.totalFree.set(r.asset, this.getTotalFree(r.asset) + refunded)
    this.totalReserved.set(r.asset, this.getTotalReserved(r.asset) - refunded)
    return `ok\t${refunded}\t${this.metrics(reportAcct, reportAsset)}`
  }
}

interface TsFrame {
  readonly cursor: number
  readonly generation: number
  readonly blockHash: string
  readonly operationId: string
  readonly payload: string
}

function extractFailTag(exit: Exit.Exit<unknown, unknown>): string | undefined {
  if (Exit.isSuccess(exit)) return undefined
  const reason = exit.cause.reasons[0]
  if (reason && reason._tag === "Fail") {
    return (reason.error as { _tag?: string } | undefined)?._tag
  }
  return undefined
}

type TrustTier = "trusted_maintainer" | "trusted_sandbox" | "untrusted_contributor"
type McpScope =
  | "wiki_read"
  | "history_read"
  | "build_read"
  | "cache_write"
  | "artifact_write"
  | "person_only"

const ALL_TIERS: ReadonlyArray<TrustTier> = [
  "trusted_maintainer",
  "trusted_sandbox",
  "untrusted_contributor",
]

const ALL_MCP_SCOPES: ReadonlyArray<McpScope> = [
  "wiki_read",
  "history_read",
  "build_read",
  "cache_write",
  "artifact_write",
  "person_only",
]

function isTrustedTier(tier: TrustTier): boolean {
  return tier === "trusted_maintainer" || tier === "trusted_sandbox"
}

function sanitizeScopesTs(tier: TrustTier, scopes: ReadonlyArray<McpScope>): Array<McpScope> {
  return scopes.filter((sc) => {
    if (sc === "person_only") return false
    if (sc === "cache_write" || sc === "artifact_write") return isTrustedTier(tier)
    return true
  })
}

function narrowTierTs(parent: TrustTier, requested: TrustTier): TrustTier {
  if (parent === "untrusted_contributor") return "untrusted_contributor"
  if (parent === "trusted_sandbox" && requested === "trusted_maintainer") return "trusted_sandbox"
  return requested
}

interface TsOtcRecord {
  readonly otcHash: string
  readonly issuer: string
  readonly tenant: string
  readonly scopes: ReadonlyArray<McpScope>
  readonly tier: TrustTier
  readonly expiresAt: number
  redeemed: boolean
}

interface TsSessionToken {
  readonly tokenId: string
  readonly issuer: string
  readonly tenant: string
  readonly scopes: ReadonlyArray<McpScope>
  readonly tier: TrustTier
  readonly expiresAt: number
  readonly ancestors: ReadonlyArray<string>
  revoked: boolean
}

class TsMcpAuth {
  private readonly otcs: Array<TsOtcRecord> = []
  private readonly tokens: Array<TsSessionToken> = []

  getTokenScopes(tokenId: string): ReadonlyArray<McpScope> | undefined {
    return this.tokens.find((t) => t.tokenId === tokenId)?.scopes
  }

  mint(
    isMaintainer: boolean,
    otcHash: string,
    issuer: string,
    tenant: string,
    tier: TrustTier,
    scopes: ReadonlyArray<McpScope>,
    expiresAt: number,
  ): string {
    if (isTrustedTier(tier) && !isMaintainer) {
      return `err:notMaintainer\t${this.otcs.length}\t${this.tokens.length}`
    }
    if (this.otcs.some((r) => r.otcHash === otcHash)) {
      return `err:otcAlreadyExists\t${this.otcs.length}\t${this.tokens.length}`
    }
    this.otcs.unshift({
      otcHash,
      issuer,
      tenant,
      scopes: sanitizeScopesTs(tier, scopes),
      tier,
      expiresAt,
      redeemed: false,
    })
    return `ok\t${this.otcs.length}\t${this.tokens.length}`
  }

  redeem(otcHash: string, tokenId: string, now: number, tokenExpiresAt: number): string {
    const rec = this.otcs.find((r) => r.otcHash === otcHash)
    if (!rec) return "err:unknownOtc"
    if (rec.redeemed) return "err:alreadyRedeemed"
    if (now > rec.expiresAt) return "err:expired"
    for (const item of this.otcs) {
      if (item.otcHash === otcHash) item.redeemed = true
    }
    const tok: TsSessionToken = {
      tokenId,
      issuer: rec.issuer,
      tenant: rec.tenant,
      scopes: sanitizeScopesTs(rec.tier, rec.scopes),
      tier: rec.tier,
      expiresAt: tokenExpiresAt,
      ancestors: [],
      revoked: false,
    }
    this.tokens.unshift(tok)
    return `ok\t${tok.tier}\t${tok.tenant}\t${tok.expiresAt}\t${tok.scopes.join(",")}`
  }

  delegate(
    parentTokenId: string,
    childTokenId: string,
    reqScopes: ReadonlyArray<McpScope>,
    reqTier: TrustTier,
    reqExp: number,
    now: number,
  ): string {
    const parent = this.tokens.find((t) => t.tokenId === parentTokenId)
    if (!parent) return "err:unknownToken"
    if (parent.revoked) return "err:revoked"
    if (now > parent.expiresAt) return "err:expired"
    if (reqExp > parent.expiresAt) return "err:delegationExpiryExceeded"
    if (reqScopes.some((sc) => !parent.scopes.includes(sc))) {
      return "err:scopeEscalation"
    }
    const childTier = narrowTierTs(parent.tier, reqTier)
    const narrowed = sanitizeScopesTs(childTier, reqScopes)
    const child: TsSessionToken = {
      tokenId: childTokenId,
      issuer: parent.issuer,
      tenant: parent.tenant,
      scopes: narrowed,
      tier: childTier,
      expiresAt: reqExp,
      ancestors: [parent.tokenId, ...parent.ancestors],
      revoked: false,
    }
    this.tokens.unshift(child)
    return `ok\t${child.tier}\t${child.tenant}\t${child.expiresAt}\t${child.scopes.join(",")}`
  }

  revoke(tokenId: string): string {
    for (const t of this.tokens) {
      if (t.tokenId === tokenId || t.ancestors.includes(tokenId)) {
        t.revoked = true
      }
    }
    return "ok"
  }

  authorize(tokenId: string, required: McpScope, now: number): string {
    if (required === "person_only") return "err:personOnlyDenied"
    const tok = this.tokens.find((t) => t.tokenId === tokenId)
    if (!tok) return "err:unknownToken"
    if (tok.revoked) return "err:revoked"
    if (now > tok.expiresAt) return "err:expired"
    if ((required === "cache_write" || required === "artifact_write") && !isTrustedTier(tok.tier)) {
      return "err:untrustedDenied"
    }
    if (tok.scopes.includes(required)) {
      return `ok\t${tok.issuer}\t${tok.tenant}\t${tok.tier}`
    }
    return "err:scopeDenied"
  }
}

// ---------------------------------------------------------------------------
// Build All 2,860+ Randomized Deterministic-Seed Vectors & Run One Native Batch
// ---------------------------------------------------------------------------

interface SuiteExecution {
  readonly checks: ReadonlyArray<VectorCheck>
  readonly outputs: ReadonlyArray<string>
  readonly elapsedMs: number
  readonly totalVectors: number
  readonly reorgEquivalencePairs: ReadonlyArray<{ readonly reorgIdx: number; readonly freshIdx: number; readonly label: string }>
}

const enc = new TextEncoder()

async function buildAndExecuteSuite(): Promise<SuiteExecution> {
  const rng = new Rng(0x57a8_2026)
  const checks: Array<VectorCheck> = []
  const reorgEquivalencePairs: Array<{ readonly reorgIdx: number; readonly freshIdx: number; readonly label: string }> = []

  const push = (
    domain: VectorCheck["domain"],
    label: string,
    command: string,
    expected: string,
    isVector = true,
  ): number => {
    const idx = checks.length
    checks.push({ domain, label, command, expected, isVector })
    return idx
  }

  // =========================================================================
  // 1. @stax/integrity — 320 randomized Web Crypto SRI manifest/resource vectors
  // =========================================================================
  const algs: ReadonlyArray<SriAlgorithm> = ["sha256", "sha384", "sha512"]
  for (let mIdx = 0; mIdx < 16; mIdx++) {
    const alg = algs[mIdx % algs.length]!
    const appName = `stax-app-${mIdx}`
    const fileCount = rng.int(2, 5)
    const files: Record<string, string> = {
      "/index.html": `<!doctype html><h1>${appName}-${rng.nextU32()}</h1>`,
    }
    const paths = ["/index.html"]
    for (let f = 1; f < fileCount; f++) {
      const p = `/assets/mod-${f}.js`
      files[p] = `export const id_${f} = ${rng.nextU32()};`
      paths.push(p)
    }

    const sealed = await sealManifest(files, {
      appName,
      appVersion: `1.${mIdx}.0`,
      capabilities: ["node:read"],
      algorithm: alg,
    })

    const resKvStr = Object.entries(sealed.manifest.resources)
      .map(([k, v]) => `${k}~${v}`)
      .join("|")

    // 6 manifest verification vectors per manifest (96 total)
    for (let v = 0; v < 6; v++) {
      let manifest: AppManifest = sealed.manifest
      let expectedApp = appName
      let expectedIntegrity = sealed.manifestIntegrity

      if (v === 1) {
        expectedApp = `wrong-app-${mIdx}`
      } else if (v === 2) {
        expectedIntegrity = await computeSri(`tampered-manifest-${mIdx}-${rng.nextU32()}`, alg)
      } else if (v === 3) {
        manifest = { ...sealed.manifest, appName: `spoofed-${mIdx}` }
      } else if (v === 4) {
        manifest = { ...sealed.manifest, appVersion: `9.${mIdx}.9` }
      } else if (v === 5) {
        if (rng.bool(0.5)) expectedApp = `alt-${rng.int(1, 9)}`
        if (rng.bool(0.5)) expectedIntegrity = await computeSri(`rand-${rng.nextU32()}`, alg)
      }

      const actualCanonicalDigest = await computeSri(canonicalManifestJson(manifest), alg)
      const exit = await Effect.runPromiseExit(
        verifyManifest(manifest, expectedApp, expectedIntegrity),
      )

      let tsVerdict: string
      if (Exit.isSuccess(exit)) {
        tsVerdict = "ok"
      } else {
        const err = exit.cause.reasons[0]
        const failure = err && err._tag === "Fail" ? (err.error as { _tag: string; expectedAppName?: string; actualAppName?: string }) : undefined
        if (failure?._tag === "SelfClaimMismatchError") {
          tsVerdict =
            failure.expectedAppName !== failure.actualAppName
              ? "err:selfClaimMismatch"
              : "err:manifestDigestMismatch"
        } else {
          tsVerdict = "err:other"
        }
      }

      push(
        "integrity",
        `manifest-${mIdx}-${v}`,
        `integrity\tmanifest\t${manifest.appName}\t${actualCanonicalDigest}\t${expectedApp}\t${expectedIntegrity}`,
        tsVerdict,
      )
    }

    // 14 resource verification vectors per manifest (224 total)
    for (let r = 0; r < 14; r++) {
      const mode = r % 4
      let reqPath: string
      let rawBytes: Uint8Array
      if (mode === 0) {
        // Exact match on listed path
        reqPath = rng.pick(paths)
        rawBytes = enc.encode(files[reqPath]!)
      } else if (mode === 1) {
        // Valid listed path without leading slash (testing normalization)
        const base = rng.pick(paths)
        reqPath = base.slice(1)
        rawBytes = enc.encode(files[base]!)
      } else if (mode === 2) {
        // Tampered payload on listed path
        reqPath = rng.pick(paths)
        rawBytes = enc.encode(`${files[reqPath]!}/*tampered-${rng.nextU32()}*/`)
      } else {
        // Unlisted path
        reqPath = `/unlisted/file-${rng.int(100, 999)}.js`
        rawBytes = enc.encode(`unlisted-${rng.nextU32()}`)
      }

      const normalizedPath = reqPath.startsWith("/") ? reqPath : `/${reqPath}`
      const actualDigest = await computeSri(rawBytes, alg)
      const exit = await Effect.runPromiseExit(
        verifyResourceBytes(sealed.manifest, reqPath, rawBytes),
      )

      let tsVerdict: string
      if (Exit.isSuccess(exit)) {
        tsVerdict = "ok"
      } else {
        const err = exit.cause.reasons[0]
        const failure = err && err._tag === "Fail" ? (err.error as { _tag: string }) : undefined
        if (failure?._tag === "UnlistedResourceError") {
          tsVerdict = "err:unlistedResource"
        } else if (failure?._tag === "IntegrityMismatchError") {
          tsVerdict = "err:digestMismatch"
        } else {
          tsVerdict = "err:other"
        }
      }

      push(
        "integrity",
        `resource-${mIdx}-${r}`,
        `integrity\tresource\t${appName}\t${resKvStr}\t${normalizedPath}\t${actualDigest}`,
        tsVerdict,
      )
    }
  }

  // =========================================================================
  // 2. @stax/services Capabilities + @stax/mcp personOnly — 440 vectors
  // =========================================================================
  for (let i = 0; i < 200; i++) {
    // Ensure sorted manifest without duplicates so Lean filter order matches TS sorted dedup order exactly!
    const manifestCaps = [...ALL_CAPABILITIES].filter(() => rng.bool(0.5)).sort() as Array<Capability>
    const userApproved = [...ALL_CAPABILITIES].filter(() => rng.bool(0.5)) as Array<Capability>
    const tsGranted = intersectCapabilities(manifestCaps, userApproved)

    // Cross-check requireCapability on a random capability
    const probe = rng.pick(ALL_CAPABILITIES)
    const reqExit = await Effect.runPromiseExit(requireCapability(tsGranted, probe))
    expect(Exit.isSuccess(reqExit)).toBe(manifestCaps.includes(probe) && userApproved.includes(probe))

    push(
      "capability",
      `intersect-${i}`,
      `capability\tintersect\t${manifestCaps.join(",")}\t${userApproved.join(",")}`,
      `ok\t${tsGranted.join(",")}`,
    )
  }

  for (let i = 0; i < 100; i++) {
    const manifestCaps = [...ALL_CAPABILITIES].filter(() => rng.bool(0.6)).sort() as Array<Capability>
    const userApproved = [...ALL_CAPABILITIES].filter(() => rng.bool(0.6)) as Array<Capability>
    const toRevoke = rng.pick(ALL_CAPABILITIES)
    const afterRevoke = intersectCapabilities(
      manifestCaps,
      userApproved.filter((c) => c !== toRevoke),
    )
    expect(afterRevoke.includes(toRevoke)).toBe(false)

    push(
      "capability",
      `revoke-${i}`,
      `capability\trevoke\t${manifestCaps.join(",")}\t${userApproved.join(",")}\t${toRevoke}`,
      `ok\t${afterRevoke.join(",")}`,
    )
  }

  const mcpServer = createStaxMcpServer({ workspaceRoot: REPO_ROOT })
  const testableFlows = BUILTIN_FLOWS.filter(
    (f) => f.name !== "wiki/read" && f.name !== "integrity/verify",
  )
  const flowInputs: Record<string, Record<string, unknown>> = {
    "wiki/index": {},
    "history/log": {},
    "greenfield/plan": { appName: "diff-app" },
    "node/read": { kind: "mutable_account", address: "0x1111111111111111111111111111111111111111" },
    "abi/decode": { calldata: "0x095ea7b30000000000000000000000002626664c2603336e57b271c5c0b26f421741e48100000000000000000000000000000000000000000000000000000000000f4240" },
    "abi/encode": { signature: "transfer(address to, uint256 amount)", args: ["0x1111111111111111111111111111111111111111", "1000000"] },
    "whatsabi/inspect": { bytecode: "0x63095ea7b3" },
    "chat/connect": { name: "Diff Oracle Agent", client: "mcp" },
    "chat/read": { afterSeq: 0, waitMs: 0 },
    "chat/send": { text: "hello from diff oracle" },
    "chat/disconnect": {},
    "app/inspect": { uri: "stax://0x1111111111111111111111111111111111111111/demo@1.0.0" },
    "wallet/approve": { txId: "t1" },
    "app/publish": { appName: "demo" },
    "view/maximize": { frameId: "f1" },
    "view/minimize": { frameId: "f1" },
  }

  for (let i = 0; i < 140; i++) {
    const flow = rng.pick(testableFlows)
    const trigger: "user" | "agent" = rng.bool(0.65) ? "agent" : "user"
    let tsVerdict = "ok"
    try {
      await mcpServer.callFlow(flow.name, flowInputs[flow.name] ?? {}, trigger)
    } catch (err) {
      if (err instanceof PersonOnlyViolationError) {
        tsVerdict = "err:personOnlyRejected"
      } else {
        throw err
      }
    }
    push(
      "capability",
      `mcp-authorize-${i}-${flow.name}-${trigger}`,
      `capability\tauthorize\t${flow.name}\t${flow.personOnly ? "1" : "0"}\t${trigger}`,
      tsVerdict,
    )
  }

  // =========================================================================
  // 3. @stax/node: 400 routeNodeRead + 220 EpochStateCache + ~400 hash-keyed cache vectors
  // =========================================================================
  const modes: ReadonlyArray<NodeMode> = ["trusted_local", "trusted_fork", "light_client"]
  const dummyAddr = "0x1111111111111111111111111111111111111111"

  for (let i = 0; i < 400; i++) {
    const mode = rng.pick(modes)
    const hasForkBlock = rng.bool(0.85)
    const forkBlockNum = hasForkBlock ? rng.pick([0, 1, 100, rng.int(50, 50_000_000)]) : undefined
    const epoch = rng.int(0, 20)
    const inImm = rng.bool(0.5)
    const inMut = rng.bool(0.5)
    const kindChoice = i % 5

    let req: NodeReadRequest
    let leanKind: string
    let leanArg = "none"

    if (kindChoice === 0) {
      // block_by_number around forkBlock boundary
      const fb = forkBlockNum ?? 0
      const delta = rng.pick([-5, -1, 0, 1, 2, rng.int(10, 500)])
      const bn = Math.max(0, fb + delta)
      req = { kind: "block_by_number", blockNumber: BigInt(bn) }
      leanKind = "block_by_number"
      leanArg = String(bn)
    } else if (kindChoice === 1) {
      // post_fork / historical explicit classification check
      const fb = forkBlockNum ?? 0
      const isPost = rng.bool(0.5)
      const bn = isPost ? fb + rng.int(1, 50) : Math.max(0, fb - rng.int(0, Math.min(fb, 50)))
      req = { kind: "block_by_number", blockNumber: BigInt(bn) }
      leanKind = isPost ? "post_fork_block" : "historical_block"
      leanArg = String(bn)
    } else if (kindChoice === 2) {
      // immutable_bytecode with optional deploy block
      const hasDeploy = rng.bool(0.7)
      const fb = forkBlockNum ?? 100
      const deployBlock = hasDeploy ? Math.max(0, fb + rng.pick([-10, 0, 1, 25])) : undefined
      req =
        deployBlock !== undefined
          ? { kind: "immutable_bytecode", address: dummyAddr, blockNumber: BigInt(deployBlock) }
          : { kind: "immutable_bytecode", address: dummyAddr }
      leanKind = "finalized_bytecode"
      leanArg = deployBlock !== undefined ? String(deployBlock) : "none"
    } else if (kindChoice === 3) {
      req = { kind: "mutable_account", address: dummyAddr }
      leanKind = "mutable_account"
    } else {
      req = { kind: "address_history", address: dummyAddr }
      leanKind = "address_history"
    }

    const routerState =
      forkBlockNum !== undefined
        ? {
            mode,
            forkBlockNumber: BigInt(forkBlockNum),
            epoch,
            inImmutableCache: inImm,
            inEpochCache: inMut,
          }
        : {
            mode,
            epoch,
            inImmutableCache: inImm,
            inEpochCache: inMut,
          }

    const tsTarget = routeNodeRead(req, routerState)

    // Assert key formal invariants directly on TS runtime too
    if (mode === "trusted_fork" && req.kind === "mutable_account") {
      expect(tsTarget).not.toBe("upstream_rpc")
      expect(tsTarget).not.toBe("minimal_indexer")
    }
    if (mode === "trusted_fork" && req.kind === "block_by_number" && req.blockNumber > BigInt(forkBlockNum ?? 0)) {
      expect(tsTarget).not.toBe("upstream_rpc")
    }
    if (mode === "light_client") {
      expect(tsTarget).not.toBe("fork_engine")
      expect(tsTarget).not.toBe("upstream_rpc")
    }

    const fbStr = forkBlockNum !== undefined ? String(forkBlockNum) : "none"
    push(
      "router",
      `route-${i}`,
      `router\troute\t${mode}\t${fbStr}\t${epoch}\t${inImm ? "1" : "0"}\t${inMut ? "1" : "0"}\t${leanKind}\t${leanArg}`,
      `ok\t${tsTarget}`,
    )
  }

  // 220 stateful EpochStateCache operations across 10 sessions
  const cacheKeys = ["code:a", "code:b", "block:10", "acct:1", "acct:2", "acct:3"]
  for (let s = 0; s < 10; s++) {
    const cache = new EpochStateCache()
    const immKeysPresent = new Set<string>()
    push("router", `cache-reset-${s}`, "router\treset", "ok\t0", false)

    for (let step = 0; step < 22; step++) {
      const op = rng.int(0, 4)
      const key = rng.pick(cacheKeys)
      if (op === 0) {
        const val = `imm_${s}_${step}`
        cache.setImmutable(key, val)
        immKeysPresent.add(key)
        push("router", `cache-${s}-${step}-setImm`, `router\tsetImm\t${key}\t${val}`, `ok\t${cache.epoch}`)
      } else if (op === 1) {
        const hit = cache.getImmutable(key)
        push("router", `cache-${s}-${step}-getImm`, `router\tgetImm\t${key}`, hit !== undefined ? `HIT:${hit}` : "MISS")
      } else if (op === 2) {
        const val = `mut_${s}_${step}`
        cache.setMutable(key, val)
        push("router", `cache-${s}-${step}-setMut`, `router\tsetMut\t${key}\t${val}`, `ok\t${cache.epoch}`)
      } else if (op === 3) {
        const hit = cache.getMutable(key)
        push("router", `cache-${s}-${step}-getMut`, `router\tgetMut\t${key}`, hit !== undefined ? `HIT:${hit}` : "MISS")
      } else {
        const nextEp = cache.advanceEpoch()
        push(
          "router",
          `cache-${s}-${step}-advance`,
          "router\tadvance",
          `ok\t${nextEp}\t${immKeysPresent.size}\t0`,
        )
      }
    }
  }

  // 3c. Hash-keyed immutable cache: formatImmutableCacheKey + EpochStateCache against
  // NodeRouter.immutableCacheKey + TwoTierCache. Each session has two heights with two
  // competing block hashes each, so most lookups probe a reorg: an entry written under one
  // hash, read back under the hash that replaced it at the same height.
  const hex64 = (): string => {
    let out = ""
    for (let k = 0; k < 64; k++) out += "0123456789abcdef"[rng.int(0, 15)]
    return out
  }
  const mixCase = (value: string): string => {
    let out = ""
    for (const ch of value) out += rng.bool(0.3) ? ch.toUpperCase() : ch
    return out
  }
  const keyChains = [1, 10, 8453, 84532]
  const keyAddrs = [
    "0x1111111111111111111111111111111111111111",
    "0x3333333333333333333333333333333333333333",
    "0x000000000000000000000000000000000c0ffee0",
  ]
  const invalidBlockIds = [
    "25000000",
    "0x17d7840",
    `0x${"00".repeat(32)}`,
    `0X${"00".repeat(32)}`,
    `0x${"a".repeat(63)}`,
    `0x${"b".repeat(65)}`,
    `0x${"zz".repeat(32)}`,
    "",
  ]
  for (let s = 0; s < 12; s++) {
    const cache = new EpochStateCache()
    const keysWritten = new Set<string>()
    const heights = [
      [`0x${hex64()}`, `0x${hex64()}`],
      [`0x${hex64()}`, `0x${hex64()}`],
    ]
    push("router", `hashkey-reset-${s}`, "router\treset", "ok\t0", false)
    for (let step = 0; step < 30; step++) {
      const chainId = rng.pick(keyChains)
      const address = mixCase(rng.pick(keyAddrs))
      const competing = rng.pick(heights)
      const pickHash = (): string => {
        if (rng.bool(0.12)) return rng.pick(invalidBlockIds)
        const h = rng.pick(competing)
        // `0X` is accepted because the key lowercases the whole hash before checking it.
        return rng.bool(0.1) ? `0X${h.slice(2).toUpperCase()}` : mixCase(h)
      }
      const hash = pickHash()
      const args = `${chainId}\t${hash}\t${address}`
      let key: string | undefined
      try {
        key = formatImmutableCacheKey(chainId, hash, address)
      } catch (err) {
        if (!(err instanceof Error)) throw err
        key = undefined
      }
      const op = rng.int(0, 4)
      if (op === 0) {
        push("router", `hashkey-${s}-${step}-key`, `router\tkey\t${args}`, key !== undefined ? `ok\t${key}` : "err:invalidBlockHash")
      } else if (op === 1) {
        const val = `code_${s}_${step}`
        if (key !== undefined) {
          cache.setImmutable(key, val)
          keysWritten.add(key)
        }
        push(
          "router",
          `hashkey-${s}-${step}-setImmAt`,
          `router\tsetImmAt\t${args}\t${val}`,
          key !== undefined ? `ok\t${cache.epoch}` : "err:invalidBlockHash",
        )
      } else if (op === 2 || op === 3) {
        // Reorg probe: write under one hash of a height, then read under its competitor.
        const [written, replacement] = rng.bool() ? competing : [competing[1]!, competing[0]!]
        const oldKey = formatImmutableCacheKey(chainId, written!, address)
        const newKey = formatImmutableCacheKey(chainId, replacement!, address)
        const before = cache.getImmutable(newKey)
        if (op === 2) {
          const val = `reorged_${s}_${step}`
          cache.setImmutable(oldKey, val)
          keysWritten.add(oldKey)
          push("router", `hashkey-${s}-${step}-reorg-set`, `router\tsetImmAt\t${chainId}\t${mixCase(written!)}\t${address}\t${val}`, `ok\t${cache.epoch}`)
        }
        const after = cache.getImmutable(newKey)
        // A write under the reorged-out hash never changes what the replacement hash reads.
        expect(after).toBe(before)
        push(
          "router",
          `hashkey-${s}-${step}-reorg-get`,
          `router\tgetImmAt\t${chainId}\t${mixCase(replacement!)}\t${address}`,
          after !== undefined ? `HIT:${after}` : "MISS",
        )
      } else {
        const hit = key !== undefined ? cache.getImmutable(key) : undefined
        push(
          "router",
          `hashkey-${s}-${step}-getImmAt`,
          `router\tgetImmAt\t${args}`,
          key === undefined ? "err:invalidBlockHash" : hit !== undefined ? `HIT:${hit}` : "MISS",
        )
      }
      if (rng.bool(0.1)) {
        const nextEp = cache.advanceEpoch()
        push("router", `hashkey-${s}-${step}-advance`, "router\tadvance", `ok\t${nextEp}\t${keysWritten.size}\t0`)
      }
    }
  }

  // =========================================================================
  // 4. @stax/services SyncService fencing + SyncJournal reorg/dedup — 540 vectors
  // =========================================================================
  // 4a. 240 vectors directly against real @stax/services makeInMemorySyncService
  for (let s = 0; s < 12; s++) {
    const svc = makeInMemorySyncService()
    const genesis = `0xgen_${s}`
    push("sync", `svc-reset-${s}`, `sync\treset\t${genesis}`, `ok\t0\t1\t${genesis}\t0\t0`, false)

    let lastHead = genesis
    const acceptedPayloads: Array<string> = []

    for (let step = 0; step < 20; step++) {
      const curState = Effect.runSync(svc.state())
      const mode = rng.int(0, 5)
      let cursor: number
      let generation: number

      if (mode === 0 || mode === 1) {
        // Valid next cursor in same generation
        cursor = curState.cursor + 1
        generation = curState.generation
      } else if (mode === 2) {
        // Stale generation (or bump then try stale)
        generation = Math.max(0, curState.generation - 1)
        cursor = curState.cursor + 1
      } else if (mode === 3) {
        // Backward or duplicate cursor in same generation
        generation = curState.generation
        cursor = rng.int(0, curState.cursor)
      } else if (mode === 4) {
        // Gap cursor in same generation
        generation = curState.generation
        cursor = curState.cursor + rng.int(2, 5)
      } else {
        // Higher generation: half monotonic cursor, half stale cursor
        generation = curState.generation + rng.int(1, 3)
        cursor = rng.bool(0.5) ? curState.cursor + rng.int(1, 3) : rng.int(0, curState.cursor)
      }

      const opId = `svc_${s}_${step}`
      const payload = `v_${s}_${step}`
      const bhash = `0xb_${s}_${step}`
      const exit = await Effect.runPromiseExit(
        svc.append({
          cursor,
          generation,
          actor: dummyAddr,
          payload: { val: payload },
          timestampMs: 1_700_000_000 + step,
        }),
      )

      const afterState = Effect.runSync(svc.state())
      let expected: string
      if (Exit.isSuccess(exit)) {
        lastHead = bhash
        acceptedPayloads.push(`${cursor}:${opId}:${payload}`)
        expected = `ok\t${afterState.cursor}\t${afterState.generation}\t${lastHead}\t${afterState.events.length}\t0\t${acceptedPayloads.join(",")}`
      } else {
        const errTag = generation < curState.generation ? "staleGeneration" : "nonMonotonicCursor"
        expected = `err:${errTag}\t${afterState.cursor}\t${afterState.generation}\t${lastHead}\t${afterState.events.length}\t0`
      }

      push(
        "sync",
        `svc-${s}-${step}`,
        `sync\tappend\t${cursor}\t${generation}\t${bhash}\t${opId}\t${payload}`,
        expected,
      )
    }
  }

  // 4b. 300+ vectors directly driving REAL @stax/services SqliteSyncStore (node:sqlite WAL/tx)
  //     for opId dedup, PayloadConflictError, PendingIntents, reorg rollback + replay == fresh genesis fold!
  const formatSqliteSummary = (snap: SqliteSyncSnapshot): string =>
    `${snap.meta.cursor}\t${snap.meta.generation}\t${snap.meta.tipBlockHash}\t${snap.events.length}\t${snap.pendingIntents.length}`
  const formatSqlitePayloads = (snap: SqliteSyncSnapshot): string =>
    snap.events.map((e) => `${e.cursor}:${e.operationId}:${String(e.payload.v ?? "")}`).join(",")

  for (let r = 0; r < 15; r++) {
    const genesis = `0xreorg_gen_${r}`
    const store = openSqliteSyncStore({ path: ":memory:", genesisBlockHash: genesis })
    const freshStore = openSqliteSyncStore({ path: ":memory:", genesisBlockHash: genesis })
    try {
      const initSnap = await Effect.runPromise(store.getSnapshot())
      push("sync", `reorg-reset-${r}`, `sync\treset\t${genesis}`, `ok\t${formatSqliteSummary(initSnap)}`, false)

      // Enqueue 2 local-first pending intents before chain advances
      for (let k = 0; k < 2; k++) {
        const iid = `int_${r}_${k}`
        const ipay = `intent_pay_${r}_${k}`
        await Effect.runPromise(
          store.enqueueIntent({
            intentId: iid,
            actor: dummyAddr,
            actionType: "write",
            payload: { v: ipay },
            createdAtMs: 1_700_000_000 + r * 100 + k,
          }),
        )
        const snap = await Effect.runPromise(store.getSnapshot())
        const intentIds = snap.pendingIntents.map((i) => i.intentId).join(",")
        push(
          "sync",
          `reorg-${r}-intent-${k}`,
          `sync\tintent\t${iid}\t${ipay}`,
          `ok\t${formatSqliteSummary(snap)}\t${intentIds}`,
        )
      }

      // Build canonical prefix (3..5 frames)
      const pfxLen = rng.int(3, 5)
      const pfx: Array<TsFrame> = []
      for (let c = 1; c <= pfxLen; c++) {
        const f: TsFrame = {
          cursor: c,
          generation: 1,
          blockHash: `0xpfx_${r}_${c}`,
          operationId: `op_pfx_${r}_${c}`,
          payload: `p_pfx_${r}_${c}`,
        }
        pfx.push(f)
        const res = await Effect.runPromise(
          store.appendEvent({
            operationId: f.operationId,
            generation: f.generation,
            blockHeight: f.cursor,
            blockHash: f.blockHash,
            actor: dummyAddr,
            payload: { v: f.payload, [`row_${c}`]: f.payload },
            timestampMs: 1_700_001_000 + c,
          }),
        )
        expect(res.applied).toBe(true)
        const snap = await Effect.runPromise(store.getSnapshot())
        push(
          "sync",
          `reorg-${r}-pfx-${c}`,
          `sync\tappend\t${f.cursor}\t${f.generation}\t${f.blockHash}\t${f.operationId}\t${f.payload}`,
          `ok\t${formatSqliteSummary(snap)}\t${formatSqlitePayloads(snap)}`,
        )
      }

      // Build orphaned fork suffix (2..3 frames)
      const oldLen = rng.int(2, 3)
      for (let k = 1; k <= oldLen; k++) {
        const c = pfxLen + k
        const f: TsFrame = {
          cursor: c,
          generation: 1,
          blockHash: `0xold_${r}_${c}`,
          operationId: `op_old_${r}_${c}`,
          payload: `p_old_${r}_${c}`,
        }
        const res = await Effect.runPromise(
          store.appendEvent({
            operationId: f.operationId,
            generation: f.generation,
            blockHeight: f.cursor,
            blockHash: f.blockHash,
            actor: dummyAddr,
            payload: { v: f.payload, [`row_${c}`]: f.payload },
            timestampMs: 1_700_002_000 + k,
          }),
        )
        expect(res.applied).toBe(true)
        const snap = await Effect.runPromise(store.getSnapshot())
        push(
          "sync",
          `reorg-${r}-old-${k}`,
          `sync\tappend\t${f.cursor}\t${f.generation}\t${f.blockHash}\t${f.operationId}\t${f.payload}`,
          `ok\t${formatSqliteSummary(snap)}\t${formatSqlitePayloads(snap)}`,
        )
      }

      // Test idempotent duplicate opId (same payload) + conflicting duplicate opId + invalid rollback
      const dupTarget = pfx[rng.int(0, pfx.length - 1)]!
      const preDupSnap = await Effect.runPromise(store.getSnapshot())
      const dupOkRes = await Effect.runPromise(
        store.appendEvent({
          operationId: dupTarget.operationId,
          generation: preDupSnap.meta.generation,
          blockHeight: dupTarget.cursor,
          blockHash: dupTarget.blockHash,
          actor: dummyAddr,
          payload: { v: dupTarget.payload, [`row_${dupTarget.cursor}`]: dupTarget.payload },
          timestampMs: 1_700_003_000,
        }),
      )
      expect(dupOkRes.applied).toBe(false)
      expect(dupOkRes.duplicate).toBe(true)
      const afterDupOkSnap = await Effect.runPromise(store.getSnapshot())
      push(
        "sync",
        `reorg-${r}-dup-ok`,
        `sync\tappend\t${dupTarget.cursor}\t${preDupSnap.meta.generation}\t${dupTarget.blockHash}\t${dupTarget.operationId}\t${dupTarget.payload}`,
        `ok\t${formatSqliteSummary(afterDupOkSnap)}\t${formatSqlitePayloads(afterDupOkSnap)}`,
      )

      const dupConflictExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: dupTarget.operationId,
          generation: afterDupOkSnap.meta.generation,
          blockHeight: dupTarget.cursor,
          blockHash: dupTarget.blockHash,
          actor: dummyAddr,
          payload: { v: "CONFLICT_PAYLOAD" },
          timestampMs: 1_700_003_001,
        }),
      )
      expect(extractFailTag(dupConflictExit)).toBe("PayloadConflictError")
      const conflictSnap = await Effect.runPromise(store.getSnapshot())
      push(
        "sync",
        `reorg-${r}-dup-conflict`,
        `sync\tappend\t${dupTarget.cursor}\t${afterDupOkSnap.meta.generation}\t${dupTarget.blockHash}\t${dupTarget.operationId}\tCONFLICT_PAYLOAD`,
        `err:payloadConflict\t${formatSqliteSummary(conflictSnap)}`,
      )

      const badRollbackTarget = conflictSnap.meta.cursor + 5
      const badRbExit = await Effect.runPromiseExit(
        store.rollbackTo(badRollbackTarget, "0xinvalid_ancestor", 1_700_003_002),
      )
      expect(extractFailTag(badRbExit)).toBe("SyncFencingError")
      const afterBadRbSnap = await Effect.runPromise(store.getSnapshot())
      push(
        "sync",
        `reorg-${r}-bad-rollback`,
        `sync\trollback\t${badRollbackTarget}`,
        `err:invalidRollbackTarget\t${formatSqliteSummary(afterBadRbSnap)}`,
      )

      // Perform valid rollback to ancestor = pfxLen on real SQLite store
      const prevGen = afterBadRbSnap.meta.generation
      const ancestorHash = pfx[pfxLen - 1]!.blockHash
      const rb = await Effect.runPromise(store.rollbackTo(pfxLen, ancestorHash, 1_700_003_100))
      expect(rb.newGeneration).toBe(prevGen + 1)
      expect(rb.newCursor).toBe(pfxLen)
      expect(rb.preservedPendingIntentsCount).toBe(2)
      const rolledSnap = await Effect.runPromise(store.getSnapshot())
      push(
        "sync",
        `reorg-${r}-rollback`,
        `sync\trollback\t${pfxLen}`,
        `ok\t${formatSqliteSummary(rolledSnap)}\t${formatSqlitePayloads(rolledSnap)}`,
      )

      // Verify stale generation frame is rejected right after rollback
      const staleFrame: TsFrame = {
        cursor: pfxLen + 1,
        generation: prevGen,
        blockHash: `0xstale_${r}`,
        operationId: `op_stale_${r}`,
        payload: `stale_${r}`,
      }
      const staleExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: staleFrame.operationId,
          generation: staleFrame.generation,
          blockHeight: staleFrame.cursor,
          blockHash: staleFrame.blockHash,
          actor: dummyAddr,
          payload: { v: staleFrame.payload },
          timestampMs: 1_700_003_200,
        }),
      )
      expect(extractFailTag(staleExit)).toBe("SyncFencingError")
      const afterStaleSnap = await Effect.runPromise(store.getSnapshot())
      push(
        "sync",
        `reorg-${r}-stale-post-rollback`,
        `sync\tappend\t${staleFrame.cursor}\t${staleFrame.generation}\t${staleFrame.blockHash}\t${staleFrame.operationId}\t${staleFrame.payload}`,
        `err:staleGeneration\t${formatSqliteSummary(afterStaleSnap)}`,
      )

      // Replay new canonical suffix (2..3 frames) on generation = rb.newGeneration
      const newLen = rng.int(2, 3)
      const newSuffix: Array<TsFrame> = []
      for (let k = 1; k <= newLen; k++) {
        const c = pfxLen + k
        const f: TsFrame = {
          cursor: c,
          generation: rb.newGeneration,
          blockHash: `0xnew_${r}_${c}`,
          operationId: `op_new_${r}_${c}`,
          payload: `p_new_${r}_${c}`,
        }
        newSuffix.push(f)
        const res = await Effect.runPromise(
          store.appendEvent({
            operationId: f.operationId,
            generation: f.generation,
            blockHeight: f.cursor,
            blockHash: f.blockHash,
            actor: dummyAddr,
            payload: { v: f.payload, [`row_${c}`]: f.payload },
            timestampMs: 1_700_004_000 + k,
          }),
        )
        expect(res.applied).toBe(true)
        const snap = await Effect.runPromise(store.getSnapshot())
        push(
          "sync",
          `reorg-${r}-new-${k}`,
          `sync\tappend\t${f.cursor}\t${f.generation}\t${f.blockHash}\t${f.operationId}\t${f.payload}`,
          `ok\t${formatSqliteSummary(snap)}\t${formatSqlitePayloads(snap)}`,
        )
      }

      expect(await Effect.runPromise(store.verifyReplayEquivalence())).toBe(true)
      const finalReorgSnap = await Effect.runPromise(store.getSnapshot())
      const finalIntentIds = finalReorgSnap.pendingIntents.map((i) => i.intentId).join(",")
      const reorgIdx = push(
        "sync",
        `reorg-${r}-final-state`,
        "sync\tstate",
        `ok\t${formatSqliteSummary(finalReorgSnap)}\t${formatSqlitePayloads(finalReorgSnap)}\t${finalIntentIds}`,
      )

      // Fresh genesis fold over pfx ++ newSuffix on a fresh SqliteSyncStore AND in Lean oracle!
      // A fresh genesis fold has zero reorgs, so all canonical frames arrive at generation = 1.
      const freshInitSnap = await Effect.runPromise(freshStore.getSnapshot())
      push("sync", `reorg-${r}-fresh-reset`, `sync\treset\t${genesis}`, `ok\t${formatSqliteSummary(freshInitSnap)}`, false)
      for (const f of [...pfx, ...newSuffix]) {
        const res = await Effect.runPromise(
          freshStore.appendEvent({
            operationId: f.operationId,
            generation: 1,
            blockHeight: f.cursor,
            blockHash: f.blockHash,
            actor: dummyAddr,
            payload: { v: f.payload, [`row_${f.cursor}`]: f.payload },
            timestampMs: 1_700_005_000 + f.cursor,
          }),
        )
        expect(res.applied).toBe(true)
        const snap = await Effect.runPromise(freshStore.getSnapshot())
        push(
          "sync",
          `reorg-${r}-fresh-apply-${f.cursor}`,
          `sync\tappend\t${f.cursor}\t1\t${f.blockHash}\t${f.operationId}\t${f.payload}`,
          `ok\t${formatSqliteSummary(snap)}\t${formatSqlitePayloads(snap)}`,
        )
      }
      const finalFreshSnap = await Effect.runPromise(freshStore.getSnapshot())
      expect(stableStringify(finalReorgSnap.projection)).toBe(stableStringify(finalFreshSnap.projection))
      const freshIdx = push(
        "sync",
        `reorg-${r}-fresh-state`,
        "sync\tstate",
        `ok\t${formatSqliteSummary(finalFreshSnap)}\t${formatSqlitePayloads(finalFreshSnap)}\t`,
      )

      reorgEquivalencePairs.push({ reorgIdx, freshIdx, label: `reorg-${r}` })
    } finally {
      store.close()
      freshStore.close()
    }
  }

  // =========================================================================
  // 5. BillingVault — timing boundaries and stateful 3-bucket conservation
  // =========================================================================
  // Match StaxBillingVault.t.sol. Reuse the same funded reservation ID to
  // check that refusals neither debit the balance nor consume the ID.
  push("vault", "timing-reset", "vault\treset\t0,1\t4", "ok", false)
  push("vault", "timing-fund", "vault\tdeposit\t1\t0\t100", "ok\t100\t0\t100\t0\t0\t100\t1")
  push("vault", "short-window", "vault\topen\t7\t1\t0\t60\t400\t299\t100", "err:claimWindowTooShort")
  push("vault", "short-lead", "vault\topen\t7\t1\t0\t60\t399\t300\t100", "err:invalidExpiry")
  // Use decimal text above Number.MAX_SAFE_INTEGER to preserve every second.
  push("vault", "overflow", "vault\topen\t7\t1\t0\t60\t18446744073709551316\t300\t100", "err:claimWindowOverflow")
  push("vault", "exact-minima", "vault\topen\t7\t1\t0\t60\t400\t300\t100", "ok\t40\t60\t40\t60\t0\t100\t1")

  for (let s = 0; s < 16; s++) {
    const supported = [0, 1]
    const enterprises = [4]
    const vault = new TsBillingVault(supported, enterprises)
    push("vault", `vault-reset-${s}`, "vault\treset\t0,1\t4", "ok", false)

    const knownRes: Array<{ readonly id: number; readonly acct: number; readonly asset: number; readonly maxAmt: number; readonly claimEnd: number }> = []
    let nextResId = 1
    let now = 100

    for (let step = 0; step < 32; step++) {
      now += rng.int(0, 15)
      const acct = rng.int(0, 4)
      const asset = rng.bool(0.88) ? rng.int(0, 1) : 2 // 2 = unsupported asset
      const op = step < 4 ? 0 : rng.int(0, 5)

      if (op === 0) {
        // deposit
        const amt = rng.bool(0.1) ? 0 : rng.int(50, 500)
        push(
          "vault",
          `vault-${s}-${step}-deposit`,
          `vault\tdeposit\t${acct}\t${asset}\t${amt}`,
          vault.deposit(acct, asset, amt),
        )
      } else if (op === 1) {
        // withdraw
        const curFree = vault.getFree(acct, asset)
        const amt = rng.pick([0, Math.max(1, Math.floor(curFree / 2)), curFree, curFree + 100])
        push(
          "vault",
          `vault-${s}-${step}-withdraw`,
          `vault\twithdraw\t${acct}\t${asset}\t${amt}`,
          vault.withdraw(acct, asset, amt),
        )
      } else if (op === 2) {
        // openReservation
        const reuseId = knownRes.length > 0 && rng.bool(0.15)
        const resId = reuseId ? rng.pick(knownRes).id : nextResId++
        const curFree = vault.getFree(acct, asset)
        const maxAmt = rng.pick([0, Math.min(curFree, rng.int(10, 200)), curFree + 50])
        const expiry = now + (rng.bool(0.15) ? 299 : rng.int(300, 380))
        const claimWin = rng.bool(0.15) ? 299 : rng.int(300, 340)
        const expected = vault.openReservation(resId, acct, asset, maxAmt, expiry, claimWin, now)
        if (expected.startsWith("ok")) {
          knownRes.push({ id: resId, acct, asset, maxAmt, claimEnd: expiry + claimWin })
        }
        push(
          "vault",
          `vault-${s}-${step}-open`,
          `vault\topen\t${resId}\t${acct}\t${asset}\t${maxAmt}\t${expiry}\t${claimWin}\t${now}`,
          expected,
        )
      } else if (op === 3) {
        // settleCumulative
        const pickUnknown = knownRes.length === 0 || rng.bool(0.15)
        const target = pickUnknown ? undefined : rng.pick(knownRes)
        const resId = target ? target.id : 9999
        const rAcct = target ? target.acct : acct
        const rAsset = target ? target.asset : 0
        const maxA = target ? target.maxAmt : 100
        const cum = rng.pick([0, Math.floor(maxA / 3), Math.floor((2 * maxA) / 3), maxA, maxA + 25])
        const tsNow = target && rng.bool(0.2) ? target.claimEnd + 5 : now
        push(
          "vault",
          `vault-${s}-${step}-settle`,
          `vault\tsettle\t${resId}\t${cum}\t${tsNow}\t${rAcct}\t${rAsset}`,
          vault.settleCumulative(resId, cum, tsNow, rAcct, rAsset),
        )
      } else if (op === 4) {
        // closeReservation
        const pickUnknown = knownRes.length === 0 || rng.bool(0.15)
        const target = pickUnknown ? undefined : rng.pick(knownRes)
        const resId = target ? target.id : 9998
        const rAcct = target ? target.acct : acct
        const rAsset = target ? target.asset : 0
        const isOp = rng.bool(0.4)
        const tsNow = target && rng.bool(0.45) ? target.claimEnd + 10 : now
        push(
          "vault",
          `vault-${s}-${step}-close`,
          `vault\tclose\t${resId}\t${isOp ? "1" : "0"}\t${tsNow}\t${rAcct}\t${rAsset}`,
          vault.closeReservation(resId, isOp, tsNow, rAcct, rAsset),
        )
      } else {
        // standing query
        push("vault", `vault-${s}-${step}-standing`, `vault\tstanding\t${acct}`, `ok\t${vault.standingOf(acct)}`)
      }
    }
    // 1 extra final standing check per session -> 33 * 16 = 528 vectors
    push("vault", `vault-${s}-final-ent`, "vault\tstanding\t4", "ok\t2")
  }

  // =========================================================================
  // 6. McpAuth — 420 vectors (@stax/mcp personOnly + OTC/delegation/tiers)
  // =========================================================================
  // 6a. 40 vectors cross-checking real @stax/mcp Code-Mode & callFlow personOnly refusal
  //     directly against Lean McpAuth.authorize(..., person_only, ...)
  const personOnlyFlows = BUILTIN_FLOWS.filter((f) => f.personOnly)
  push("auth", "auth-reset-mcp", "auth\treset", "ok", false)
  for (let i = 0; i < 40; i++) {
    const flow = personOnlyFlows[i % personOnlyFlows.length]!
    const resp = await mcpServer.handleJsonRpc({
      jsonrpc: "2.0",
      id: `diff-person-only-${i}`,
      method: "tools/call",
      params: {
        name: "run",
        arguments: { code: `return done(await ctx.call(${JSON.stringify(flow.name)}, {}));` },
      },
    })
    const result = resp?.result as { isError?: boolean; content: Array<{ text: string }> }
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain("PersonOnlyViolationError")

    push(
      "auth",
      `mcp-personOnly-denied-${i}`,
      `auth\tauthorize\ttok_${i}\tperson_only\t${1000 + i}`,
      "err:personOnlyDenied",
    )
  }

  // 6b. 80 randomized sanitizeScopes vectors comparing REAL @stax/mcp sanitizeMcpScopes
  //     AND live makeMcpAuthService single-use OTC / expiry / delegation against Lean McpAuth
  const tierToRuntime: Record<TrustTier, McpTrustTier> = {
    trusted_maintainer: "trusted:owner",
    trusted_sandbox: "trusted:agent",
    untrusted_contributor: "untrusted:contributor",
  }
  const scopeToRuntime: Record<McpScope, string> = {
    wiki_read: "wiki:read",
    history_read: "history:read",
    build_read: "build:read",
    cache_write: "cache:write",
    artifact_write: "artifact:write",
    person_only: "person:only",
  }
  const runtimeToScope: Record<string, McpScope> = {
    "wiki:read": "wiki_read",
    "history:read": "history_read",
    "build:read": "build_read",
    "cache:write": "cache_write",
    "artifact:write": "artifact_write",
    "person:only": "person_only",
  }

  for (let i = 0; i < 80; i++) {
    const tier = rng.pick(ALL_TIERS)
    const reqScopes = ALL_MCP_SCOPES.filter(() => rng.bool(0.55))
    const sanitized = sanitizeScopesTs(tier, reqScopes)
    // Verify real @stax/mcp sanitizeMcpScopes produces the exact same scope set!
    const runtimeSanitized = sanitizeMcpScopes(
      tierToRuntime[tier],
      reqScopes.map((sc) => scopeToRuntime[sc]),
    ).map((sc) => runtimeToScope[sc]!)
    expect([...runtimeSanitized].sort()).toEqual([...sanitized].sort())
    expect(sanitized.includes("person_only")).toBe(false)
    if (tier === "untrusted_contributor") {
      expect(sanitized.includes("cache_write")).toBe(false)
      expect(sanitized.includes("artifact_write")).toBe(false)
    }
    push(
      "auth",
      `auth-sanitize-${i}`,
      `auth\tsanitize\t${tier}\t${reqScopes.join(",")}`,
      `ok\t${sanitized.join(",")}`,
    )
  }

  // Cross-verify real makeMcpAuthService end-to-end against Lean McpAuth:
  // mint, expired redeem, valid redeem, single-use replay, person:only refusal,
  // delegation scope-escalation rejection, expiry-extension enforcement, and cascade revocation!
  const liveAuthSvc = makeMcpAuthService({ defaultOtcTtlMs: 50, bearerTtlMs: 200 })
  push("auth", "auth-reset-live", "auth\treset", "ok", false)
  let liveOtcCount = 0
  let liveTokCount = 0

  for (let i = 0; i < 10; i++) {
    const tier = ALL_TIERS[i % ALL_TIERS.length]!
    // Guarantee at least wiki_read + randomized additional scopes (including privileged & person_only)
    const extraScopes = ALL_MCP_SCOPES.filter((sc) => sc !== "wiki_read" && rng.bool(0.5))
    const reqScopes: Array<McpScope> = ["wiki_read", ...extraScopes]
    const now0 = 10_000 + i * 1_000

    const minted = await Effect.runPromise(
      liveAuthSvc.mintOtc({
        issuer: `live_issuer_${i}`,
        tenant: `live_tenant_${i}`,
        tier: tierToRuntime[tier],
        scopes: reqScopes.map((sc) => scopeToRuntime[sc]),
        ttlMs: 50,
        nowMs: now0,
      }),
    )
    liveOtcCount += 1
    push(
      "auth",
      `auth-live-${i}-mint`,
      `auth\tmint\t1\t${minted.codeDigest}\tlive_issuer_${i}\tlive_tenant_${i}\t${tier}\t${reqScopes.join(",")}\t${minted.expiresAtMs}`,
      `ok\t${liveOtcCount}\t${liveTokCount}`,
      false,
    )

    // Attempt 1: either expired (now > expiresAtMs) or valid single-use redemption
    const isExpiredCase = i % 3 === 0
    const parentId = `live_parent_${i}`
    let parentTok: {
      readonly tokenId: string
      readonly token: string
      readonly scopes: ReadonlyArray<string>
      readonly expiresAtMs: number
    }
    let activeNow: number

    if (isExpiredCase) {
      const expiredNow = minted.expiresAtMs + 1
      const expiredExit = await Effect.runPromiseExit(liveAuthSvc.redeemOtc(minted.code, expiredNow))
      expect(extractFailTag(expiredExit)).toBe("OtcExpiredError")
      push(
        "auth",
        `auth-live-${i}-redeem-expired`,
        `auth\tredeem\t${minted.codeDigest}\t${parentId}_exp\t${expiredNow}\t${expiredNow + 200}`,
        "err:expired",
      )
      activeNow = now0 + 10
      parentTok = await Effect.runPromise(liveAuthSvc.redeemOtc(minted.code, activeNow))
    } else {
      activeNow = now0 + 10
      parentTok = await Effect.runPromise(liveAuthSvc.redeemOtc(minted.code, activeNow))
    }

    const expectedParentScopes = sanitizeScopesTs(tier, reqScopes)
    expect([...parentTok.scopes].sort()).toEqual(expectedParentScopes.map((s) => scopeToRuntime[s]).sort())
    liveTokCount += 1
    push(
      "auth",
      `auth-live-${i}-redeem-valid`,
      `auth\tredeem\t${minted.codeDigest}\t${parentId}\t${activeNow}\t${parentTok.expiresAtMs}`,
      `ok\t${tier}\tlive_tenant_${i}\t${parentTok.expiresAtMs}\t${expectedParentScopes.join(",")}`,
    )

    // Immediate second redemption MUST fail with OtcReplayError <-> err:alreadyRedeemed
    const replayExit = await Effect.runPromiseExit(liveAuthSvc.redeemOtc(minted.code, activeNow + 1))
    expect(extractFailTag(replayExit)).toBe("OtcReplayError")
    push(
      "auth",
      `auth-live-${i}-redeem-replay`,
      `auth\tredeem\t${minted.codeDigest}\t${parentId}_replay\t${activeNow + 1}\t${activeNow + 201}`,
      "err:alreadyRedeemed",
    )

    // person:only is ALWAYS denied by real verifyBearer AND Lean authorize
    const personExit = await Effect.runPromiseExit(
      liveAuthSvc.verifyBearer(parentTok.token, "person:only", activeNow + 2),
    )
    expect(extractFailTag(personExit)).toBe("ScopeEscalationError")
    push(
      "auth",
      `auth-live-${i}-person-only`,
      `auth\tauthorize\t${parentId}\tperson_only\t${activeNow + 2}`,
      "err:personOnlyDenied",
    )

    // Delegation scope escalation MUST fail on BOTH real makeMcpAuthService (ScopeEscalationError)
    // AND Lean McpAuth.delegateToken (err:scopeEscalation)
    const missingScope =
      ALL_MCP_SCOPES.find((sc) => sc !== "person_only" && !expectedParentScopes.includes(sc)) ?? "person_only"
    const escScopes: Array<McpScope> = ["wiki_read", missingScope]
    const tDel = activeNow + 5
    const escExit = await Effect.runPromiseExit(
      liveAuthSvc.delegateToken(
        parentTok.token,
        escScopes.map((sc) => scopeToRuntime[sc]),
        50,
        tDel,
      ),
    )
    expect(extractFailTag(escExit)).toBe("ScopeEscalationError")
    push(
      "auth",
      `auth-live-${i}-delegate-scope-escalation`,
      `auth\tdelegate\t${parentId}\t${parentId}_esc\t${escScopes.join(",")}\t${tier}\t${tDel + 50}\t${tDel}`,
      "err:scopeEscalation",
    )

    // Delegation expiry extension (> parent.expiresAtMs):
    // BOTH real makeMcpAuthService (DelegationExpiryExceededError) AND Lean McpAuth
    // (err:delegationExpiryExceeded) strictly reject extending expiry beyond parent.expiresAtMs!
    const overTtl = 1_000
    const overExp = tDel + overTtl
    const expExit = await Effect.runPromiseExit(
      liveAuthSvc.delegateToken(parentTok.token, ["wiki:read"], overTtl, tDel),
    )
    expect(extractFailTag(expExit)).toBe("DelegationExpiryExceededError")
    push(
      "auth",
      `auth-live-${i}-delegate-expiry-exceeded`,
      `auth\tdelegate\t${parentId}\t${parentId}_overexp\twiki_read\t${tier}\t${overExp}\t${tDel}`,
      "err:delegationExpiryExceeded",
    )

    // Valid 2-hop delegation chain: parent -> child -> grandchild
    const childId = `live_child_${i}`
    const childTtl = 100
    const childTok = await Effect.runPromise(
      liveAuthSvc.delegateToken(parentTok.token, ["wiki:read"], childTtl, tDel),
    )
    expect(childTok.expiresAtMs).toBe(tDel + childTtl)
    expect(childTok.scopes).toEqual(["wiki:read"])
    liveTokCount += 1
    push(
      "auth",
      `auth-live-${i}-delegate-child`,
      `auth\tdelegate\t${parentId}\t${childId}\twiki_read\t${tier}\t${childTok.expiresAtMs}\t${tDel}`,
      `ok\t${tier}\tlive_tenant_${i}\t${childTok.expiresAtMs}\twiki_read`,
    )

    const grandChildId = `live_grandchild_${i}`
    const grandTtl = 50
    const grandTok = await Effect.runPromise(
      liveAuthSvc.delegateToken(childTok.token, ["wiki:read"], grandTtl, tDel + 1),
    )
    expect(grandTok.expiresAtMs).toBe(tDel + 1 + grandTtl)
    liveTokCount += 1
    push(
      "auth",
      `auth-live-${i}-delegate-grandchild`,
      `auth\tdelegate\t${childId}\t${grandChildId}\twiki_read\t${tier}\t${grandTok.expiresAtMs}\t${tDel + 1}`,
      `ok\t${tier}\tlive_tenant_${i}\t${grandTok.expiresAtMs}\twiki_read`,
    )

    // Before revocation: child and grandchild both authorize wiki:read
    const tPreRev = tDel + 2
    const preChild = await Effect.runPromise(liveAuthSvc.verifyBearer(childTok.token, "wiki:read", tPreRev))
    const preGrand = await Effect.runPromise(liveAuthSvc.verifyBearer(grandTok.token, "wiki:read", tPreRev))
    expect(preChild.tenant).toBe(`live_tenant_${i}`)
    expect(preGrand.tenant).toBe(`live_tenant_${i}`)
    push(
      "auth",
      `auth-live-${i}-pre-revoke-child`,
      `auth\tauthorize\t${childId}\twiki_read\t${tPreRev}`,
      `ok\tlive_issuer_${i}\tlive_tenant_${i}\t${tier}`,
    )
    push(
      "auth",
      `auth-live-${i}-pre-revoke-grandchild`,
      `auth\tauthorize\t${grandChildId}\twiki_read\t${tPreRev}`,
      `ok\tlive_issuer_${i}\tlive_tenant_${i}\t${tier}`,
    )

    // Cascade revocation: revoking parent MUST immediately revoke parent, child, AND grandchild
    // AND block further delegation from child!
    const revokedOk = await Effect.runPromise(liveAuthSvc.revokeToken(parentTok.tokenId))
    expect(revokedOk).toBe(true)
    push("auth", `auth-live-${i}-revoke-parent`, `auth\trevoke\t${parentId}`, "ok")

    const tPostRev = tDel + 3
    const revParentExit = await Effect.runPromiseExit(
      liveAuthSvc.verifyBearer(parentTok.token, "wiki:read", tPostRev),
    )
    const revChildExit = await Effect.runPromiseExit(
      liveAuthSvc.verifyBearer(childTok.token, "wiki:read", tPostRev),
    )
    const revGrandExit = await Effect.runPromiseExit(
      liveAuthSvc.verifyBearer(grandTok.token, "wiki:read", tPostRev),
    )
    const revChildDelExit = await Effect.runPromiseExit(
      liveAuthSvc.delegateToken(childTok.token, ["wiki:read"], 10, tPostRev),
    )
    expect(extractFailTag(revParentExit)).toBe("BearerRevokedError")
    expect(extractFailTag(revChildExit)).toBe("BearerRevokedError")
    expect(extractFailTag(revGrandExit)).toBe("BearerRevokedError")
    expect(extractFailTag(revChildDelExit)).toBe("BearerRevokedError")

    push(
      "auth",
      `auth-live-${i}-post-revoke-parent`,
      `auth\tauthorize\t${parentId}\twiki_read\t${tPostRev}`,
      "err:revoked",
    )
    push(
      "auth",
      `auth-live-${i}-post-revoke-child`,
      `auth\tauthorize\t${childId}\twiki_read\t${tPostRev}`,
      "err:revoked",
    )
    push(
      "auth",
      `auth-live-${i}-post-revoke-grandchild`,
      `auth\tauthorize\t${grandChildId}\twiki_read\t${tPostRev}`,
      "err:revoked",
    )
    push(
      "auth",
      `auth-live-${i}-post-revoke-child-delegate`,
      `auth\tdelegate\t${childId}\t${childId}_postrev\twiki_read\t${tier}\t${tPostRev + 10}\t${tPostRev}`,
      "err:revoked",
    )
  }

  // 6c. 300 stateful OTC mint/redeem/replay/delegate/revoke/authorize vectors across 10 sessions
  for (let s = 0; s < 10; s++) {
    const auth = new TsMcpAuth()
    push("auth", `auth-reset-${s}`, "auth\treset", "ok", false)

    const mintedHashes: Array<string> = []
    const issuedTokens: Array<string> = []
    let tokSeq = 0
    let otcSeq = 0
    let now = 1000

    for (let step = 0; step < 30; step++) {
      now += rng.int(0, 10)
      const op = step < 3 ? 0 : step < 6 ? 1 : rng.int(0, 4)

      if (op === 0) {
        // mintOtc
        const isMaint = rng.bool(0.7)
        const reuse = mintedHashes.length > 0 && rng.bool(0.15)
        const h = reuse ? rng.pick(mintedHashes) : `sha256_otc_${s}_${otcSeq++}`
        const tier = rng.pick(ALL_TIERS)
        const scopes = ALL_MCP_SCOPES.filter(() => rng.bool(0.6))
        const exp = now + rng.pick([-5, 0, 20, 60, 120])
        const tenant = `tenant_${rng.int(1, 3)}`
        const expected = auth.mint(isMaint, h, `issuer_${s}`, tenant, tier, scopes, exp)
        if (expected.startsWith("ok")) mintedHashes.push(h)
        push(
          "auth",
          `auth-${s}-${step}-mint`,
          `auth\tmint\t${isMaint ? "1" : "0"}\t${h}\tissuer_${s}\t${tenant}\t${tier}\t${scopes.join(",")}\t${exp}`,
          expected,
        )
      } else if (op === 1) {
        // redeemOtc (intentionally replays already-redeemed hashes to verify single-use impossibility!)
        const h = mintedHashes.length > 0 && rng.bool(0.88) ? rng.pick(mintedHashes) : `unknown_${step}`
        const tokId = `tok_${s}_${tokSeq++}`
        const tokExp = now + rng.int(30, 100)
        const expected = auth.redeem(h, tokId, now, tokExp)
        if (expected.startsWith("ok")) issuedTokens.push(tokId)
        push(
          "auth",
          `auth-${s}-${step}-redeem`,
          `auth\tredeem\t${h}\t${tokId}\t${now}\t${tokExp}`,
          expected,
        )
      } else if (op === 2) {
        // delegateToken (tests valid subset narrowing, scopeEscalation rejection, expiry cap, tenant pin, untrusted tier lock)
        const parentId = issuedTokens.length > 0 && rng.bool(0.85) ? rng.pick(issuedTokens) : "tok_missing"
        const childId = `child_${s}_${tokSeq++}`
        const parentScopes = auth.getTokenScopes(parentId)
        const reqScopes =
          parentScopes !== undefined && rng.bool(0.55)
            ? parentScopes.filter(() => rng.bool(0.75))
            : ALL_MCP_SCOPES.filter(() => rng.bool(0.65))
        const reqTier = rng.pick(ALL_TIERS)
        const reqExp = now + rng.pick([10, 30, 80, 500])
        const expected = auth.delegate(parentId, childId, reqScopes, reqTier, reqExp, now)
        if (expected.startsWith("ok")) issuedTokens.push(childId)
        push(
          "auth",
          `auth-${s}-${step}-delegate`,
          `auth\tdelegate\t${parentId}\t${childId}\t${reqScopes.join(",")}\t${reqTier}\t${reqExp}\t${now}`,
          expected,
        )
      } else if (op === 3) {
        // revokeToken
        const tokId = issuedTokens.length > 0 ? rng.pick(issuedTokens) : "tok_none"
        push("auth", `auth-${s}-${step}-revoke`, `auth\trevoke\t${tokId}`, auth.revoke(tokId))
      } else {
        // authorize
        const tokId = issuedTokens.length > 0 && rng.bool(0.85) ? rng.pick(issuedTokens) : "tok_unknown"
        const scope = rng.pick(ALL_MCP_SCOPES)
        push(
          "auth",
          `auth-${s}-${step}-authorize`,
          `auth\tauthorize\t${tokId}\t${scope}\t${now}`,
          auth.authorize(tokId, scope, now),
        )
      }
    }
  }

  const commands = checks.map((c) => c.command)
  const { outputs, elapsedMs } = runOracleBatch(commands)
  const totalVectors = checks.filter((c) => c.isVector).length

  return { checks, outputs, elapsedMs, totalVectors, reorgEquivalencePairs }
}

describe("Native Lean 4 Differential Oracle (stax-oracle)", () => {
  let suite: Awaited<ReturnType<typeof buildAndExecuteSuite>>

  // Execute once for the entire test suite (single native stax-oracle subprocess!)
  // Allow generous setup timeout for TS vector generation + SQLite I/O under parallel CI load,
  // while strictly enforcing native stax-oracle execution < 1000ms below.
  beforeAll(async () => {
    suite = await buildAndExecuteSuite()
  }, 30_000)

  it("runs 2,500+ deterministic vectors in a single native Lean 4 subprocess in <1s", () => {
    expect(suite.totalVectors).toBeGreaterThanOrEqual(2500)
    expect(suite.elapsedMs).toBeLessThan(1000)
    console.info(
      `[stax-oracle] Executed ${suite.totalVectors} differential vectors (${suite.checks.length} total batch lines) in ${suite.elapsedMs.toFixed(1)}ms with 0 subprocess restarts.`,
    )
  })

  it("Domain 1 (@stax/integrity): 0 discrepancies across verifyManifest & verifyResourceBytes", () => {
    let count = 0
    for (let i = 0; i < suite.checks.length; i++) {
      const c = suite.checks[i]!
      if (c.domain !== "integrity") continue
      expect(suite.outputs[i], `mismatch at ${c.label}: cmd=${c.command}`).toBe(c.expected)
      if (c.isVector) count++
    }
    expect(count).toBeGreaterThanOrEqual(300)
  })

  it("Domain 2 (@stax/services + @stax/mcp): 0 discrepancies across intersectCapabilities, revokeCap, and personOnly", () => {
    let count = 0
    for (let i = 0; i < suite.checks.length; i++) {
      const c = suite.checks[i]!
      if (c.domain !== "capability") continue
      expect(suite.outputs[i], `mismatch at ${c.label}: cmd=${c.command}`).toBe(c.expected)
      if (c.isVector) count++
    }
    expect(count).toBeGreaterThanOrEqual(400)
  })

  it("Domain 3 (@stax/node): 0 discrepancies across routeNodeRead, formatImmutableCacheKey, and EpochStateCache", () => {
    let count = 0
    for (let i = 0; i < suite.checks.length; i++) {
      const c = suite.checks[i]!
      if (c.domain !== "router") continue
      expect(suite.outputs[i], `mismatch at ${c.label}: cmd=${c.command}`).toBe(c.expected)
      if (c.isVector) count++
    }
    expect(count).toBeGreaterThanOrEqual(900)
    // The hash-keyed vectors cover accepted keys, rejected block identities, and reorg probes
    // that miss as well as probes that hit a value written under the replacement hash itself.
    const hashKeyed = suite.checks.filter((c) => c.label.startsWith("hashkey-"))
    const reorgGets = hashKeyed.filter((c) => c.label.endsWith("-reorg-get"))
    expect(hashKeyed.filter((c) => c.expected.startsWith("ok\t8453:0x")).length).toBeGreaterThan(0)
    expect(hashKeyed.filter((c) => c.expected === "err:invalidBlockHash").length).toBeGreaterThan(10)
    expect(reorgGets.filter((c) => c.expected === "MISS").length).toBeGreaterThan(10)
    expect(reorgGets.filter((c) => c.expected.startsWith("HIT:code_")).length).toBeGreaterThan(0)
    expect(reorgGets.some((c) => c.expected.startsWith("HIT:reorged_"))).toBe(true)
  })

  it("Domain 4 (@stax/services SyncService + SyncJournal): 0 discrepancies & rollback+replay === fresh genesis fold", () => {
    let count = 0
    for (let i = 0; i < suite.checks.length; i++) {
      const c = suite.checks[i]!
      if (c.domain !== "sync") continue
      expect(suite.outputs[i], `mismatch at ${c.label}: cmd=${c.command}`).toBe(c.expected)
      if (c.isVector) count++
    }
    expect(count).toBeGreaterThanOrEqual(500)

    // Verify Lean oracle itself agrees that rollback+replay == fresh genesis fold on every reorg scenario!
    for (const pair of suite.reorgEquivalencePairs) {
      const reorgParts = suite.outputs[pair.reorgIdx]!.split("\t")
      const freshParts = suite.outputs[pair.freshIdx]!.split("\t")
      // format: ok \t cursor \t generation \t headHash \t eventsLen \t intentsLen \t eventPayloads \t intentIds
      expect(reorgParts[0], `${pair.label} ok`).toBe("ok")
      expect(freshParts[0], `${pair.label} fresh ok`).toBe("ok")
      expect(reorgParts[1], `${pair.label} cursor`).toBe(freshParts[1])
      expect(reorgParts[3], `${pair.label} headHash`).toBe(freshParts[3])
      expect(reorgParts[4], `${pair.label} eventsLen`).toBe(freshParts[4])
      expect(reorgParts[6], `${pair.label} canonical event payloads`).toBe(freshParts[6])
      // Pending intents preserved untouched on reorged journal (2 intents)
      expect(Number(reorgParts[5]), `${pair.label} pendingIntents preserved`).toBe(2)
    }
  })

  it("Domain 5 (BillingVault 3-bucket escrow): 0 discrepancies & exact conservation across all transitions", () => {
    let count = 0
    for (let i = 0; i < suite.checks.length; i++) {
      const c = suite.checks[i]!
      if (c.domain !== "vault") continue
      const out = suite.outputs[i]!
      expect(out, `mismatch at ${c.label}: cmd=${c.command}`).toBe(c.expected)

      // Explicitly assert 3-bucket totalVaultBalance == totalFree + totalReserved + claimable on every ok transition
      if (c.isVector && out.startsWith("ok\t") && !c.command.startsWith("vault\tstanding\t")) {
        const parts = out.split("\t")
        // deposit/withdraw/open: ok, f, r, tf, tr, cl, tot, st (len 8)
        // settle/close:          ok, delta/ref, f, r, tf, tr, cl, tot, st (len 9)
        const offset = parts.length === 9 ? 1 : 0
        const tf = Number(parts[3 + offset])
        const tr = Number(parts[4 + offset])
        const cl = Number(parts[5 + offset])
        const tot = Number(parts[6 + offset])
        expect(tf + tr + cl, `conservation at ${c.label}`).toBe(tot)
      }
      if (c.isVector) count++
    }
    expect(count).toBeGreaterThanOrEqual(500)
  })

  it("Domain 6 (@stax/mcp + McpAuth): 0 discrepancies across OTC single-use, delegation narrowing, & personOnly refusal", () => {
    let count = 0
    for (let i = 0; i < suite.checks.length; i++) {
      const c = suite.checks[i]!
      if (c.domain !== "auth") continue
      expect(suite.outputs[i], `mismatch at ${c.label}: cmd=${c.command}`).toBe(c.expected)
      if (c.isVector) count++
    }
    expect(count).toBeGreaterThanOrEqual(400)
  })
})
