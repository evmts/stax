import { Effect } from "effect"
import {
  IntegrityHashPattern,
  IntegrityMismatchError,
  SelfClaimMismatchError,
  UnlistedResourceError,
  type AppManifest,
  type Capability,
  type EthAddress,
  type IntegrityHash,
} from "@stax/core"

export type SriAlgorithm = "sha384" | "sha256" | "sha512"

const WEB_CRYPTO_ALG: Record<SriAlgorithm, string> = {
  sha256: "SHA-256",
  sha384: "SHA-384",
  sha512: "SHA-512",
}

const encoder = new TextEncoder()

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
  }
  let binary = ""
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary)
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

export function parseSriAlgorithm(sri: string): SriAlgorithm | undefined {
  if (!IntegrityHashPattern.test(sri)) return undefined
  if (sri.startsWith("sha384-")) return "sha384"
  if (sri.startsWith("sha256-")) return "sha256"
  if (sri.startsWith("sha512-")) return "sha512"
  return undefined
}

/**
 * Compute W3C Subresource Integrity string (`sha384-...`, `sha256-...`, or `sha512-...`)
 * over exact resource bytes using Web Crypto (works identically in Browser, Worker, Electrobun, Bun, Node).
 */
export async function computeSri(
  bytes: Uint8Array | string,
  alg: SriAlgorithm = "sha384",
): Promise<IntegrityHash> {
  const raw = typeof bytes === "string" ? encoder.encode(bytes) : bytes
  const digest = await crypto.subtle.digest(WEB_CRYPTO_ALG[alg], toArrayBuffer(raw))
  return `${alg}-${bytesToBase64(new Uint8Array(digest))}`
}

/** Deterministic canonical JSON serialization of an AppManifest for manifestIntegrity hashing. */
export function canonicalManifestJson(manifest: AppManifest): string {
  const sortedResources: Record<string, IntegrityHash> = {}
  for (const key of Object.keys(manifest.resources).sort()) {
    sortedResources[key] = manifest.resources[key]!
  }
  const canonical = {
    schemaVersion: manifest.schemaVersion,
    appName: manifest.appName,
    appVersion: manifest.appVersion,
    entrypoint: manifest.entrypoint,
    ...(manifest.creator !== undefined ? { creator: manifest.creator.toLowerCase() } : {}),
    resources: sortedResources,
    capabilities: [...manifest.capabilities].sort(),
    ...(manifest.sources !== undefined ? { sources: [...manifest.sources] } : {}),
  }
  return JSON.stringify(canonical)
}

export interface SealManifestOptions {
  readonly appName: string
  readonly appVersion: string
  readonly entrypoint?: string
  readonly creator?: EthAddress
  readonly capabilities: ReadonlyArray<Capability>
  readonly sources?: ReadonlyArray<string>
  readonly algorithm?: SriAlgorithm
}

export interface SealedManifestResult {
  readonly manifest: AppManifest
  readonly manifestJson: string
  readonly manifestIntegrity: IntegrityHash
  readonly entrypointIntegrity: IntegrityHash
}

/**
 * Compute SRI digests for every resource in `files` and emit a deterministic sealed `AppManifest`
 * plus its canonical `manifestIntegrity` digest.
 */
export async function sealManifest(
  files: ReadonlyMap<string, Uint8Array> | Readonly<Record<string, Uint8Array | string>>,
  options: SealManifestOptions,
): Promise<SealedManifestResult> {
  const alg = options.algorithm ?? "sha384"
  const entrypoint = options.entrypoint ?? "/index.html"
  const entries: Array<[string, Uint8Array | string]> =
    files instanceof Map ? [...files.entries()] : Object.entries(files)

  entries.sort(([a], [b]) => a.localeCompare(b))

  const resources: Record<string, IntegrityHash> = {}
  for (const [rawPath, content] of entries) {
    const normalized = rawPath.startsWith("/") ? rawPath : `/${rawPath}`
    resources[normalized] = await computeSri(content, alg)
  }

  const entrypointIntegrity = resources[entrypoint]
  if (!entrypointIntegrity) {
    throw new UnlistedResourceError({ path: entrypoint, appName: options.appName })
  }

  const manifest: AppManifest = {
    schemaVersion: 1,
    appName: options.appName,
    appVersion: options.appVersion,
    entrypoint,
    ...(options.creator !== undefined ? { creator: options.creator } : {}),
    resources,
    capabilities: [...new Set(options.capabilities)].sort() as ReadonlyArray<Capability>,
    ...(options.sources !== undefined ? { sources: [...options.sources] } : {}),
  }

  const manifestJson = canonicalManifestJson(manifest)
  const manifestIntegrity = await computeSri(manifestJson, alg)

  return { manifest, manifestJson, manifestIntegrity, entrypointIntegrity }
}

/**
 * Hard-fail verification of a manifest against its on-chain / URI expected appName and manifestIntegrity.
 * Never provides any soft-fail or bypass mode.
 */
export function verifyManifest(
  manifest: AppManifest,
  expectedAppName: string,
  expectedIntegrity: IntegrityHash,
): Effect.Effect<AppManifest, SelfClaimMismatchError | IntegrityMismatchError | UnlistedResourceError> {
  return Effect.gen(function* () {
    if (manifest.appName !== expectedAppName) {
      return yield* Effect.fail(
        new SelfClaimMismatchError({
          expectedAppName,
          actualAppName: manifest.appName,
        }),
      )
    }

    const alg = parseSriAlgorithm(expectedIntegrity)
    if (!alg) {
      return yield* Effect.fail(
        new IntegrityMismatchError({
          path: "/stax.json",
          expected: expectedIntegrity,
          actual: "invalid-sri-format",
        }),
      )
    }

    const canonical = canonicalManifestJson(manifest)
    const actualIntegrity = yield* Effect.promise(() => computeSri(canonical, alg))
    if (actualIntegrity !== expectedIntegrity) {
      return yield* Effect.fail(
        new SelfClaimMismatchError({
          expectedAppName,
          actualAppName: manifest.appName,
          expectedIntegrity,
          actualIntegrity,
        }),
      )
    }

    if (!Object.prototype.hasOwnProperty.call(manifest.resources, manifest.entrypoint)) {
      return yield* Effect.fail(
        new UnlistedResourceError({
          path: manifest.entrypoint,
          appName: manifest.appName,
        }),
      )
    }

    return manifest
  })
}

/**
 * Hard-fail verification of fetched or cached resource bytes against the closed `manifest.resources` map.
 * Rejects any unlisted path (`UnlistedResourceError`) and any byte mismatch (`IntegrityMismatchError`).
 * Zero bypass or soft-fail paths exist.
 */
export function verifyResourceBytes(
  manifest: AppManifest,
  path: string,
  bytes: Uint8Array,
): Effect.Effect<Uint8Array, UnlistedResourceError | IntegrityMismatchError> {
  return Effect.gen(function* () {
    const normalized = path.startsWith("/") ? path : `/${path}`
    if (!Object.prototype.hasOwnProperty.call(manifest.resources, normalized)) {
      return yield* Effect.fail(
        new UnlistedResourceError({
          path: normalized,
          appName: manifest.appName,
        }),
      )
    }
    const expected = manifest.resources[normalized]!
    const alg = parseSriAlgorithm(expected)
    if (!alg) {
      return yield* Effect.fail(
        new IntegrityMismatchError({
          path: normalized,
          expected,
          actual: "invalid-sri-format",
        }),
      )
    }
    const actual = yield* Effect.promise(() => computeSri(bytes, alg))
    if (actual !== expected) {
      return yield* Effect.fail(
        new IntegrityMismatchError({
          path: normalized,
          expected,
          actual,
        }),
      )
    }
    return bytes
  })
}
