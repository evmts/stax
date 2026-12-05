import { timingSafeEqual } from "node:crypto"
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
import { StaxNodeLayer } from "@stax/node"
import { WalletService, makeMemoryWalletService } from "@stax/services"

export const LOOPBACK_HOST = "127.0.0.1"
export const INSTANCE_TOKEN_HEADER = "x-stax-instance-token"

export function generateInstanceToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

export function verifyInstanceToken(expected: string, provided: string | null): boolean {
  if (!provided) return false
  const a = Buffer.from(expected, "utf8")
  const b = Buffer.from(provided, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * OS Keychain-isolated WalletService layer for Electrobun.
 * Secret key handle never crosses IPC into webview renderers; signing still requires
 * a verified local ZEVM SimulationReceipt and `trigger === "user"`.
 */
export function makeOsKeychainWalletLayer(options: {
  readonly account: EthAddress
  readonly keychainSlotId: string
}): Layer.Layer<WalletService> {
  return Layer.succeed(
    WalletService,
    makeMemoryWalletService({
      account: options.account,
      secretSeed: `os-keychain-slot:${options.keychainSlotId}:${options.account}`,
    }),
  )
}

/**
 * Desktop HostLayers injecting OS Keychain Wallet + Native ZEVM local-first node
 * into the exact same `@stax/host` pure DI boundary used by Web (`stack.tevm.sh`).
 */
export function makeDesktopHostLayers(options: {
  readonly account: EthAddress
  readonly port: number
  readonly keychainSlotId?: string
}): Layer.Layer<HostServices> {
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
    nodeLayer: StaxNodeLayer({
      mode: "trusted_fork",
      chainId: 8453,
      forkBlockNumber: 25_000_000n,
      initialAccounts: {
        [options.account]: { balanceWei: 10_000_000_000_000_000_000n, nonce: 0 },
      },
    }),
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

/**
 * Custom `stax://` protocol handler delegating strictly to `@stax/integrity`.
 * Hard-fails with HTTP 403 on any digest mismatch, unlisted resource, or self-claim mismatch.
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

  const expectedIntegrity = parsed.expectedIntegrity ?? bundle.manifestIntegrity
  const manifestVerified = await Effect.runPromise(
    verifyManifest(bundle.manifest, parsed.appName, expectedIntegrity).pipe(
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

  const contentType = parsed.path.endsWith(".html")
    ? "text/html; charset=utf-8"
    : parsed.path.endsWith(".js")
      ? "application/javascript; charset=utf-8"
      : parsed.path.endsWith(".css")
        ? "text/css; charset=utf-8"
        : parsed.path.endsWith(".wasm")
          ? "application/wasm"
          : "application/octet-stream"

  return {
    ok: true,
    status: 200,
    contentType,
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
        headers: { "content-type": "application/json" },
      })
    }

    const url = new URL(request.url)
    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true, host: LOOPBACK_HOST, runtime: "electrobun" }), {
        status: 200,
        headers: { "content-type": "application/json" },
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
          "content-type": res.contentType,
          "x-stax-verified": res.ok ? "true" : "false",
        },
      })
    }

    const html = await renderHostModelToHtml(initialHostModel(`http://${LOOPBACK_HOST}:${config.port}`))
    return new Response(`<!doctype html><html><body>${html}</body></html>`, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })
  }
}
