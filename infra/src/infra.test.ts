import { describe, expect, it } from "bun:test"
import { Effect, Option, Redacted } from "effect"
import {
  DeploymentConfig,
  DeploymentConfigFromEnv,
  makeDeploymentConfigLayer,
} from "./config.ts"
import {
  STAX_SECURITY_HEADERS,
  SyncRoom,
  handleStaxEdgeRequest,
} from "./worker.ts"

describe("@stax/infra Alchemy-Effect IaC & StaxEdge runtime", () => {
  it("isolates private deployment identifiers via Redacted DeploymentConfig Effect Service", async () => {
    const privateLayer = makeDeploymentConfigLayer({
      environment: "production",
      publicHostname: "stack.tevm.sh",
      accountId: Option.some(Redacted.make("cf-private-acct-example")),
      zoneId: Option.some(Redacted.make("cf-private-zone-example")),
    })

    const cfg = await Effect.runPromise(DeploymentConfig.pipe(Effect.provide(privateLayer)))
    expect(cfg.publicHostname).toBe("stack.tevm.sh")
    expect(Option.isSome(cfg.accountId)).toBe(true)
    // Redacted string never prints raw secret in string coercion
    expect(String(Option.getOrThrow(cfg.accountId))).toBe("<redacted>")
    expect(Redacted.value(Option.getOrThrow(cfg.accountId))).toBe("cf-private-acct-example")
  })

  it("StaxEdge attaches strict CSP frame-ancestors and nosniff security headers", async () => {
    const res = await handleStaxEdgeRequest(new Request("https://stack.tevm.sh/health"), {
      PUBLIC_HOSTNAME: "stack.tevm.sh",
      STAX_ENV: "production",
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-security-policy")).toBe(
      STAX_SECURITY_HEADERS["content-security-policy"]!,
    )
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(await res.json()).toEqual({
      ok: true,
      service: "StaxEdge",
      hostname: "stack.tevm.sh",
      environment: "production",
    })
  })

  it("SyncRoom Durable Object enforces (cursor, generation) fencing with HTTP 409 on stale writes", async () => {
    const room = new SyncRoom()

    const r1 = await room.fetch(
      new Request("https://sync.internal/append", {
        method: "POST",
        body: JSON.stringify({ cursor: 1, generation: 1, actor: "alice", payload: { x: 1 }, timestampMs: 1 }),
      }),
    )
    expect(r1.status).toBe(200)

    const bump = await room.fetch(
      new Request("https://sync.internal/advance-generation", { method: "POST" }),
    )
    expect(await bump.json()).toEqual({ generation: 2 })

    // Stale generation write returns 409 Conflict
    const stale = await room.fetch(
      new Request("https://sync.internal/append", {
        method: "POST",
        body: JSON.stringify({ cursor: 2, generation: 1, actor: "bob", payload: { x: 99 }, timestampMs: 2 }),
      }),
    )
    expect(stale.status).toBe(409)

    // Current generation succeeds
    const r2 = await room.fetch(
      new Request("https://sync.internal/append", {
        method: "POST",
        body: JSON.stringify({ cursor: 2, generation: 2, actor: "alice", payload: { y: 2 }, timestampMs: 3 }),
      }),
    )
    expect(r2.status).toBe(200)
    const stateRes = await room.fetch(new Request("https://sync.internal/state"))
    const state = (await stateRes.json()) as { projection: Record<string, unknown>; cursor: number; generation: number }
    expect(state.projection).toEqual({ x: 1, y: 2 })
    expect(state.cursor).toBe(2)
    expect(state.generation).toBe(2)

    // Non-monotonic cursor jump returns 409 SyncFencingError
    const jumped = await room.fetch(
      new Request("https://sync.internal/append", {
        method: "POST",
        body: JSON.stringify({ cursor: 9, generation: 2, actor: "alice", payload: { z: 3 }, timestampMs: 4 }),
      }),
    )
    expect(jumped.status).toBe(409)
    const jumpBody = (await jumped.json()) as { error: string; reason: string }
    expect(jumpBody.error).toBe("SyncFencingError")

    // Unknown Durable Object route returns 404
    const notFound = await room.fetch(new Request("https://sync.internal/does-not-exist"))
    expect(notFound.status).toBe(404)
  })

  it("handles default StaxEdge routes and DeploymentConfigFromEnv defaults safely without private env vars", async () => {
    const rootRes = await handleStaxEdgeRequest(new Request("https://stack.tevm.sh/"))
    expect(rootRes.status).toBe(200)
    expect(rootRes.headers.get("content-security-policy")).toBe(
      STAX_SECURITY_HEADERS["content-security-policy"]!,
    )
    expect(rootRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(await rootRes.json()).toEqual({
      service: "StaxEdge",
      hostname: "stack.tevm.sh",
      message: "Stax local-first Ethereum edge gateway",
    })

    const defaultHealth = await handleStaxEdgeRequest(new Request("https://stack.tevm.sh/health"))
    expect(defaultHealth.status).toBe(200)
    expect(await defaultHealth.json()).toEqual({
      ok: true,
      service: "StaxEdge",
      hostname: "stack.tevm.sh",
      environment: "dev",
    })

    const envCfg = await Effect.runPromise(
      DeploymentConfig.pipe(Effect.provide(DeploymentConfigFromEnv)),
    )
    expect(envCfg.stackName).toBe("stax-edge")
    expect(envCfg.publicHostname).toBe("stack.tevm.sh")
    expect(envCfg.r2BucketName).toBe("stax-app-artifacts")
  })
})

it("keeps deployment layer overrides isolated while preserving unspecified defaults", async () => {
  const customLayer = makeDeploymentConfigLayer({
    stackName: "stax-preview",
    environment: "staging",
  })
  const custom = await Effect.runPromise(
    DeploymentConfig.pipe(Effect.provide(customLayer)),
  )
  const defaults = await Effect.runPromise(
    DeploymentConfig.pipe(Effect.provide(makeDeploymentConfigLayer({}))),
  )

  expect(custom.stackName).toBe("stax-preview")
  expect(custom.environment).toBe("staging")
  expect(custom.publicHostname).toBe("stack.tevm.sh")
  expect(custom.r2BucketName).toBe("stax-app-artifacts")
  expect(custom.compatibilityDate).toBe("2026-10-01")
  expect(Option.isNone(custom.accountId)).toBe(true)
  expect(Option.isNone(custom.zoneId)).toBe(true)
  expect(defaults).toEqual({
    ...custom,
    stackName: "stax-edge",
    environment: "dev",
  })
})

it("accepts a zone ID override while leaving the account ID absent", async () => {
  const zoneId = Redacted.make("cf-private-zone-example")
  const config = await Effect.runPromise(
    DeploymentConfig.pipe(
      Effect.provide(makeDeploymentConfigLayer({ zoneId: Option.some(zoneId) })),
    ),
  )

  expect(Option.isNone(config.accountId)).toBe(true)
  expect(Option.isSome(config.zoneId)).toBe(true)
  expect(Redacted.value(Option.getOrThrow(config.zoneId))).toBe("cf-private-zone-example")
})
