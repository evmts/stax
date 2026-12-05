import { Context, Effect, Layer } from "effect"
import { BaseCommon } from "@tevm/effect"
import { Address as VoltaireAddress } from "voltaire-effect"
import {
  NodeReadError,
  type EthAddress,
  type HexString,
  type NodeMode,
} from "@stax/core"
import {
  computeTxDigest,
  type SimulationReceipt,
  type TransactionRequest,
} from "@stax/services"
import {
  EpochStateCache,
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
  readonly initialAccounts?: Readonly<Record<string, { readonly balanceWei: bigint; readonly nonce?: number; readonly bytecode?: HexString }>>
}

export interface StaxNodeShape {
  readonly chainId: number
  readonly mode: NodeMode
  readonly forkBlockNumber: bigint
  readonly epoch: () => Effect.Effect<number>
  readonly route: (request: NodeReadRequest) => Effect.Effect<NodeReadTarget>
  readonly advanceEpoch: () => Effect.Effect<number>
  readonly getAccount: (address: EthAddress) => Effect.Effect<AccountSnapshot, NodeReadError>
  readonly getBytecode: (address: EthAddress) => Effect.Effect<{ readonly bytecode: HexString; readonly target: NodeReadTarget }, NodeReadError>
  readonly deployBytecode: (address: EthAddress, bytecode: HexString) => Effect.Effect<void, NodeReadError>
  readonly setBalance: (address: EthAddress, balanceWei: bigint) => Effect.Effect<void, NodeReadError>
  readonly simulateBeforeSign: (tx: TransactionRequest, nowMs?: number) => Effect.Effect<SimulationReceipt, NodeReadError>
}

export class StaxNode extends Context.Service<StaxNode, StaxNodeShape>()("@stax/node/StaxNode") {}

/** Reference layer descriptor anchoring @tevm/effect BaseCommon + voltaire-effect Address primitives. */
export const TevmBaseCommonLayer = BaseCommon

function normalizeAddress(addr: EthAddress): Effect.Effect<EthAddress, NodeReadError> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) {
    return Effect.fail(new NodeReadError({ method: "normalizeAddress", reason: `Invalid address: ${addr}` }))
  }
  // Exercise voltaire-effect Address module presence & canonical lowercase keying
  const hasVoltaire = typeof VoltaireAddress === "object" && VoltaireAddress !== null
  if (!hasVoltaire) {
    return Effect.fail(new NodeReadError({ method: "normalizeAddress", reason: "voltaire-effect unavailable" }))
  }
  return Effect.succeed(addr.toLowerCase())
}

export function makeStaxNode(config: StaxNodeConfig): StaxNodeShape {
  const chainId = config.chainId ?? 8453
  const forkBlockNumber = config.forkBlockNumber ?? 25_000_000n
  const cache = new EpochStateCache()

  const balances = new Map<string, bigint>()
  const nonces = new Map<string, number>()
  const bytecodes = new Map<string, HexString>()
  let receiptSeq = 0

  if (config.initialAccounts) {
    for (const [addr, init] of Object.entries(config.initialAccounts)) {
      const key = addr.toLowerCase()
      balances.set(key, init.balanceWei)
      nonces.set(key, init.nonce ?? 0)
      if (init.bytecode) {
        bytecodes.set(key, init.bytecode)
        cache.setImmutable(`code:${key}`, init.bytecode)
      }
    }
  }

  const route = (request: NodeReadRequest): NodeReadTarget => {
    const immKey =
      request.kind === "immutable_bytecode"
        ? `code:${request.address.toLowerCase()}`
        : request.kind === "block_by_number"
          ? `block:${request.blockNumber.toString()}`
          : ""
    const mutKey =
      request.kind === "mutable_account"
        ? `acct:${request.address.toLowerCase()}`
        : request.kind === "block_by_number"
          ? `block:${request.blockNumber.toString()}`
          : ""

    return routeNodeRead(request, {
      mode: config.mode,
      forkBlockNumber,
      epoch: cache.epoch,
      inImmutableCache: immKey.length > 0 && cache.getImmutable(immKey) !== undefined,
      inEpochCache: mutKey.length > 0 && cache.getMutable(mutKey) !== undefined,
    })
  }

  return {
    chainId,
    mode: config.mode,
    forkBlockNumber,
    epoch: () => Effect.sync(() => cache.epoch),
    route: (request) => Effect.sync(() => route(request)),
    advanceEpoch: () => Effect.sync(() => cache.advanceEpoch()),

    getAccount: (rawAddr) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress(rawAddr)
        const target = route({ kind: "mutable_account", address: addr })
        const bal = balances.get(addr) ?? 0n
        const nonce = nonces.get(addr) ?? 0
        const bytecode = cache.getImmutable(`code:${addr}`) ?? bytecodes.get(addr) ?? "0x"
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
        const code = cache.getImmutable(`code:${addr}`) ?? bytecodes.get(addr) ?? "0x"
        if (code !== "0x") {
          cache.setImmutable(`code:${addr}`, code)
        }
        return { bytecode: code, target }
      }),

    deployBytecode: (rawAddr, bytecode) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress(rawAddr)
        bytecodes.set(addr, bytecode)
        cache.setImmutable(`code:${addr}`, bytecode)
      }),

    setBalance: (rawAddr, balanceWei) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress(rawAddr)
        balances.set(addr, balanceWei)
        cache.advanceEpoch()
      }),

    simulateBeforeSign: (tx, nowMs) =>
      Effect.gen(function* () {
        const from = yield* normalizeAddress(tx.from)
        const to = yield* normalizeAddress(tx.to)
        const senderBalance = balances.get(from) ?? 0n
        const txDigest = yield* Effect.promise(() => computeTxDigest(tx))
        const simulatedAtMs = nowMs ?? Date.now()
        const gasUsed = tx.data.length > 2 ? 45_000n : 21_000n
        const gasWithinLimit = gasUsed <= tx.gasLimit
        const sufficientBalance = senderBalance >= tx.valueWei
        const chainMatches = tx.chainId === chainId
        const succeeded = gasWithinLimit && sufficientBalance && chainMatches

        return {
          receiptId: `zevm-sim-${++receiptSeq}-${cache.epoch}`,
          txDigest,
          chainId: tx.chainId,
          forkBlockNumber,
          gasUsed: succeeded ? gasUsed : tx.gasLimit,
          succeeded,
          assetDeltas: succeeded && tx.valueWei > 0n
            ? [
                { asset: `ETH:${from}`, deltaWei: -tx.valueWei },
                { asset: `ETH:${to}`, deltaWei: tx.valueWei },
              ]
            : [],
          simulatedAtMs,
          expiresAtMs: simulatedAtMs + 60_000,
          verifierTag: "zevm-local-fork" as const,
        }
      }),
  }
}

export const StaxNodeLayer = (config: StaxNodeConfig): Layer.Layer<StaxNode> =>
  Layer.sync(StaxNode, () => makeStaxNode(config))
