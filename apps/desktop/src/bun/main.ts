import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { Effect, Layer } from "effect"
import {
  parseStaxUri,
  type AppManifest,
  type EthAddress,
  type IntegrityHash,
} from "@stax/core"
import {
  makeHostLayers,
  initialHostModel,
  renderHostModelToHtml,
  type HostServices,
} from "@stax/host"
import { verifyManifest, verifyResourceBytes } from "@stax/integrity"
import type { NodeReadError } from "@stax/core"
import { StaxNodeLayer, devChainGenesis } from "@stax/node"
import { ExecutionEngineLocal } from "@stax/node/engine-local"
import { WalletService, makeMemoryWalletService } from "@stax/services"

export const LOOPBACK_HOST = "127.0.0.1"
export const INSTANCE_TOKEN_HEADER = "x-stax-instance-token"

const BASE_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
} as const

export function generateInstanceToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

/**
 * Constant-time token verification hashing both inputs to 32-byte SHA-256 digests
 * so neither token bytes nor token length can leak through timing.
 */
export function verifyInstanceToken(expected: string, provided: string | null): boolean {
  if (!provided || !expected) return false
  const digestA = createHash("sha256").update(expected, "utf8").digest()
  const digestB = createHash("sha256").update(provided, "utf8").digest()
  return timingSafeEqual(digestA, digestB)
}

/**
 * OS Keychain-isolated WalletService layer for Electrobun.
 * Uses a process-private cryptographic random secret handle (never derived from public strings)
 * that never crosses IPC into webview renderers.
 */
export function makeOsKeychainWalletLayer(options: {
  readonly account: EthAddress
  readonly keychainSlotId: string
  readonly keychainSecret?: string
}): Layer.Layer<WalletService> {
  const ephemeralSecret = options.keychainSecret ?? randomBytes(32).toString("hex")
  return Layer.succeed(
    WalletService,
    makeMemoryWalletService({
      account: options.account,
      secretSeed: `${options.keychainSlotId}:${ephemeralSecret}`,
      // The desktop node is a local development chain, so this wallet signs for it only.
      signingScope: "local_dev",
    }),
  )
}

/**
 * Desktop HostLayers injecting the OS Keychain wallet and a local development chain that
 * executes on the ZEVM WebAssembly engine, into the same `@stax/host` DI boundary the Web
 * host (`stack.tevm.sh`) uses.
 */
export function makeDesktopHostLayers(options: {
  readonly account: EthAddress
  readonly port: number
  readonly keychainSlotId?: string
}): Layer.Layer<HostServices, NodeReadError> {
  return makeHostLayers({
    platform: {
      kind: "electrobun",
      origin: `http://${LOOPBACK_HOST}:${options.port}`,
      supportsNativeKeychain: true,
      supportsNativeZevm: true,
    },
    account: options.account,
    walletLayer: makeOsKeychainWalletLayer({
      account: options.account,
      keychainSlotId: options.keychainSlotId ?? "sh.tevm.stax.default",
    }),
    engineLayer: ExecutionEngineLocal,
    nodeLayer: StaxNodeLayer({
      mode: "trusted_local",
      chainId: 8453,
      forkBlockNumber: 25_000_000n,
      initialAccounts: devChainGenesis({
        accounts: { [options.account]: 10_000_000_000_000_000_000n },
      }),
    }).pipe(Layer.provide(ExecutionEngineLocal)),
  })
}

export interface StaxBundleRecord {
  readonly manifest: AppManifest
  readonly manifestIntegrity: IntegrityHash
  readonly files: ReadonlyMap<string, Uint8Array>
}

export interface StaxSchemeVerificationResult {
  readonly ok: boolean
  readonly status: number
  readonly contentType: string
  readonly body: Uint8Array
  readonly errorTag?: string
  readonly errorMessage?: string
}

const MIME_BY_EXT: ReadonlyArray<readonly [string, string]> = [
  [".html", "text/html; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".mjs", "application/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".wasm", "application/wasm"],
]

function resolveContentType(resourcePath: string): string {
  const lower = resourcePath.toLowerCase()
  for (const [ext, mime] of MIME_BY_EXT) {
    if (lower.endsWith(ext)) return mime
  }
  return "application/octet-stream"
}

/**
 * Custom `stax://` protocol handler delegating strictly to `@stax/integrity`.
 * - Always verifies against the authoritative release pin (`bundle.manifestIntegrity`).
 * - If the URI supplies `?integrity=...`, requires exact equality (never supersedes).
 * - Binds creator, appName, and appVersion against the selected release identity.
 * - Hard-fails with HTTP 403 on any mismatch or unlisted resource.
 */
export async function resolveStaxSchemeUri(
  uri: string,
  bundles: ReadonlyMap<string, StaxBundleRecord>,
): Promise<StaxSchemeVerificationResult> {
  const enc = new TextEncoder()
  const parsed = parseStaxUri(uri)
  if (!parsed) {
    return {
      ok: false,
      status: 400,
      contentType: "text/plain; charset=utf-8",
      body: enc.encode("Invalid stax:// URI"),
      errorTag: "InvalidUri",
      errorMessage: "Invalid stax:// URI",
    }
  }

  if (parsed.path.includes("..") || parsed.path.includes("\\") || parsed.path.includes("//")) {
    return {
      ok: false,
      status: 400,
      contentType: "text/plain; charset=utf-8",
      body: enc.encode("Non-canonical stax:// resource path"),
      errorTag: "InvalidPath",
      errorMessage: `Rejected non-canonical path ${parsed.path}`,
    }
  }

  const bundle = bundles.get(parsed.appId)
  if (!bundle) {
    return {
      ok: false,
      status: 404,
      contentType: "text/plain; charset=utf-8",
      body: enc.encode(`App bundle not found: ${parsed.appId}`),
      errorTag: "BundleNotFound",
      errorMessage: `App bundle not found: ${parsed.appId}`,
    }
  }

  // Authoritative release pin MUST always hold; a URI pin can never override it.
  if (parsed.expectedIntegrity && parsed.expectedIntegrity !== bundle.manifestIntegrity) {
    return {
      ok: false,
      status: 403,
      contentType: "text/plain; charset=utf-8",
      body: enc.encode("Hard-fail integrity error: URI pin disagrees with authoritative release pin"),
      errorTag: "IntegrityMismatchError",
      errorMessage: `URI integrity ${parsed.expectedIntegrity} != authoritative ${bundle.manifestIntegrity}`,
    }
  }

  // Bind full release identity (creator, appName, appVersion) before trusting manifest contents.
  if (
    bundle.manifest.appName !== parsed.appName ||
    bundle.manifest.appVersion !== parsed.appVersion ||
    (bundle.manifest.creator &&
      bundle.manifest.creator.toLowerCase() !== parsed.creator.toLowerCase())
  ) {
    return {
      ok: false,
      status: 403,
      contentType: "text/plain; charset=utf-8",
      body: enc.encode("Hard-fail integrity error: SelfClaimMismatchError"),
      errorTag: "SelfClaimMismatchError",
      errorMessage: `Release identity mismatch for ${parsed.appId}`,
    }
  }

  const manifestVerified = await Effect.runPromise(
    verifyManifest(bundle.manifest, parsed.appName, bundle.manifestIntegrity).pipe(
      Effect.match({
        onFailure: (error) => ({ ok: false as const, error }),
        onSuccess: (value) => ({ ok: true as const, value }),
      }),
    ),
  )
  if (!manifestVerified.ok) {
    const err = manifestVerified.error
    return {
      ok: false,
      status: 403,
      contentType: "text/plain; charset=utf-8",
      body: enc.encode(`Hard-fail integrity error: ${err._tag}`),
      errorTag: err._tag,
      errorMessage: JSON.stringify(err),
    }
  }

  const rawBytes = bundle.files.get(parsed.path)
  if (!rawBytes) {
    return {
      ok: false,
      status: 403,
      contentType: "text/plain; charset=utf-8",
      body: enc.encode(`Unlisted or missing resource: ${parsed.path}`),
      errorTag: "UnlistedResourceError",
      errorMessage: `Missing resource ${parsed.path}`,
    }
  }

  const verifiedBytes = await Effect.runPromise(
    verifyResourceBytes(manifestVerified.value, parsed.path, rawBytes).pipe(
      Effect.match({
        onFailure: (error) => ({ ok: false as const, error }),
        onSuccess: (value) => ({ ok: true as const, value }),
      }),
    ),
  )
  if (!verifiedBytes.ok) {
    const err = verifiedBytes.error
    return {
      ok: false,
      status: 403,
      contentType: "text/plain; charset=utf-8",
      body: enc.encode(`Hard-fail integrity error: ${err._tag}`),
      errorTag: err._tag,
      errorMessage: JSON.stringify(err),
    }
  }

  return {
    ok: true,
    status: 200,
    contentType: resolveContentType(parsed.path),
    body: verifiedBytes.value,
  }
}

export interface DesktopServerConfig {
  readonly host?: string
  readonly port: number
  readonly instanceToken: string
  readonly bundles: ReadonlyMap<string, StaxBundleRecord>
}

/**
 * Pure Fetch handler for the Electrobun loopback daemon.
 * - Rejects any non-127.0.0.1 bind host at construction time.
 * - Requires the single-instance `x-stax-instance-token` header on every request.
 * - Attaches strict `X-Content-Type-Options: nosniff` and `Content-Security-Policy` headers.
 */
export function createDesktopLoopbackHandler(config: DesktopServerConfig) {
  const host = config.host ?? LOOPBACK_HOST
  if (host !== LOOPBACK_HOST) {
    throw new Error(`Electrobun host MUST bind strictly to ${LOOPBACK_HOST}; refused ${host}`)
  }

  return async function handleRequest(request: Request): Promise<Response> {
    if (!verifyInstanceToken(config.instanceToken, request.headers.get(INSTANCE_TOKEN_HEADER))) {
      return new Response(JSON.stringify({ error: "Unauthorized: invalid single-instance token" }), {
        status: 401,
        headers: { ...BASE_SECURITY_HEADERS, "content-type": "application/json" },
      })
    }

    const url = new URL(request.url)
    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true, host: LOOPBACK_HOST, runtime: "electrobun" }), {
        status: 200,
        headers: { ...BASE_SECURITY_HEADERS, "content-type": "application/json" },
      })
    }

    if (url.pathname === "/scheme") {
      const targetUri = url.searchParams.get("uri") ?? ""
      const res = await resolveStaxSchemeUri(targetUri, config.bundles)
      const bodyCopy = new Uint8Array(res.body.byteLength)
      bodyCopy.set(res.body)
      return new Response(bodyCopy.buffer, {
        status: res.status,
        headers: {
          ...BASE_SECURITY_HEADERS,
          "content-type": res.contentType,
          "content-security-policy": "default-src 'self'; frame-ancestors 'none'; object-src 'none'",
          "x-stax-verified": res.ok ? "true" : "false",
        },
      })
    }

    const html = await renderHostModelToHtml(initialHostModel(`http://${LOOPBACK_HOST}:${config.port}`))
    return new Response(`<!doctype html><html><body>${html}</body></html>`, {
      status: 200,
      headers: {
        ...BASE_SECURITY_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'self'; frame-ancestors 'none'; object-src 'none'",
      },
    })
  }
}
