// Seeded adversarial fuzzer for the @stax/node simulator stack.
//
// Covers (packages/node/src):
//   - router.ts: routeNodeRead against an independent table reference over the full cross
//     product of modes x kinds x cache flags x block positions plus random block numbers,
//     and EpochStateCache against a reference model.
//   - node.ts: makeStaxNode (setBalance, deployBytecode, getAccount, getBytecode, advanceEpoch,
//     resetFork, route, epoch, blockHash, simulateBeforeSign, simulateTransaction) driven by random
//     operation sequences and checked against a reference model, plus estimateExecutionGas and the
//     receipt digest stability / sensitivity contract.
//   - trace-simulator.ts: buildFullSimulationTrace over random calldata, bytecode, value, gas limits
//     and sender balances (well formed call tree, gas accounting, storage diffs, logs, determinism).
//   - abi-inspector.ts: encodeCalldataAuto / decodeCalldataAuto round trip for every supported ABI
//     type, selector stability, extractWhatsAbi, slot derivation, and hostile inputs.
//
// Reproduce a failure exactly (the failing case prints its seed and case index):
//
//   STAX_FUZZ_SEED=<seed> bun test fuzz/simulator.fuzz.test.ts
//
// STAX_FUZZ_SCALE=<n> multiplies every iteration count.

import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { NodeReadError, type NodeMode } from "../packages/core/src/index.ts"
import {
  BASE_SWAP_ROUTER02,
  BASE_USDC_ADDRESS,
  BASE_WETH_ADDRESS,
  verifySimulationAttestation,
  type SimulationReceipt,
  type TransactionRequest,
} from "../packages/services/src/index.ts"
import {
  EpochStateCache,
  KNOWN_FUNCTION_SIGNATURES,
  KNOWN_EVENT_TOPICS,
  SEEDED_CONTRACT_BYTECODES,
  buildFullSimulationTrace,
  computeEventTopic,
  computeSelector,
  decodeCalldataAuto,
  deriveMappingSlot,
  deriveNestedMappingSlot,
  encodeCalldataAuto,
  encodeUniswapV3ExactInputSingle,
  estimateExecutionGas,
  extractWhatsAbi,
  formatImmutableCacheKey,
  makeStaxNode,
  padUint256Hex,
  routeNodeRead,
  type FullSimulationTrace,
  type NodeReadRequest,
  type NodeReadTarget,
  type StaxNodeShape,
  type TraceCallFrame,
} from "../packages/node/src/index.ts"
import { FUZZ_SEED, HOSTILE_NUMBERS, Rng, VectorCounter, fuzzCase, iterations } from "./_harness.ts"

// Generous per-test ceiling: every campaign finishes in well under a second on an idle 4 vCPU box,
// but shared CI containers can stall. Hangs are still caught.
setDefaultTimeout(30_000)

const counter = new VectorCounter("simulator")
afterAll(() => counter.report())

const root = new Rng(FUZZ_SEED)

const MODES: ReadonlyArray<NodeMode> = ["trusted_local", "trusted_fork", "light_client"]
const KINDS: ReadonlyArray<NodeReadRequest["kind"]> = [
  "block_by_number",
  "immutable_bytecode",
  "mutable_account",
  "address_history",
]
const HEX32_RE = /^0x[0-9a-f]{64}$/
const ADDR_LOWER_RE = /^0x[0-9a-f]{40}$/
const NOW_BASE = 1_700_000_000_000

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

type Outcome<A, E> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: E | unknown }

async function run<A, E>(effect: Effect.Effect<A, E>): Promise<Outcome<A, E>> {
  const exit = await Effect.runPromiseExit(effect)
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
  return { ok: false, error: Cause.squash(exit.cause) }
}

function expectNodeReadError(outcome: Outcome<unknown, unknown>, what: string): void {
  if (outcome.ok) throw new Error(`${what}: expected NodeReadError, got success`)
  if (!(outcome.error instanceof NodeReadError)) {
    throw new Error(`${what}: expected typed NodeReadError, got ${String(outcome.error)}`)
  }
}

function randomAddress(rng: Rng): string {
  return rng.hex(20)
}

function mixCase(rng: Rng, hex: string): string {
  let out = "0x"
  for (const ch of hex.slice(2)) out += rng.bool() ? ch.toUpperCase() : ch.toLowerCase()
  return out
}

function invalidAddress(rng: Rng): string {
  const valid = rng.hex(20).slice(2)
  return rng.pick([
    "",
    "0x",
    `0x${valid.slice(1)}`,
    `0x${valid}0`,
    `0X${valid}`,
    valid,
    ` 0x${valid}`,
    `0x${valid} `,
    `0x${valid.slice(0, 39)}g`,
    `0x${valid.slice(0, 20)}\u0000${valid.slice(21)}`,
    `0x${"0".repeat(64)}`,
    rng.string(48),
  ])
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  let out = "0x"
  for (const b of new Uint8Array(digest)) out += b.toString(16).padStart(2, "0")
  return out
}

function hexToBytesStrict(hex: string): Uint8Array {
  const clean = hex.slice(2)
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

// ---------------------------------------------------------------------------
// Independent reference router (table driven, written from the documented contract)
// ---------------------------------------------------------------------------

const MISS_TABLE: Readonly<Record<NodeMode, { readonly mutable: NodeReadTarget; readonly bytecode: NodeReadTarget; readonly block: NodeReadTarget }>> = {
  trusted_local: { mutable: "local_evm", bytecode: "local_evm", block: "local_evm" },
  trusted_fork: { mutable: "fork_engine", bytecode: "fork_engine", block: "upstream_rpc" },
  light_client: { mutable: "light_client_verified", bytecode: "light_client_verified", block: "light_client_verified" },
}

function referenceRoute(
  kind: NodeReadRequest["kind"],
  mode: NodeMode,
  forkBlock: bigint | undefined,
  blockNumber: bigint | undefined,
  inImmutableCache: boolean,
  inEpochCache: boolean,
): NodeReadTarget {
  if (kind === "address_history") return "minimal_indexer"
  const miss = MISS_TABLE[mode]
  if (kind === "mutable_account") return inEpochCache ? "lru_cache" : miss.mutable
  if (kind === "immutable_bytecode") {
    if (inImmutableCache) return "lru_cache"
    if (mode !== "trusted_fork") return miss.bytecode
    const finalized = forkBlock !== undefined && blockNumber !== undefined && blockNumber <= forkBlock
    return finalized ? "upstream_rpc" : "fork_engine"
  }
  // block_by_number
  const bn = blockNumber ?? 0n
  if (mode === "trusted_fork" && bn > (forkBlock ?? 0n)) return inEpochCache ? "lru_cache" : "fork_engine"
  return inImmutableCache ? "lru_cache" : miss.block
}

function makeRequest(kind: NodeReadRequest["kind"], address: string, blockNumber: bigint | undefined): NodeReadRequest {
  switch (kind) {
    case "block_by_number":
      return { kind, blockNumber: blockNumber ?? 0n }
    case "immutable_bytecode":
      return blockNumber === undefined ? { kind, address } : { kind, address, blockNumber }
    case "mutable_account":
      return { kind, address }
    case "address_history":
      return { kind, address }
  }
}

function assertRouterSafety(mode: NodeMode, kind: NodeReadRequest["kind"], target: NodeReadTarget): void {
  if (kind === "address_history") {
    expect(target).toBe("minimal_indexer")
    return
  }
  // No EVM read ever routes to the indexer.
  expect(target).not.toBe("minimal_indexer")
  if (mode === "trusted_local") expect(["lru_cache", "local_evm"]).toContain(target)
  if (mode === "trusted_fork" && kind === "mutable_account") expect(["lru_cache", "fork_engine"]).toContain(target)
}

describe("router.ts routeNodeRead", () => {
  it("matches the table reference over the full cross product", async () => {
    const rng = root.fork(1)
    const addr = randomAddress(rng)
    const forkBlocks: ReadonlyArray<bigint | undefined> = [undefined, 0n, 1n, 25_000_000n, (1n << 64n) - 1n]
    let index = 0
    for (const mode of MODES) {
      for (const kind of KINDS) {
        for (const inImmutableCache of [false, true]) {
          for (const inEpochCache of [false, true]) {
            for (const forkBlock of forkBlocks) {
              const fb = forkBlock ?? 0n
              const positions: ReadonlyArray<bigint | undefined> = [
                undefined,
                0n,
                fb > 0n ? fb - 1n : 0n,
                fb,
                fb + 1n,
                fb + 1_000_000n,
              ]
              for (const blockNumber of positions) {
                if (kind === "block_by_number" && blockNumber === undefined) continue
                await fuzzCase("router-cross", index++, () => {
                  const state = {
                    mode,
                    ...(forkBlock !== undefined ? { forkBlockNumber: forkBlock } : {}),
                    epoch: 0,
                    inImmutableCache,
                    inEpochCache,
                  }
                  const target = routeNodeRead(makeRequest(kind, addr, blockNumber), state)
                  expect(target).toBe(referenceRoute(kind, mode, forkBlock, blockNumber, inImmutableCache, inEpochCache))
                  assertRouterSafety(mode, kind, target)
                  counter.tick()
                })
              }
            }
          }
        }
      }
    }
  })

  it("matches the reference for random block numbers, epochs and addresses", async () => {
    const rng = root.fork(2)
    for (let i = 0; i < iterations(600); i++) {
      await fuzzCase("router-random", i, () => {
        const mode = rng.pick(MODES)
        const kind = rng.pick(KINDS)
        const forkBlock = rng.bool(0.15) ? undefined : rng.bigint(rng.pick([8, 32, 64, 256]))
        const blockNumber =
          kind === "block_by_number" || rng.bool(0.7) ? rng.bigint(rng.pick([8, 32, 64, 256])) : undefined
        const inImmutableCache = rng.bool()
        const inEpochCache = rng.bool()
        const epoch = rng.int(0, 1_000_000)
        const target = routeNodeRead(makeRequest(kind, mixCase(rng, randomAddress(rng)), blockNumber), {
          mode,
          ...(forkBlock !== undefined ? { forkBlockNumber: forkBlock } : {}),
          epoch,
          inImmutableCache,
          inEpochCache,
        })
        expect(target).toBe(referenceRoute(kind, mode, forkBlock, blockNumber, inImmutableCache, inEpochCache))
        assertRouterSafety(mode, kind, target)
        counter.tick()
      })
    }
  })

  it("formatImmutableCacheKey namespaces chain, block and address", async () => {
    const rng = root.fork(3)
    for (let i = 0; i < iterations(200); i++) {
      await fuzzCase("cache-key", i, () => {
        const chainId = rng.int(1, 1_000_000)
        const block = rng.bigint(64)
        const addr = randomAddress(rng)
        const key = formatImmutableCacheKey(chainId, block, mixCase(rng, addr))
        expect(key).toBe(`${chainId}:${block.toString(10)}:${addr}`)
        expect(formatImmutableCacheKey(chainId + 1, block, addr)).not.toBe(key)
        expect(formatImmutableCacheKey(chainId, block + 1n, addr)).not.toBe(key)
        counter.tick()
      })
    }
  })
})

describe("router.ts EpochStateCache", () => {
  it("immutable entries survive epoch changes and mutable entries never do", async () => {
    const rng = root.fork(4)
    for (let seq = 0; seq < iterations(120); seq++) {
      await fuzzCase("epoch-cache", seq, () => {
        const cache = new EpochStateCache()
        const immutable = new Map<string, string>()
        const mutable = new Map<string, string>()
        let epoch = 0
        const keys = Array.from({ length: 6 }, (_, k) => `k${k}`)
        for (let step = 0; step < 30; step++) {
          const key = rng.pick(keys)
          const value = rng.string(8)
          switch (rng.int(0, 6)) {
            case 0:
              cache.setImmutable(key, value)
              immutable.set(key, value)
              break
            case 1:
              cache.setMutable(key, value)
              mutable.set(key, value)
              break
            case 2:
              expect(cache.getImmutable(key)).toBe(immutable.get(key))
              break
            case 3:
              expect(cache.getMutable(key)).toBe(mutable.get(key))
              break
            case 4: {
              const next = cache.advanceEpoch()
              epoch += 1
              mutable.clear()
              expect(next).toBe(epoch)
              break
            }
            case 5: {
              const next = cache.resetFork()
              epoch += 1
              mutable.clear()
              expect(next).toBe(epoch)
              break
            }
            default:
              expect(cache.epoch).toBe(epoch)
          }
          counter.tick()
        }
        for (const key of keys) {
          expect(cache.getImmutable(key)).toBe(immutable.get(key))
          expect(cache.getMutable(key)).toBe(mutable.get(key))
        }
        cache.advanceEpoch()
        for (const key of keys) {
          expect(cache.getMutable(key)).toBeUndefined()
          expect(cache.getImmutable(key)).toBe(immutable.get(key))
        }
      })
    }
  })
})

// ---------------------------------------------------------------------------
// makeStaxNode against a reference model
// ---------------------------------------------------------------------------

const GAS_TABLE: Readonly<Record<string, bigint>> = {
  "0x04e45aaf": 128_420n,
  "0x095ea7b3": 46_210n,
  "0xa9059cbb": 51_640n,
  "0xd0e30db0": 45_038n,
}

function referenceGas(data: string): bigint {
  if (data.length <= 2) return 21_000n
  return GAS_TABLE[data.slice(0, 10).toLowerCase()] ?? 45_000n
}

function referenceAlwaysReverts(bytecode: string): boolean {
  const clean = bytecode.toLowerCase().replace(/^0x/, "")
  return ["fe", "fd", "60006000fd", "5f5ffd", "600080fd"].some((p) => clean.startsWith(p))
}

interface NodeModel {
  readonly mode: NodeMode
  readonly chainId: number
  readonly forkBlock: bigint
  readonly initialBalances: ReadonlyMap<string, bigint>
  readonly initialNonces: ReadonlyMap<string, number>
  readonly initialCode: ReadonlyMap<string, string>
  balances: Map<string, bigint>
  nonces: Map<string, number>
  forkCode: Map<string, string>
  acctRead: Set<string>
  epoch: number
}

function clearMutable(model: NodeModel): void {
  model.epoch += 1
  model.forkCode = new Map()
  model.acctRead = new Set()
}

function modelBytecode(model: NodeModel, addr: string): string {
  return model.forkCode.get(addr) ?? model.initialCode.get(addr) ?? "0x"
}

function modelRoute(model: NodeModel, request: NodeReadRequest): NodeReadTarget {
  if (request.kind === "immutable_bytecode") {
    const addr = request.address.toLowerCase()
    const inImm =
      !model.forkCode.has(addr) &&
      (request.blockNumber ?? model.forkBlock) === model.forkBlock &&
      model.initialCode.has(addr)
    return referenceRoute(request.kind, model.mode, model.forkBlock, request.blockNumber, inImm, false)
  }
  if (request.kind === "mutable_account") {
    return referenceRoute(request.kind, model.mode, model.forkBlock, undefined, false, model.acctRead.has(request.address.toLowerCase()))
  }
  if (request.kind === "block_by_number") {
    return referenceRoute(request.kind, model.mode, model.forkBlock, request.blockNumber, false, false)
  }
  return "minimal_indexer"
}

function randomBytecode(rng: Rng): string {
  return rng.pick([
    "0x",
    "0xfe",
    "0xfd",
    "0x60006000fd",
    "0x5f5ffd",
    "0x600080fd",
    "0x6000",
    rng.hex(rng.int(1, 48)),
    `0xFD${rng.hex(4).slice(2)}`,
  ])
}

function invalidBytecode(rng: Rng): string {
  return rng.pick(["0x0", "0xabc", "deadbeef", "0xzz", `0x${rng.hex(3).slice(2)}g`, "0x 00", ""])
}

interface TxSpec {
  readonly tx: TransactionRequest
  readonly nowMs: number
}

function randomCalldata(rng: Rng): string {
  switch (rng.int(0, 6)) {
    case 0:
      return "0x"
    case 1:
      return `0x04e45aaf${rng.hex(rng.int(0, 64)).slice(2)}`
    case 2:
      return `0x095ea7b3${rng.hex(rng.int(0, 64)).slice(2)}`
    case 3:
      return `0xa9059cbb${rng.hex(rng.int(0, 64)).slice(2)}`
    case 4:
      return rng.bool() ? "0xd0e30db0" : "0xD0E30DB0"
    default:
      return rng.hex(rng.int(1, 80))
  }
}

async function referenceSimulate(
  model: NodeModel,
  tx: TransactionRequest,
  nowMs: number,
): Promise<{
  readonly succeeded: boolean
  readonly gasUsed: bigint
  readonly blockHash: string
  readonly expiresAt: number
  readonly expiresAtMs: number
}> {
  const from = tx.from.toLowerCase()
  const to = tx.to.toLowerCase()
  const blockHash = await sha256Hex(`stax:fork-block:v1:${model.chainId}:${model.forkBlock.toString(10)}:${model.epoch}`)
  const expiresAt = tx.expiresAt ?? nowMs + 60_000
  const gas = referenceGas(tx.data)
  const succeeded =
    gas <= tx.gasLimit &&
    (model.balances.get(from) ?? 0n) >= tx.valueWei &&
    tx.chainId === model.chainId &&
    !referenceAlwaysReverts(modelBytecode(model, to)) &&
    (tx.simulationBlockHash === undefined || tx.simulationBlockHash.toLowerCase() === blockHash) &&
    expiresAt >= nowMs
  return {
    succeeded,
    gasUsed: succeeded ? gas : tx.gasLimit,
    blockHash,
    expiresAt,
    expiresAtMs: Math.min(nowMs + 60_000, expiresAt),
  }
}

async function referenceTxDigest(tx: TransactionRequest): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      chainId: tx.chainId,
      from: tx.from.toLowerCase(),
      to: tx.to.toLowerCase(),
      data: tx.data.toLowerCase(),
      valueWei: tx.valueWei.toString(),
      nonce: tx.nonce,
      gasLimit: tx.gasLimit.toString(),
    }),
  )
}

async function checkReceipt(
  model: NodeModel,
  tx: TransactionRequest,
  nowMs: number,
  receipt: SimulationReceipt,
  secret: string,
): Promise<void> {
  const ref = await referenceSimulate(model, tx, nowMs)
  expect(receipt.succeeded).toBe(ref.succeeded)
  expect(receipt.gasUsed).toBe(ref.gasUsed)
  expect(receipt.blockHash).toBe(ref.blockHash)
  expect(receipt.simulationBlockHash).toBe(ref.blockHash)
  expect(receipt.chainId).toBe(tx.chainId)
  expect(receipt.forkBlockNumber).toBe(model.forkBlock)
  expect(receipt.simulatedAtMs).toBe(nowMs)
  expect(receipt.expiresAt).toBe(ref.expiresAt)
  expect(receipt.expiresAtMs).toBe(ref.expiresAtMs)
  expect(receipt.verifierTag).toBe("zevm-local-fork")
  expect(receipt.executionKind).toBe("fork_execution")
  expect(receipt.envelopeDigest).toMatch(HEX32_RE)
  expect(receipt.canonicalEnvelopeDigest).toBe(receipt.envelopeDigest)
  expect(receipt.txDigest).toBe(await referenceTxDigest(tx))
  if (ref.succeeded && tx.valueWei > 0n) {
    expect(receipt.assetDeltas).toEqual([
      { asset: `ETH:${tx.from.toLowerCase()}`, deltaWei: -tx.valueWei },
      { asset: `ETH:${tx.to.toLowerCase()}`, deltaWei: tx.valueWei },
    ])
  } else {
    expect(receipt.assetDeltas).toEqual([])
  }
  expect(await verifySimulationAttestation(receipt, secret)).toBe(true)
}

function hostileTxField(rng: Rng, base: TransactionRequest): { readonly tx: TransactionRequest; readonly nowMs?: number } {
  const bad = rng.pick(HOSTILE_NUMBERS)
  switch (rng.int(0, 9)) {
    case 0:
      return { tx: { ...base, chainId: bad } }
    case 1:
      return { tx: { ...base, chainId: 0 } }
    case 2:
      return { tx: { ...base, nonce: bad } }
    case 3:
      return { tx: { ...base, expiresAt: bad } }
    case 4:
      return { tx: base, nowMs: bad }
    case 5:
      return { tx: { ...base, valueWei: -1n - rng.bigint(64) } }
    case 6:
      return { tx: { ...base, gasLimit: -1n - rng.bigint(64) } }
    case 7:
      return { tx: { ...base, maxFeePerGas: -1n - rng.bigint(64) } }
    case 8:
      return { tx: { ...base, maxPriorityFeePerGas: -1n - rng.bigint(64) } }
    default:
      return { tx: rng.bool() ? { ...base, from: invalidAddress(rng) } : { ...base, to: invalidAddress(rng) } }
  }
}

describe("node.ts makeStaxNode against a reference model", () => {
  it("random operation sequences agree with the model", async () => {
    const rng = root.fork(5)
    let caseIndex = 0
    for (let seq = 0; seq < iterations(45); seq++) {
      const mode = rng.pick(MODES)
      const chainId = rng.pick([1, 8453, 10, rng.int(1, 1_000_000)])
      const forkBlock = rng.pick([0n, 1n, 25_000_000n, rng.bigint(40)])
      const pool = Array.from({ length: 5 }, () => randomAddress(rng))
      const initialAccounts: Record<string, { balanceWei: bigint; nonce?: number; bytecode?: string }> = {}
      const initialBalances = new Map<string, bigint>()
      const initialNonces = new Map<string, number>()
      const initialCode = new Map<string, string>()
      for (const addr of pool.slice(0, 3)) {
        const balanceWei = rng.bigint(80)
        const nonce = rng.int(0, 50)
        const bytecode = rng.bool() ? randomBytecode(rng) : undefined
        initialAccounts[mixCase(rng, addr)] = {
          balanceWei,
          nonce,
          ...(bytecode !== undefined ? { bytecode } : {}),
        }
        initialBalances.set(addr, balanceWei)
        initialNonces.set(addr, nonce)
        if (bytecode !== undefined) initialCode.set(addr, bytecode)
      }
      const secret = `fuzz-secret-${seq}`
      const node: StaxNodeShape = makeStaxNode({ mode, chainId, forkBlockNumber: forkBlock, attestationSecret: secret, initialAccounts })
      expect(node.chainId).toBe(chainId)
      expect(node.forkBlockNumber).toBe(forkBlock)
      const model: NodeModel = {
        mode,
        chainId,
        forkBlock,
        initialBalances,
        initialNonces,
        initialCode,
        balances: new Map(initialBalances),
        nonces: new Map(initialNonces),
        forkCode: new Map(),
        acctRead: new Set(),
        epoch: 0,
      }
      let lastEpoch = 0

      for (let step = 0; step < 40; step++) {
        await fuzzCase("node-seq", caseIndex++, async () => {
          const addr = rng.pick(pool)
          const presented = mixCase(rng, addr)
          switch (rng.int(0, 10)) {
            case 0: {
              const bal = rng.bool(0.1) ? -1n - rng.bigint(40) : rng.bigint(rng.pick([0, 8, 64, 200]))
              const badAddr = rng.bool(0.1)
              const out = await run(node.setBalance(badAddr ? invalidAddress(rng) : presented, bal))
              if (badAddr || bal < 0n) {
                expectNodeReadError(out, "setBalance")
              } else {
                expect(out.ok).toBe(true)
                model.balances.set(addr, bal)
                clearMutable(model)
              }
              break
            }
            case 1: {
              const badAddr = rng.bool(0.1)
              const badCode = rng.bool(0.15)
              const code = badCode ? invalidBytecode(rng) : randomBytecode(rng)
              const out = await run(node.deployBytecode(badAddr ? invalidAddress(rng) : presented, code))
              if (badAddr || badCode) {
                expectNodeReadError(out, "deployBytecode")
              } else {
                expect(out.ok).toBe(true)
                model.forkCode.set(addr, code)
              }
              break
            }
            case 2: {
              if (rng.bool(0.1)) {
                expectNodeReadError(await run(node.getAccount(invalidAddress(rng))), "getAccount")
                break
              }
              const out = await run(node.getAccount(presented))
              if (!out.ok) throw new Error(`getAccount failed: ${String(out.error)}`)
              expect(out.value.address).toBe(addr)
              expect(out.value.balanceWei).toBe(model.balances.get(addr) ?? 0n)
              expect(out.value.nonce).toBe(model.nonces.get(addr) ?? 0)
              expect(out.value.bytecode).toBe(modelBytecode(model, addr))
              expect(out.value.epoch).toBe(model.epoch)
              expect(out.value.target).toBe(modelRoute(model, { kind: "mutable_account", address: addr }))
              model.acctRead.add(addr)
              break
            }
            case 3: {
              if (rng.bool(0.1)) {
                expectNodeReadError(await run(node.getBytecode(invalidAddress(rng))), "getBytecode")
                break
              }
              const out = await run(node.getBytecode(presented))
              if (!out.ok) throw new Error(`getBytecode failed: ${String(out.error)}`)
              expect(out.value.bytecode).toBe(modelBytecode(model, addr))
              expect(out.value.target).toBe(modelRoute(model, { kind: "immutable_bytecode", address: addr }))
              break
            }
            case 4: {
              const next = await Effect.runPromise(node.advanceEpoch())
              clearMutable(model)
              expect(next).toBe(model.epoch)
              break
            }
            case 5: {
              const next = await Effect.runPromise(node.resetFork())
              clearMutable(model)
              model.balances = new Map(model.initialBalances)
              model.nonces = new Map(model.initialNonces)
              expect(next).toBe(model.epoch)
              break
            }
            case 6: {
              const kind = rng.pick(KINDS)
              const bn = rng.pick<bigint | undefined>([undefined, forkBlock, forkBlock + 1n, forkBlock > 0n ? forkBlock - 1n : 0n, rng.bigint(48)])
              const request = makeRequest(kind, presented, bn)
              const target = await Effect.runPromise(node.route(request))
              expect(target).toBe(modelRoute(model, request))
              assertRouterSafety(mode, kind, target)
              break
            }
            case 7: {
              const hash = await Effect.runPromise(node.blockHash())
              expect(hash).toBe(
                await sha256Hex(`stax:fork-block:v1:${chainId}:${forkBlock.toString(10)}:${model.epoch}`),
              )
              break
            }
            default: {
              const fromAddr = rng.pick(pool)
              const toAddr = rng.pick(pool)
              const nowMs = NOW_BASE + rng.int(0, 1_000_000)
              const blockHash = await Effect.runPromise(node.blockHash())
              const base: TransactionRequest = {
                chainId: rng.bool(0.85) ? chainId : chainId + 1,
                from: mixCase(rng, fromAddr),
                to: mixCase(rng, toAddr),
                data: randomCalldata(rng),
                valueWei: rng.bool(0.3) ? 0n : rng.bigint(rng.pick([8, 60, 80, 90])),
                nonce: rng.int(0, 1000),
                gasLimit: rng.pick([0n, 20_999n, 21_000n, 46_209n, 128_420n, 200_000n, rng.bigint(24)]),
                ...(rng.bool(0.3)
                  ? { simulationBlockHash: rng.bool() ? blockHash.toUpperCase().replace("0X", "0x") : rng.hex(32) }
                  : {}),
                ...(rng.bool(0.3) ? { expiresAt: nowMs + rng.int(-120_000, 120_000) } : {}),
                ...(rng.bool(0.3) ? { maxFeePerGas: rng.bigint(40) } : {}),
              }
              if (rng.bool(0.2)) {
                const hostile = hostileTxField(rng, base)
                const out = await run(node.simulateTransaction(hostile.tx, hostile.nowMs ?? nowMs))
                expectNodeReadError(out, "simulateTransaction(hostile)")
                break
              }
              const simulate = rng.bool() ? node.simulateTransaction : node.simulateBeforeSign
              const out = await run(simulate(base, nowMs))
              if (!out.ok) throw new Error(`simulate failed: ${String(out.error)}`)
              await checkReceipt(model, base, nowMs, out.value, secret)
            }
          }
          const epochNow = await Effect.runPromise(node.epoch())
          expect(epochNow).toBe(model.epoch)
          expect(epochNow).toBeGreaterThanOrEqual(lastEpoch)
          lastEpoch = epochNow
          counter.tick()
        })
      }
    }
  })

  it("receipt digests are stable for the same tx and change when any tx field changes", async () => {
    const rng = root.fork(6)
    const node = makeStaxNode({ mode: "trusted_fork", attestationSecret: "digest-fuzz" })
    const blockHash = await Effect.runPromise(node.blockHash())
    type Field =
      | "chainId"
      | "from"
      | "to"
      | "data"
      | "valueWei"
      | "nonce"
      | "gasLimit"
      | "maxFeePerGas"
      | "maxPriorityFeePerGas"
      | "simulationBlockHash"
      | "expiresAt"
      | "txType"
    const TX_DIGEST_FIELDS: ReadonlySet<Field> = new Set([
      "chainId",
      "from",
      "to",
      "data",
      "valueWei",
      "nonce",
      "gasLimit",
    ])
    const FIELDS: ReadonlyArray<Field> = [
      "chainId",
      "from",
      "to",
      "data",
      "valueWei",
      "nonce",
      "gasLimit",
      "maxFeePerGas",
      "maxPriorityFeePerGas",
      "simulationBlockHash",
      "expiresAt",
      "txType",
    ]
    const flipHexChar = (hex: string): string => {
      const pos = 2 + rng.int(0, hex.length - 3)
      const old = Number.parseInt(hex[pos]!, 16)
      const next = ((old + 1 + rng.int(0, 14)) % 16).toString(16)
      return `${hex.slice(0, pos)}${next}${hex.slice(pos + 1)}`
    }
    for (let i = 0; i < iterations(140); i++) {
      await fuzzCase("receipt-digest", i, async () => {
        const nowMs = NOW_BASE + i
        const base: TransactionRequest = {
          chainId: 8453,
          from: randomAddress(rng),
          to: randomAddress(rng),
          data: rng.hex(rng.int(1, 40)),
          valueWei: rng.bigint(64),
          nonce: rng.int(0, 10_000),
          gasLimit: rng.bigint(32),
          txType: "eip1559",
          maxFeePerGas: rng.bigint(40),
          maxPriorityFeePerGas: rng.bigint(30),
          simulationBlockHash: rng.bool() ? blockHash : rng.hex(32),
          expiresAt: nowMs + rng.int(0, 50_000),
        }
        const a = await Effect.runPromise(node.simulateTransaction(base, nowMs))
        const b = await Effect.runPromise(node.simulateBeforeSign({ ...base }, nowMs))
        expect(b.txDigest).toBe(a.txDigest)
        expect(b.envelopeDigest).toBe(a.envelopeDigest)
        expect(b.blockHash).toBe(a.blockHash)
        expect(b.succeeded).toBe(a.succeeded)
        expect(b.gasUsed).toBe(a.gasUsed)
        expect(b.assetDeltas).toEqual(a.assetDeltas)
        counter.tick()

        const field = rng.pick(FIELDS)
        let mutated: TransactionRequest
        switch (field) {
          case "chainId":
            mutated = { ...base, chainId: base.chainId + rng.int(1, 100) }
            break
          case "from":
            mutated = { ...base, from: flipHexChar(base.from) }
            break
          case "to":
            mutated = { ...base, to: flipHexChar(base.to) }
            break
          case "data":
            mutated = { ...base, data: rng.bool() ? flipHexChar(base.data) : `${base.data}00` }
            break
          case "valueWei":
            mutated = { ...base, valueWei: base.valueWei + 1n }
            break
          case "nonce":
            mutated = { ...base, nonce: base.nonce + 1 }
            break
          case "gasLimit":
            mutated = { ...base, gasLimit: base.gasLimit + 1n }
            break
          case "maxFeePerGas":
            mutated = { ...base, maxFeePerGas: (base.maxFeePerGas ?? 0n) + 1n }
            break
          case "maxPriorityFeePerGas":
            mutated = { ...base, maxPriorityFeePerGas: (base.maxPriorityFeePerGas ?? 0n) + 1n }
            break
          case "simulationBlockHash":
            mutated = { ...base, simulationBlockHash: flipHexChar(base.simulationBlockHash ?? blockHash) }
            break
          case "expiresAt":
            mutated = { ...base, expiresAt: (base.expiresAt ?? nowMs) + 1 }
            break
          case "txType":
            mutated = { ...base, txType: "legacy" }
            break
        }
        const c = await Effect.runPromise(node.simulateTransaction(mutated, nowMs))
        expect(c.envelopeDigest).not.toBe(a.envelopeDigest)
        if (TX_DIGEST_FIELDS.has(field)) expect(c.txDigest).not.toBe(a.txDigest)
        else expect(c.txDigest).toBe(a.txDigest)
        counter.tick()
      })
    }
  })

  it("estimateExecutionGas matches the selector table", async () => {
    const rng = root.fork(7)
    for (let i = 0; i < iterations(200); i++) {
      await fuzzCase("estimate-gas", i, () => {
        const data = rng.bool(0.5) ? randomCalldata(rng) : mixCase(rng, randomCalldata(rng))
        expect(estimateExecutionGas(data)).toBe(referenceGas(data))
        counter.tick()
      })
    }
  })

  it("makeStaxNode refuses invalid chain ids and negative fork blocks", async () => {
    let i = 0
    for (const chainId of [...HOSTILE_NUMBERS, 0]) {
      await fuzzCase("node-config", i++, () => {
        expect(() => makeStaxNode({ mode: "trusted_local", chainId })).toThrow(Error)
        counter.tick()
      })
    }
    await fuzzCase("node-config", i++, () => {
      expect(() => makeStaxNode({ mode: "trusted_fork", forkBlockNumber: -1n })).toThrow(Error)
      counter.tick()
    })
  })
})

// ---------------------------------------------------------------------------
// trace-simulator.ts buildFullSimulationTrace
// ---------------------------------------------------------------------------

function parentIndex(frames: ReadonlyArray<TraceCallFrame>, i: number): number {
  const depth = frames[i]!.depth
  for (let j = i - 1; j >= 0; j--) if (frames[j]!.depth === depth - 1) return j
  return -1
}

function assertTraceWellFormed(trace: FullSimulationTrace, receipt: SimulationReceipt, tx: TransactionRequest, bytecode: string): void {
  expect(trace.succeeded).toBe(receipt.succeeded)
  expect(trace.txDigest).toBe(receipt.txDigest)
  expect(trace.envelopeDigest).toBe(receipt.envelopeDigest)
  expect(trace.gasUsedNum).toBe(Number(receipt.gasUsed))
  expect(trace.gasLimitNum).toBe(Number(tx.gasLimit))
  expect(trace.valueWei).toBe(tx.valueWei.toString(10))
  expect(trace.from).toBe(tx.from.toLowerCase())
  expect(trace.to).toBe(tx.to.toLowerCase())
  if (trace.succeeded) {
    expect(trace.revertReason).toBeUndefined()
  } else {
    expect(typeof trace.revertReason).toBe("string")
    expect(trace.warnings.length).toBeGreaterThan(0)
    expect(trace.tokenChanges).toEqual([])
    expect(trace.storageDiffs).toEqual([])
    expect(trace.logs).toEqual([])
  }

  // Call tree shape and gas accounting.
  const frames = trace.callTrace
  expect(frames.length).toBeGreaterThan(0)
  expect(frames[0]!.depth).toBe(0)
  const ids = new Set(frames.map((f) => f.id))
  expect(ids.size).toBe(frames.length)
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!
    expect(f.succeeded).toBe(trace.succeeded)
    expect(Number.isInteger(f.gasUsed) && f.gasUsed >= 0).toBe(true)
    expect(Number.isInteger(f.gasSelf) && f.gasSelf >= 0).toBe(true)
    expect(f.gasSelf).toBeLessThanOrEqual(f.gasUsed)
    expect(f.gasSharePct).toBeGreaterThanOrEqual(0)
    expect(f.gasSharePct).toBeLessThanOrEqual(100)
    expect(f.contractAddress).toMatch(ADDR_LOWER_RE)
    if (i > 0) {
      expect(f.depth).toBeGreaterThanOrEqual(1)
      expect(f.depth).toBeLessThanOrEqual(frames[i - 1]!.depth + 1)
      const p = frames[parentIndex(frames, i)]!
      expect(f.gasUsed).toBeLessThanOrEqual(p.gasUsed)
      expect(f.gasStart).toBeGreaterThanOrEqual(p.gasStart)
      expect(f.gasStart + f.gasUsed).toBeLessThanOrEqual(p.gasStart + p.gasUsed)
    }
    const childGas = frames
      .filter((_, j) => j > i && parentIndex(frames, j) === i)
      .reduce((acc, c) => acc + c.gasUsed, 0)
    expect(f.gasSelf + childGas).toBe(f.gasUsed)
    expect(f.logCount).toBe(trace.logs.filter((l) => l.frameId === f.id).length)
  }
  const totalSelf = frames.reduce((acc, f) => acc + f.gasSelf, 0)
  expect(totalSelf).toBe(frames[0]!.gasUsed)
  expect(frames[0]!.gasUsed).toBe(trace.gasUsedNum)

  // Storage diffs and logs reference real frames and carry 32-byte words.
  for (const d of trace.storageDiffs) {
    expect(d.slot).toMatch(HEX32_RE)
    expect(d.before).toMatch(HEX32_RE)
    expect(d.after).toMatch(HEX32_RE)
    expect(d.contractAddress).toMatch(ADDR_LOWER_RE)
    expect(ids.has(d.frameId ?? "")).toBe(true)
  }
  for (const l of trace.logs) {
    expect(l.topics.length).toBeGreaterThan(0)
    expect(l.topics[0]).toBe(l.topic0)
    expect(l.topic0).toBe(computeEventTopic(l.signature))
    for (const t of l.topics) expect(t).toMatch(HEX32_RE)
    expect(ids.has(l.frameId ?? "")).toBe(true)
  }
  for (const t of trace.tokenChanges) {
    const delta = BigInt(t.deltaRaw)
    BigInt(t.beforeRaw)
    BigInt(t.afterRaw)
    if (t.direction === "in") expect(delta >= 0n).toBe(true)
    else expect(delta <= 0n).toBe(true)
  }

  // WhatsABI view of the effective bytecode.
  expect(trace.whatsAbi).toEqual(extractWhatsAbi(bytecode))
  expect(trace.whatsAbi.selectorCount).toBe(trace.whatsAbi.selectors.length)
  expect(trace.whatsAbi.eventCount).toBe(trace.whatsAbi.events.length)
}

function traceCalldata(rng: Rng, recipient: string): string {
  switch (rng.int(0, 10)) {
    case 0:
      return "0x"
    case 1:
      return encodeUniswapV3ExactInputSingle({
        tokenIn: BASE_WETH_ADDRESS,
        tokenOut: rng.bool() ? BASE_USDC_ADDRESS : randomAddress(rng),
        fee: rng.pick([100, 500, 3000, 10000]),
        recipient,
        amountIn: rng.bool(0.1) ? (1n << 256n) - 1n : rng.bigint(rng.pick([0, 40, 70, 128])),
        amountOutMinimum: rng.bigint(40),
        sqrtPriceLimitX96: rng.bool() ? 0n : rng.bigint(160),
      })
    case 2:
      return encodeCalldataAuto("approve(address,uint256)", [
        randomAddress(rng),
        rng.bool(0.2) ? (1n << 256n) - 1n : rng.bigint(rng.pick([8, 64, 128, 255])),
      ]).calldata
    case 3:
      return encodeCalldataAuto("transfer(address,uint256)", [
        randomAddress(rng),
        rng.bigint(rng.pick([8, 64, 128, 254])),
      ]).calldata
    case 4:
      return "0xd0e30db0"
    case 5:
      // Random selector with random (possibly ragged) words.
      return rng.hex(4 + rng.int(0, 100))
    case 6:
      // Known non-special selectors decoded through the known-ABI table.
      return encodeCalldataAuto("balanceOf(address)", [randomAddress(rng)]).calldata
    case 7:
      return `${computeSelector("tip(address,uint256)")}${rng.hex(64).slice(2)}`
    case 8:
      // approve / transfer calldata truncated below the two-word ABI body.
      return `${rng.pick(["0x095ea7b3", "0xa9059cbb"])}${rng.hex(rng.int(0, 63)).slice(2)}`
    default:
      return rng.hex(rng.int(1, 3))
  }
}

describe("trace-simulator.ts buildFullSimulationTrace", () => {
  it("produces well formed, deterministic traces for random transactions", async () => {
    const rng = root.fork(8)
    const sender = randomAddress(rng)
    for (let i = 0; i < iterations(500); i++) {
      await fuzzCase("trace", i, async () => {
        const target = rng.pick([
          BASE_SWAP_ROUTER02,
          BASE_USDC_ADDRESS,
          BASE_WETH_ADDRESS,
          "0x8a3e000000000000000000000000000000004f91",
          randomAddress(rng),
        ])
        const senderBalance = rng.bigint(rng.pick([0, 60, 70, 100]))
        const customCode = rng.bool(0.35) ? randomBytecode(rng) : undefined
        const node = makeStaxNode({
          mode: rng.pick(MODES),
          initialAccounts: { [sender]: { balanceWei: senderBalance } },
        })
        if (customCode !== undefined) await Effect.runPromise(node.deployBytecode(target, customCode))
        const data = traceCalldata(rng, rng.bool() ? sender : randomAddress(rng))
        const tx: TransactionRequest = {
          chainId: 8453,
          from: sender,
          to: target,
          data,
          valueWei: rng.bool(0.3) ? 0n : rng.bigint(rng.pick([16, 60, 70, 101])),
          nonce: rng.int(0, 500),
          gasLimit: rng.pick([1n, 21_000n, 45_000n, 51_639n, 128_419n, 128_420n, 300_000n, rng.bigint(24)]),
          ...(rng.bool(0.4) ? { maxFeePerGas: rng.bigint(40) } : {}),
        }
        const receipt = await Effect.runPromise(node.simulateTransaction(tx, NOW_BASE + i))
        const targetBytecode = customCode
        const input = {
          tx,
          receipt,
          runNumber: i,
          senderEthBeforeWei: senderBalance,
          ...(targetBytecode !== undefined ? { targetBytecode } : {}),
        }
        const effectiveBytecode =
          targetBytecode !== undefined && targetBytecode.length > 2
            ? targetBytecode
            : SEEDED_CONTRACT_BYTECODES[target.toLowerCase()] ?? "0x"
        // Every even-length hex input yields a trace, including approve / transfer calldata that is
        // too short for the known ABI and falls back to raw 32-byte words.
        const first: FullSimulationTrace = buildFullSimulationTrace(input)
        const second = buildFullSimulationTrace(input)
        expect(second).toEqual(first)
        assertTraceWellFormed(first, receipt, tx, effectiveBytecode)
        const sel = data.slice(0, 10).toLowerCase()
        if (receipt.succeeded && first.decodedCall.abiSource !== "known-abi" && (sel === "0x095ea7b3" || sel === "0xa9059cbb")) {
          // The raw-word fallback uses the low 20 bytes of the first (right-zero-padded) word, or the
          // zero address when there is no word at all.
          const word0 = data.length > 10 ? data.slice(10, 74).toLowerCase().padEnd(64, "0") : undefined
          const expectedAddr = word0 !== undefined ? `0x${word0.slice(24)}` : `0x${"0".repeat(40)}`
          const log = first.logs.find((l) => l.eventName === (sel === "0x095ea7b3" ? "Approval" : "Transfer"))
          const arg = log?.args.find((a) => a.name === (sel === "0x095ea7b3" ? "spender" : "to"))
          expect(arg?.value).toBe(expectedAddr)
        }
        counter.tick()
      })
    }
  })

  it("storage diff words stay 32 bytes for extreme uint256 amounts", async () => {
    const rng = root.fork(16)
    const sender = randomAddress(rng)
    const node = makeStaxNode({ mode: "trusted_fork", initialAccounts: { [sender]: { balanceWei: 1n << 200n } } })
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      [
        "swap amountIn = 2^256-1",
        BASE_SWAP_ROUTER02,
        encodeUniswapV3ExactInputSingle({
          tokenIn: BASE_WETH_ADDRESS,
          tokenOut: BASE_USDC_ADDRESS,
          fee: 500,
          recipient: sender,
          amountIn: (1n << 256n) - 1n,
          amountOutMinimum: 0n,
        }),
      ],
      [
        "transfer amount = 2^255",
        randomAddress(rng),
        encodeCalldataAuto("transfer(address,uint256)", [randomAddress(rng), 1n << 255n]).calldata,
      ],
    ]
    let index = 0
    for (const [, to, data] of cases) {
      await fuzzCase("trace-extreme", index++, async () => {
        const tx: TransactionRequest = { chainId: 8453, from: sender, to, data, valueWei: 0n, nonce: 0, gasLimit: 500_000n }
        const receipt = await Effect.runPromise(node.simulateTransaction(tx, NOW_BASE))
        expect(receipt.succeeded).toBe(true)
        const trace = buildFullSimulationTrace({ tx, receipt, runNumber: 0, senderEthBeforeWei: 1n << 200n })
        expect(trace.storageDiffs.length).toBeGreaterThan(0)
        for (const d of trace.storageDiffs) {
          expect(d.slot).toMatch(HEX32_RE)
          expect(d.before).toMatch(HEX32_RE)
          expect(d.after).toMatch(HEX32_RE)
        }
        counter.tick()
      })
    }
  })

  it("rejects malformed hex calldata and bytecode with a plain Error, never a silent trace", async () => {
    const rng = root.fork(9)
    const sender = randomAddress(rng)
    const node = makeStaxNode({ mode: "trusted_local", initialAccounts: { [sender]: { balanceWei: 10n ** 20n } } })
    for (let i = 0; i < iterations(120); i++) {
      await fuzzCase("trace-malformed", i, async () => {
        const badCalldata = rng.bool()
        const data = badCalldata
          ? rng.pick([`${rng.hex(rng.int(4, 40))}0`, `0x${"zz".repeat(rng.int(4, 10))}`, `${rng.hex(8)}g1`])
          : rng.hex(rng.int(4, 40))
        const tx: TransactionRequest = {
          chainId: 8453,
          from: sender,
          to: randomAddress(rng),
          data,
          valueWei: 0n,
          nonce: 0,
          gasLimit: 1_000_000n,
        }
        const receipt = await Effect.runPromise(node.simulateTransaction(tx, NOW_BASE))
        const targetBytecode = badCalldata ? undefined : rng.pick(["0x600", "0x60zz", `${rng.hex(6)}f`])
        expect(() =>
          buildFullSimulationTrace({
            tx,
            receipt,
            runNumber: i,
            senderEthBeforeWei: 0n,
            ...(targetBytecode !== undefined ? { targetBytecode } : {}),
          }),
        ).toThrow(Error)
        counter.tick()
      })
    }
  })
})

// ---------------------------------------------------------------------------
// abi-inspector.ts
// ---------------------------------------------------------------------------

type AbiKind =
  | { readonly t: "uint"; readonly bits: number }
  | { readonly t: "int"; readonly bits: number }
  | { readonly t: "address" }
  | { readonly t: "bool" }
  | { readonly t: "string" }
  | { readonly t: "bytes" }
  | { readonly t: "bytesN"; readonly size: number }
  | { readonly t: "array"; readonly elem: AbiKind }
  | { readonly t: "fixed"; readonly elem: AbiKind; readonly len: number }
  | { readonly t: "tuple"; readonly comps: ReadonlyArray<AbiKind> }

function abiTypeString(k: AbiKind): string {
  switch (k.t) {
    case "uint":
      return `uint${k.bits}`
    case "int":
      return `int${k.bits}`
    case "address":
    case "bool":
    case "string":
    case "bytes":
      return k.t
    case "bytesN":
      return `bytes${k.size}`
    case "array":
      return `${abiTypeString(k.elem)}[]`
    case "fixed":
      return `${abiTypeString(k.elem)}[${k.len}]`
    case "tuple":
      return `(${k.comps.map(abiTypeString).join(",")})`
  }
}

function randomScalarKind(rng: Rng, allowDynamic: boolean): AbiKind {
  const choice = rng.int(0, allowDynamic ? 6 : 4)
  switch (choice) {
    case 0:
      return { t: "uint", bits: 8 * rng.int(1, 32) }
    case 1:
      return { t: "int", bits: 8 * rng.int(1, 32) }
    case 2:
      return { t: "address" }
    case 3:
      return { t: "bool" }
    case 4:
      return { t: "bytesN", size: rng.int(1, 32) }
    case 5:
      return { t: "string" }
    default:
      return { t: "bytes" }
  }
}

function randomTopKind(rng: Rng): AbiKind {
  switch (rng.int(0, 9)) {
    case 0:
      return {
        t: "array",
        elem: rng.pick<AbiKind>([{ t: "uint", bits: 256 }, { t: "address" }, { t: "bool" }, { t: "int", bits: 64 }, { t: "string" }, { t: "bytes" }]),
      }
    case 1: {
      const scalar = rng.pick<AbiKind>([{ t: "uint", bits: 8 * rng.int(1, 32) }, { t: "address" }, { t: "bool" }, { t: "int", bits: 8 * rng.int(1, 32) }])
      // Nested fixed arrays such as `uint8[2][3]` are static and encode inline.
      const elem: AbiKind = rng.bool(0.25) ? { t: "fixed", elem: scalar, len: rng.int(1, 3) } : scalar
      return { t: "fixed", elem, len: rng.int(1, 4) }
    }
    case 2:
      return { t: "tuple", comps: Array.from({ length: rng.int(1, 4) }, () => randomScalarKind(rng, true)) }
    default:
      return randomScalarKind(rng, true)
  }
}

function randomValue(rng: Rng, k: AbiKind): unknown {
  switch (k.t) {
    case "uint": {
      const max = (1n << BigInt(k.bits)) - 1n
      return rng.pick([0n, max, rng.bigint(k.bits)])
    }
    case "int": {
      const max = (1n << BigInt(k.bits - 1)) - 1n
      const min = -(1n << BigInt(k.bits - 1))
      const mag = rng.bigint(k.bits - 1)
      return rng.pick([0n, max, min, mag, -mag, -1n])
    }
    case "address":
      return mixCase(rng, randomAddress(rng))
    case "bool":
      return rng.bool()
    case "string":
      // Sometimes lead with U+FEFF: the decoder must keep a byte-order mark.
      return `${rng.bool(0.1) ? "\uFEFF" : ""}${rng.string(70)}`
    case "bytes":
      return rng.hex(rng.int(0, 70))
    case "bytesN":
      return rng.hex(k.size)
    case "array":
      return Array.from({ length: rng.int(0, 4) }, () => randomValue(rng, k.elem))
    case "fixed":
      return Array.from({ length: k.len }, () => randomValue(rng, k.elem))
    case "tuple":
      return k.comps.map((c) => randomValue(rng, c))
  }
}

/** The documented string rendering of a decoded value (`DecodedAbiParam.value`). */
function expectedRendering(k: AbiKind, v: unknown): string {
  const plain = (kind: AbiKind, x: unknown): unknown => {
    if (typeof x === "bigint") return x.toString(10)
    if (kind.t === "address" && typeof x === "string") return x.toLowerCase()
    // Decoded `bytes` elements are Uint8Arrays, which JSON renders as an index-keyed object.
    if (kind.t === "bytes" && typeof x === "string") return hexToBytesStrict(x)
    if ((kind.t === "fixed" || kind.t === "array") && Array.isArray(x)) return x.map((e) => plain(kind.elem, e))
    return x
  }
  switch (k.t) {
    case "uint":
    case "int":
      return (v as bigint).toString(10)
    case "address":
      return (v as string).toLowerCase()
    case "bool":
      return String(v)
    case "string":
      return v as string
    case "bytes":
    case "bytesN":
      return (v as string).toLowerCase()
    case "array":
    case "fixed":
      return JSON.stringify((v as ReadonlyArray<unknown>).map((x) => plain(k.elem, x)))
    case "tuple":
      throw new Error("tuples are flattened")
  }
}

interface GeneratedSig {
  readonly human: string
  readonly canonical: string
  readonly kinds: ReadonlyArray<AbiKind>
  readonly names: ReadonlyArray<string>
  readonly compNames: ReadonlyArray<ReadonlyArray<string>>
}

function randomSignature(rng: Rng, index: number): GeneratedSig {
  const kinds = Array.from({ length: rng.int(0, 5) }, () => randomTopKind(rng))
  const names = kinds.map((_, i) => `p${i}`)
  const compNames = kinds.map((k) => (k.t === "tuple" ? k.comps.map((_, j) => `c${j}`) : []))
  const humanParams = kinds.map((k, i) => {
    if (k.t === "tuple") {
      return `(${k.comps.map((c, j) => `${abiTypeString(c)} ${compNames[i]![j]}`).join(", ")}) ${names[i]}`
    }
    const loc = k.t === "string" || k.t === "bytes" || k.t === "array" ? " memory" : ""
    return `${abiTypeString(k)}${loc} ${names[i]}`
  })
  const fnName = `fz_${index}_${rng.int(0, 0xffff).toString(16)}`
  return {
    human: `function ${fnName}(${humanParams.join(", ")})`,
    canonical: `${fnName}(${kinds.map(abiTypeString).join(",")})`,
    kinds,
    names,
    compNames,
  }
}

function expectedParams(sig: GeneratedSig, values: ReadonlyArray<unknown>): Array<{ name: string; type: string; value: string }> {
  const out: Array<{ name: string; type: string; value: string }> = []
  sig.kinds.forEach((k, i) => {
    if (k.t === "tuple") {
      const vals = values[i] as ReadonlyArray<unknown>
      k.comps.forEach((c, j) => {
        out.push({ name: `${sig.names[i]}.${sig.compNames[i]![j]}`, type: abiTypeString(c), value: expectedRendering(c, vals[j]) })
      })
    } else {
      out.push({ name: sig.names[i]!, type: abiTypeString(k), value: expectedRendering(k, values[i]) })
    }
  })
  return out
}

/**
 * Independent oracle: a static `T[k]` (also nested `T[k][m]`) has the same ABI layout as its
 * scalar elements written as consecutive parameters, so it can be encoded through a flattened
 * signature that contains no fixed-size arrays at all.
 */
function encodeFlattenedFixedArrays(sig: GeneratedSig, values: ReadonlyArray<unknown>): string {
  const types: Array<string> = []
  const flat: Array<unknown> = []
  const push = (k: AbiKind, v: unknown): void => {
    if (k.t === "fixed") {
      for (const e of v as ReadonlyArray<unknown>) push(k.elem, e)
    } else {
      types.push(abiTypeString(k))
      flat.push(v)
    }
  }
  sig.kinds.forEach((k, i) => push(k, values[i]))
  const body = encodeCalldataAuto(`flat(${types.join(",")})`, flat).calldata.slice(10)
  return `${computeSelector(sig.canonical)}${body}`
}

const word = (v: bigint): string => v.toString(16).padStart(64, "0")

/**
 * Output bound derived from the decoder budget: at most 1024 + 2 * L bytes are copied out of
 * L bytes of calldata, each copied byte renders as at most 12 characters (an index-keyed JSON
 * entry such as `"4095":255,`), and at most 1024 + L / 16 values are decoded at no more than
 * 80 characters each (a 78-digit uint256 plus quotes). The raw-word fallback renders 66
 * characters per 32-byte word. 32 * L + 128 KiB covers the sum with margin.
 */
function decodeOutputBound(calldataBytes: number): number {
  return 32 * calldataBytes + 131_072
}

function decodedOutputChars(decoded: { readonly params: ReadonlyArray<{ readonly value: string; readonly display?: string }> }): number {
  return decoded.params.reduce((acc, p) => acc + p.value.length + (p.display?.length ?? 0), 0)
}

describe("abi-inspector.ts", () => {
  it("decode(encode(x)) equals x for random values of every supported type", async () => {
    const rng = root.fork(10)
    for (let i = 0; i < iterations(500); i++) {
      await fuzzCase("abi-roundtrip", i, () => {
        const sig = randomSignature(rng, i)
        const values = sig.kinds.map((k) => randomValue(rng, k))
        const encoded = encodeCalldataAuto(sig.human, values)
        // Selector stability: same canonical signature, same selector, prefix of the calldata.
        expect(encoded.selector).toBe(computeSelector(sig.canonical))
        expect(encoded.calldata.slice(0, 10)).toBe(encoded.selector)
        expect(encoded.calldata).toMatch(/^0x([0-9a-f]{2})*$/)
        expect((encoded.calldata.length - 10) % 64).toBe(0)
        expect(encodeCalldataAuto(sig.human, values)).toEqual(encoded)
        // Fixed-size arrays encode exactly like their flattened scalar elements.
        expect(encoded.calldata).toBe(encodeFlattenedFixedArrays(sig, values))
        const decoded = decodeCalldataAuto(encoded.calldata, { signature: sig.human })
        expect(decoded.abiSource).toBe("user-signature")
        expect(decoded.selector).toBe(encoded.selector)
        expect(decoded.functionName).toBe(encoded.functionName)
        expect(decoded.params.map((p) => ({ name: p.name, type: p.type, value: p.value }))).toEqual(
          expectedParams(sig, values),
        )
        // Upper-case calldata decodes identically.
        expect(decodeCalldataAuto(encoded.calldata.toUpperCase().replace("0X", "0x"), { signature: sig.human }).params).toEqual(
          decoded.params,
        )
        counter.tick()
      })
    }
  })

  it("a fixed-size array argument of the wrong length throws", async () => {
    const rng = root.fork(17)
    for (let i = 0; i < iterations(150); i++) {
      await fuzzCase("abi-fixed-length", i, () => {
        const scalar = rng.pick<AbiKind>([{ t: "uint", bits: 256 }, { t: "address" }, { t: "bool" }])
        const len = rng.int(1, 5)
        const nested = rng.bool(0.3)
        const kind: AbiKind = nested
          ? { t: "fixed", elem: { t: "fixed", elem: scalar, len: rng.int(1, 3) }, len }
          : { t: "fixed", elem: scalar, len }
        const good = randomValue(rng, kind) as Array<unknown>
        const sigText = `f(${abiTypeString(kind)})`
        expect(encodeCalldataAuto(sigText, [good]).calldata.length).toBeGreaterThan(10)
        let bad: Array<unknown>
        if (nested && rng.bool()) {
          // Wrong inner length.
          const inner = good[0] as Array<unknown>
          bad = [...good]
          bad[0] = rng.bool() && inner.length > 1 ? inner.slice(1) : [...inner, inner[0]]
        } else {
          bad = rng.bool() ? good.slice(0, len - 1) : [...good, good[0]]
        }
        expect(() => encodeCalldataAuto(sigText, [bad])).toThrow(Error)
        expect(() => encodeCalldataAuto(sigText, [rng.pick<unknown>(["", 1n, "[1", undefined])])).toThrow(Error)
        counter.tick()
      })
    }
  })

  it("strings keep a leading byte-order mark", async () => {
    const rng = root.fork(18)
    for (let i = 0; i < iterations(50); i++) {
      await fuzzCase("abi-bom", i, () => {
        const value = `${"\uFEFF".repeat(rng.int(1, 3))}${rng.string(20)}`
        const { calldata } = encodeCalldataAuto("function s(string v)", [value])
        const decoded = decodeCalldataAuto(calldata, { signature: "function s(string v)" })
        expect(decoded.abiSource).toBe("user-signature")
        expect(decoded.params[0]!.value).toBe(value)
        counter.tick()
      })
    }
  })

  it("a 31-byte address word never decodes under the user signature", async () => {
    const rng = root.fork(19)
    for (let i = 0; i < iterations(50); i++) {
      await fuzzCase("abi-truncated-word", i, () => {
        const type = rng.pick(["address", "bytes32", `bytes${rng.int(1, 32)}`, "uint256", "bool"])
        const calldata = `${computeSelector(`f(${type})`)}${rng.hex(rng.int(0, 31)).slice(2)}`
        const decoded = decodeCalldataAuto(calldata, { signature: `function f(${type} a)` })
        expect(decoded.abiSource).not.toBe("user-signature")
        counter.tick()
      })
    }
    const fixed = decodeCalldataAuto(`${computeSelector("f(address)")}${"11".repeat(31)}`, { signature: "function f(address a)" })
    expect(fixed.abiSource).not.toBe("user-signature")
  })

  it("aliased bytes[] elements stay within the decode budget and honest bytes[] round trips", async () => {
    const rng = root.fork(20)
    for (let i = 0; i < iterations(40); i++) {
      await fuzzCase("abi-aliased-bytes", i, () => {
        // multicall(uint256,bytes[]) is a known ABI: untrusted calldata decodes without a signature.
        const elements = rng.int(16, 1024)
        const blobBytes = rng.int(256, 8192)
        let body = word(0n) + word(64n) + word(BigInt(elements))
        for (let k = 0; k < elements; k++) body += word(BigInt(32 * elements))
        body += word(BigInt(blobBytes)) + "ab".repeat(blobBytes)
        const calldata = `${computeSelector("multicall(uint256,bytes[])")}${body}`
        const calldataBytes = (calldata.length - 2) / 2
        const started = performance.now()
        const decoded = decodeCalldataAuto(calldata)
        expect(performance.now() - started).toBeLessThan(2_000)
        expect(decodedOutputChars(decoded)).toBeLessThanOrEqual(decodeOutputBound(calldataBytes))
        counter.tick()

        // Honest, non-aliased bytes[] still decodes in full.
        const honest = Array.from({ length: rng.int(0, 6) }, () => rng.hex(rng.int(0, 80)))
        const deadline = rng.bigint(64)
        const enc = encodeCalldataAuto("multicall(uint256,bytes[])", [deadline, honest])
        const dec = decodeCalldataAuto(enc.calldata)
        expect(dec.abiSource).toBe("known-abi")
        expect(dec.params.map((p) => p.value)).toEqual([
          deadline.toString(10),
          JSON.stringify(honest.map((h) => hexToBytesStrict(h))),
        ])
        counter.tick()
      })
    }
  })

  it("nested aliased uint256[][][] calldata fails fast instead of expanding", async () => {
    const rng = root.fork(21)
    for (let i = 0; i < iterations(10); i++) {
      await fuzzCase("abi-aliased-nested", i, () => {
        // Every word is 256: each level points every element at the same 256-element array, which
        // used to expand 9.5 KB into 16.7 million values.
        const words = rng.int(290, 320)
        const fill = word(rng.pick([256n, 255n, 4096n]))
        const calldata = `${computeSelector("f(uint256[][][])")}${fill.repeat(words)}`
        const started = performance.now()
        const decoded = decodeCalldataAuto(calldata, { signature: "function f(uint256[][][] x)" })
        const elapsed = performance.now() - started
        expect(elapsed).toBeLessThan(2_000)
        expect(decodedOutputChars(decoded)).toBeLessThanOrEqual(decodeOutputBound((calldata.length - 2) / 2))
        counter.tick()
      })
    }
  })

  it("integer widths, bytesN sizes and array lengths outside the ABI are refused", async () => {
    const rng = root.fork(22)
    for (let i = 0; i < iterations(100); i++) {
      await fuzzCase("abi-type-bounds", i, () => {
        const badInt = rng.pick(["uint7", "uint0", "uint264", "int12", "int1000000000", "uint08", "int"])
        if (badInt !== "int") expect(() => encodeCalldataAuto(`f(${badInt})`, [1n])).toThrow(Error)
        const data = rng.hex(rng.int(32, 96)).slice(2)
        for (const type of [
          rng.pick(["uint7", "uint264", "int12"]),
          rng.pick(["bytes0", "bytes33", "bytes64"]),
          `uint8[${rng.int(4097, 100_000)}]`,
        ]) {
          const decoded = decodeCalldataAuto(`${computeSelector(`f(${type})`)}${data}`, { signature: `function f(${type} a)` })
          expect(decoded.abiSource).not.toBe("user-signature")
        }
        // A dynamic array length above 4096 is refused.
        const len = BigInt(rng.int(4097, 1_000_000))
        const decoded = decodeCalldataAuto(`${computeSelector("g(uint256[])")}${word(32n)}${word(len)}`, {
          signature: "function g(uint256[] xs)",
        })
        expect(decoded.abiSource).not.toBe("user-signature")
        counter.tick()
      })
    }
  })

  it("truncated calldata never decodes to silently wrong values under the user signature", async () => {
    const rng = root.fork(11)
    for (let i = 0; i < iterations(300); i++) {
      await fuzzCase("abi-truncated", i, () => {
        const sig = randomSignature(rng, i)
        const values = sig.kinds.map((k) => randomValue(rng, k))
        const { calldata } = encodeCalldataAuto(sig.human, values)
        const bodyBytes = (calldata.length - 10) / 2
        if (bodyBytes === 0) {
          counter.tick()
          return
        }
        const keepBytes = rng.int(0, bodyBytes - 1)
        const truncated = calldata.slice(0, 10 + keepBytes * 2)
        const decoded = decodeCalldataAuto(truncated, { signature: sig.human })
        if (decoded.abiSource === "user-signature") {
          // Only trailing padding was cut: every value must still be exact.
          expect(decoded.params.map((p) => ({ name: p.name, type: p.type, value: p.value }))).toEqual(expectedParams(sig, values))
        } else {
          // Fallback decoders never claim the user signature.
          expect(["raw-words", "known-abi", "whatsabi-bytecode"]).toContain(decoded.abiSource)
        }
        counter.tick()
      })
    }
  })

  it("hostile encode inputs throw a plain Error", async () => {
    const rng = root.fork(12)
    for (let i = 0; i < iterations(300); i++) {
      await fuzzCase("abi-hostile-encode", i, () => {
        const bits = 8 * rng.int(1, 32)
        const hostile: ReadonlyArray<readonly [string, ReadonlyArray<unknown>]> = [
          [`f(uint${bits})`, [1n << BigInt(bits)]],
          [`f(uint${bits})`, [-1n - rng.bigint(16)]],
          [`f(int${bits})`, [1n << BigInt(bits - 1)]],
          [`f(int${bits})`, [-(1n << BigInt(bits - 1)) - 1n]],
          [`f(uint${bits})`, [rng.pick(["0xzz", "1.5", "abc", "1e3"])]],
          ["f(uint256)", [Number.NaN]],
          // Surrounding whitespace is trimmed by design, so only structurally invalid addresses here.
          ["f(address)", [rng.pick(["", "0x", `0X${rng.hex(20).slice(2)}`, rng.hex(20).slice(2), `${rng.hex(20)}0`, `${rng.hex(19)}zz`, rng.hex(32)])]],
          ["f(bytes)", [`${rng.hex(rng.int(1, 8))}0`]],
          [`f(bytes${rng.int(1, 31)})`, [rng.hex(32)]],
          ["f(uint256[2])", [[1n]]],
          ["f(uint256,address)", [1n]],
          ["f(address,uint256)", []],
          ["f(bytes)", []],
          [rng.pick(["f(uint256", "(uint256)", "1f(uint256)", "f g(uint256)", "f(foo)", "f(uint256 x"]), [1n]],
        ]
        const [sig, args] = rng.pick(hostile)
        expect(() => encodeCalldataAuto(sig, args)).toThrow(Error)
        counter.tick()
      })
    }
  })

  it("hostile decode inputs throw a plain Error or fall back, and never hang", async () => {
    const rng = root.fork(13)
    for (let i = 0; i < iterations(300); i++) {
      await fuzzCase("abi-hostile-decode", i, () => {
        const mode = rng.int(0, 3)
        if (mode === 0) {
          // Odd-length or non-hex calldata long enough to carry a selector.
          const bad = rng.pick([`${rng.hex(rng.int(4, 40))}0`, `0x${rng.hex(4).slice(2)}zz${rng.hex(4).slice(2)}`])
          expect(() => decodeCalldataAuto(bad)).toThrow(Error)
        } else if (mode === 1) {
          // Huge dynamic array length must be rejected instead of allocating.
          const sel = computeSelector("g(uint256[])")
          const word = (v: bigint) => v.toString(16).padStart(64, "0")
          const calldata = `${sel}${word(32n)}${word(rng.pick([4097n, 1n << 64n, (1n << 256n) - 1n]))}`
          const decoded = decodeCalldataAuto(calldata, { signature: "g(uint256[] xs)" })
          expect(decoded.abiSource).not.toBe("user-signature")
        } else if (mode === 2) {
          // Random words against a random signature: never throws for even-length hex.
          const sig = randomSignature(rng, i)
          const sel = computeSelector(sig.canonical)
          const decoded = decodeCalldataAuto(`${sel}${rng.hex(rng.int(0, 200)).slice(2)}`, { signature: sig.human })
          expect(decoded.selector).toBe(sel)
          for (const p of decoded.params) expect(typeof p.value).toBe("string")
        } else {
          // Garbage signatures fall back to the known table or raw words.
          const data = rng.hex(rng.int(4, 100))
          const decoded = decodeCalldataAuto(data, { signature: rng.string(40) })
          expect(decoded.rawCalldata).toBe(data.toLowerCase())
        }
        counter.tick()
      })
    }
  })

  it("selectors, topics and mapping slots are stable and well formed", async () => {
    const rng = root.fork(14)
    // Pinned public selectors.
    expect(computeSelector("transfer(address,uint256)")).toBe("0xa9059cbb")
    expect(computeSelector("approve(address,uint256)")).toBe("0x095ea7b3")
    expect(computeSelector("deposit()")).toBe("0xd0e30db0")
    expect(computeSelector("exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))")).toBe("0x04e45aaf")
    expect(computeEventTopic("Transfer(address,address,uint256)")).toBe(
      "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
    )
    for (const [sel, entry] of KNOWN_FUNCTION_SIGNATURES) {
      expect(computeSelector(entry.canonical)).toBe(sel)
      expect(entry.selector).toBe(sel)
    }
    for (const [topic, sig] of KNOWN_EVENT_TOPICS) expect(computeEventTopic(sig)).toBe(topic)
    for (let i = 0; i < iterations(200); i++) {
      await fuzzCase("abi-slots", i, () => {
        const a = randomAddress(rng)
        const b = randomAddress(rng)
        const slot = rng.bigint(rng.pick([8, 64, 256]))
        const s1 = deriveMappingSlot(mixCase(rng, a), slot)
        expect(s1).toMatch(HEX32_RE)
        expect(deriveMappingSlot(a, slot)).toBe(s1)
        expect(deriveMappingSlot(a, slot === 0n ? 1n : slot - 1n)).not.toBe(s1)
        const n1 = deriveNestedMappingSlot(a, b, slot)
        expect(n1).toMatch(HEX32_RE)
        expect(deriveNestedMappingSlot(mixCase(rng, a), mixCase(rng, b), slot)).toBe(n1)
        const v = rng.bigint(256)
        expect(padUint256Hex(v)).toBe(`0x${v.toString(16).padStart(64, "0")}`)
        const neg = -1n - rng.bigint(200)
        expect(padUint256Hex(neg)).toBe(`0x${((1n << 256n) + neg).toString(16).padStart(64, "0")}`)
        counter.tick()
      })
    }
  })

  it("extractWhatsAbi is total, deterministic and only reports selectors present in the bytecode", async () => {
    const rng = root.fork(15)
    for (let i = 0; i < iterations(300); i++) {
      await fuzzCase("whatsabi", i, () => {
        let bytecode: string
        if (rng.bool(0.4)) {
          // Dispatcher-shaped bytecode: PUSH4 sel EQ ... PUSH32 topic LOG
          const sels = Array.from({ length: rng.int(0, 4) }, () => rng.hex(4).slice(2))
          bytecode = `0x${sels.map((s) => `63${s}14`).join("")}${rng.bool() ? "55" : ""}${rng.bool() ? `7f${rng.hex(32).slice(2)}a1` : ""}`
        } else {
          bytecode = rng.hex(rng.int(0, 200))
        }
        const report = extractWhatsAbi(bytecode)
        expect(extractWhatsAbi(bytecode.toUpperCase().replace("0X", "0x"))).toEqual(report)
        expect(report.bytecodeBytes).toBe((bytecode.length - 2) / 2)
        expect(report.selectorCount).toBe(report.selectors.length)
        expect(report.eventCount).toBe(report.events.length)
        const seen = new Set(report.selectors.map((s) => s.selector))
        expect(seen.size).toBe(report.selectors.length)
        const bytes = bytecode.length > 2 ? hexToBytesStrict(bytecode) : new Uint8Array(0)
        const hexBody = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
        for (const s of report.selectors) {
          expect(s.selector).toMatch(/^0x[0-9a-f]{8}$/)
          expect(hexBody.includes(`63${s.selector.slice(2)}`)).toBe(true)
        }
        for (const e of report.events) {
          expect(e.topic0).toMatch(HEX32_RE)
          expect(hexBody.includes(`7f${e.topic0.slice(2)}`)).toBe(true)
        }
        counter.tick()
      })
    }
  })
})
