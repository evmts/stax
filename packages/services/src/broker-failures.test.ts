import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { SsrfBlockedError } from "./ssrf.ts"
import {
  BrokerGrantMissingError,
  BrokerRateLimitError,
  BrokerUpstreamError,
  makeDataBrokerService,
  type BrokerOpDeclaration,
  type BrokerTransportResponse,
} from "./broker.ts"

const NOW = 1_765_000_000_000
const OP: BrokerOpDeclaration = {
  opId: "api.item",
  kind: "external_api",
  endpointTemplate: "https://api.example.com/item",
  maxBytes: 1024,
  timeoutMs: 1_000,
  schemaDigest: "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
}
const KEY = {
  user: `0xAbCdEf${"1".repeat(34)}`,
  appId: `0x${"1".repeat(40)}/stax-swap@1.0.0`,
  releaseDigest: `sha384-${"A".repeat(64)}`,
  opId: OP.opId,
}
const json = (body = '{"ok":true}', status = 200): BrokerTransportResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body: new TextEncoder().encode(body),
})

async function setup(
  respond: () => Promise<BrokerTransportResponse> = async () => json(),
  op: Partial<BrokerOpDeclaration> = {},
  resolveHost?: () => Promise<ReadonlyArray<string>>,
) {
  const calls = { count: 0 }
  const broker = makeDataBrokerService({
    transport: () => {
      calls.count += 1
      return respond()
    },
    ...(resolveHost ? { resolveHost } : {}),
  })
  await Effect.runPromise(broker.registerReleaseOps({ ...KEY, brokerOps: [{ ...OP, ...op }] }))
  await Effect.runPromise(broker.grantOp(KEY, { nowMs: NOW, expiresAtMs: NOW + 90_000 }))
  const ok = (nowMs = NOW) => Effect.runPromise(broker.invoke({ ...KEY, nowMs }))
  const fail = async (nowMs = NOW): Promise<unknown> => {
    const exit = await Effect.runPromiseExit(broker.invoke({ ...KEY, nowMs }))
    if (Exit.isSuccess(exit)) throw new Error("expected invoke to fail")
    return Cause.squash(exit.cause)
  }
  return { broker, calls, ok, fail }
}

describe("@stax/services broker failure paths", () => {
  it("honours a grant through its expiry instant and refuses it one millisecond later", async () => {
    const { calls, ok, fail } = await setup()
    expect((await ok(NOW + 90_000)).data).toEqual({ ok: true })
    expect(await fail(NOW + 90_001)).toBeInstanceOf(BrokerGrantMissingError)
    expect(calls.count).toBe(1)
  })

  it("refuses a revoked grant before any outbound request", async () => {
    const { broker, calls, fail } = await setup()
    expect(await Effect.runPromise(broker.revokeOp({ ...KEY, user: KEY.user.toLowerCase() }))).toBe(true)
    expect(await fail()).toBeInstanceOf(BrokerGrantMissingError)
    expect(calls.count).toBe(0)
  })

  it("frees a rate-limit slot exactly 60 seconds after the call that used it", async () => {
    const { ok, fail } = await setup(undefined, { rateLimitPerMinute: 2 })
    await ok(NOW)
    await ok(NOW + 1)
    expect(await fail(NOW + 59_999)).toBeInstanceOf(BrokerRateLimitError)
    await ok(NOW + 60_000)
    expect(await fail(NOW + 60_000)).toBeInstanceOf(BrokerRateLimitError)
  })

  it("refuses an invalid clock value before any outbound request", async () => {
    const { calls, fail } = await setup()
    for (const nowMs of [Number.NaN, -1, NOW + 0.5]) expect(await fail(nowMs)).toBeInstanceOf(BrokerUpstreamError)
    expect(calls.count).toBe(0)
  })

  it("fails closed when DNS resolution rejects", async () => {
    const { calls, fail } = await setup(undefined, {}, () => Promise.reject(new Error("SERVFAIL")))
    expect(await fail()).toBeInstanceOf(SsrfBlockedError)
    expect(calls.count).toBe(0)
  })

  it("applies timeoutMs to DNS resolution", async () => {
    const { calls, fail } = await setup(undefined, { timeoutMs: 20 }, () => new Promise<never>(() => {}))
    expect(await fail()).toMatchObject({ _tag: "BrokerUpstreamError", reason: "Broker op timed out after 20ms" })
    expect(calls.count).toBe(0)
  })

  it("types transport rejections, timeouts, HTTP errors, and malformed JSON", async () => {
    const reset = await setup(() => Promise.reject(new Error("socket hang up")))
    expect(await reset.fail()).toMatchObject({ _tag: "BrokerUpstreamError", reason: "socket hang up" })
    const hung = await setup(() => new Promise<never>(() => {}), { timeoutMs: 20 })
    expect(((await hung.fail()) as BrokerUpstreamError).reason).toContain("timed out after 20ms")
    for (const status of [199, 404, 503]) {
      const { fail } = await setup(async () => json(undefined, status))
      expect(await fail()).toMatchObject({ _tag: "BrokerUpstreamError", status })
    }
    const malformed = await setup(async () => json('{"price":'))
    expect(((await malformed.fail()) as BrokerUpstreamError).reason).toContain("invalid JSON")
  })
})
