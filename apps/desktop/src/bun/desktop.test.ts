import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { HostPlatform } from "@stax/host"
import { sealManifest } from "@stax/integrity"
import { StaxNode } from "@stax/node"
import { WalletService } from "@stax/services"
import {
  INSTANCE_TOKEN_HEADER,
  LOOPBACK_HOST,
  createDesktopLoopbackHandler,
  generateInstanceToken,
  makeDesktopHostLayers,
  resolveStaxSchemeUri,
  type StaxBundleRecord,
} from "./main.ts"

const CREATOR = "0x1111111111111111111111111111111111111111"
const OTHER = "0x2222222222222222222222222222222222222222"
const enc = new TextEncoder()

describe("@stax/desktop Electrobun native host wrapper", () => {
  it("refuses non-loopback host bindings, enforces single-instance token auth, and sends strict security headers", async () => {
    const token = generateInstanceToken()
    expect(token).toHaveLength(64)

    expect(() =>
      createDesktopLoopbackHandler({
        host: "0.0.0.0",
        port: 4173,
        instanceToken: token,
        bundles: new Map(),
      }),
    ).toThrow(/127\.0\.0\.1/)

    const handler = createDesktopLoopbackHandler({
      host: LOOPBACK_HOST,
      port: 4173,
      instanceToken: token,
      bundles: new Map(),
    })

    // Missing token -> 401
    const unauth = await handler(new Request("http://127.0.0.1:4173/health"))
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get("x-content-type-options")).toBe("nosniff")

    // Wrong token -> 401
    const wrong = await handler(
      new Request("http://127.0.0.1:4173/health", { headers: { [INSTANCE_TOKEN_HEADER]: "bad-token" } }),
    )
    expect(wrong.status).toBe(401)

    // Valid token -> 200
    const ok = await handler(
      new Request("http://127.0.0.1:4173/health", { headers: { [INSTANCE_TOKEN_HEADER]: token } }),
    )
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, host: "127.0.0.1", runtime: "electrobun" })

    // Host HTML includes frame-ancestors 'none' and nosniff
    const htmlRes = await handler(
      new Request("http://127.0.0.1:4173/", { headers: { [INSTANCE_TOKEN_HEADER]: token } }),
    )
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(htmlRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
  })

  it("verifies stax:// custom scheme via @stax/integrity, refuses conflicting URI pins/identities, and maps .mjs correctly", async () => {
    const originalBytes = enc.encode("<!doctype html><h1>Verified Desktop App</h1>")
    const moduleBytes = enc.encode("export const ready = true\n")
    const sealed = await sealManifest(
      { "/index.html": originalBytes, "/assets/chunk.mjs": moduleBytes },
      { appName: "wallet-app", appVersion: "1.0.0", creator: CREATOR, capabilities: ["wallet:read"] },
    )
    const appId = `${CREATOR}/wallet-app@1.0.0`
    const bundles = new Map<string, StaxBundleRecord>([
      [
        appId,
        {
          manifest: sealed.manifest,
          manifestIntegrity: sealed.manifestIntegrity,
          files: new Map([
            ["/index.html", originalBytes],
            ["/assets/chunk.mjs", moduleBytes],
          ]),
        },
      ],
    ])

    const validUri = `stax://${appId}/index.html?integrity=${encodeURIComponent(sealed.manifestIntegrity)}`
    const ok = await resolveStaxSchemeUri(validUri, bundles)
    expect(ok.ok).toBe(true)
    expect(ok.status).toBe(200)

    // .mjs module served with JavaScript MIME type
    const mjsRes = await resolveStaxSchemeUri(`stax://${appId}/assets/chunk.mjs`, bundles)
    expect(mjsRes.ok).toBe(true)
    expect(mjsRes.contentType).toBe("application/javascript; charset=utf-8")

    // Conflicting URI pin CANNOT supersede authoritative bundle.manifestIntegrity
    const wrongPinUri = `stax://${appId}/index.html?integrity=${encodeURIComponent(
      "sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    )}`
    const wrongPin = await resolveStaxSchemeUri(wrongPinUri, bundles)
    expect(wrongPin.ok).toBe(false)
    expect(wrongPin.status).toBe(403)
    expect(wrongPin.errorTag).toBe("IntegrityMismatchError")

    // Mismatched creator/version identity in bundle rejected
    const badCreatorBundles = new Map<string, StaxBundleRecord>([
      [
        `${OTHER}/wallet-app@1.0.0`,
        {
          manifest: sealed.manifest,
          manifestIntegrity: sealed.manifestIntegrity,
          files: new Map([["/index.html", originalBytes]]),
        },
      ],
    ])
    const badIdentity = await resolveStaxSchemeUri(`stax://${OTHER}/wallet-app@1.0.0/index.html`, badCreatorBundles)
    expect(badIdentity.ok).toBe(false)
    expect(badIdentity.status).toBe(403)
    expect(badIdentity.errorTag).toBe("SelfClaimMismatchError")

    // Tamper 1 byte -> deterministic HTTP 403 IntegrityMismatchError
    const tampered = new Uint8Array(originalBytes)
    tampered[0] = tampered[0]! ^ 0x01
    bundles.set(appId, {
      manifest: sealed.manifest,
      manifestIntegrity: sealed.manifestIntegrity,
      files: new Map([["/index.html", tampered]]),
    })
    const blocked = await resolveStaxSchemeUri(validUri, bundles)
    expect(blocked.ok).toBe(false)
    expect(blocked.status).toBe(403)
    expect(blocked.errorTag).toBe("IntegrityMismatchError")
  })

  it("wires OS Keychain Wallet + Native ZEVM Node into @stax/host pure DI layers", async () => {
    const layers = makeDesktopHostLayers({ account: CREATOR, port: 4173 })
    const summary = await Effect.runPromise(
      Effect.gen(function* () {
        const platform = yield* HostPlatform
        const wallet = yield* WalletService
        const node = yield* StaxNode
        const account = yield* wallet.getAccount()
        return {
          kind: platform.kind,
          keychain: platform.supportsNativeKeychain,
          zevm: platform.supportsNativeZevm,
          account,
          chainId: node.chainId,
        }
      }).pipe(Effect.provide(layers)),
    )
    expect(summary).toEqual({
      kind: "electrobun",
      keychain: true,
      zevm: true,
      account: CREATOR,
      chainId: 8453,
    })
  })
})
