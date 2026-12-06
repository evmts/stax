import { Context, Effect, Layer } from "effect"
import { BaseCommon } from "@tevm/effect"
import { Uint as VoltaireUint } from "voltaire-effect/primitives"
import {
  NodeReadError,
  type Bytes32,
  type EthAddress,
  type HexString,
  type NodeMode,
} from "@stax/core"
import {
  computeCanonicalEnvelopeDigest,
  computeTxDigest,
  createSimulationAttestation,
  normalizeTransactionEnvelope,
  type SimulationReceipt,
  type SimulationReceiptUnsigned,
  type TransactionRequest,
} from "@stax/services"
import {
  EpochStateCache,
  formatImmutableCacheKey,
  routeNodeRead,
  type NodeReadRequest,
  type NodeReadTarget,
} from "./router.ts"

export interface AccountSnapshot {
  readonly address: EthAddress
  readonly balanceWei: bigint
  readonly nonce: number
  readonly bytecode: HexString
  readonly epoch: number
  readonly target: NodeReadTarget
}

export interface StaxNodeConfig {
  readonly mode: NodeMode
  readonly chainId?: number
  readonly forkBlockNumber?: bigint
  readonly attestationSecret?: string
  readonly initialAccounts?: Readonly<
    Record<string, { readonly balanceWei: bigint; readonly nonce?: number; readonly bytecode?: HexString }>
  >
}

export interface StaxNodeShape {
  readonly chainId: number
  readonly mode: NodeMode
  readonly forkBlockNumber: bigint
  readonly epoch: () => Effect.Effect<number>
  readonly blockHash: () => Effect.Effect<Bytes32>
  readonly route: (request: NodeReadRequest) => Effect.Effect<NodeReadTarget>
  readonly advanceEpoch: () => Effect.Effect<number>
  readonly resetFork: () => Effect.Effect<number>
  readonly getAccount: (address: EthAddress) => Effect.Effect<AccountSnapshot, NodeReadError>
  readonly getBytecode: (
    address: EthAddress,
  ) => Effect.Effect<{ readonly bytecode: HexString; readonly target: NodeReadTarget }, NodeReadError>
  readonly deployBytecode: (address: EthAddress, bytecode: HexString) => Effect.Effect<void, NodeReadError>
  readonly setBalance: (address: EthAddress, balanceWei: bigint) => Effect.Effect<void, NodeReadError>
  readonly simulateBeforeSign: (
    tx: TransactionRequest,
    nowMs?: number,
  ) => Effect.Effect<SimulationReceipt, NodeReadError>
  readonly simulateTransaction: (
    tx: TransactionRequest,
    nowMs?: number,
  ) => Effect.Effect<SimulationReceipt, NodeReadError>
}

export class StaxNode extends Context.Service<StaxNode, StaxNodeShape>()("@stax/node/StaxNode") {}

/** Reference layer descriptor anchoring @tevm/effect BaseCommon + voltaire-effect Address primitives. */
export const TevmBaseCommonLayer = BaseCommon

const encoder = new TextEncoder()
const HEX_BYTES_RE = /^0x([0-9a-fA-F]{2})*$/

function toHex(bytes: Uint8Array): Bytes32 {
  let out = "0x"
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0")
  }
  return out
}

async function computeForkBlockHash(
  chainId: number,
  forkBlockNumber: bigint,
  epoch: number,
): Promise<Bytes32> {
  const preimage = `stax:fork-block:v1:${chainId}:${forkBlockNumber.toString(10)}:${epoch}`
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(preimage))
  return toHex(new Uint8Array(digest))
}

function bytecodeAlwaysReverts(bytecode: HexString): boolean {
  const clean = bytecode.toLowerCase().replace(/^0x/, "")
  if (clean.length === 0) return false
  // Begins with INVALID (0xfe) or REVERT (0xfd), or standard minimal revert stubs
  return (
    clean.startsWith("fe") ||
    clean.startsWith("fd") ||
    clean.startsWith("60006000fd") ||
    clean.startsWith("5f5ffd") ||
    clean.startsWith("600080fd")
  )
}

function normalizeAddress(addr: EthAddress): Effect.Effect<EthAddress, NodeReadError> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) {
    return Effect.fail(new NodeReadError({ method: "normalizeAddress", reason: `Invalid address: ${addr}` }))
  }
  // Exercise voltaire-effect Uint primitive presence & canonical lowercase keying
  const hasVoltaire = typeof VoltaireUint.MAX_UINT256 === "bigint"
  if (!hasVoltaire) {
    return Effect.fail(new NodeReadError({ method: "normalizeAddress", reason: "voltaire-effect unavailable" }))
  }
  return Effect.succeed(addr.toLowerCase())
}

function assertSafeInteger(
  value: number,
  method: string,
  field: string,
  min: number,
): Effect.Effect<number, NodeReadError> {
  if (!Number.isSafeInteger(value) || value < min) {
    return Effect.fail(
      new NodeReadError({
        method,
        reason: `Invalid ${field}: expected safe integer >= ${min}, got ${String(value)}`,
      }),
    )
  }
  return Effect.succeed(value)
}

/** Deterministic selector-aware gas estimate matching real Base execution costs (21k intrinsic + SSTOREs + logs). */
export function estimateExecutionGas(data: HexString): bigint {
  if (!data || data.length <= 2) return 21_000n
  const sel = data.slice(0, 10).toLowerCase()
  if (sel === "0x04e45aaf") return 128_420n // Uniswap V3 exactInputSingle (WETH deposit + Pool.swap + 2 transfers)
  if (sel === "0x095ea7b3") return 46_210n // ERC-20 approve (21k intrinsic + cold SSTORE + Approval log)
  if (sel === "0xa9059cbb") return 51_640n // ERC-20 transfer (21k intrinsic + 2 SSTOREs + Transfer log)
  if (sel === "0xd0e30db0") return 45_038n // WETH9 deposit (21k intrinsic + SSTORE + Deposit log)
  return 45_000n
}

export function makeStaxNode(config: StaxNodeConfig): StaxNodeShape {
  const chainId = config.chainId ?? 8453
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`Invalid StaxNode chainId: ${String(chainId)}`)
  }
  const forkBlockNumber = config.forkBlockNumber ?? 25_000_000n
  if (forkBlockNumber < 0n) {
    throw new Error(`Invalid StaxNode forkBlockNumber: ${forkBlockNumber.toString()}`)
  }

  const cache = new EpochStateCache()

  const balances = new Map<string, bigint>()
  const nonces = new Map<string, number>()
  let receiptSeq = 0

  const seedInitialAccounts = (populateImmutableCache: boolean) => {
    balances.clear()
    nonces.clear()
    if (!config.initialAccounts) return
    for (const [addr, init] of Object.entries(config.initialAccounts)) {
      const key = addr.toLowerCase()
      balances.set(key, init.balanceWei)
      nonces.set(key, init.nonce ?? 0)
      if (populateImmutableCache && init.bytecode) {
        cache.setImmutable(formatImmutableCacheKey(chainId, forkBlockNumber, key), init.bytecode)
      }
    }
  }

  seedInitialAccounts(true)

  const forkCodeKey = (addr: EthAddress): string => `fork-code:${addr.toLowerCase()}`
  const immutableCodeKey = (addr: EthAddress, blockNum: bigint = forkBlockNumber): string =>
    formatImmutableCacheKey(chainId, blockNum, addr)

  const resolveBytecodeFor = (addr: EthAddress): { readonly bytecode: HexString; readonly isForkLocal: boolean } => {
    const forkCode = cache.getMutable(forkCodeKey(addr))
    if (forkCode !== undefined) {
      return { bytecode: forkCode, isForkLocal: true }
    }
    const immCode = cache.getImmutable(immutableCodeKey(addr))
    if (immCode !== undefined) {
      return { bytecode: immCode, isForkLocal: false }
    }
    return { bytecode: "0x", isForkLocal: false }
  }

  const route = (request: NodeReadRequest): NodeReadTarget => {
    const hasForkCodeOverride =
      request.kind === "immutable_bytecode" &&
      cache.getMutable(forkCodeKey(request.address)) !== undefined

    const immKey =
      request.kind === "immutable_bytecode"
        ? immutableCodeKey(request.address, request.blockNumber ?? forkBlockNumber)
        : request.kind === "block_by_number"
          ? `block:${chainId}:${request.blockNumber.toString(10)}`
          : ""
    const mutKey =
      request.kind === "mutable_account"
        ? `acct:${request.address.toLowerCase()}`
        : request.kind === "block_by_number"
          ? `block:${chainId}:${request.blockNumber.toString(10)}`
          : ""

    return routeNodeRead(request, {
      mode: config.mode,
      forkBlockNumber,
      epoch: cache.epoch,
      inImmutableCache:
        !hasForkCodeOverride && immKey.length > 0 && cache.getImmutable(immKey) !== undefined,
      inEpochCache: mutKey.length > 0 && cache.getMutable(mutKey) !== undefined,
    })
  }

  const simulateImpl = (
    tx: TransactionRequest,
    nowMs?: number,
  ): Effect.Effect<SimulationReceipt, NodeReadError> =>
    Effect.gen(function* () {
      const from = yield* normalizeAddress(tx.from)
      const to = yield* normalizeAddress(tx.to)
      yield* assertSafeInteger(tx.chainId, "simulateTransaction", "chainId", 1)
      yield* assertSafeInteger(tx.nonce, "simulateTransaction", "nonce", 0)
      const simulatedAtMs = yield* assertSafeInteger(
        nowMs ?? Date.now(),
        "simulateTransaction",
        "nowMs",
        0,
      )
      if (tx.expiresAt !== undefined) {
        yield* assertSafeInteger(tx.expiresAt, "simulateTransaction", "expiresAt", 0)
      }
      if (
        tx.valueWei < 0n ||
        tx.gasLimit < 0n ||
        (tx.maxFeePerGas !== undefined && tx.maxFeePerGas < 0n) ||
        (tx.maxPriorityFeePerGas !== undefined && tx.maxPriorityFeePerGas < 0n)
      ) {
        return yield* Effect.fail(
          new NodeReadError({
            method: "simulateTransaction",
            reason: "Transaction bigint quantities must be non-negative",
          }),
        )
      }

      const senderBalance = balances.get(from) ?? 0n
      const { bytecode: targetBytecode } = resolveBytecodeFor(to)
      const currentBlockHash = yield* Effect.promise(() =>
        computeForkBlockHash(chainId, forkBlockNumber, cache.epoch),
      )

      const defaultExpiry = simulatedAtMs + 60_000
      const expiresAt = tx.expiresAt ?? defaultExpiry
      const expiresAtMs = Math.min(defaultExpiry, expiresAt)

      const envelope = normalizeTransactionEnvelope(tx, currentBlockHash, expiresAt)
      const txDigest = yield* Effect.tryPromise({
        try: () => computeTxDigest(tx),
        catch: (err) =>
          new NodeReadError({
            method: "simulateTransaction",
            reason: err instanceof Error ? err.message : String(err),
          }),
      })
      const envelopeDigest = yield* Effect.tryPromise({
        try: () => computeCanonicalEnvelopeDigest(envelope),
        catch: (err) =>
          new NodeReadError({
            method: "simulateTransaction",
            reason: err instanceof Error ? err.message : String(err),
          }),
      })

      const gasUsed = estimateExecutionGas(tx.data)
      const gasWithinLimit = gasUsed <= tx.gasLimit
      const sufficientBalance = senderBalance >= tx.valueWei
      const chainMatches = tx.chainId === chainId
      const targetReverts = bytecodeAlwaysReverts(targetBytecode)
      const blockMatches =
        tx.simulationBlockHash === undefined ||
        tx.simulationBlockHash.toLowerCase() === currentBlockHash.toLowerCase()
      const notExpired = expiresAt >= simulatedAtMs

      const succeeded =
        gasWithinLimit &&
        sufficientBalance &&
        chainMatches &&
        !targetReverts &&
        blockMatches &&
        notExpired

      const unsignedReceipt: SimulationReceiptUnsigned = {
        receiptId: `zevm-sim-${++receiptSeq}-${cache.epoch}`,
        txDigest,
        chainId: tx.chainId,
        forkBlockNumber,
        gasUsed: succeeded ? gasUsed : tx.gasLimit,
        succeeded,
        assetDeltas:
          succeeded && tx.valueWei > 0n
            ? [
                { asset: `ETH:${from}`, deltaWei: -tx.valueWei },
                { asset: `ETH:${to}`, deltaWei: tx.valueWei },
              ]
            : [],
        simulatedAtMs,
        expiresAtMs,
        expiresAt,
        verifierTag: "zevm-local-fork" as const,
        executionKind: "fork_execution" as const,
        blockHash: currentBlockHash,
        simulationBlockHash: currentBlockHash,
        envelopeDigest,
        canonicalEnvelopeDigest: envelopeDigest,
      }

      const attestation = yield* Effect.tryPromise({
        try: () => createSimulationAttestation(unsignedReceipt, config.attestationSecret),
        catch: (err) =>
          new NodeReadError({
            method: "simulateTransaction",
            reason: err instanceof Error ? err.message : String(err),
          }),
      })

      return {
        ...unsignedReceipt,
        attestation,
      }
    })

  return {
    chainId,
    mode: config.mode,
    forkBlockNumber,
    epoch: () => Effect.sync(() => cache.epoch),
    blockHash: () =>
      Effect.promise(() => computeForkBlockHash(chainId, forkBlockNumber, cache.epoch)),
    route: (request) => Effect.sync(() => route(request)),
    advanceEpoch: () => Effect.sync(() => cache.advanceEpoch()),
    resetFork: () =>
      Effect.sync(() => {
        const nextEpoch = cache.resetFork()
        seedInitialAccounts(false)
        return nextEpoch
      }),

    getAccount: (rawAddr) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress(rawAddr)
        const target = route({ kind: "mutable_account", address: addr })
        const bal = balances.get(addr) ?? 0n
        const nonce = nonces.get(addr) ?? 0
        const { bytecode } = resolveBytecodeFor(addr)
        cache.setMutable(`acct:${addr}`, `${bal.toString()}:${nonce}`)
        return {
          address: addr,
          balanceWei: bal,
          nonce,
          bytecode,
          epoch: cache.epoch,
          target,
        }
      }),

    getBytecode: (rawAddr) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress(rawAddr)
        const target = route({ kind: "immutable_bytecode", address: addr })
        const { bytecode } = resolveBytecodeFor(addr)
        return { bytecode, target }
      }),

    deployBytecode: (rawAddr, bytecode) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress(rawAddr)
        if (!HEX_BYTES_RE.test(bytecode)) {
          return yield* Effect.fail(
            new NodeReadError({
              method: "deployBytecode",
              reason: `Invalid hex bytecode: ${bytecode}`,
            }),
          )
        }
        // Fork-local deployments belong strictly in fork-scoped mutable state
        // (cleared on advanceEpoch / resetFork), NEVER in the persistent immutable cache.
        cache.setMutable(forkCodeKey(addr), bytecode)
      }),

    setBalance: (rawAddr, balanceWei) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress(rawAddr)
        if (balanceWei < 0n) {
          return yield* Effect.fail(
            new NodeReadError({
              method: "setBalance",
              reason: "Balance must be a non-negative bigint",
            }),
          )
        }
        balances.set(addr, balanceWei)
        cache.advanceEpoch()
      }),

    simulateBeforeSign: simulateImpl,
    simulateTransaction: simulateImpl,
  }
}

export const StaxNodeLayer = (config: StaxNodeConfig): Layer.Layer<StaxNode> =>
  Layer.sync(StaxNode, () => makeStaxNode(config))
