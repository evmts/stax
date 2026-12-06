import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Exit, Layer } from "effect"
import { NodeReadError, type HexString } from "@stax/core"
import {
  WalletService,
  WalletServiceMemory,
  verifySimulationAttestation,
  type SimulationReceipt,
  type SigningScope,
  type TransactionRequest,
} from "@stax/services"
import {
  ExecutionEngine,
  TEVM_CLOUD_RESULT_DIGEST_DOMAIN,
  canonicalJson,
  computeTevmCloudResultDigest,
  fetchAndVerifyWitness,
  parseWitnessBundle,
  verifyWitnessBundle,
  witnessStateReader,
  type TevmCloudWitnessBundle,
  type WitnessVerification,
} from "./index.ts"
import { ExecutionEngineLocal } from "./execution-engine-local.ts"

/**
 * Fixtures come from a real Tevm Cloud stack: `executeAndBuildWitness` running on the native
 * ZEVM binary. Every `resultDigest` was computed by Tevm Cloud, not by this package.
 * Regenerate with `bun scripts/gen-tevm-cloud-witness-fixture.ts <out.json>`.
 */
const FIXTURES = JSON.parse(
  readFileSync(new URL("./fixtures/tevm-cloud-witness.json", import.meta.url), "utf8"),
) as {
  readonly upstreamDiffModePrestate: TevmCloudWitnessBundle
  readonly plain: TevmCloudWitnessBundle
  readonly overridden: TevmCloudWitnessBundle
}

const SECRET = "witness-verifier-test-attestation-secret"
const NOW = 1_765_000_000_000
const CALLER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"
const ROUTER = "0x2222222222222222222222222222222222222222"
const COUNTER = "0x1111111111111111111111111111111111111111"
const SLOT0 = `0x${"00".repeat(32)}`

function txFor(bundle: TevmCloudWitnessBundle, patch: Partial<TransactionRequest> = {}): TransactionRequest {
  return {
    chainId: bundle.chainId,
    from: CALLER,
    to: ROUTER,
    data: "0x",
    valueWei: 0n,
    nonce: 0,
    gasLimit: 100_000n,
    expiresAt: NOW + 30_000,
    ...patch,
  }
}

function run<A, E>(effect: Effect.Effect<A, E, ExecutionEngine>): Promise<Exit.Exit<A, E | NodeReadError>> {
  return Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(ExecutionEngineLocal))))
}

async function verified(bundle: TevmCloudWitnessBundle, tx = txFor(bundle)): Promise<WitnessVerification> {
  const exit = await run(verifyWitnessBundle(bundle, { tx, nowMs: NOW, attestationSecret: SECRET }))
  if (Exit.isFailure(exit)) throw new Error(`expected verification to succeed: ${String(exit.cause)}`)
  return exit.value
}

function failureOf<A, E>(exit: Exit.Exit<A, E>): E {
  if (Exit.isSuccess(exit)) throw new Error("expected failure, got success")
  const found = exit.cause.reasons.find((r) => r._tag === "Fail")
  if (found === undefined || found._tag !== "Fail") throw new Error(`expected typed failure: ${String(exit.cause)}`)
  return found.error
}

function sign(receipt: SimulationReceipt, tx: TransactionRequest, scope: SigningScope = "canonical", nowMs = NOW) {
  return Effect.runPromise(
    Effect.exit(
      Effect.gen(function* () {
        const wallet = yield* WalletService
        return yield* wallet.signTransaction({ tx, simulation: receipt, trigger: "user", nowMs })
      }).pipe(Effect.provide(WalletServiceMemory(CALLER, SECRET, scope))),
    ),
  )
}

function flipLastBit(hex: string): HexString {
  const last = Number.parseInt(hex.slice(-1), 16) ^ 1
  return `${hex.slice(0, -1)}${last.toString(16)}`
}

describe("Tevm Cloud resultDigest", () => {
  it("canonicalJson sorts keys, drops undefined, and tags bigints like Tevm Cloud", () => {
    expect(canonicalJson({ b: 1, a: [true, null, "x"], c: undefined, d: 5n })).toBe(
      '{"a":[true,null,"x"],"b":1,"d":"bigint:5"}',
    )
    expect(TEVM_CLOUD_RESULT_DIGEST_DOMAIN).toBe("tevm-cloud:run-result:v1")
  })

  it("reproduces the server resultDigest from the server's own claimed outcomes", async () => {
    for (const bundle of [FIXTURES.plain, FIXTURES.overridden, FIXTURES.upstreamDiffModePrestate]) {
      const claimed = bundle.claimedResult
      const digest = await Effect.runPromise(
        computeTevmCloudResultDigest({
          chainId: claimed.chainId,
          blockHash: claimed.block.hash,
          succeeded: claimed.succeeded,
          totalGasUsed: claimed.totalGasUsed,
          outcomes: claimed.outcomes,
        }),
      )
      expect(digest).toBe(bundle.resultDigest)
    }
  })
})

describe("closed-world witness re-execution", () => {
  it("re-executes in zevm-call.wasm, matches the server digest byte-for-byte, and mints a T1 receipt", async () => {
    const bundle = FIXTURES.plain
    const result = await verified(bundle)
    expect(result.localResultDigest).toBe(bundle.resultDigest)
    expect(result.execution.engine.name.length).toBeGreaterThan(0)
    expect(result.execution.status).toBe("success")

    const server = bundle.claimedResult.outcomes[0]!
    expect(result.outcome.gasUsed).toBe(server.gasUsed)
    expect(result.outcome.returnData).toBe(server.returnData)
    // Tevm Cloud interleaves callTracer logs in exact EVM emission order (COUNTER before ROUTER).
    expect(result.outcome.logs.map((l) => l.address)).toEqual([COUNTER, ROUTER])

    const receipt = result.receipt
    expect(receipt.executionKind).toBe("witness_reexecution")
    expect(receipt.trustTier).toBe("T1")
    expect(receipt.stateOverridden).toBe(false)
    expect(receipt.blockHash).toBe(bundle.block.hash)
    expect(receipt.simulationBlockHash).toBe(bundle.block.hash)
    expect(receipt.forkBlockNumber).toBe(BigInt(bundle.block.number))
    expect(receipt.gasUsed).toBe(BigInt(server.gasUsed))
    expect(receipt.succeeded).toBe(true)
    expect(await verifySimulationAttestation(receipt, SECRET)).toBe(true)
  })

  it("is accepted by a canonical WalletService", async () => {
    const bundle = FIXTURES.plain
    const tx = txFor(bundle)
    const { receipt } = await verified(bundle, tx)
    const exit = await sign(receipt, tx)
    expect(Exit.isSuccess(exit)).toBe(true)
  })

  it("hard-fails a server resultDigest tampered by one bit and mints nothing", async () => {
    const bundle = { ...FIXTURES.plain, resultDigest: flipLastBit(FIXTURES.plain.resultDigest) }
    const error = failureOf(
      await run(verifyWitnessBundle(bundle, { tx: txFor(bundle), nowMs: NOW, attestationSecret: SECRET })),
    )
    expect(error).toBeInstanceOf(NodeReadError)
    expect(error.reason).toContain("resultDigest mismatch")
    expect(error.reason).toContain(FIXTURES.plain.resultDigest)
  })

  it("hard-fails a tampered claimed return value even when the digest is left alone", async () => {
    const tamperedCode = FIXTURES.plain.prestate[COUNTER]!.code!.replace("6001", "6002")
    const bundle: TevmCloudWitnessBundle = {
      ...FIXTURES.plain,
      prestate: {
        ...FIXTURES.plain.prestate,
        [COUNTER]: { ...FIXTURES.plain.prestate[COUNTER]!, code: tamperedCode, codeHash: undefined },
      },
    }
    const error = failureOf(
      await run(verifyWitnessBundle(bundle, { tx: txFor(bundle), nowMs: NOW, attestationSecret: SECRET })),
    )
    expect(error.reason).toContain("resultDigest mismatch")
  })

  it("fails closed on a missing prestate slot without any upstream contact", async () => {
    const counter = FIXTURES.plain.prestate[COUNTER]!
    const bundle: TevmCloudWitnessBundle = {
      ...FIXTURES.plain,
      prestate: { ...FIXTURES.plain.prestate, [COUNTER]: { ...counter, storage: {} } },
    }
    const fetches: Array<unknown> = []
    const original = globalThis.fetch
    try {
      // The layer loads zevm-call.wasm by URL first. Every fetch after that is upstream contact.
      const exit = await Effect.runPromise(
        Effect.exit(
          Effect.gen(function* () {
            const engine = yield* ExecutionEngine
            globalThis.fetch = ((...args: Array<unknown>) => {
              fetches.push(args)
              return Promise.reject(new Error("closed-world verification must not fetch"))
            }) as typeof fetch
            return yield* verifyWitnessBundle(bundle, { tx: txFor(bundle), nowMs: NOW, attestationSecret: SECRET }).pipe(
              Effect.provideService(ExecutionEngine, engine),
            )
          }).pipe(Effect.provide(Layer.fresh(ExecutionEngineLocal))),
        ),
      )
      const error = failureOf(exit)
      expect(error).toBeInstanceOf(NodeReadError)
      expect(error.method).toBe("witness.storage")
      expect(error.reason).toContain(`slot ${SLOT0}`)
      expect(error.reason).toContain("closed-world")
      expect(fetches).toEqual([])
    } finally {
      globalThis.fetch = original
    }
  })

  it("fails closed on the bundle Tevm Cloud builds today, whose diffMode prestate omits the router", async () => {
    const bundle = FIXTURES.upstreamDiffModePrestate
    expect(bundle.prestate[ROUTER]).toBeUndefined()
    const error = failureOf(
      await run(verifyWitnessBundle(bundle, { tx: txFor(bundle), nowMs: NOW, attestationSecret: SECRET })),
    )
    expect(error.method).toBe("witness.account")
    expect(error.reason).toContain(ROUTER)
  })

  it("mints stateOverridden: true for a bundle with state overrides, and a canonical wallet refuses it", async () => {
    const bundle = FIXTURES.overridden
    const tx = txFor(bundle)
    const result = await verified(bundle, tx)
    expect(result.localResultDigest).toBe(bundle.resultDigest)
    expect(result.outcome.logs[0]!.data).toBe(`0x${"65".padStart(64, "0")}`)
    expect(result.receipt.executionKind).toBe("witness_reexecution")
    expect(result.receipt.stateOverridden).toBe(true)
    expect(result.receipt.trustTier).toBe("T0")
    const error = failureOf(await sign(result.receipt, tx))
    expect(error._tag).toBe("SimulationRequiredError")
    expect((error as { reason: string }).reason).toContain("state overrides")

    // Relabeling the receipt as unoverridden breaks its attestation.
    const relabeled = { ...result.receipt, stateOverridden: false, trustTier: "T1" as const }
    const relabeledError = failureOf(await sign(relabeled, tx))
    expect((relabeledError as { reason: string }).reason).toContain("attestation")
  })

  it("a canonical wallet refuses an expired, wrong-chain, tampered-digest, or local_evm witness receipt", async () => {
    const bundle = FIXTURES.plain
    const tx = txFor(bundle)
    const { receipt } = await verified(bundle, tx)

    const expired = failureOf(await sign(receipt, tx, "canonical", receipt.expiresAtMs + 1))
    expect((expired as { reason: string }).reason).toContain("expired")

    const wrongChain = failureOf(await sign({ ...receipt, chainId: 1 }, { ...tx, chainId: 1 }))
    expect((wrongChain as { reason: string }).reason).toContain("attestation")

    const chainMismatch = failureOf(await sign(receipt, { ...tx, chainId: 1 }))
    expect((chainMismatch as { reason: string }).reason).toContain("ChainId mismatch")

    const tamperedDigest = failureOf(await sign({ ...receipt, txDigest: flipLastBit(receipt.txDigest) }, tx))
    expect((tamperedDigest as { reason: string }).reason).toContain("attestation")

    const localEvm = failureOf(
      await sign({ ...receipt, executionKind: "local_evm", trustTier: "T0" }, tx),
    )
    expect((localEvm as { reason: string }).reason).toContain("local development chain")
  })

  it("refuses a tx that does not match the witnessed call", async () => {
    const bundle = FIXTURES.plain
    const cases: ReadonlyArray<[Partial<TransactionRequest>, string]> = [
      [{ chainId: 1 }, "chainId"],
      [{ to: COUNTER }, "to"],
      [{ data: "0x01" }, "data"],
      [{ valueWei: 1n }, "value"],
      [{ gasLimit: 99_999n }, "gas"],
      [{ nonce: 1 }, "nonce"],
    ]
    for (const [patch, field] of cases) {
      const error = failureOf(
        await run(verifyWitnessBundle(bundle, { tx: txFor(bundle, patch), nowMs: NOW, attestationSecret: SECRET })),
      )
      expect(error.method).toBe("verifyWitnessBundle")
      expect(error.reason).toContain(field)
    }
  })
})

describe("witness parsing and the closed-world reader", () => {
  it("parses the fixture and rejects malformed bundles with a reason", async () => {
    const parsed = await Effect.runPromise(parseWitnessBundle(JSON.parse(JSON.stringify(FIXTURES.plain))))
    expect(parsed.resultDigest).toBe(FIXTURES.plain.resultDigest)
    const bad: ReadonlyArray<[unknown, string]> = [
      [null, "object"],
      [{ ...FIXTURES.plain, schemaVersion: 2 }, "schemaVersion"],
      [{ ...FIXTURES.plain, resultDigest: "0x12" }, "resultDigest"],
      [{ ...FIXTURES.plain, calls: [] }, "calls"],
      [{ ...FIXTURES.plain, calls: [FIXTURES.plain.calls[0], FIXTURES.plain.calls[0]] }, "exactly one call"],
      [{ ...FIXTURES.plain, blockOverrides: { number: "0x5" } }, "blockOverrides"],
      [{ ...FIXTURES.plain, prestate: { "0xnot": {} } }, "prestate address"],
      [{ ...FIXTURES.plain, block: { ...FIXTURES.plain.block, hash: `0x${"00".repeat(32)}` } }, "block.hash"],
    ]
    for (const [input, needle] of bad) {
      const error = failureOf(await Effect.runPromise(Effect.exit(parseWitnessBundle(input))))
      expect(error.reason).toContain(needle)
    }
  })

  it("rejects code whose keccak does not match its declared codeHash", async () => {
    const counter = FIXTURES.plain.prestate[COUNTER]!
    const bundle: TevmCloudWitnessBundle = {
      ...FIXTURES.plain,
      prestate: { ...FIXTURES.plain.prestate, [COUNTER]: { ...counter, code: "0x00" } },
    }
    const error = failureOf(await Effect.runPromise(Effect.exit(witnessStateReader(bundle))))
    expect(error.reason).toContain("codeHash")
  })

  it("reads only the witness: accounts, slots, and the parent block hash", async () => {
    const reader = await Effect.runPromise(witnessStateReader(FIXTURES.plain))
    const counter = await Effect.runPromise(reader.account(COUNTER))
    expect(counter.code).toBe(FIXTURES.plain.prestate[COUNTER]!.code!)
    expect(await Effect.runPromise(reader.storage(COUNTER, 0n))).toBe(0x29n)
    const missing = failureOf(await Effect.runPromise(Effect.exit(reader.account(`0x${"33".repeat(20)}`))))
    expect(missing.method).toBe("witness.account")
    const missingHash = failureOf(await Effect.runPromise(Effect.exit(reader.blockHash(7n))))
    expect(missingHash.method).toBe("witness.blockHash")
  })

  it("a full `state` override reads unlisted slots as zero, as eth_call does", async () => {
    const bundle: TevmCloudWitnessBundle = {
      ...FIXTURES.plain,
      stateOverrides: { [COUNTER]: { state: { [SLOT0]: `0x${"07".padStart(64, "0")}` } } },
    }
    const reader = await Effect.runPromise(witnessStateReader(bundle))
    expect(await Effect.runPromise(reader.storage(COUNTER, 0n))).toBe(7n)
    expect(await Effect.runPromise(reader.storage(COUNTER, 1n))).toBe(0n)
  })
})

describe("fetchAndVerifyWitness", () => {
  const spec = {
    chainId: FIXTURES.plain.chainId,
    blockTag: "latest" as const,
    mode: "atomic" as const,
    calls: FIXTURES.plain.calls,
  }

  it("POSTs the spec to /v1/witness with the API key and verifies the response", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      requests.push({ url, init })
      return new Response(JSON.stringify(FIXTURES.plain), { status: 200 })
    }) as unknown as typeof fetch
    const exit = await run(
      fetchAndVerifyWitness({
        endpoint: "https://cloud.tevm.sh/",
        apiKey: "tc_test_key",
        spec,
        tx: txFor(FIXTURES.plain),
        nowMs: NOW,
        attestationSecret: SECRET,
        fetch: fetchImpl,
      }),
    )
    if (Exit.isFailure(exit)) throw new Error(String(exit.cause))
    expect(exit.value.receipt.trustTier).toBe("T1")
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe("https://cloud.tevm.sh/v1/witness")
    expect(requests[0]!.init.method).toBe("POST")
    expect(requests[0]!.init.redirect).toBe("error")
    expect((requests[0]!.init.headers as Record<string, string>)["authorization"]).toBe("Bearer tc_test_key")
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual(spec)
  })

  it("refuses non-https endpoints before any request", async () => {
    let called = false
    const fetchImpl = (async () => {
      called = true
      return new Response("{}")
    }) as unknown as typeof fetch
    const error = failureOf(
      await run(
        fetchAndVerifyWitness({
          endpoint: "http://127.0.0.1:8787",
          apiKey: "k",
          spec,
          tx: txFor(FIXTURES.plain),
          nowMs: NOW,
          fetch: fetchImpl,
        }),
      ),
    )
    expect(error.method).toBe("fetchAndVerifyWitness")
    expect(called).toBe(false)
  })

  it("surfaces HTTP errors, non-JSON bodies, chain mismatches, and transport failures", async () => {
    const cases: ReadonlyArray<[() => Promise<Response>, string]> = [
      [async () => new Response('{"error":{"message":"no credits"}}', { status: 402 }), "HTTP 402"],
      [async () => new Response("not json", { status: 200 }), "JSON"],
      [async () => new Response(JSON.stringify({ ...FIXTURES.plain, chainId: 1 }), { status: 200 }), "chainId"],
      [async () => Promise.reject(new Error("socket hang up")), "socket hang up"],
    ]
    for (const [respond, needle] of cases) {
      const error = failureOf(
        await run(
          fetchAndVerifyWitness({
            endpoint: "https://cloud.tevm.sh",
            apiKey: "k",
            spec,
            tx: txFor(FIXTURES.plain),
            nowMs: NOW,
            fetch: respond as unknown as typeof fetch,
          }),
        ),
      )
      expect(error).toBeInstanceOf(NodeReadError)
      expect(error.reason).toContain(needle)
    }
  })
})
