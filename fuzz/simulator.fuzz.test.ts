// Seeded adversarial fuzzer for the @stax/node simulator stack.
//
// Covers (packages/node/src):
//   - router.ts: routeNodeRead against an independent table reference over the full cross
//     product of modes x kinds x cache flags x block positions plus random block numbers,
//     EpochStateCache against a reference model, and the block-hash keyed immutable cache key.
//   - node.ts: makeStaxNode on the real ZEVM execution engine and the local development chain.
//     Random sequences of ETH transfers, faucet writes, counter calls, storage writes, epochs
//     and fork resets run against a small reference ledger. Invalid transactions must fail
//     with NodeReadError. Real gas is checked against the intrinsic gas formula and real
//     out-of-gas halts. Receipt digests are stable and sensitive to every transaction field.
//   - trace-simulator.ts: buildFullSimulationTrace over traces built from real outcomes of
//     random swaps, ERC-20 transfers and approvals, tips, proxy calls and reverts.
//   - abi-inspector.ts: encodeCalldataAuto / decodeCalldataAuto round trip for every supported ABI
//     type, selector stability, extractWhatsAbi, slot derivation, and hostile inputs.
//
// Reproduce a failure exactly (the failing case prints its seed and case index):
//
//   STAX_FUZZ_SEED=<seed> bun test fuzz/simulator.fuzz.test.ts
//
// STAX_FUZZ_SCALE=<n> multiplies every iteration count.

import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { NodeReadError, type Bytes32, type NodeMode } from "../packages/core/src/index.ts"
import {
  BASE_SWAP_ROUTER02,
  BASE_USDC_ADDRESS,
  BASE_WETH_ADDRESS,
  verifySimulationAttestation,
  type SimulationReceipt,
  type TransactionRequest,
} from "../packages/services/src/index.ts"
import {
  DEV_ALWAYS_REVERT,
  DEV_CHAIN_STORAGE_LAYOUTS,
  DEV_CONTRACT_BYTECODE,
  DEV_COUNTER,
  DEV_COUNTER_PROXY,
  DEV_TIP_JAR,
  DEV_UNLISTED_TOKEN,
  EpochStateCache,
  ExecutionEngine,
  KNOWN_FUNCTION_SIGNATURES,
  KNOWN_EVENT_TOPICS,
  StaxNode,
  StaxNodeLayer,
  buildFullSimulationTrace,
  computeEventTopic,
  computeSelector,
  decodeCalldataAuto,
  deriveMappingSlot,
  deriveNestedMappingSlot,
  devChainGenesis,
  encodeCalldataAuto,
  encodeUniswapV3ExactInputSingle,
  extractWhatsAbi,
  formatImmutableCacheKey,
  makeStaxNode,
  padUint256Hex,
  routeNodeRead,
  type ExecutionEngineShape,
  type FullSimulationTrace,
  type GenesisAlloc,
  type NodeReadRequest,
  type NodeReadTarget,
  type SimulationOutcome,
  type StaxNodeConfig,
  type StaxNodeShape,
  type UpstreamRpc,
} from "../packages/node/src/index.ts"
import { ExecutionEngineLocal } from "../packages/node/src/execution-engine-local.ts"
import { FUZZ_SEED, HOSTILE_NUMBERS, Rng, VectorCounter, fuzzCase, iterations } from "./_harness.ts"

// Generous per-test ceiling: real EVM calls cost a few milliseconds each and shared CI
// containers can stall. Hangs are still caught.
setDefaultTimeout(60_000)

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
const ONE_ETH = 10n ** 18n
const UINT256_MAX = (1n << 256n) - 1n
const ZERO_HASH: Bytes32 = `0x${"00".repeat(32)}`
const INCREMENT = computeSelector("increment()")
/** Intrinsic gas of `increment()`: 21000 plus 16 per non-zero calldata byte. */
const INCREMENT_INTRINSIC_GAS = 21_000n + 16n * 4n

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

type Outcome<A, E> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: E | unknown }

async function run<A, E>(effect: Effect.Effect<A, E>): Promise<Outcome<A, E>> {
  const exit = await Effect.runPromiseExit(effect)
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
  return { ok: false, error: Cause.squash(exit.cause) }
}

async function ok<A, E>(effect: Effect.Effect<A, E>, what: string): Promise<A> {
  const out = await run(effect)
  if (!out.ok) {
    const detail = out.error instanceof NodeReadError ? out.error.reason : String(out.error)
    throw new Error(`${what}: expected success, got ${detail}`)
  }
  return out.value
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

/** A random address outside the precompile range, so it holds no code. */
function randomEoa(rng: Rng): string {
  return `0x${"ee"}${rng.hex(19).slice(2)}`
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

function invalidHexData(rng: Rng): string {
  return rng.pick([
    "0x0",
    "0xabc",
    "deadbeef",
    "0xzz",
    `0x${rng.hex(3).slice(2)}g`,
    "0x 00",
    "",
    `${rng.hex(rng.int(1, 20))}0`,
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

/** Calldata with a controlled mix of zero and non-zero bytes. */
function randomCalldata(rng: Rng, maxBytes: number): string {
  const length = rng.int(0, maxBytes)
  const zeroBias = rng.pick([0, 0.3, 0.8, 1])
  let out = "0x"
  for (let i = 0; i < length; i++) {
    out += rng.bool(zeroBias) ? "00" : rng.int(1, 255).toString(16).padStart(2, "0")
  }
  return out
}

/** Intrinsic gas of a plain call (no create, no access list): EIP-2028 calldata pricing. */
function intrinsicGas(data: string): bigint {
  let gas = 21_000n
  for (const b of hexToBytesStrict(data)) gas += b === 0 ? 4n : 16n
  return gas
}

/** EIP-1559 effective gas price. */
function effectivePrice(baseFee: bigint, maxFee: bigint, priority: bigint): bigint {
  return maxFee < baseFee + priority ? maxFee : baseFee + priority
}

const DEFAULT_MAX_FEE = 1_000_000_000n
const DEFAULT_PRIORITY_FEE = 100_000_000n

let enginePromise: Promise<ExecutionEngineShape> | undefined = undefined

/** One real ZEVM engine shared by every node in this file. */
function engine(): Promise<ExecutionEngineShape> {
  enginePromise ??= Effect.runPromise(
    Effect.gen(function* () {
      return yield* ExecutionEngine
    }).pipe(Effect.provide(ExecutionEngineLocal)),
  )
  return enginePromise
}

async function localNode(config: Omit<StaxNodeConfig, "mode">): Promise<StaxNodeShape> {
  return makeStaxNode({ mode: "trusted_local", ...config }, await engine())
}

function counterCall(fields: Partial<TransactionRequest> & Pick<TransactionRequest, "from">): TransactionRequest {
  return {
    chainId: 8453,
    to: DEV_COUNTER,
    data: INCREMENT,
    valueWei: 0n,
    nonce: 0,
    gasLimit: 100_000n,
    ...fields,
  }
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

  it("formatImmutableCacheKey keys by block hash, is case-insensitive, and rejects non-hash block ids", async () => {
    const rng = root.fork(3)
    const nonZeroHash = (): Bytes32 => {
      for (;;) {
        const h = rng.hex(32)
        if (h !== ZERO_HASH) return h
      }
    }
    for (let i = 0; i < iterations(200); i++) {
      await fuzzCase("cache-key", i, () => {
        const chainId = rng.int(1, 1_000_000)
        const hash = nonZeroHash()
        const addr = randomAddress(rng)
        const key = formatImmutableCacheKey(chainId, mixCase(rng, hash), mixCase(rng, addr))
        expect(key).toBe(`${chainId}:${hash}:${addr}`)
        expect(formatImmutableCacheKey(chainId, hash, addr)).toBe(key)

        // A different chain, block hash, or address is a different key.
        expect(formatImmutableCacheKey(chainId + rng.int(1, 1000), hash, addr)).not.toBe(key)
        let otherHash = nonZeroHash()
        while (otherHash === hash) otherHash = nonZeroHash()
        expect(formatImmutableCacheKey(chainId, otherHash, addr)).not.toBe(key)
        let otherAddr = randomAddress(rng)
        while (otherAddr === addr) otherAddr = randomAddress(rng)
        expect(formatImmutableCacheKey(chainId, hash, otherAddr)).not.toBe(key)

        // Reorg safety: an entry cached for one block is never served for a competing block,
        // and epoch advances do not evict it.
        const cache = new EpochStateCache()
        cache.setImmutable(key, "0x6001")
        expect(cache.getImmutable(formatImmutableCacheKey(chainId, otherHash, addr))).toBeUndefined()
        cache.advanceEpoch()
        expect(cache.getImmutable(key)).toBe("0x6001")

        // A block number, a zero hash, or any malformed hash is never a block identity.
        const blockNumber = rng.bigint(40)
        const bad = rng.pick<unknown>([
          blockNumber.toString(10),
          `0x${blockNumber.toString(16)}`,
          ZERO_HASH,
          hash.slice(0, 65),
          `${hash}0`,
          hash.slice(2),
          `0x${"g".repeat(64)}`,
          `${hash.slice(0, 65)}z`,
          "",
          blockNumber,
          Number(blockNumber),
        ])
        expect(() => formatImmutableCacheKey(chainId, bad as Bytes32, addr)).toThrow()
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
// node.ts on the real execution engine, against a reference ledger
// ---------------------------------------------------------------------------

interface Ledger {
  balances: Map<string, bigint>
  nonces: Map<string, number>
  /** `count` (slot 0) of DEV_COUNTER and DEV_COUNTER_PROXY. */
  counts: Map<string, bigint>
}

function cloneLedger(l: Ledger): Ledger {
  return { balances: new Map(l.balances), nonces: new Map(l.nonces), counts: new Map(l.counts) }
}

function credit(l: Ledger, addr: string, delta: bigint): void {
  l.balances.set(addr, (l.balances.get(addr) ?? 0n) + delta)
}

async function expectLedger(node: StaxNodeShape, ledger: Ledger): Promise<void> {
  for (const [addr, balance] of ledger.balances) {
    const account = await ok(node.getAccount(addr), "getAccount")
    expect(account.balanceWei).toBe(balance)
    expect(account.nonce).toBe(ledger.nonces.get(addr) ?? 0)
  }
  for (const [addr, count] of ledger.counts) {
    expect(BigInt(await ok(node.getStorageAt(addr, padUint256Hex(0n)), "getStorageAt"))).toBe(count)
  }
}

async function expectLocalReceipt(receipt: SimulationReceipt, secret: string): Promise<void> {
  expect(receipt.verifierTag).toBe("zevm-local-fork")
  expect(receipt.executionKind).toBe("local_evm")
  expect(receipt.trustTier).toBe("T0")
  expect(receipt.stateOverridden).toBe(false)
  expect(receipt.envelopeDigest).toMatch(HEX32_RE)
  expect(receipt.canonicalEnvelopeDigest).toBe(receipt.envelopeDigest)
  expect(receipt.simulationBlockHash).toBe(receipt.blockHash)
  expect(await verifySimulationAttestation(receipt, secret)).toBe(true)
}

/** The counter increment the reference ledger predicts: storage diff, output, and log. */
function expectCounterExecution(outcome: SimulationOutcome, target: string, before: bigint): boolean {
  const { execution } = outcome
  if (before === UINT256_MAX) {
    // Checked arithmetic overflow: Solidity panics and nothing is written.
    expect(execution.status).toBe("revert")
    expect(outcome.receipt.succeeded).toBe(false)
    expect(execution.storageChanges).toEqual([])
    expect(execution.logs).toEqual([])
    return false
  }
  expect(execution.status).toBe("success")
  expect(outcome.receipt.succeeded).toBe(true)
  expect(BigInt(execution.output)).toBe(before + 1n)
  // Through the proxy, the implementation's code writes the proxy's storage in frame 1.
  expect(execution.storageChanges).toEqual([
    { address: target, slot: 0n, before, after: before + 1n, frameIndex: target === DEV_COUNTER_PROXY ? 1 : 0 },
  ])
  expect(execution.logs).toHaveLength(1)
  expect(execution.logs[0]!.address).toBe(target)
  return true
}

describe("node.ts makeStaxNode on the real EVM against a reference ledger", () => {
  it("random transfers, faucet writes, counter calls, epochs and resets keep balances and nonces exact", async () => {
    const rng = root.fork(5)
    let caseIndex = 0
    for (let seq = 0; seq < iterations(30); seq++) {
      const baseFee = rng.pick([0n, 7n, 50_000_000n])
      const chainId = rng.pick([8453, 1, rng.int(2, 1_000_000)])
      const secret = `fuzz-secret-${seq}`
      const eoas = Array.from({ length: 3 }, () => randomEoa(rng))
      const genesisBalances: Record<string, bigint> = {}
      for (const a of eoas) genesisBalances[a] = rng.pick([0n, 10n ** 15n, ONE_ETH, rng.bigint(70)])
      const node = await localNode({
        chainId,
        attestationSecret: secret,
        baseFeePerGas: baseFee,
        initialAccounts: devChainGenesis({ accounts: genesisBalances }),
      })
      const genesisHead = await ok(node.head(), "head")
      const coinbase = genesisHead.coinbase
      const genesis: Ledger = {
        balances: new Map([...Object.entries(genesisBalances), [coinbase, 0n]]),
        nonces: new Map(eoas.map((a) => [a, 0])),
        counts: new Map([
          [DEV_COUNTER, 0n],
          [DEV_COUNTER_PROXY, 0n],
        ]),
      }
      let ledger = cloneLedger(genesis)
      let head = genesisHead
      const seenHashes = new Set<string>([head.hash])

      for (let step = 0; step < 24; step++) {
        await fuzzCase("node-ledger", caseIndex++, async () => {
          const nowMs = NOW_BASE + step
          let wrote = false
          let emptyBlock = false
          const op = rng.int(0, 9)
          if (op <= 3) {
            // ETH transfer to an EOA, possibly with calldata, committed or only simulated.
            const from = rng.pick(eoas)
            const to = rng.bool(0.25) ? randomEoa(rng) : rng.pick(eoas)
            const data = rng.bool(0.5) ? "0x" : randomCalldata(rng, 48)
            const intrinsic = intrinsicGas(data)
            const balance = ledger.balances.get(from) ?? 0n
            const valueWei = rng.pick([0n, 1n, rng.bigint(50), balance / 2n, balance])
            const gasLimit = rng.pick([intrinsic, intrinsic + BigInt(rng.int(1, 50_000)), 100_000n + intrinsic])
            const priority = rng.bool(0.5) ? undefined : rng.bigint(28)
            const maxFee = rng.bool(0.5) ? undefined : baseFee + rng.bigint(31)
            const price = effectivePrice(baseFee, maxFee ?? DEFAULT_MAX_FEE, priority ?? DEFAULT_PRIORITY_FEE)
            const tx: TransactionRequest = {
              chainId,
              from: mixCase(rng, from),
              to: mixCase(rng, to),
              data,
              valueWei,
              nonce: ledger.nonces.get(from) ?? 0,
              gasLimit,
              ...(priority !== undefined ? { maxPriorityFeePerGas: priority } : {}),
              ...(maxFee !== undefined ? { maxFeePerGas: maxFee } : {}),
              ...(rng.bool(0.3) ? { simulationBlockHash: head.hash } : {}),
            }
            // EIP-1559: inclusion needs gasLimit * maxFeePerGas + value, not the effective price.
            const canPrepay = balance >= gasLimit * (maxFee ?? DEFAULT_MAX_FEE) + valueWei
            if (rng.bool(0.3)) {
              const outcome = await ok(node.simulate(tx, { nowMs }), "simulate transfer")
              await expectLocalReceipt(outcome.receipt, secret)
              expect(outcome.gasPriceWei).toBe(price)
              expect(outcome.senderBalanceBeforeWei).toBe(balance)
              expect(outcome.receipt.forkBlockNumber).toBe(head.number)
              expect(outcome.receipt.blockHash).toBe(head.hash)
              expect(outcome.receipt.succeeded).toBe(canPrepay)
              if (canPrepay) expect(outcome.receipt.gasUsed).toBe(intrinsic)
              else expect(typeof outcome.failure).toBe("string")
            } else if (!canPrepay) {
              expectNodeReadError(await run(node.executeTransaction(tx, nowMs)), "executeTransaction(unfunded)")
            } else {
              const outcome = await ok(node.executeTransaction(tx, nowMs), "executeTransaction transfer")
              await expectLocalReceipt(outcome.receipt, secret)
              expect(outcome.receipt.succeeded).toBe(true)
              // A plain call to an EOA costs exactly its intrinsic gas.
              expect(outcome.receipt.gasUsed).toBe(intrinsic)
              expect(outcome.gasPriceWei).toBe(price)
              expect(outcome.feeWei).toBe(intrinsic * price)
              credit(ledger, from, -(valueWei + intrinsic * price))
              credit(ledger, to, valueWei)
              credit(ledger, coinbase, intrinsic * (price - baseFee))
              ledger.nonces.set(from, (ledger.nonces.get(from) ?? 0) + 1)
              wrote = true
            }
          } else if (op === 4) {
            const addr = rng.bool(0.2) ? randomEoa(rng) : rng.pick(eoas)
            const balance = rng.pick([0n, ONE_ETH, rng.bigint(80), UINT256_MAX >> 8n])
            await ok(node.setBalance(mixCase(rng, addr), balance), "setBalance")
            ledger.balances.set(addr, balance)
            wrote = true
          } else if (op === 5) {
            await ok(node.advanceEpoch(), "advanceEpoch")
            wrote = true
            emptyBlock = true
          } else if (op === 6) {
            await ok(node.resetFork(), "resetFork")
            ledger = cloneLedger(genesis)
            wrote = true
          } else if (op === 7) {
            const target = rng.pick([DEV_COUNTER, DEV_COUNTER_PROXY])
            const value = rng.pick([0n, rng.bigint(64), UINT256_MAX - 1n, UINT256_MAX])
            await ok(node.setStorageAt(target, padUint256Hex(0n), padUint256Hex(value)), "setStorageAt")
            ledger.counts.set(target, value)
            wrote = true
          } else {
            // increment() on the counter or through its EIP-1967 proxy.
            const target = rng.pick([DEV_COUNTER, DEV_COUNTER_PROXY])
            const from = rng.pick(eoas)
            const balance = ledger.balances.get(from) ?? 0n
            const tx = counterCall({ chainId, from, to: target, nonce: ledger.nonces.get(from) ?? 0 })
            const price = effectivePrice(baseFee, DEFAULT_MAX_FEE, DEFAULT_PRIORITY_FEE)
            const before = ledger.counts.get(target)!
            if (balance < tx.gasLimit * DEFAULT_MAX_FEE) {
              expectNodeReadError(await run(node.executeTransaction(tx, nowMs)), "executeTransaction(unfunded counter)")
            } else {
              const outcome = await ok(node.executeTransaction(tx, nowMs), "executeTransaction counter")
              await expectLocalReceipt(outcome.receipt, secret)
              if (expectCounterExecution(outcome, target, before)) ledger.counts.set(target, before + 1n)
              const gasUsed = outcome.receipt.gasUsed
              expect(gasUsed).toBeGreaterThan(INCREMENT_INTRINSIC_GAS)
              expect(gasUsed).toBeLessThanOrEqual(tx.gasLimit)
              // A reverted transaction still pays gas and consumes its nonce.
              credit(ledger, from, -(gasUsed * price))
              credit(ledger, coinbase, gasUsed * (price - baseFee))
              ledger.nonces.set(from, (ledger.nonces.get(from) ?? 0) + 1)
              wrote = true
            }
          }

          const next = await ok(node.head(), "head")
          if (wrote) {
            // Every state write mines a new block with a hash never seen before.
            expect(seenHashes.has(next.hash)).toBe(false)
            expect(next.number).toBeGreaterThan(head.number)
            if (op === 6) {
              expect(next.stateRoot).toBe(genesisHead.stateRoot)
              expect(next.parentHash).toBe(genesisHead.hash)
            } else {
              expect(next.parentHash).toBe(head.hash)
              expect(next.number).toBe(head.number + 1n)
            }
            if (emptyBlock) expect(next.stateRoot).toBe(head.stateRoot)
            seenHashes.add(next.hash)
          } else {
            expect(next.hash).toBe(head.hash)
          }
          head = next
          expect(await ok(node.blockHash(), "blockHash")).toBe(head.hash)
          await expectLedger(node, ledger)
          counter.tick()
        })
      }
    }
  })

  it("increment() returns the model count plus one and writes exactly that storage diff", async () => {
    const rng = root.fork(23)
    const alice = randomEoa(rng)
    const node = await localNode({ initialAccounts: devChainGenesis({ accounts: { [alice]: 100n * ONE_ETH } }) })
    const counts = new Map<string, bigint>([
      [DEV_COUNTER, 0n],
      [DEV_COUNTER_PROXY, 0n],
    ])
    let nonce = 0
    for (let i = 0; i < iterations(60); i++) {
      await fuzzCase("counter", i, async () => {
        const target = rng.pick([DEV_COUNTER, DEV_COUNTER_PROXY])
        if (rng.bool(0.2)) {
          const value = rng.pick([rng.bigint(rng.pick([8, 64, 255])), UINT256_MAX - 1n, UINT256_MAX])
          await ok(node.setStorageAt(target, padUint256Hex(0n), padUint256Hex(value)), "setStorageAt")
          counts.set(target, value)
        }
        const before = counts.get(target)!
        const tx = counterCall({ from: alice, to: target, nonce })
        // simulate never commits; executeTransaction commits exactly what simulate predicted.
        const simulated = await ok(node.simulate(tx, { nowMs: NOW_BASE }), "simulate counter")
        expectCounterExecution(simulated, target, before)
        expect(BigInt(await ok(node.getStorageAt(target, padUint256Hex(0n)), "getStorageAt"))).toBe(before)
        const committed = await ok(node.executeTransaction(tx, NOW_BASE), "executeTransaction counter")
        expect(committed.execution.storageChanges).toEqual(simulated.execution.storageChanges)
        expect(committed.receipt.gasUsed).toBe(simulated.receipt.gasUsed)
        if (expectCounterExecution(committed, target, before)) counts.set(target, before + 1n)
        nonce += 1
        for (const [addr, count] of counts) {
          expect(BigInt(await ok(node.getStorageAt(addr, padUint256Hex(0n)), "getStorageAt"))).toBe(count)
        }
        const view = await ok(node.call({ to: target, data: computeSelector("count()") }), "call count()")
        expect(BigInt(view.output)).toBe(counts.get(target)!)
        counter.tick()
      })
    }
  })

  it("invalid transactions fail with NodeReadError and never yield a receipt or change state", async () => {
    const rng = root.fork(6)
    let node: StaxNodeShape | undefined = undefined
    let baseFee = 0n
    const alice = randomEoa(rng)
    let nonce = 0
    for (let i = 0; i < iterations(300); i++) {
      if (i % 20 === 0) {
        baseFee = rng.pick([0n, 1_000n, 50_000_000n])
        node = await localNode({
          chainId: 8453,
          baseFeePerGas: baseFee,
          initialAccounts: devChainGenesis({ accounts: { [alice]: 10n * ONE_ETH } }),
        })
        nonce = 0
        // Move the chain forward so nonces and block hashes are not the genesis values.
        for (let k = rng.int(0, 3); k > 0; k--) {
          await ok(node.executeTransaction(counterCall({ from: alice, nonce }), NOW_BASE), "warm up")
          nonce += 1
        }
      }
      const n = node!
      await fuzzCase("node-invalid", i, async () => {
        const nowMs = NOW_BASE + i
        const before = await ok(n.head(), "head")
        const previous = before.number > 0n ? before.parentHash : rng.hex(32)
        const valid = counterCall({
          from: alice,
          nonce,
          expiresAt: nowMs + rng.int(0, 60_000),
          ...(rng.bool() ? { simulationBlockHash: before.hash.toUpperCase().replace("0X", "0x") } : {}),
        })
        // Non-vacuity: the unmutated transaction is accepted.
        expect((await ok(n.simulate(valid, { nowMs }), "simulate valid")).receipt.succeeded).toBe(true)

        const bad = rng.pick(HOSTILE_NUMBERS)
        const kinds = [
          "wrongChain",
          "wrongNonce",
          "expired",
          "staleBlock",
          "belowIntrinsic",
          "badData",
          "badAddress",
          "negative",
          "hostileNumber",
          "hostileNow",
          ...(baseFee > 0n ? ["feeBelowBase"] : []),
        ] as const
        const kind = rng.pick(kinds)
        let tx: TransactionRequest = valid
        let txNow = nowMs
        switch (kind) {
          case "wrongChain":
            tx = { ...valid, chainId: rng.bool() ? 8453 + rng.int(1, 1000) : rng.int(1, 8452) }
            break
          case "wrongNonce":
            tx = { ...valid, nonce: rng.bool() || nonce === 0 ? nonce + rng.int(1, 5) : rng.int(0, nonce - 1) }
            break
          case "expired":
            tx = { ...valid, expiresAt: nowMs - rng.int(1, 1_000_000) }
            break
          case "staleBlock":
            tx = { ...valid, simulationBlockHash: rng.bool() ? rng.hex(32) : previous }
            break
          case "belowIntrinsic":
            tx = { ...valid, gasLimit: rng.bigint(14) % INCREMENT_INTRINSIC_GAS }
            break
          case "badData":
            tx = { ...valid, data: invalidHexData(rng) }
            break
          case "badAddress":
            tx = rng.bool() ? { ...valid, from: invalidAddress(rng) } : { ...valid, to: invalidAddress(rng) }
            break
          case "negative": {
            const neg = -1n - rng.bigint(64)
            tx = rng.pick<TransactionRequest>([
              { ...valid, valueWei: neg },
              { ...valid, gasLimit: neg },
              { ...valid, maxFeePerGas: neg },
              { ...valid, maxPriorityFeePerGas: neg },
            ])
            break
          }
          case "hostileNumber":
            tx = rng.pick<TransactionRequest>([
              { ...valid, chainId: bad },
              { ...valid, chainId: 0 },
              { ...valid, nonce: bad },
              { ...valid, expiresAt: bad },
            ])
            break
          case "hostileNow":
            txNow = bad
            break
          case "feeBelowBase":
            tx = { ...valid, maxFeePerGas: baseFee - 1n - rng.bigint(8) % baseFee }
            break
        }
        expectNodeReadError(await run(n.simulate(tx, { nowMs: txNow })), `simulate(${kind})`)
        expectNodeReadError(await run(n.simulateBeforeSign(tx, txNow)), `simulateBeforeSign(${kind})`)
        expectNodeReadError(await run(n.executeTransaction(tx, txNow)), `executeTransaction(${kind})`)
        // Nothing was committed: same head, same sender nonce.
        expect((await ok(n.head(), "head")).hash).toBe(before.hash)
        expect((await ok(n.getAccount(alice), "getAccount")).nonce).toBe(nonce)
        counter.tick()
      })
    }
  })

  it("a light_client node refuses to simulate instead of inventing a result", async () => {
    const rng = root.fork(24)
    const node = makeStaxNode({ mode: "light_client", chainId: 8453 }, await engine())
    for (let i = 0; i < iterations(20); i++) {
      await fuzzCase("light-client", i, async () => {
        const tx = counterCall({ from: randomEoa(rng), to: rng.pick([DEV_COUNTER, randomEoa(rng)]) })
        expectNodeReadError(await run(node.simulate(tx, { nowMs: NOW_BASE })), "light_client simulate")
        expectNodeReadError(await run(node.executeTransaction(tx, NOW_BASE)), "light_client executeTransaction")
        expectNodeReadError(await run(node.head()), "light_client head")
        counter.tick()
      })
    }
  })

  it("receipt digests are stable for the same tx and change when any tx field changes", async () => {
    const rng = root.fork(7)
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
    /** A local chain whose genesis puts each sender at the given nonce with 1 ETH. */
    const chain = async (chainId: number, senders: Readonly<Record<string, number>>) => {
      const alloc: Record<string, GenesisAlloc[string]> = { ...devChainGenesis({ accounts: {} }) }
      for (const [addr, nonce] of Object.entries(senders)) alloc[addr] = { balanceWei: ONE_ETH, nonce }
      return localNode({ chainId, attestationSecret: "digest-fuzz", initialAccounts: alloc })
    }
    for (let i = 0; i < iterations(200); i++) {
      await fuzzCase("receipt-digest", i, async () => {
        const nowMs = NOW_BASE + i
        const chainId = rng.pick([8453, 1, rng.int(2, 100_000)])
        const from = randomEoa(rng)
        const nonce = rng.int(0, 10_000)
        const field = rng.pick(FIELDS)
        const otherFrom = flipHexChar(from)
        const node = await chain(chainId, { [from]: nonce, [otherFrom]: nonce })
        const head = await ok(node.head(), "head")
        const base: TransactionRequest = {
          chainId,
          from,
          to: rng.bool() ? randomEoa(rng) : DEV_COUNTER,
          data: rng.hex(rng.int(1, 40)),
          valueWei: rng.bigint(40),
          nonce,
          gasLimit: 120_000n + rng.bigint(16),
          txType: "eip1559",
          maxFeePerGas: rng.bigint(40),
          maxPriorityFeePerGas: rng.bigint(30),
          simulationBlockHash: head.hash,
          expiresAt: nowMs + rng.int(0, 50_000),
        }
        const a = await ok(node.simulateTransaction(base, nowMs), "simulateTransaction")
        const b = await ok(node.simulateBeforeSign({ ...base }, nowMs), "simulateBeforeSign")
        expect(a.txDigest).toBe(
          await sha256Hex(
            JSON.stringify({
              chainId: base.chainId,
              from: base.from.toLowerCase(),
              to: base.to.toLowerCase(),
              data: base.data.toLowerCase(),
              valueWei: base.valueWei.toString(),
              nonce: base.nonce,
              gasLimit: base.gasLimit.toString(),
            }),
          ),
        )
        expect(b.txDigest).toBe(a.txDigest)
        expect(b.envelopeDigest).toBe(a.envelopeDigest)
        expect(b.blockHash).toBe(a.blockHash)
        expect(b.succeeded).toBe(a.succeeded)
        expect(b.gasUsed).toBe(a.gasUsed)
        expect(b.assetDeltas).toEqual(a.assetDeltas)
        expect(b.receiptId).not.toBe(a.receiptId)
        counter.tick()

        // Each mutated transaction runs on a chain where it is valid, so it really executes.
        let mutated: TransactionRequest
        let target: StaxNodeShape = node
        switch (field) {
          case "chainId": {
            const nextChain = base.chainId + rng.int(1, 100)
            mutated = { ...base, chainId: nextChain }
            target = await chain(nextChain, { [from]: nonce })
            const { simulationBlockHash: _pinned, ...unpinned } = mutated
            mutated = unpinned
            break
          }
          case "from":
            mutated = { ...base, from: otherFrom }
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
            target = await chain(chainId, { [from]: nonce + 1 })
            mutated = { ...mutated, simulationBlockHash: (await ok(target.head(), "head")).hash }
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
            // The only other valid pin is a different head: mine an empty block first.
            await ok(node.advanceEpoch(), "advanceEpoch")
            mutated = { ...base, simulationBlockHash: (await ok(node.head(), "head")).hash }
            break
          case "expiresAt":
            mutated = { ...base, expiresAt: (base.expiresAt ?? nowMs) + 1 }
            break
          case "txType":
            mutated = { ...base, txType: rng.pick(["legacy", "eip2930", "eip7702"]) }
            break
        }
        const c = await ok(target.simulateTransaction(mutated, nowMs), `simulateTransaction(${field})`)
        expect(c.envelopeDigest).not.toBe(a.envelopeDigest)
        if (TX_DIGEST_FIELDS.has(field)) expect(c.txDigest).not.toBe(a.txDigest)
        else expect(c.txDigest).toBe(a.txDigest)
        counter.tick()
      })
    }
  })

  it("makeStaxNode refuses invalid chain ids, negative fork blocks, and incomplete fork configs", async () => {
    const eng = await engine()
    const unreachable: UpstreamRpc = {
      request: (method) => Effect.fail(new NodeReadError({ method, reason: "no upstream in this test" })),
    }
    let i = 0
    for (const chainId of [...HOSTILE_NUMBERS, 0]) {
      await fuzzCase("node-config", i++, () => {
        expect(() => makeStaxNode({ mode: "trusted_local", chainId }, eng)).toThrow(Error)
        counter.tick()
      })
    }
    const invalid: ReadonlyArray<StaxNodeConfig> = [
      { mode: "trusted_local", forkBlockNumber: -1n },
      { mode: "trusted_fork", forkBlockNumber: -1n, upstream: unreachable },
      { mode: "trusted_fork", forkBlockNumber: 1n },
      { mode: "trusted_fork", upstream: unreachable },
      { mode: "trusted_fork", forkBlockNumber: 1n, upstream: unreachable, initialAccounts: {} },
      { mode: "trusted_local", baseFeePerGas: -1n },
      { mode: "trusted_local", genesisTimestamp: -1n },
    ]
    for (const config of invalid) {
      await fuzzCase("node-config", i++, async () => {
        expect(() => makeStaxNode(config, eng)).toThrow(Error)
        // Through the layer, the same configuration fails to build.
        const exit = await Effect.runPromiseExit(
          Effect.gen(function* () {
            return yield* StaxNode
          }).pipe(Effect.provide(StaxNodeLayer(config).pipe(Layer.provide(ExecutionEngineLocal)))),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        counter.tick()
      })
    }
    // A complete fork config builds without contacting the upstream.
    expect(makeStaxNode({ mode: "trusted_fork", forkBlockNumber: 1n, upstream: unreachable }, eng).mode).toBe(
      "trusted_fork",
    )
  })
})

describe("node.ts real gas", () => {
  it("a call to an EOA with random calldata costs 21000 + 16 per non-zero byte + 4 per zero byte", async () => {
    const rng = root.fork(8)
    const sender = randomEoa(rng)
    const node = await localNode({ initialAccounts: devChainGenesis({ accounts: { [sender]: ONE_ETH } }) })
    for (let i = 0; i < iterations(300); i++) {
      await fuzzCase("gas-intrinsic", i, async () => {
        const data = randomCalldata(rng, 300)
        let zeros = 0n
        let nonZeros = 0n
        for (const b of hexToBytesStrict(data)) b === 0 ? (zeros += 1n) : (nonZeros += 1n)
        const expected = 21_000n + 16n * nonZeros + 4n * zeros
        const tx: TransactionRequest = {
          chainId: 8453,
          from: sender,
          to: randomEoa(rng),
          data: rng.bool() ? data : mixCase(rng, data),
          valueWei: rng.bigint(20),
          nonce: 0,
          gasLimit: expected + rng.bigint(16),
        }
        const outcome = await ok(node.simulate(tx, { nowMs: NOW_BASE }), "simulate")
        expect(outcome.receipt.succeeded).toBe(true)
        expect(outcome.execution.intrinsicGas).toBe(expected)
        expect(outcome.receipt.gasUsed).toBe(expected)
        // One gas less than intrinsic is not a transaction at all.
        expectNodeReadError(await run(node.simulate({ ...tx, gasLimit: expected - 1n }, { nowMs: NOW_BASE })), "below intrinsic")
        counter.tick()
      })
    }
  })

  it("a gas limit below increment()'s real cost halts outOfGas and consumes the whole limit", async () => {
    const rng = root.fork(9)
    const sender = randomEoa(rng)
    const node = await localNode({ initialAccounts: devChainGenesis({ accounts: { [sender]: ONE_ETH } }) })
    const full = await ok(node.simulate(counterCall({ from: sender, gasLimit: 200_000n }), { nowMs: NOW_BASE }), "simulate")
    expect(full.receipt.succeeded).toBe(true)
    const realGas = full.receipt.gasUsed
    expect(realGas).toBeGreaterThan(INCREMENT_INTRINSIC_GAS + 20_000n)
    for (let i = 0; i < iterations(80); i++) {
      await fuzzCase("gas-oog", i, async () => {
        const span = realGas - INCREMENT_INTRINSIC_GAS
        const gasLimit = rng.bool(0.1)
          ? rng.pick([INCREMENT_INTRINSIC_GAS, realGas - 1n])
          : INCREMENT_INTRINSIC_GAS + rng.bigint(20) % span
        const outcome = await ok(node.simulate(counterCall({ from: sender, gasLimit }), { nowMs: NOW_BASE }), "simulate")
        expect(outcome.receipt.succeeded).toBe(false)
        expect(outcome.execution.status).toBe("halt")
        expect(outcome.execution.haltReason).toBe("outOfGas")
        expect(outcome.receipt.gasUsed).toBe(gasLimit)
        expect(outcome.failure).toBe("execution halted: outOfGas")
        expect(outcome.execution.storageChanges).toEqual([])
        // At or above the real cost it succeeds and charges the real cost, not the limit.
        const enough = realGas + rng.bigint(16)
        const okOutcome = await ok(node.simulate(counterCall({ from: sender, gasLimit: enough }), { nowMs: NOW_BASE }), "simulate")
        expect(okOutcome.receipt.succeeded).toBe(true)
        expect(okOutcome.receipt.gasUsed).toBe(realGas)
        counter.tick()
      })
    }
  })
})

// ---------------------------------------------------------------------------
// trace-simulator.ts buildFullSimulationTrace over real outcomes
// ---------------------------------------------------------------------------

function assertTraceWellFormed(trace: FullSimulationTrace, outcome: SimulationOutcome, tx: TransactionRequest, bytecode: string): void {
  const { receipt, execution } = outcome
  expect(trace.succeeded).toBe(receipt.succeeded)
  expect(trace.txDigest).toBe(receipt.txDigest)
  expect(trace.envelopeDigest).toBe(receipt.envelopeDigest)
  expect(trace.blockHash).toBe(receipt.blockHash)
  expect(trace.blockNumber).toBe(outcome.executionBlockNumber.toString(10))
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
  }

  // One trace frame per interpreter frame, in the same order and shape.
  const frames = trace.callTrace
  expect(frames.length).toBe(execution.frames.length)
  expect(frames.length).toBeGreaterThan(0)
  expect(frames[0]!.depth).toBe(0)
  const ids = new Set(frames.map((f) => f.id))
  expect(ids.size).toBe(frames.length)
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!
    const raw = execution.frames[i]!
    expect(f.depth).toBe(raw.depth)
    expect(f.callType).toBe(raw.type)
    expect(f.gasUsed).toBe(Number(raw.gasUsed))
    expect(f.succeeded).toBe(raw.error === undefined)
    expect(Number.isInteger(f.gasSelf) && f.gasSelf >= 0).toBe(true)
    expect(f.gasSelf).toBeLessThanOrEqual(f.gasUsed)
    expect(f.gasSharePct).toBeGreaterThanOrEqual(0)
    expect(f.gasSharePct).toBeLessThanOrEqual(100)
    expect(f.contractAddress).toMatch(ADDR_LOWER_RE)
    expect(f.logCount).toBe(trace.logs.filter((l) => l.frameId === f.id).length)
    expect(f.sstoreCount).toBe(trace.storageDiffs.filter((d) => d.frameId === f.id).length)
  }

  // Every storage word is 32 bytes and every diff and log names a real frame.
  expect(trace.storageDiffs.length).toBe(execution.storageChanges.length)
  for (const d of trace.storageDiffs) {
    expect(d.slot).toMatch(HEX32_RE)
    expect(d.before).toMatch(HEX32_RE)
    expect(d.after).toMatch(HEX32_RE)
    expect(d.contractAddress).toMatch(ADDR_LOWER_RE)
    expect(ids.has(d.frameId ?? "")).toBe(true)
  }
  expect(trace.logs.length).toBe(execution.logs.length)
  for (const l of trace.logs) {
    expect(l.topics.length).toBeGreaterThan(0)
    expect(l.topics[0]).toBe(l.topic0)
    if (l.eventName !== "Unknown event") expect(l.topic0).toBe(computeEventTopic(l.signature))
    for (const t of l.topics) expect(t).toMatch(HEX32_RE)
    expect(ids.has(l.frameId ?? "")).toBe(true)
  }

  for (const t of trace.tokenChanges) {
    const delta = BigInt(t.deltaRaw)
    expect(delta).not.toBe(0n)
    if (t.direction === "in") expect(delta > 0n).toBe(true)
    else expect(delta < 0n).toBe(true)
    if (t.balanceKnown !== false) expect(BigInt(t.afterRaw) - BigInt(t.beforeRaw)).toBe(delta)
  }
  if (trace.succeeded) {
    // ETH only moves between accounts inside a transaction; fees are not part of the diff.
    const ethSum = trace.tokenChanges.filter((t) => t.standard === "native").reduce((s, t) => s + BigInt(t.deltaRaw), 0n)
    expect(ethSum).toBe(0n)
    // ERC-20 transfers conserve supply for every token that only transfers (WETH also mints).
    const perToken = new Map<string, bigint>()
    for (const t of trace.tokenChanges) {
      if (t.standard === "native" || t.tokenAddress.toLowerCase() === BASE_WETH_ADDRESS) continue
      perToken.set(t.tokenAddress, (perToken.get(t.tokenAddress) ?? 0n) + BigInt(t.deltaRaw))
    }
    for (const sum of perToken.values()) expect(sum).toBe(0n)
  }

  // WhatsABI view of the executed bytecode.
  expect(trace.whatsAbi).toEqual(extractWhatsAbi(bytecode))
  expect(trace.whatsAbi.selectorCount).toBe(trace.whatsAbi.selectors.length)
  expect(trace.whatsAbi.eventCount).toBe(trace.whatsAbi.events.length)
}

function traceTx(rng: Rng, sender: string, nonce: number): TransactionRequest {
  const base = { chainId: 8453, from: sender, nonce, gasLimit: rng.pick([300_000n, 500_000n]) }
  switch (rng.int(0, 7)) {
    case 0: {
      const amountIn = rng.pick([0n, 1n, rng.bigint(40), ONE_ETH / 10n, rng.bigint(64) % (5n * ONE_ETH)])
      return {
        ...base,
        to: BASE_SWAP_ROUTER02,
        valueWei: amountIn,
        data: encodeUniswapV3ExactInputSingle({
          tokenIn: BASE_WETH_ADDRESS,
          tokenOut: BASE_USDC_ADDRESS,
          fee: 500,
          recipient: rng.bool() ? sender : randomEoa(rng),
          amountIn,
          amountOutMinimum: rng.pick([0n, rng.bigint(30), UINT256_MAX]),
          sqrtPriceLimitX96: 0n,
        }),
      }
    }
    case 1:
      return {
        ...base,
        to: rng.pick([BASE_USDC_ADDRESS, DEV_UNLISTED_TOKEN]),
        valueWei: 0n,
        data: encodeCalldataAuto("transfer(address,uint256)", [
          rng.bool(0.2) ? sender : randomEoa(rng),
          rng.pick([0n, rng.bigint(28), 250_000_000n, 250_000_001n, UINT256_MAX]),
        ]).calldata,
      }
    case 2:
      return {
        ...base,
        to: rng.pick([BASE_USDC_ADDRESS, BASE_WETH_ADDRESS, DEV_UNLISTED_TOKEN]),
        valueWei: 0n,
        data: encodeCalldataAuto("approve(address,uint256)", [
          rng.bool(0.3) ? BASE_SWAP_ROUTER02 : randomEoa(rng),
          rng.bool(0.3) ? UINT256_MAX : rng.bigint(rng.pick([8, 64, 128, 255])),
        ]).calldata,
      }
    case 3:
      return {
        ...base,
        to: DEV_TIP_JAR,
        valueWei: rng.bigint(50),
        data: encodeCalldataAuto("tip(address,uint256)", [randomEoa(rng), rng.bigint(rng.pick([0, 40, 52]))]).calldata,
      }
    case 4:
      return { ...base, to: BASE_WETH_ADDRESS, valueWei: rng.bigint(55), data: computeSelector("deposit()") }
    case 5:
      return { ...base, to: rng.pick([DEV_COUNTER, DEV_COUNTER_PROXY]), valueWei: 0n, data: INCREMENT }
    case 6:
      return { ...base, to: DEV_ALWAYS_REVERT, valueWei: rng.bool() ? 0n : rng.bigint(20), data: rng.hex(rng.int(0, 40)) }
    default:
      // A random selector and body on a random dev contract: usually a real revert.
      return {
        ...base,
        to: rng.pick([BASE_USDC_ADDRESS, BASE_SWAP_ROUTER02, DEV_TIP_JAR, DEV_COUNTER, DEV_COUNTER_PROXY]),
        valueWei: 0n,
        data: rng.hex(4 + rng.int(0, 100)),
      }
  }
}

async function traceNode(rng: Rng, sender: string): Promise<StaxNodeShape> {
  return localNode({
    initialAccounts: devChainGenesis({
      accounts: { [sender]: rng.pick([ONE_ETH / 1000n, 10n * ONE_ETH]) },
      usdcBalances: { [sender]: 250_000_000n },
      unlistedTokenBalances: { [sender]: rng.bigint(70) },
    }),
  })
}

describe("trace-simulator.ts buildFullSimulationTrace", () => {
  it("produces well formed, deterministic traces from real executions", async () => {
    const rng = root.fork(10)
    const sender = randomEoa(rng)
    let node = await traceNode(rng, sender)
    let nonce = 0
    let sawSuccess = false
    let sawFailure = false
    for (let i = 0; i < iterations(500); i++) {
      if (i % 40 === 39) {
        node = await traceNode(rng, sender)
        nonce = 0
      }
      await fuzzCase("trace", i, async () => {
        const tx = traceTx(rng, sender, nonce)
        // Sometimes commit, so later traces run against moved reserves and balances.
        const commit = rng.bool(0.25)
        const exec = commit ? await run(node.executeTransaction(tx, NOW_BASE + i)) : await run(node.simulate(tx, { nowMs: NOW_BASE + i }))
        if (!exec.ok) {
          // Only an unfunded executeTransaction may fail here.
          expect(commit).toBe(true)
          expectNodeReadError(exec, "executeTransaction")
          counter.tick()
          return
        }
        const outcome = exec.value
        if (commit) nonce += 1
        if (outcome.receipt.succeeded) sawSuccess = true
        else sawFailure = true
        const targetBytecode = (await ok(node.getBytecode(tx.to), "getBytecode")).bytecode
        const input = {
          tx,
          outcome,
          runNumber: i,
          targetBytecode,
          ...(rng.bool() ? { storageLayouts: DEV_CHAIN_STORAGE_LAYOUTS } : {}),
          ...(outcome.execution.haltReason === "outOfGas" ? { gasUsedWithBlockLimit: tx.gasLimit * 2n } : {}),
        }
        const first: FullSimulationTrace = buildFullSimulationTrace(input)
        const second = buildFullSimulationTrace(input)
        expect(second).toEqual(first)
        assertTraceWellFormed(first, outcome, tx, targetBytecode)
        counter.tick()
      })
    }
    expect(sawSuccess && sawFailure).toBe(true)
  })

  it("storage diff words stay 32 bytes for extreme uint256 values", async () => {
    const rng = root.fork(16)
    const sender = randomEoa(rng)
    const node = await traceNode(rng, sender)
    await ok(node.setStorageAt(DEV_COUNTER, padUint256Hex(0n), padUint256Hex(UINT256_MAX - 1n)), "setStorageAt")
    const cases: ReadonlyArray<TransactionRequest> = [
      {
        chainId: 8453,
        from: sender,
        nonce: 0,
        gasLimit: 200_000n,
        to: BASE_USDC_ADDRESS,
        valueWei: 0n,
        data: encodeCalldataAuto("approve(address,uint256)", [randomEoa(rng), UINT256_MAX]).calldata,
      },
      { ...counterCall({ from: sender }), gasLimit: 200_000n },
    ]
    let index = 0
    for (const tx of cases) {
      await fuzzCase("trace-extreme", index++, async () => {
        const outcome = await ok(node.simulate(tx, { nowMs: NOW_BASE }), "simulate")
        expect(outcome.receipt.succeeded).toBe(true)
        const trace = buildFullSimulationTrace({
          tx,
          outcome,
          runNumber: 0,
          targetBytecode: (await ok(node.getBytecode(tx.to), "getBytecode")).bytecode,
          storageLayouts: DEV_CHAIN_STORAGE_LAYOUTS,
        })
        expect(trace.storageDiffs.length).toBeGreaterThan(0)
        expect(trace.storageDiffs.some((d) => d.after === padUint256Hex(UINT256_MAX))).toBe(true)
        for (const d of trace.storageDiffs) {
          expect(d.slot).toMatch(HEX32_RE)
          expect(d.before).toMatch(HEX32_RE)
          expect(d.after).toMatch(HEX32_RE)
        }
        counter.tick()
      })
    }
  })

  it("rejects malformed calldata (NodeReadError) and malformed bytecode (plain Error), never a silent trace", async () => {
    const rng = root.fork(17)
    const sender = randomEoa(rng)
    const node = await traceNode(rng, sender)
    const good = await ok(node.simulate(counterCall({ from: sender }), { nowMs: NOW_BASE }), "simulate")
    for (let i = 0; i < iterations(80); i++) {
      await fuzzCase("trace-malformed", i, async () => {
        // The node refuses malformed calldata before execution, so no outcome exists to trace.
        const badTx = counterCall({ from: sender, data: invalidHexData(rng) })
        expectNodeReadError(await run(node.simulate(badTx, { nowMs: NOW_BASE })), "simulate(bad calldata)")
        // A real outcome paired with malformed target bytecode throws a plain Error.
        const tx = counterCall({ from: sender })
        const targetBytecode = rng.pick([
          "0x600",
          "0x60zz",
          `${rng.hex(rng.int(1, 12))}f`,
          `${DEV_CONTRACT_BYTECODE.DevCounter}0`,
          `0x${rng.hex(4).slice(2)}g1`,
        ])
        expect(() => buildFullSimulationTrace({ tx, outcome: good, runNumber: i, targetBytecode })).toThrow(Error)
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
        const devBytecodes = Object.values(DEV_CONTRACT_BYTECODE)
        if (rng.bool(0.2)) {
          // Real solc runtime bytecode of a local development chain contract.
          bytecode = rng.pick(devBytecodes)
        } else if (rng.bool(0.4)) {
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
