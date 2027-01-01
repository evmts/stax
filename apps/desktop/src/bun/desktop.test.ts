import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { PersonOnlyViolationError } from "@stax/core"
import { HostPlatform } from "@stax/host"
import { sealManifest } from "@stax/integrity"
import { StaxNode } from "@stax/node"
import { WalletService } from "@stax/services"
import electrobun from "../../electrobun.config.ts"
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
  it("accepts exactly one matching nonempty instance header after Fetch normalization", async () => {
    // All words of length 0..2 over {a, A}, and all ordered lists of 0..2 such fields.
    // The model uses the original fields, independent of how Fetch combines them.
    const words = ["", "a", "A", "aa", "aA", "Aa", "AA"]
    const lists = [
      [],
      ...words.map((word) => [word]),
      ...words.flatMap((first) => words.map((second) => [first, second])),
    ]
    const header = electrobun.runtime.singleInstanceTokenHeader
    for (const instanceToken of words) {
      const handler = createDesktopLoopbackHandler({ port: 4173, instanceToken, bundles: new Map() })
      for (const fields of lists) {
        const headers: [string, string][] = fields.map((value, index) => [
          index === 0 ? header.toUpperCase() : header,
          ` ${value}\t`,
        ])
        const response = await handler(new Request("http://127.0.0.1:4173/health", { headers }))
        const accepted = fields.length === 1 && instanceToken !== "" && fields[0] === instanceToken
        expect(response.status, JSON.stringify({ instanceToken, fields })).toBe(accepted ? 200 : 401)
        expect(await response.json()).toEqual(
          accepted
            ? { ok: true, host: "127.0.0.1", runtime: "electrobun" }
            : { error: "Unauthorized: invalid single-instance token" },
        )
      }
    }
  })

  it("keeps two loopback handlers independent across health, scheme, and host requests", async () => {
    function makeInstance(port: number, instanceToken: string) {
      const handler = createDesktopLoopbackHandler({ port, instanceToken, bundles: new Map() })
      return {
        instanceToken,
        request(path: string, token: string) {
          const headers = { [electrobun.runtime.singleInstanceTokenHeader]: token }
          return handler(new Request(`http://127.0.0.1:${port}${path}`, { headers }))
        },
      }
    }

    const first = makeInstance(4173, "0".repeat(64))
    const second = makeInstance(4174, "0".repeat(63) + "1")
    for (const [instance, other] of [[first, second], [second, first]] as const) {
      for (const path of ["/health", "/scheme?uri=stax%3A%2F%2Fexample", "/"]) {
        const response = await instance.request(path, other.instanceToken)
        expect(response.status, path).toBe(401)
        expect(response.headers.get("content-type")).toBe("application/json")
        expect(response.headers.get("x-content-type-options")).toBe("nosniff")
        expect(response.headers.get("cache-control")).toBe("no-store")
        expect(response.headers.get("referrer-policy")).toBe("no-referrer")
        expect(response.headers.has("x-stax-verified")).toBe(false)
        expect(await response.json()).toEqual({ error: "Unauthorized: invalid single-instance token" })
      }
      const own = await instance.request("/health?view=desktop", instance.instanceToken)
      expect(own.status).toBe(200)
      expect(own.headers.get("cache-control")).toBe("no-store")
      expect(own.headers.get("referrer-policy")).toBe("no-referrer")
    }
  })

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

    // End-to-end simulation -> person-only sign via desktop layers; agent trigger hard-refused
    const signResult = await Effect.runPromise(
      Effect.gen(function* () {
        const wallet = yield* WalletService
        const node = yield* StaxNode
        const tx = {
          chainId: 8453,
          from: CREATOR,
          to: OTHER,
          data: "0x" as const,
          valueWei: 1_000_000_000_000_000n,
          nonce: 0,
          gasLimit: 21_000n,
        }
        const simulation = yield* node.simulateBeforeSign(tx)
        const signed = yield* wallet.signTransaction({ tx, simulation, trigger: "user" })
        const agentExit = yield* Effect.exit(
          wallet.signTransaction({ tx, simulation, trigger: "agent" }),
        )
        return { signed, agentExit }
      }).pipe(Effect.provide(layers)),
    )
    expect(signResult.signed.signature.startsWith("0x")).toBe(true)
    expect(Exit.isFailure(signResult.agentExit)).toBe(true)
    if (Exit.isFailure(signResult.agentExit)) {
      expect(Cause.squash(signResult.agentExit.cause)).toBeInstanceOf(PersonOnlyViolationError)
    }
  })

  it("enforces stax:// error status codes (400/403/404), MIME types, and /scheme HTTP loopback verification headers", async () => {
    const htmlBytes = enc.encode("<!doctype html><p>ok</p>")
    const cssBytes = enc.encode("body { color: #111; }")
    const svgBytes = enc.encode("<svg xmlns='http://www.w3.org/2000/svg'/>")
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    const binBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef])
    const sealed = await sealManifest(
      {
        "/index.html": htmlBytes,
        "/app.css": cssBytes,
        "/icon.svg": svgBytes,
        "/vm.wasm": wasmBytes,
        "/blob.bin": binBytes,
      },
      { appName: "mime-app", appVersion: "1.0.0", creator: CREATOR, capabilities: ["node:read"] },
    )
    const appId = `${CREATOR}/mime-app@1.0.0`
    const bundles = new Map<string, StaxBundleRecord>([
      [
        appId,
        {
          manifest: sealed.manifest,
          manifestIntegrity: sealed.manifestIntegrity,
          files: new Map([
            ["/index.html", htmlBytes],
            ["/app.css", cssBytes],
            ["/icon.svg", svgBytes],
            ["/vm.wasm", wasmBytes],
            ["/blob.bin", binBytes],
          ]),
        },
      ],
    ])

    // Invalid URI -> 400 InvalidUri
    const badUri = await resolveStaxSchemeUri("https://evil.example/index.html", bundles)
    expect(badUri.ok).toBe(false)
    expect(badUri.status).toBe(400)
    expect(badUri.errorTag).toBe("InvalidUri")

    // Non-canonical traversal / double-slash / backslash paths -> 400 InvalidPath
    for (const badPath of ["../secret.js", "/assets//app.js", "/assets\\app.js"]) {
      const res = await resolveStaxSchemeUri(`stax://${appId}/${badPath}`, bundles)
      expect(res.ok).toBe(false)
      expect(res.status).toBe(400)
      expect(res.errorTag).toBe("InvalidPath")
    }

    // Missing bundle -> 404 BundleNotFound
    const missing = await resolveStaxSchemeUri(`stax://${CREATOR}/no-such@1.0.0/index.html`, bundles)
    expect(missing.ok).toBe(false)
    expect(missing.status).toBe(404)
    expect(missing.errorTag).toBe("BundleNotFound")

    // Unlisted resource -> 403 UnlistedResourceError
    const unlisted = await resolveStaxSchemeUri(`stax://${appId}/unlisted.js`, bundles)
    expect(unlisted.ok).toBe(false)
    expect(unlisted.status).toBe(403)
    expect(unlisted.errorTag).toBe("UnlistedResourceError")

    // MIME resolution across CSS, SVG, WASM, and unknown binary fallback
    expect((await resolveStaxSchemeUri(`stax://${appId}/app.css`, bundles)).contentType).toBe(
      "text/css; charset=utf-8",
    )
    expect((await resolveStaxSchemeUri(`stax://${appId}/icon.svg`, bundles)).contentType).toBe(
      "image/svg+xml",
    )
    expect((await resolveStaxSchemeUri(`stax://${appId}/vm.wasm`, bundles)).contentType).toBe(
      "application/wasm",
    )
    expect((await resolveStaxSchemeUri(`stax://${appId}/blob.bin`, bundles)).contentType).toBe(
      "application/octet-stream",
    )

    // Loopback /scheme route exposes x-stax-verified: true/false alongside strict CSP & nosniff
    const token = generateInstanceToken()
    const handler = createDesktopLoopbackHandler({
      host: LOOPBACK_HOST,
      port: 4173,
      instanceToken: token,
      bundles,
    })
    const okScheme = await handler(
      new Request(
        `http://127.0.0.1:4173/scheme?uri=${encodeURIComponent(`stax://${appId}/vm.wasm`)}`,
        { headers: { [INSTANCE_TOKEN_HEADER]: token } },
      ),
    )
    expect(okScheme.status).toBe(200)
    expect(okScheme.headers.get("x-stax-verified")).toBe("true")
    expect(okScheme.headers.get("content-type")).toBe("application/wasm")
    expect(okScheme.headers.get("x-content-type-options")).toBe("nosniff")

    const failScheme = await handler(
      new Request(
        `http://127.0.0.1:4173/scheme?uri=${encodeURIComponent(`stax://${appId}/unlisted.js`)}`,
        { headers: { [INSTANCE_TOKEN_HEADER]: token } },
      ),
    )
    expect(failScheme.status).toBe(403)
    expect(failScheme.headers.get("x-stax-verified")).toBe("false")
  })
})
