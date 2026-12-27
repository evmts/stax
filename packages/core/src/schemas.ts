import { Schema } from "effect"

export const EthAddressPattern = /^0x[0-9a-fA-F]{40}$/
export const HexPattern = /^0x[0-9a-fA-F]*$/
export const Bytes32Pattern = /^0x[0-9a-fA-F]{64}$/
export const AppNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const versionSource = /[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/.source
export const SemverPattern = new RegExp(`^${versionSource}$`)
export const AppIdPattern = new RegExp(`^0x[0-9a-fA-F]{40}/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?@${versionSource}$`)
export const IntegrityHashPattern = /^(?:sha256-[A-Za-z0-9+/]{43}=|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{86}==)$/
export const RdnsPattern = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/
export const ResourcePathPattern = /^\/[^\s?#]*$/

export const EthAddress = Schema.String.check(Schema.isPattern(EthAddressPattern))
export type EthAddress = typeof EthAddress.Type

export const HexString = Schema.String.check(Schema.isPattern(HexPattern))
export type HexString = typeof HexString.Type

export const Bytes32 = Schema.String.check(Schema.isPattern(Bytes32Pattern))
export type Bytes32 = typeof Bytes32.Type

export const AppName = Schema.String.check(Schema.isPattern(AppNamePattern))
export type AppName = typeof AppName.Type

export const AppVersion = Schema.String.check(Schema.isPattern(SemverPattern))
export type AppVersion = typeof AppVersion.Type

export const AppId = Schema.String.check(Schema.isPattern(AppIdPattern))
export type AppId = typeof AppId.Type

export const IntegrityHash = Schema.String.check(Schema.isPattern(IntegrityHashPattern))
export type IntegrityHash = typeof IntegrityHash.Type

export const Capability = Schema.Literals([
  "wallet:read",
  "wallet:sign",
  "node:read",
  "node:fork",
  "explorer:read",
  "vfs:read",
  "vfs:write",
  "sync:room",
  "mcp:invoke",
  "app:publish",
])
export type Capability = typeof Capability.Type

export const ALL_CAPABILITIES: ReadonlyArray<Capability> = [
  "wallet:read",
  "wallet:sign",
  "node:read",
  "node:fork",
  "explorer:read",
  "vfs:read",
  "vfs:write",
  "sync:room",
  "mcp:invoke",
  "app:publish",
]

export const ResourcePath = Schema.String.check(Schema.isPattern(ResourcePathPattern))
export type ResourcePath = typeof ResourcePath.Type

export const AppManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  appName: AppName,
  appVersion: AppVersion,
  entrypoint: ResourcePath,
  creator: Schema.optional(EthAddress),
  resources: Schema.Record(ResourcePath, IntegrityHash),
  capabilities: Schema.Array(Capability),
  sources: Schema.optional(Schema.Array(Schema.NonEmptyString)),
})
export type AppManifest = typeof AppManifest.Type

export const ServiceInfo = Schema.Struct({
  uuid: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  icon: Schema.NonEmptyString,
  rdns: Schema.String.check(Schema.isPattern(RdnsPattern)),
})
export type ServiceInfo = typeof ServiceInfo.Type

export const ServiceDescriptor = Schema.Struct({
  info: ServiceInfo,
  version: AppVersion,
  capabilities: Schema.Array(Capability),
})
export type ServiceDescriptor = typeof ServiceDescriptor.Type

export const FlowTrigger = Schema.Literals(["user", "agent", "both"])
export type FlowTrigger = typeof FlowTrigger.Type

export const InvocationTrigger = Schema.Literals(["user", "agent"])
export type InvocationTrigger = typeof InvocationTrigger.Type

export const NodeMode = Schema.Literals(["trusted_local", "trusted_fork", "light_client"])
export type NodeMode = typeof NodeMode.Type

export const NATIVE_ETH_ASSET: EthAddress = "0x0000000000000000000000000000000000000000"

export const BillingStanding = Schema.Literals(["new", "paid", "enterprise"])
export type BillingStanding = typeof BillingStanding.Type

export const BillingBucketBalances = Schema.Struct({
  account: EthAddress,
  asset: EthAddress,
  free: Schema.BigInt,
  reserved: Schema.BigInt,
  claimableFees: Schema.BigInt,
})
export type BillingBucketBalances = typeof BillingBucketBalances.Type

export const BillingReservation = Schema.Struct({
  reservationId: Bytes32,
  account: EthAddress,
  asset: EthAddress,
  maxAmount: Schema.BigInt,
  settledAmount: Schema.BigInt,
  expiry: Schema.Number,
  claimWindowEnd: Schema.Number,
  closed: Schema.Boolean,
})
export type BillingReservation = typeof BillingReservation.Type

export function billingStandingFromCode(code: number): BillingStanding {
  if (code === 2) return "enterprise"
  if (code === 1) return "paid"
  return "new"
}

export function billingStandingToCode(standing: BillingStanding): 0 | 1 | 2 {
  switch (standing) {
    case "new":
      return 0
    case "paid":
      return 1
    case "enterprise":
      return 2
  }
}

export interface ParsedAppId {
  readonly creator: EthAddress
  readonly appName: AppName
  readonly appVersion: AppVersion
}

export function parseAppId(raw: string): ParsedAppId | undefined {
  if (!AppIdPattern.test(raw)) return undefined
  const slash = raw.indexOf("/")
  const at = raw.lastIndexOf("@")
  if (slash < 0 || at <= slash) return undefined
  const creator = raw.slice(0, slash)
  const appName = raw.slice(slash + 1, at)
  const appVersion = raw.slice(at + 1)
  return { creator, appName, appVersion }
}

export function formatAppId(parts: ParsedAppId): AppId {
  return `${parts.creator.toLowerCase()}/${parts.appName}@${parts.appVersion}`
}

export interface ParsedStaxUri {
  readonly appId: AppId
  /** Preserves the input address casing. The appId field uses a lowercase address. */
  readonly creator: EthAddress
  readonly appName: AppName
  readonly appVersion: AppVersion
  readonly path: string
  readonly expectedIntegrity?: string
}

/** Parse a `stax://<creator>/<appName>@<version>[/path][?integrity=sha384-...]` URI. */
export function parseStaxUri(uri: string): ParsedStaxUri | undefined {
  if (!uri.startsWith("stax://")) return undefined
  const fragment = uri.indexOf("#")
  const rest = uri.slice("stax://".length, fragment < 0 ? undefined : fragment)
  const qIdx = rest.indexOf("?")
  const withoutQuery = qIdx >= 0 ? rest.slice(0, qIdx) : rest
  const query = qIdx >= 0 ? rest.slice(qIdx + 1) : ""

  const firstSlash = withoutQuery.indexOf("/")
  if (firstSlash < 0) return undefined
  const secondSlash = withoutQuery.indexOf("/", firstSlash + 1)
  const idPart = secondSlash >= 0 ? withoutQuery.slice(0, secondSlash) : withoutQuery
  const path = secondSlash >= 0 ? withoutQuery.slice(secondSlash) : "/index.html"
  const parsed = parseAppId(idPart)
  if (!parsed || !ResourcePathPattern.test(path)) return undefined

  let expectedIntegrity: string | undefined
  if (query.length > 0) {
    // A literal + is part of the Base64 value, not a form-encoded space.
    const params = new URLSearchParams(query.replaceAll("+", "%2B"))
    const rawIntegrity = params.get("integrity")
    if (rawIntegrity !== null) {
      if (!IntegrityHashPattern.test(rawIntegrity)) return undefined
      expectedIntegrity = rawIntegrity
    }
  }

  return {
    appId: formatAppId(parsed),
    creator: parsed.creator,
    appName: parsed.appName,
    appVersion: parsed.appVersion,
    path: path === "/" ? "/index.html" : path,
    ...(expectedIntegrity !== undefined ? { expectedIntegrity } : {}),
  }
}

export function decodeAppManifest(unknown: unknown): AppManifest {
  return Schema.decodeUnknownSync(AppManifest)(unknown)
}

export function decodeServiceDescriptor(unknown: unknown): ServiceDescriptor {
  return Schema.decodeUnknownSync(ServiceDescriptor)(unknown)
}
