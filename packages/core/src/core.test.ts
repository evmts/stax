import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import {
  ALL_CAPABILITIES,
  AppId,
  AppManifest,
  BillingBucketBalances,
  BillingReservation,
  BillingStanding,
  FlowTrigger,
  IntegrityHash,
  IntegrityMismatchError,
  NATIVE_ETH_ASSET,
  NodeMode,
  PersonOnlyViolationError,
  ServiceDescriptor,
  billingStandingFromCode,
  billingStandingToCode,
  decodeAppManifest,
  formatAppId,
  parseAppId,
  parseStaxUri,
} from "./index.ts"

const VALID_CREATOR = "0x1111111111111111111111111111111111111111"
const VALID_SHA384 = "sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC"
const VALID_SHA256 = "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="

describe("@stax/core schemas & ontologies", () => {
  it("validates AppId, IntegrityHash, BillingStanding, NodeMode, FlowTrigger", () => {
    const id = `${VALID_CREATOR}/stax-swap@1.2.3`
    expect(Schema.decodeUnknownSync(AppId)(id)).toBe(id)
    expect(Schema.decodeUnknownSync(IntegrityHash)(VALID_SHA384)).toBe(VALID_SHA384)
    expect(Schema.decodeUnknownSync(IntegrityHash)(VALID_SHA256)).toBe(VALID_SHA256)
    expect(() => Schema.decodeUnknownSync(IntegrityHash)("md5-abc")).toThrow()

    expect(Schema.decodeUnknownSync(NodeMode)("trusted_local")).toBe("trusted_local")
    expect(Schema.decodeUnknownSync(NodeMode)("trusted_fork")).toBe("trusted_fork")
    expect(Schema.decodeUnknownSync(NodeMode)("light_client")).toBe("light_client")

    expect(Schema.decodeUnknownSync(FlowTrigger)("user")).toBe("user")
    expect(Schema.decodeUnknownSync(FlowTrigger)("agent")).toBe("agent")
    expect(Schema.decodeUnknownSync(FlowTrigger)("both")).toBe("both")

    for (const s of ["new", "paid", "enterprise"] as const) {
      expect(Schema.decodeUnknownSync(BillingStanding)(s)).toBe(s)
      expect(billingStandingFromCode(billingStandingToCode(s))).toBe(s)
    }

    const bucket = Schema.decodeUnknownSync(BillingBucketBalances)({
      account: VALID_CREATOR,
      asset: NATIVE_ETH_ASSET,
      free: 1_500_000n,
      reserved: 500_000n,
      claimableFees: 250_000n,
    })
    expect(bucket.free + bucket.reserved + bucket.claimableFees).toBe(2_250_000n)

    const reservation = Schema.decodeUnknownSync(BillingReservation)({
      reservationId: `0x${"ab".repeat(32)}`,
      account: VALID_CREATOR,
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      maxAmount: 100_000_000n,
      settledAmount: 40_000_000n,
      expiry: 1_700_003_600,
      claimWindowEnd: 1_700_004_500,
      closed: false,
    })
    expect(reservation.maxAmount - reservation.settledAmount).toBe(60_000_000n)
  })

  it("parses and round-trips AppId and stax:// URIs", () => {
    const raw = `${VALID_CREATOR}/wallet-browser@0.4.0`
    const parsed = parseAppId(raw)
    expect(parsed).toBeDefined()
    expect(formatAppId(parsed!)).toBe(raw)

    const uri = `stax://${raw}/assets/main.js?integrity=${encodeURIComponent(VALID_SHA384)}`
    const parsedUri = parseStaxUri(uri)
    expect(parsedUri).toEqual({
      appId: raw,
      creator: VALID_CREATOR,
      appName: "wallet-browser",
      appVersion: "0.4.0",
      path: "/assets/main.js",
      expectedIntegrity: VALID_SHA384,
    })

    // Rejects invalid integrity query param
    expect(parseStaxUri(`stax://${raw}?integrity=sha1-bad`)).toBeUndefined()
    // Rejects non-stax scheme
    expect(parseStaxUri(`https://${raw}`)).toBeUndefined()
  })

  it("round-trips manifest versions with build metadata through AppId and stax://", () => {
    const manifest = decodeAppManifest({
      schemaVersion: 1,
      creator: VALID_CREATOR,
      appName: "wallet-browser",
      appVersion: "1.2.3-rc.1+build.42",
      entrypoint: "/index.html",
      resources: { "/index.html": VALID_SHA384 },
      capabilities: [],
      sources: [],
    })
    const id = formatAppId({ ...manifest, creator: VALID_CREATOR })
    expect(Schema.decodeUnknownSync(AppId)(id)).toBe(id)
    expect(parseAppId(id)?.appVersion).toBe(manifest.appVersion)
    expect(parseStaxUri(`stax://${id}`)?.appId).toBe(id)
    expect(parseAppId(id + "+extra")).toBeUndefined()
  })

  it("preserves literal and encoded plus signs in integrity values", () => {
    const uri = `stax://${VALID_CREATOR}/wallet-browser@0.4.0?integrity=`
    for (const hash of [VALID_SHA256, VALID_SHA384]) {
      expect(parseStaxUri(uri + hash)?.expectedIntegrity).toBe(hash)
      expect(parseStaxUri(uri + encodeURIComponent(hash))?.expectedIntegrity).toBe(hash)
      expect(parseStaxUri(uri + hash.replace("+", "%20"))).toBeUndefined()
    }
  })

  it("excludes fragments from resource paths and queries", () => {
    const uri = `stax://${VALID_CREATOR}/wallet-browser@0.4.0`
    expect(parseStaxUri(uri + "#welcome")?.path).toBe("/index.html")
    expect(parseStaxUri(uri + "/app.js#tab?key=1")?.path).toBe("/app.js")
    expect(parseStaxUri(uri + "/app%23main.js")?.path).toBe("/app%23main.js")
    const withQuery = uri + "?integrity=" + encodeURIComponent(VALID_SHA384) + "#main"
    expect(parseStaxUri(withQuery)?.expectedIntegrity).toBe(VALID_SHA384)
  })

  it("rejects resource paths outside the manifest path grammar", () => {
    expect(parseStaxUri(`stax://${VALID_CREATOR}/wallet-browser@0.4.0/bad path`)).toBeUndefined()
  })

  it("validates AppManifest (stax.json) and ServiceDescriptor (EIP-6963 RDNS)", () => {
    const manifest = decodeAppManifest({
      schemaVersion: 1,
      appName: "stax-host",
      appVersion: "1.0.0",
      entrypoint: "/index.html",
      creator: VALID_CREATOR,
      resources: {
        "/index.html": VALID_SHA384,
        "/assets/app.js": VALID_SHA256,
      },
      capabilities: ["wallet:read", "node:read", "vfs:read"],
      sources: ["https://stack.tevm.sh/apps/stax-host/1.0.0/"],
    })
    expect(manifest.appName).toBe("stax-host")
    expect(Object.keys(manifest.resources)).toEqual(["/index.html", "/assets/app.js"])

    const svc = Schema.decodeUnknownSync(ServiceDescriptor)({
      info: {
        uuid: "b9c9f01a-68e5-4f21-89cb-9d6a3e91f102",
        name: "Stax Local Wallet",
        icon: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
        rdns: "sh.tevm.stax.wallet",
      },
      version: "1.0.0",
      capabilities: ["wallet:read", "wallet:sign"],
    })
    expect(svc.info.rdns).toBe("sh.tevm.stax.wallet")

    // Rejects malformed RDNS (single segment)
    expect(() =>
      Schema.decodeUnknownSync(ServiceDescriptor)({
        info: { uuid: "1", name: "Bad", icon: "x", rdns: "localhost" },
        version: "1.0.0",
        capabilities: [],
      }),
    ).toThrow()
  })

  it("produces tagged StaxError instances", () => {
    const e1 = new IntegrityMismatchError({ path: "/app.js", expected: VALID_SHA384, actual: VALID_SHA256 })
    const e2 = new PersonOnlyViolationError({ flow: "wallet/approve", trigger: "agent" })
    expect(e1._tag).toBe("IntegrityMismatchError")
    expect(e2._tag).toBe("PersonOnlyViolationError")
  })

  it("property: AppId round-trips across 100 generated valid identities", () => {
    let seed = 0x51a7c0de
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed
    }
    const hexChars = "0123456789abcdef"
    for (let i = 0; i < 100; i++) {
      let addr = "0x"
      for (let j = 0; j < 40; j++) addr += hexChars[next() % 16]
      const name = `app-${i}-${(next() % 997).toString(36)}`
      const ver = `${next() % 10}.${next() % 20}.${next() % 30}`
      const id = formatAppId({ creator: addr, appName: name, appVersion: ver })
      const back = parseAppId(id)
      expect(back).toEqual({ creator: addr, appName: name, appVersion: ver })
      expect(Schema.decodeUnknownSync(AppManifest)({
        schemaVersion: 1,
        appName: name,
        appVersion: ver,
        entrypoint: "/index.html",
        resources: { "/index.html": VALID_SHA384 },
        capabilities: [ALL_CAPABILITIES[next() % ALL_CAPABILITIES.length]!],
      }).appName).toBe(name)
    }
  })
})
