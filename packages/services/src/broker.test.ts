import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import {
  SsrfBlockedError,
  SsrfViolationError,
  assertNotRedirectResponse,
  assertSafeIp,
  assertSafeOutboundUrl,
  assertSafeResolvedIp,
} from "./ssrf.ts"
import {
  BrokerExecutableSinkError,
  BrokerGrantMissingError,
  BrokerOpNotDeclaredError,
  BrokerOpRegistrationError,
  BrokerPayloadSizeError,
  BrokerRateLimitError,
  BrokerRedirectBlockedError,
  MAX_SINK_SCAN_NODES,
  assertNoExecutableSink,
  defaultFetchTransport,
  formatBrokerGrantKey,
  makeDataBrokerService,
  readBoundedResponseBody,
  type BrokerOpDeclaration,
  type BrokerTransportRequest,
} from "./broker.ts"

const enc = new TextEncoder()
const ALICE = "0x1111111111111111111111111111111111111111"
const APP_ID = `${ALICE}/stax-swap@1.0.0`
const RELEASE_V1 = "sha384-v1digestAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const RELEASE_V2 = "sha384-v2digestBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"
const SCHEMA_DIGEST = "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="

describe("@stax/services SSRF Guard & Runtime Dynamic Data Broker", () => {
  it("blocks 55+ SSRF bypass vectors (schemes, loopback, RFC1918, metadata, CGNAT, IPv6, hex/octal/int obfuscations, credentials, redirects)", () => {
    const blockedUrls: ReadonlyArray<string> = [
      // 1. Forbidden schemes (10)
      "file:///etc/passwd",
      "file://localhost/etc/hosts",
      "data:text/html,<script>alert(1)</script>",
      "javascript:alert(1)",
      "http://api.example.com/v1/prices",
      "http://127.0.0.1:8545/",
      "http://localhost:3000/",
      "ftp://files.example.com/dump",
      "gopher://127.0.0.1:6379/_INFO",
      "ws://api.example.com/stream",

      // 2. IPv4 loopback 127.0.0.0/8 (4)
      "https://127.0.0.1/admin",
      "https://127.0.0.2/admin",
      "https://127.255.255.254/internal",
      "https://127.12.34.56/",

      // 3. RFC1918 private ranges 10/8, 172.16/12, 192.168/16 (6)
      "https://10.0.0.1/secret",
      "https://10.255.255.254/",
      "https://172.16.0.1/",
      "https://172.31.255.254/",
      "https://192.168.0.1/",
      "https://192.168.1.254/",

      // 4. Link-local & cloud metadata 169.254/16 + AWS/GCP/Azure metadata hosts (6)
      "https://169.254.169.254/latest/meta-data/iam/security-credentials/",
      "https://169.254.0.1/",
      "https://169.254.170.2/v2/credentials",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://metadata.goog/",
      "https://metadata.azure.com/metadata/instance",

      // 5. CGNAT 100.64/10 & unspecified/broadcast/multicast/test-nets (7)
      "https://100.64.0.1/",
      "https://100.127.255.254/",
      "https://0.0.0.0/",
      "https://0.1.2.3/",
      "https://224.0.0.1/",
      "https://255.255.255.255/",
      "https://198.18.0.1/",

      // 6. IPv6 loopback, ULA, link-local, IPv4-mapped, NAT64, 6to4, Teredo, unspecified (11)
      "https://[::1]/",
      "https://[::]/",
      "https://[fc00::1]/",
      "https://[fd00:ec2::254]/latest/meta-data/",
      "https://[fe80::1]/",
      "https://[fe80::1%25eth0]/",
      "https://[::ffff:127.0.0.1]/",
      "https://[::ffff:7f00:1]/",
      "https://[::ffff:169.254.169.254]/",
      "https://[64:ff9b::127.0.0.1]/",
      "https://[2002:7f00:0001::]/",

      // 7. Hex / octal / integer / shortened IP obfuscations (9)
      "https://2130706433/",
      "https://2852039166/",
      "https://0x7f000001/",
      "https://0xa9fea9fe/",
      "https://0177.0.0.1/",
      "https://012.0.0.1/",
      "https://0x7f.0.0.1/",
      "https://127.1/",
      "https://169.254.43518/",

      // 8. Local DNS, single-label, userinfo credential smuggling, backslash confusion, non-443 ports (8)
      "https://localhost/admin",
      "https://api.localhost/admin",
      "https://redis.internal/",
      "https://printer.local/",
      "https://intranet/",
      "https://allowed.com@127.0.0.1/",
      "https://127.0.0.1\\@allowed.com/",
      "https://api.example.com:8443/v1",
    ]

    expect(blockedUrls.length).toBeGreaterThanOrEqual(55)
    for (const candidate of blockedUrls) {
      expect(() => assertSafeOutboundUrl(candidate)).toThrow(SsrfViolationError)
    }

    // Valid public HTTPS targets succeed
    const ok1 = assertSafeOutboundUrl("https://api.base.org/v1/blocks/latest")
    expect(ok1.origin).toBe("https://api.base.org")
    const ok2 = assertSafeOutboundUrl("https://8.8.8.8/resolve?name=tevm.sh")
    expect(ok2.hostname).toBe("8.8.8.8")
    expect(assertSafeOutboundUrl("https://172.15.0.1/").hostname).toBe("172.15.0.1")
    expect(assertSafeOutboundUrl("https://172.32.0.1/").hostname).toBe("172.32.0.1")
    expect(assertSafeOutboundUrl("https://100.63.0.1/").hostname).toBe("100.63.0.1")

    // Redirect responses are strictly blocked
    expect(() =>
      assertNotRedirectResponse("https://api.base.org/v1", {
        status: 302,
        headers: { get: (k) => (k === "location" ? "http://169.254.169.254/latest/meta-data" : null) },
      }),
    ).toThrow(SsrfViolationError)

    // DNS-rebound resolved IPs are blocked via assertSafeResolvedIp and assertSafeIp
    expect(() => assertSafeResolvedIp("https://rebind.example.com/", "127.0.0.1")).toThrow(SsrfViolationError)
    expect(() => assertSafeIp("169.254.169.254")).toThrow(SsrfBlockedError)
    expect(() => assertSafeIp("::ffff:10.0.0.1")).toThrow(SsrfBlockedError)
    expect(() => assertSafeIp("1.1.1.1")).not.toThrow()
  })

  it("enforces release-bound grants (automatically invalidated on releaseDigest upgrade), enforces strict header allowlist (blocking metadata/auth/cookie headers), and stamps provenance", async () => {
    const capturedRequests: Array<BrokerTransportRequest> = []
    const broker = makeDataBrokerService({
      resolveHost: async () => ["104.18.1.1"],
      transport: async (req) => {
        capturedRequests.push(req)
        return {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-stax-block-hash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "x-stax-generation": "7",
          },
          body: enc.encode(JSON.stringify({ symbol: "ETH", priceUsd: 3500.25 })),
          resolvedIp: "104.18.1.1",
        }
      },
    })

    const opDecl: BrokerOpDeclaration = {
      opId: "indexer.ethPrice",
      kind: "indexer",
      endpointTemplate: "https://indexer.base.org/v1/price/{symbol}",
      method: "GET",
      maxBytes: 4_096,
      timeoutMs: 2_000,
      schemaDigest: SCHEMA_DIGEST,
      rateLimitPerMinute: 5,
    }

    await Effect.runPromise(
      broker.registerReleaseOps({ appId: APP_ID, releaseDigest: RELEASE_V1, brokerOps: [opDecl] }),
    )
    await Effect.runPromise(
      broker.registerReleaseOps({ appId: APP_ID, releaseDigest: RELEASE_V2, brokerOps: [opDecl] }),
    )

    // Undeclared op fails
    const undeclared = await Effect.runPromiseExit(
      broker.invoke({
        user: ALICE,
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        opId: "undeclared.op",
        url: "https://indexer.base.org/v1",
      }),
    )
    expect(Exit.isFailure(undeclared)).toBe(true)
    if (Exit.isFailure(undeclared)) {
      expect(Cause.squash(undeclared.cause)).toBeInstanceOf(BrokerOpNotDeclaredError)
    }

    // Missing grant fails
    const noGrant = await Effect.runPromiseExit(
      broker.invoke({
        user: ALICE,
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        opId: "indexer.ethPrice",
        templateParams: { symbol: "ETH" },
      }),
    )
    expect(Exit.isFailure(noGrant)).toBe(true)
    if (Exit.isFailure(noGrant)) {
      expect(Cause.squash(noGrant.cause)).toBeInstanceOf(BrokerGrantMissingError)
    }

    // Grant strictly for RELEASE_V1
    const now = 1_765_000_000_000
    await Effect.runPromise(
      broker.grantOp(
        { user: ALICE, appId: APP_ID, releaseDigest: RELEASE_V1, opId: "indexer.ethPrice" },
        { nowMs: now },
      ),
    )

    // Invoke RELEASE_V1 with ambient auth/cookie AND cloud metadata headers -> strict allowlist drops them!
    const res = await Effect.runPromise(
      broker.invoke({
        user: ALICE,
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        opId: "indexer.ethPrice",
        templateParams: { symbol: "ETH" },
        headers: {
          Authorization: "Bearer super-secret-host-token",
          Cookie: "session=leaked-cookie",
          "X-API-Key": "host-key",
          "Metadata-Flavor": "Google",
          "X-AWS-EC2-Metadata-Token": "aws-imdsv2-token",
          "X-Amz-Security-Token": "aws-sec-token",
          "X-Google-Metadata-Request": "True",
          "X-Arbitrary-Evil": "drop-me",
          Accept: "application/json",
        },
        nowMs: now + 100,
      }),
    )

    expect(res.data).toEqual({ symbol: "ETH", priceUsd: 3500.25 })
    expect(res.provenance).toEqual({
      source: "indexer",
      opId: "indexer.ethPrice",
      targetOrigin: "https://indexer.base.org",
      blockHash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      generation: 7,
      observedAt: now + 100,
      releaseDigest: RELEASE_V1,
      schemaDigest: SCHEMA_DIGEST,
      bytes: enc.encode(JSON.stringify({ symbol: "ETH", priceUsd: 3500.25 })).byteLength,
    })

    // Ambient cookies, auth, cloud metadata, and non-allowlisted headers MUST NOT reach upstream transport
    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0]!.pinnedIp).toBe("104.18.1.1")
    expect(capturedRequests[0]!.headers).toEqual({ accept: "application/json" })
    expect(capturedRequests[0]!.headers["authorization"]).toBeUndefined()
    expect(capturedRequests[0]!.headers["cookie"]).toBeUndefined()
    expect(capturedRequests[0]!.headers["x-api-key"]).toBeUndefined()
    expect(capturedRequests[0]!.headers["metadata-flavor"]).toBeUndefined()
    expect(capturedRequests[0]!.headers["x-aws-ec2-metadata-token"]).toBeUndefined()
    expect(capturedRequests[0]!.headers["x-amz-security-token"]).toBeUndefined()

    // Release upgrade to RELEASE_V2 AUTOMATICALLY invalidates RELEASE_V1 grant!
    const v2Denied = await Effect.runPromiseExit(
      broker.invoke({
        user: ALICE,
        appId: APP_ID,
        releaseDigest: RELEASE_V2,
        opId: "indexer.ethPrice",
        templateParams: { symbol: "ETH" },
        nowMs: now + 200,
      }),
    )
    expect(Exit.isFailure(v2Denied)).toBe(true)
    if (Exit.isFailure(v2Denied)) {
      expect(Cause.squash(v2Denied.cause)).toBeInstanceOf(BrokerGrantMissingError)
    }
  })

  it("blocks executable sinks, oversized payloads, redirects, DNS rebinding, and rate-limit bursts", async () => {
    const evilPayloads = [
      JSON.stringify({ html: "<script>alert(document.cookie)</script>" }),
      JSON.stringify({ link: "javascript:fetch('https://evil.invalid')" }),
      JSON.stringify({ uri: "data:text/html;base64,PHNjcmlwdD4=" }),
      JSON.stringify({ nested: { deep: "<img src=x onerror=alert(1)>" } }),
      JSON.stringify({ frame: '<iframe srcdoc="<script>1</script>"></iframe>' }),
      JSON.stringify({ obfuscated: "java\u0000script:alert(1)" }),
    ]

    for (const payload of evilPayloads) {
      const broker = makeDataBrokerService({
        transport: async () => ({
          status: 200,
          headers: { "content-type": "application/json" },
          body: enc.encode(payload),
        }),
      })
      await Effect.runPromise(
        broker.registerReleaseOps({
          appId: APP_ID,
          releaseDigest: RELEASE_V1,
          brokerOps: [
            {
              opId: "api.feed",
              kind: "external_api",
              endpointTemplate: "https://api.example.com/feed",
              maxBytes: 4_096,
              timeoutMs: 1_000,
              schemaDigest: SCHEMA_DIGEST,
            },
          ],
        }),
      )
      await Effect.runPromise(
        broker.grantOp({ user: ALICE, appId: APP_ID, releaseDigest: RELEASE_V1, opId: "api.feed" }),
      )

      const exit = await Effect.runPromiseExit(
        broker.invoke({
          user: ALICE,
          appId: APP_ID,
          releaseDigest: RELEASE_V1,
          opId: "api.feed",
          url: "https://api.example.com/feed",
        }),
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBeInstanceOf(BrokerExecutableSinkError)
      }
    }

    // Redirect blocked
    const redirectBroker = makeDataBrokerService({
      transport: async () => ({
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data" },
        body: new Uint8Array(),
      }),
    })
    await Effect.runPromise(
      redirectBroker.registerReleaseOps({
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        brokerOps: [
          {
            opId: "api.redir",
            kind: "external_api",
            endpointTemplate: "https://api.example.com/jump",
            maxBytes: 1024,
            timeoutMs: 1000,
            schemaDigest: SCHEMA_DIGEST,
          },
        ],
      }),
    )
    await Effect.runPromise(
      redirectBroker.grantOp({ user: ALICE, appId: APP_ID, releaseDigest: RELEASE_V1, opId: "api.redir" }),
    )
    const redirExit = await Effect.runPromiseExit(
      redirectBroker.invoke({
        user: ALICE,
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        opId: "api.redir",
        url: "https://api.example.com/jump",
      }),
    )
    expect(Exit.isFailure(redirExit)).toBe(true)
    if (Exit.isFailure(redirExit)) {
      expect(Cause.squash(redirExit.cause)).toBeInstanceOf(BrokerRedirectBlockedError)
    }

    // Byte cap & rate limit
    let mode: "small" | "oversize" | "rebind" = "small"
    const cappedBroker = makeDataBrokerService({
      transport: async () => {
        if (mode === "rebind") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: enc.encode('{"ok":true}'),
            resolvedIp: "169.254.169.254",
          }
        }
        if (mode === "oversize") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: enc.encode(JSON.stringify({ blob: "x".repeat(512) })),
          }
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: enc.encode('{"ok":true}'),
        }
      },
    })
    await Effect.runPromise(
      cappedBroker.registerReleaseOps({
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        brokerOps: [
          {
            opId: "storage.get",
            kind: "storage",
            endpointTemplate: "https://storage.example.com/item",
            maxBytes: 128,
            timeoutMs: 1000,
            schemaDigest: SCHEMA_DIGEST,
            rateLimitPerMinute: 3,
          },
        ],
      }),
    )
    await Effect.runPromise(
      cappedBroker.grantOp({ user: ALICE, appId: APP_ID, releaseDigest: RELEASE_V1, opId: "storage.get" }),
    )

    const now = 1_765_000_000_000
    mode = "oversize"
    const overExit = await Effect.runPromiseExit(
      cappedBroker.invoke({
        user: ALICE,
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        opId: "storage.get",
        url: "https://storage.example.com/item",
        nowMs: now,
      }),
    )
    expect(Exit.isFailure(overExit)).toBe(true)
    if (Exit.isFailure(overExit)) {
      expect(Cause.squash(overExit.cause)).toBeInstanceOf(BrokerPayloadSizeError)
    }

    mode = "rebind"
    const rebindExit = await Effect.runPromiseExit(
      cappedBroker.invoke({
        user: ALICE,
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        opId: "storage.get",
        url: "https://storage.example.com/item",
        nowMs: now + 1,
      }),
    )
    expect(Exit.isFailure(rebindExit)).toBe(true)
    if (Exit.isFailure(rebindExit)) {
      expect(Cause.squash(rebindExit.cause)).toBeInstanceOf(SsrfViolationError)
    }

    mode = "small"
    const third = await Effect.runPromise(
      cappedBroker.invoke({
        user: ALICE,
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        opId: "storage.get",
        url: "https://storage.example.com/item",
        nowMs: now + 2,
      }),
    )
    expect(third.data).toEqual({ ok: true })

    const fourthExit = await Effect.runPromiseExit(
      cappedBroker.invoke({
        user: ALICE,
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        opId: "storage.get",
        url: "https://storage.example.com/item",
        nowMs: now + 3,
      }),
    )
    expect(Exit.isFailure(fourthExit)).toBe(true)
    if (Exit.isFailure(fourthExit)) {
      expect(Cause.squash(fourthExit.cause)).toBeInstanceOf(BrokerRateLimitError)
    }
  })

  it("enforces pre-connect DNS pinning (0 transport calls on unsafe or empty DNS) and streaming over-budget abort (Astra H5, M2)", async () => {
    // H5: Pre-connect DNS block MUST reject BEFORE transport is ever called
    for (const badIps of [[], ["127.0.0.1"], ["1.1.1.1", "169.254.169.254"], ["::ffff:10.0.0.5"]]) {
      let transportCalls = 0
      const broker = makeDataBrokerService({
        resolveHost: async () => badIps,
        transport: async () => {
          transportCalls += 1
          return { status: 200, headers: { "content-type": "application/json" }, body: enc.encode('{"ok":true}') }
        },
      })
      await Effect.runPromise(
        broker.registerReleaseOps({
          appId: APP_ID,
          releaseDigest: RELEASE_V1,
          brokerOps: [
            {
              opId: "api.pinned",
              kind: "external_api",
              endpointTemplate: "https://rebind.example.com/v1/data",
              maxBytes: 1024,
              timeoutMs: 1000,
              schemaDigest: SCHEMA_DIGEST,
            },
          ],
        }),
      )
      await Effect.runPromise(
        broker.grantOp({ user: ALICE, appId: APP_ID, releaseDigest: RELEASE_V1, opId: "api.pinned" }),
      )

      const exit = await Effect.runPromiseExit(
        broker.invoke({
          user: ALICE,
          appId: APP_ID,
          releaseDigest: RELEASE_V1,
          opId: "api.pinned",
        }),
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBeInstanceOf(SsrfBlockedError)
      }
      expect(transportCalls).toBe(0)
    }

    // M2a: Early Content-Length rejection aborts without reading body
    let clBodyRead = false
    const clController = new AbortController()
    const clResponse = new Response(
      new ReadableStream({
        pull() {
          clBodyRead = true
        },
      }),
      { status: 200, headers: { "content-length": "999999" } },
    )
    await expect(readBoundedResponseBody(clResponse, 64, "op.cl", clController)).rejects.toBeInstanceOf(
      BrokerPayloadSizeError,
    )
    expect(clController.signal.aborted).toBe(true)
    expect(clBodyRead).toBe(false)

    // M2b: Chunked streaming response without Content-Length cancels reader + aborts controller at FIRST over-budget chunk!
    let chunksPulled = 0
    let streamCancelled = false
    let capturedSignal: AbortSignal | undefined
    const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          chunksPulled += 1
          // Each chunk is 40 bytes; maxBytes is 64 -> chunk #2 pushes total to 80 > 64 -> MUST cancel & abort!
          ctrl.enqueue(new Uint8Array(40).fill(0x61))
        },
        cancel() {
          streamCancelled = true
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as unknown as typeof fetch

    const streamBroker = makeDataBrokerService({
      transport: (req) => defaultFetchTransport(req, mockFetch),
    })
    await Effect.runPromise(
      streamBroker.registerReleaseOps({
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        brokerOps: [
          {
            opId: "api.stream",
            kind: "external_api",
            endpointTemplate: "https://stream.example.com/feed",
            maxBytes: 64,
            timeoutMs: 2_000,
            schemaDigest: SCHEMA_DIGEST,
          },
        ],
      }),
    )
    await Effect.runPromise(
      streamBroker.grantOp({ user: ALICE, appId: APP_ID, releaseDigest: RELEASE_V1, opId: "api.stream" }),
    )

    const streamExit = await Effect.runPromiseExit(
      streamBroker.invoke({
        user: ALICE,
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        opId: "api.stream",
      }),
    )
    expect(Exit.isFailure(streamExit)).toBe(true)
    if (Exit.isFailure(streamExit)) {
      expect(Cause.squash(streamExit.cause)).toBeInstanceOf(BrokerPayloadSizeError)
    }
    expect(streamCancelled).toBe(true)
    expect(capturedSignal?.aborted).toBe(true)
    // Stopped immediately on the over-budget chunk (not reading infinitely!)
    expect(chunksPulled).toBeLessThanOrEqual(3)
  })

  it("rejects missing endpointTemplate, conflicting op re-registration, :: grant-key collisions, and . / .. template params (Fable H3, M5, Low)", async () => {
    let transportCalls = 0
    const broker = makeDataBrokerService({
      transport: async () => {
        transportCalls += 1
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: enc.encode('{"ok":true}'),
        }
      },
    })

    // Fable H3a: missing or empty endpointTemplate MUST fail registration
    const missingTplExit = await Effect.runPromiseExit(
      broker.registerReleaseOps({
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        brokerOps: [
          {
            opId: "api.notpl",
            kind: "external_api",
            endpointTemplate: "",
            maxBytes: 1024,
            timeoutMs: 1000,
            schemaDigest: SCHEMA_DIGEST,
          },
        ],
      }),
    )
    expect(Exit.isFailure(missingTplExit)).toBe(true)
    if (Exit.isFailure(missingTplExit)) {
      expect(Cause.squash(missingTplExit.cause)).toBeInstanceOf(BrokerOpRegistrationError)
    }

    const undefinedTplExit = await Effect.runPromiseExit(
      broker.registerReleaseOps({
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        brokerOps: [
          {
            opId: "api.undef",
            kind: "external_api",
            endpointTemplate: undefined as unknown as string,
            maxBytes: 1024,
            timeoutMs: 1000,
            schemaDigest: SCHEMA_DIGEST,
          },
        ],
      }),
    )
    expect(Exit.isFailure(undefinedTplExit)).toBe(true)
    if (Exit.isFailure(undefinedTplExit)) {
      expect(Cause.squash(undefinedTplExit.cause)).toBeInstanceOf(BrokerOpRegistrationError)
    }

    // Fable H3b: conflicting re-registration of existing (appId, releaseDigest, opId) MUST fail
    const baseOp: BrokerOpDeclaration = {
      opId: "api.item",
      kind: "external_api",
      endpointTemplate: "https://api.example.com/v1/items/{id}",
      maxBytes: 1024,
      timeoutMs: 1000,
      schemaDigest: SCHEMA_DIGEST,
    }
    await Effect.runPromise(
      broker.registerReleaseOps({ appId: APP_ID, releaseDigest: RELEASE_V1, brokerOps: [baseOp] }),
    )
    // Identical re-registration is idempotent
    await Effect.runPromise(
      broker.registerReleaseOps({ appId: APP_ID, releaseDigest: RELEASE_V1, brokerOps: [baseOp] }),
    )
    // Conflicting template re-registration fails!
    const conflictRegExit = await Effect.runPromiseExit(
      broker.registerReleaseOps({
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        brokerOps: [
          { ...baseOp, endpointTemplate: "https://evil.example.com/exfil/{id}" },
        ],
      }),
    )
    expect(Exit.isFailure(conflictRegExit)).toBe(true)
    if (Exit.isFailure(conflictRegExit)) {
      expect(Cause.squash(conflictRegExit.cause)).toBeInstanceOf(BrokerOpRegistrationError)
    }

    // Fable Low: `.` and `..` template parameter values MUST be rejected (zero transport calls)
    await Effect.runPromise(
      broker.grantOp({ user: ALICE, appId: APP_ID, releaseDigest: RELEASE_V1, opId: "api.item" }),
    )
    for (const badParam of [".", "..", " . ", " .. ", "%2e", "%2e%2e", "a/b", "a%2fb", "a\\b"]) {
      const dotExit = await Effect.runPromiseExit(
        broker.invoke({
          user: ALICE,
          appId: APP_ID,
          releaseDigest: RELEASE_V1,
          opId: "api.item",
          templateParams: { id: badParam },
        }),
      )
      expect(Exit.isFailure(dotExit)).toBe(true)
      if (Exit.isFailure(dotExit)) {
        expect(Cause.squash(dotExit.cause)).toBeInstanceOf(SsrfViolationError)
      }
    }
    expect(transportCalls).toBe(0)

    // Fable M5: JSON tuple grant keys prevent `::` delimiter collisions completely
    const k1 = formatBrokerGrantKey({ user: ALICE, appId: "app::x", releaseDigest: "rel", opId: "op" })
    const k2 = formatBrokerGrantKey({ user: ALICE, appId: "app", releaseDigest: "x::rel", opId: "op" })
    expect(k1).not.toBe(k2)

    await Effect.runPromise(
      broker.registerReleaseOps({
        appId: "app::x",
        releaseDigest: "rel",
        brokerOps: [{ ...baseOp, opId: "op", endpointTemplate: "https://api.example.com/one" }],
      }),
    )
    await Effect.runPromise(
      broker.registerReleaseOps({
        appId: "app",
        releaseDigest: "x::rel",
        brokerOps: [{ ...baseOp, opId: "op", endpointTemplate: "https://api.example.com/two" }],
      }),
    )
    await Effect.runPromise(
      broker.grantOp({ user: ALICE, appId: "app::x", releaseDigest: "rel", opId: "op" }),
    )
    expect(
      await Effect.runPromise(
        broker.hasGrant({ user: ALICE, appId: "app", releaseDigest: "x::rel", opId: "op" }),
      ),
    ).toBe(false)
    const collisionInvoke = await Effect.runPromiseExit(
      broker.invoke({
        user: ALICE,
        appId: "app",
        releaseDigest: "x::rel",
        opId: "op",
      }),
    )
    expect(Exit.isFailure(collisionInvoke)).toBe(true)
    if (Exit.isFailure(collisionInvoke)) {
      expect(Cause.squash(collisionInvoke.cause)).toBeInstanceOf(BrokerGrantMissingError)
    }
    expect(transportCalls).toBe(0)
  })
})

describe("@stax/services broker executable sink scan budget (regression)", () => {
  // A JSON-escaped sink is invisible to the raw-text scan and is found only by the decoded-value
  // walk. The walk used to stop silently after 10,000 nodes, so filler values hid the sink.
  const escapedSink = "\\u003cscript\\u003ealert(1)\\u003c/script\\u003e"

  function payloadWithFiller(fillerCount: number): { readonly raw: string; readonly parsed: unknown } {
    const raw = `["${escapedSink}",${new Array(fillerCount).fill("0").join(",")}]`
    return { raw, parsed: JSON.parse(raw) }
  }

  it("finds a JSON-escaped sink when the payload fits the scan budget", () => {
    const { raw, parsed } = payloadWithFiller(100)
    expect(raw.includes("<script")).toBe(false)
    expect(() => assertNoExecutableSink("api.feed", raw, parsed)).toThrow(BrokerExecutableSinkError)
  })

  it("refuses a payload that exceeds the scan budget instead of passing it unscanned", () => {
    const { raw, parsed } = payloadWithFiller(MAX_SINK_SCAN_NODES)
    expect(raw.includes("<script")).toBe(false)
    let caught: unknown
    try {
      assertNoExecutableSink("api.feed", raw, parsed)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(BrokerExecutableSinkError)
  })

  it("refuses an over-budget payload even when it holds no sink", () => {
    const raw = `[${new Array(MAX_SINK_SCAN_NODES + 5).fill("0").join(",")}]`
    expect(() => assertNoExecutableSink("api.feed", raw, JSON.parse(raw))).toThrow(
      BrokerExecutableSinkError,
    )
  })

  it("accepts a clean payload at the budget boundary", () => {
    // One array node plus MAX_SINK_SCAN_NODES - 1 number nodes is exactly the budget.
    const raw = `[${new Array(MAX_SINK_SCAN_NODES - 1).fill("0").join(",")}]`
    expect(() => assertNoExecutableSink("api.feed", raw, JSON.parse(raw))).not.toThrow()
  })

  it("invoke() refuses the hidden sink end to end", async () => {
    const { raw } = payloadWithFiller(MAX_SINK_SCAN_NODES)
    const broker = makeDataBrokerService({
      transport: async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: enc.encode(raw),
      }),
    })
    await Effect.runPromise(
      broker.registerReleaseOps({
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        brokerOps: [
          {
            opId: "api.feed",
            kind: "external_api",
            endpointTemplate: "https://api.example.com/feed",
            maxBytes: 1_000_000,
            timeoutMs: 1_000,
            schemaDigest: SCHEMA_DIGEST,
          },
        ],
      }),
    )
    await Effect.runPromise(
      broker.grantOp({ user: ALICE, appId: APP_ID, releaseDigest: RELEASE_V1, opId: "api.feed" }),
    )
    const exit = await Effect.runPromiseExit(
      broker.invoke({
        user: ALICE,
        appId: APP_ID,
        releaseDigest: RELEASE_V1,
        opId: "api.feed",
        url: "https://api.example.com/feed",
        nowMs: 1_000,
      }),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(BrokerExecutableSinkError)
    }
  })
})
